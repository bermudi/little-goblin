import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { approvalMessage } from "./approval-part.ts";
import { appAddress, formatAddress } from "./conversation-address.ts";
import type { Message } from "./message.ts";
import { plainName } from "./program-alerts.ts";

export type PostToChat = (conversationId: string, messages: Message[]) => void;

export interface Carried {
	to: string;
	minted: boolean;
	programs: number;
	proposals: number;
	reminders: number;
	firedWatches: number;
	delegations: number;
}

const idsSchema = z.array(z.object({ id: z.number() }));
const programRowsSchema = z.array(z.object({ id: z.number(), name: z.string() }));
const baseSchema = z.record(z.string(), z.unknown());
const WATCH_TABLES = ["repeating_reminders", "watches", "mailbox_watches"] as const;

function tableNames(db: Database): Set<string> {
	return new Set(
		db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name),
	);
}

export function carryRollWork(db: Database, from: string, post: PostToChat): Carried | null {
	const tables = tableNames(db);
	const ids = (table: string, sql: string): number[] =>
		tables.has(table) ? idsSchema.parse(db.query(sql).all(from)).map(({ id }) => id) : [];
	const programRows = tables.has("programs")
		? programRowsSchema.parse(db.query("SELECT id, name FROM programs WHERE target = ? ORDER BY id").all(from))
		: [];
	const programs = programRows.map(({ id }) => id);
	const programProposals = ids("program_proposals", "SELECT id FROM program_proposals WHERE state = 'pending' AND target = ?");
	const botProposals = ids("bot_proposals", "SELECT id FROM bot_proposals WHERE state = 'pending' AND conversation_id = ?");
	const reminders = WATCH_TABLES.flatMap((table) =>
		ids(table, `SELECT id FROM ${table} WHERE state = 'active' AND conversation_id = ?`),
	);
	const firedWakes = ids(
		"wake_deliveries",
		`SELECT DISTINCT d.wake_id AS id FROM wake_deliveries d
		 JOIN wake_events l ON l.wake_id = d.wake_id JOIN work_events e ON e.event_id = l.event_id
		 WHERE d.state = 'pending' AND d.conversation_id = ? AND e.kind = 'watch'`,
	);
	const delegations = ids(
		"delegations",
		"SELECT id FROM delegations WHERE status IN ('starting', 'running', 'needs_input') AND app_conversation = ?",
	);
	const work = [programs, programProposals, botProposals, reminders, firedWakes, delegations];
	if (work.every((found) => found.length === 0)) {
		return null;
	}

	const { to, minted } = todaysChat(db, from);
	if (programs.length > 0) {
		db.query("UPDATE programs SET target = ? WHERE target = ?").run(to, from);
		if (tables.has("program_proposals")) rebaseUpdateProposals(db, programs, from, to);
	}
	if (tables.has("program_proposals")) {
		db.query("UPDATE program_proposals SET target = ? WHERE state = 'pending' AND target = ?").run(to, from);
	}
	if (botProposals.length > 0) {
		db.query("UPDATE bot_proposals SET conversation_id = ? WHERE state = 'pending' AND conversation_id = ?").run(to, from);
	}
	for (const table of WATCH_TABLES) {
		db.query(`UPDATE ${table} SET conversation_id = ? WHERE state = 'active' AND conversation_id = ?`).run(to, from);
	}
	for (const wakeId of firedWakes) moveWatchWake(db, wakeId, to);
	for (const id of delegations) db.query("UPDATE delegations SET app_conversation = ? WHERE id = ?").run(to, id);
	carryRuns(db, tables, programs, from, to);
	for (const id of programProposals) post(to, [approvalMessage("program", id)]);
	for (const id of botProposals) post(to, [approvalMessage("bot", id)]);
	if (programRows.length > 0) post(to, programRows.map((row) => movedProgramNotice(row, chatOnRecord(db, from))));
	return {
		to,
		minted,
		programs: programs.length,
		proposals: programProposals.length + botProposals.length,
		reminders: reminders.length,
		firedWatches: firedWakes.length,
		delegations: delegations.length,
	};
}

function carryRuns(db: Database, tables: Set<string>, programs: number[], from: string, to: string): void {
	if (!tables.has("program_runs") || !tables.has("program_run_alerts")) return;
	if (chatOnRecord(db, from)) {
		db.query(
			"UPDATE program_runs SET chat_id = ? WHERE chat_id = ? AND id IN (SELECT run_id FROM program_run_alerts)",
		).run(to, from);
		return;
	}
	db.query(
		`UPDATE program_runs SET chat_id = ?1
		 WHERE chat_id IS NULL AND program_id IN (SELECT value FROM json_each(?2))
		   AND (status IN ('starting', 'submitted') OR id IN (SELECT run_id FROM program_run_alerts))`,
	).run(from, JSON.stringify(programs));
}

function chatOnRecord(db: Database, conversationId: string): boolean {
	const row = db
		.query<{ excluded: number | null }, [string, string]>(
			"SELECT MAX(memory_excluded) AS excluded FROM conversations WHERE id = ? OR id GLOB ? || ':*'",
		)
		.get(conversationId, conversationId);
	return row?.excluded !== 1;
}

function movedProgramNotice(row: { id: number; name: string }, onRecord: boolean): Message {
	const name = onRecord ? plainName(row.name) : "";
	const label = name === "" ? `Program #${row.id}` : `Program ${name}`;
	return {
		id: randomUUID(),
		role: "system",
		parts: [{ type: "text", text: `${label} moved here because its chat was deleted.` }],
	};
}

export function moveProgramsOffDeletedChat(db: Database, from: string, post: PostToChat): number {
	const tables = tableNames(db);
	if (!tables.has("programs")) return 0;
	const rows = programRowsSchema.parse(
		db.query("SELECT id, name FROM programs WHERE target = ? ORDER BY id").all(from),
	);
	if (rows.length === 0) return 0;
	const { to } = todaysChat(db, from);
	db.query("UPDATE programs SET target = ? WHERE target = ?").run(to, from);
	const programs = rows.map(({ id }) => id);
	if (tables.has("program_proposals")) rebaseUpdateProposals(db, programs, from, to);
	carryRuns(db, tables, programs, from, to);
	post(to, rows.map((row) => movedProgramNotice(row, chatOnRecord(db, from))));
	return rows.length;
}

function todaysChat(db: Database, from: string): { to: string; minted: boolean } {
	const latest = db
		.query<{ conversation_id: string }, [string]>(
			"SELECT conversation_id FROM app_rolls WHERE conversation_id <> ? ORDER BY n DESC LIMIT 1",
		)
		.get(from);
	if (latest !== null) return { to: latest.conversation_id, minted: false };
	const to = formatAddress(appAddress(randomUUID()));
	db.query(
		`INSERT INTO conversations (id, chat_id, thread_id, cwd, model, thinking, created_at, epoch, sources_tracked)
		 SELECT ?, 0, NULL, cwd, model, thinking, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0, 1 FROM conversations WHERE id = ?`,
	).run(to, from);
	const n =
		db
			.query<{ n: number }, []>(
				`SELECT MAX(COALESCE((SELECT n FROM app_roll_highwater WHERE id = 1), 0), COALESCE((SELECT MAX(n) FROM app_rolls), 0)) + 1 AS n`,
			)
			.get()?.n ?? 1;
	db.query("INSERT INTO app_rolls (n, conversation_id, created_at) SELECT ?, id, created_at FROM conversations WHERE id = ?").run(n, to);
	db.query(
		"INSERT INTO app_roll_highwater (id, n) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET n = MAX(app_roll_highwater.n, excluded.n)",
	).run(n);
	return { to, minted: true };
}

function rebaseUpdateProposals(db: Database, programs: number[], from: string, to: string): void {
	const rows = db
		.query<{ id: number; base: string }, [string]>(
			`SELECT id, base FROM program_proposals
			 WHERE state = 'pending' AND base IS NOT NULL AND target_id IN (SELECT value FROM json_each(?))`,
		)
		.all(JSON.stringify(programs));
	const write = db.query("UPDATE program_proposals SET base = ? WHERE id = ?");
	for (const row of rows) {
		const base = baseSchema.parse(JSON.parse(row.base));
		if (base.target === from) write.run(JSON.stringify({ ...base, target: to }), row.id);
	}
}

function moveWatchWake(db: Database, wakeId: number, to: string): void {
	const others = db
		.query<{ event_id: number }, [number]>(
			`SELECT e.event_id FROM wake_events l JOIN work_events e ON e.event_id = l.event_id
			 WHERE l.wake_id = ? AND e.kind <> 'watch'`,
		)
		.all(wakeId);
	for (const { event_id } of others) {
		db.query("DELETE FROM wake_events WHERE wake_id = ? AND event_id = ?").run(wakeId, event_id);
		db.query("DELETE FROM work_events WHERE event_id = ?").run(event_id);
	}
	db.query("UPDATE work_events SET conversation_id = ? WHERE event_id IN (SELECT event_id FROM wake_events WHERE wake_id = ?)").run(to, wakeId);
	db.query("UPDATE wake_deliveries SET conversation_id = ? WHERE wake_id = ?").run(to, wakeId);
}
