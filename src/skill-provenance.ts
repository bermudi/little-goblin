// Liveness (installed / proposed / gone) resolves from the filesystem
// at read time so approve/discard dir moves can never desync it.

import type { Database } from 'bun:sqlite';
import { statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { NAME_MAX, NAME_RE } from "./agent/skills.ts";

// The catalog's name rule: 1–64 chars, a-z0-9 and hyphens, no
// leading/trailing or consecutive hyphen.
export const skillNameSchema = z
	.string()
	.regex(
		NAME_RE,
		"expected a skill name: 1-64 chars of a-z0-9 and hyphens, no leading/trailing/consecutive hyphen",
	)
	.max(NAME_MAX);

export const SKILL_KINDS = ["reviewer", "turn"] as const;
export type SkillSourceKind = (typeof SKILL_KINDS)[number];

const kindSchema = z.enum(SKILL_KINDS);

export interface SkillSourceRow {
	skill: string;
	conversationId: string;
	kind: SkillSourceKind;
	reviewId: string | null;
	firstAt: string;
	lastAt: string;
}

// Live state for one provenance row, resolved against the catalog. A
// hand-copied duplicate could be both proposed and installed; installed
// wins.
export type SkillLiveState = "installed" | "proposed" | "gone";

export interface SkillSourceItem extends SkillSourceRow {
	state: SkillLiveState;
}

const rowColumns = "skill, conversation_id, kind, review_id, first_at, last_at";

function rowToItem(row: {
	skill: string;
	conversation_id: string;
	kind: string;
	review_id: string | null;
	first_at: string;
	last_at: string;
}): SkillSourceRow {
	return {
		skill: row.skill,
		conversationId: row.conversation_id,
		kind: kindSchema.parse(row.kind),
		reviewId: row.review_id,
		firstAt: row.first_at,
		lastAt: row.last_at,
	};
}

export class SkillSources {
	constructor(private readonly db: Database) {
		db.run(`CREATE TABLE IF NOT EXISTS skill_sources (
			skill TEXT NOT NULL,
			conversation_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			review_id TEXT,
			first_at TEXT NOT NULL,
			last_at TEXT NOT NULL,
			PRIMARY KEY (skill, conversation_id)
		)`);
	}

	// Upsert, never overwrite pending semantics: first_at is the
	// generation moment and stays; last_at advances; a later kind
	// replaces (a reviewer proposal followed by a turn edit makes the
	// thread's latest authoring path the row's). Same-kind re-proposals
	// (the reviewer replacing its own earlier proposal) keep the first.
	record(
		conversationId: string,
		skill: string,
		kind: SkillSourceKind,
		at: string = new Date().toISOString(),
		reviewId: string | null = null,
	): void {
		const parsed = skillNameSchema.parse(skill);
		this.db.run(
			`INSERT INTO skill_sources (skill, conversation_id, kind, review_id, first_at, last_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (skill, conversation_id) DO UPDATE SET
				kind = excluded.kind,
				review_id = COALESCE(excluded.review_id, skill_sources.review_id),
				last_at = excluded.last_at`,
			[parsed, conversationId, kind, reviewId, at, at],
		);
	}

	// Rows for one conversation, newest write first — the thread panel's
	// order. Raw rows; liveness joins at the route.
	forConversation(conversationId: string): SkillSourceRow[] {
		const rows = this.db
			.query<
				{
					skill: string;
					conversation_id: string;
					kind: string;
					review_id: string | null;
					first_at: string;
					last_at: string;
				},
				[string]
			>(
				`SELECT ${rowColumns} FROM skill_sources WHERE conversation_id = ? ORDER BY last_at DESC, skill ASC`,
			)
			.all(conversationId);
		return rows.map(rowToItem);
	}

	// Bulk thread forget (the thread panel's 'From this thread' sheet):
	// drop every provenance row one conversation authored. Returns the
	// removed count — other conversations' rows stay put.
	forgetConversation(conversationId: string): number {
		return this.db.run("DELETE FROM skill_sources WHERE conversation_id = ?", [conversationId])
			.changes;
	}

	// Distinct skills with at least one provenance row — the
	// curator's managed set. Only agent-authored names enter this;
	// operator installs and seeded skills carry no row.
	managedNames(): Set<string> {
		const rows = this.db.query<{ skill: string }, []>(
			`SELECT DISTINCT skill FROM skill_sources ORDER BY skill`,
		).all();
		return new Set(rows.map((r) => r.skill));
	}

	// Rows for one skill, newest write first — the decide doors' lookup
	// for the conversation that learned it (the resolution event lands
	// there). Raw rows; liveness joins at the route.
	forSkill(skill: string): SkillSourceRow[] {
		const rows = this.db
			.query<
				{
					skill: string;
					conversation_id: string;
					kind: string;
					review_id: string | null;
					first_at: string;
					last_at: string;
				},
				[string]
			>(
				`SELECT ${rowColumns} FROM skill_sources WHERE skill = ? ORDER BY last_at DESC, conversation_id ASC`,
			)
			.all(skill);
		return rows.map(rowToItem);
	}

	// Backfill semantics (goblin.log parse): the row stands as the log
	// saw it ONLY when nothing newer exists — a rerun after live writes
	// must not rewind kind/last_at to log time. Preserve the earliest
	// first_at and advance authorship only for strictly newer evidence.
	recordInitial(
		conversationId: string,
		skill: string,
		at: string = new Date().toISOString(),
		reviewId: string | null = null,
	): void {
		const parsed = skillNameSchema.parse(skill);
		this.db.run(
			`INSERT INTO skill_sources (skill, conversation_id, kind, review_id, first_at, last_at)
			 VALUES (?, ?, 'reviewer', ?, ?, ?)
			 ON CONFLICT (skill, conversation_id) DO UPDATE SET
				first_at = MIN(skill_sources.first_at, excluded.first_at),
				kind = CASE WHEN excluded.last_at > skill_sources.last_at
					THEN excluded.kind ELSE skill_sources.kind END,
				review_id = CASE WHEN excluded.last_at > skill_sources.last_at
					THEN excluded.review_id ELSE skill_sources.review_id END,
				last_at = MAX(skill_sources.last_at, excluded.last_at)`,
			[parsed, conversationId, reviewId, at, at],
		);
	}
}

// Disk presence is two independent facts: a live copy can coexist with
// a parked proposal (an update awaiting decision). Single-word states
// can't say that — presence callers keep both bits.
export interface SkillDiskPresence {
	installed: boolean;
	proposed: boolean;
}

export function skillDiskPresence(
	skillsDir: string,
	proposedDir: string,
	skill: string,
): SkillDiskPresence {
	const has = (dir: string): boolean => {
		try {
			statSync(join(dir, skill));
			return true;
		} catch (err) {
			// Only absence is a live state; other filesystem errors retain
			// their syscall/path context and must fail the read.
			if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
			return false;
		}
	};
	return { installed: has(skillsDir), proposed: has(proposedDir) };
}

// The single-word collapse: installed wins over proposed — a stray copy
// must not render as merely proposed.
export function liveStateOf(presence: SkillDiskPresence): SkillLiveState {
	if (presence.installed) return "installed";
	if (presence.proposed) return "proposed";
	return "gone";
}
