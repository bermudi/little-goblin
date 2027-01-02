import type { Database } from "bun:sqlite";
import { z } from "zod";

export const PROGRAM_RUNS_KEPT = 100;

const statuses = [
	"starting",
	"submitted",
	"submit_failed",
	"skipped_late",
	"turn_completed",
	"turn_failed",
	"interrupted",
] as const;
const outcomes = ["done", "no_change", "blocked", "needs_operator"] as const;

export type ProgramRunStatus = (typeof statuses)[number];
export type ProgramRunFinishStatus = Exclude<ProgramRunStatus, "starting">;
export type ProgramOutcome = (typeof outcomes)[number];

export interface ProgramRun {
	id: number;
	scheduledFor: string;
	startedAt: string;
	updatedAt: string;
	status: ProgramRunStatus;
	outcome: ProgramOutcome | null;
	reason: string | null;
	conversationId: string | null;
	message: string | null;
	notice: { conversationId: string; messageId: string } | null;
}

export interface ProgramRuns {
	interruptPending(now: Date): number;
	start(programId: number, scheduledFor: Date, now: Date): number;
	finish(
		id: number,
		status: ProgramRunFinishStatus,
		now: Date,
		reply?: string | null,
		chatId?: string | null,
	): void;
	withdraw(id: number, now: Date): void;
	report(
		id: number,
		outcome: ProgramOutcome,
		reason: string | null,
		now: Date,
		message?: string | null,
	): boolean;
	attachConversation(runId: number, conversationId: string): void;
	previousOutcome(programId: number, excludeRunId: number): ProgramRun | null;
	get(id: number): ProgramRun | null;
	recent(programId: number, limit?: number): ProgramRun[];
	latest(programId: number): ProgramRun | null;
}

const rowSchema = z.object({
	id: z.number(),
	scheduled_for: z.string(),
	started_at: z.string(),
	updated_at: z.string(),
	status: z.enum(statuses),
	outcome: z.enum(outcomes).nullable(),
	reason: z.string().nullable(),
	conversation_id: z.string().nullable(),
	message: z.string().nullable(),
	notice_chat_id: z.string().nullable(),
	notice_message_id: z.string().nullable(),
});

function parseRun(row: unknown): ProgramRun {
	const r = rowSchema.parse(row);
	return {
		id: r.id,
		scheduledFor: r.scheduled_for,
		startedAt: r.started_at,
		updatedAt: r.updated_at,
		status: r.status,
		outcome: r.outcome,
		reason: r.reason,
		conversationId: r.conversation_id,
		message: r.message,
		notice: r.notice_chat_id !== null && r.notice_message_id !== null
			? { conversationId: r.notice_chat_id, messageId: r.notice_message_id }
			: null,
	};
}

export function createProgramRuns(db: Database): ProgramRuns {
	const outcomeCheck = outcomes.map((o) => `'${o}'`).join(", ");
	db.transaction(() => {
		db.run(`CREATE TABLE IF NOT EXISTS program_runs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			program_id INTEGER NOT NULL,
			scheduled_for TEXT NOT NULL,
			started_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN (${statuses.map((s) => `'${s}'`).join(", ")})),
			outcome TEXT CHECK (outcome IN (${outcomeCheck})),
			reason TEXT,
			conversation_id TEXT,
			message TEXT,
			notice_chat_id TEXT,
			notice_message_id TEXT,
			reply TEXT,
			chat_id TEXT,
			UNIQUE (program_id, scheduled_for)
		)`);
		const columns = new Set(
			db
				.query<{ name: string }, []>("PRAGMA table_info(program_runs)")
				.all()
				.map((c) => c.name),
		);
		if (!columns.has("outcome")) {
			db.exec(`ALTER TABLE program_runs ADD COLUMN outcome TEXT CHECK (outcome IN (${outcomeCheck}))`);
		}
		if (!columns.has("reason")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN reason TEXT");
		}
		if (!columns.has("conversation_id")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN conversation_id TEXT");
		}
		if (!columns.has("message")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN message TEXT");
		}
		if (!columns.has("notice_chat_id")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN notice_chat_id TEXT");
		}
		if (!columns.has("notice_message_id")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN notice_message_id TEXT");
		}
		if (!columns.has("reply")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN reply TEXT");
		}
		if (!columns.has("chat_id")) {
			db.exec("ALTER TABLE program_runs ADD COLUMN chat_id TEXT");
		}
	}).immediate();
	const insert = db.query<{ id: number }, [number, string, string]>(
		`INSERT INTO program_runs (program_id, scheduled_for, started_at, updated_at, status)
		 VALUES (?1, ?2, ?3, ?3, 'starting')
		 ON CONFLICT(program_id, scheduled_for) DO NOTHING
		 RETURNING id`,
	);
	const existing = db.query<{ id: number; status: string }, [number, string]>(
		"SELECT id, status FROM program_runs WHERE program_id = ? AND scheduled_for = ?",
	);
	const reopen = db.query<null, [string, number]>(
		`UPDATE program_runs
		 SET status = 'starting', outcome = NULL, reason = NULL, message = NULL, notice_chat_id = NULL, notice_message_id = NULL, reply = NULL, chat_id = NULL, started_at = ?1, updated_at = ?1
		 WHERE id = ?2`,
	);
	const prune = db.query<null, [number, number]>(
		`DELETE FROM program_runs
		 WHERE program_id = ?1
		   AND status NOT IN ('starting', 'submitted')
		   AND id NOT IN (
		       SELECT id FROM program_runs WHERE program_id = ?1 ORDER BY id DESC LIMIT ?2
		   )`,
	);
	const finishRow = db.query<null, [ProgramRunFinishStatus, string, number, string | null, string | null]>(
		`UPDATE program_runs
		 SET status = ?1, updated_at = ?2, reply = COALESCE(?4, reply), chat_id = COALESCE(?5, chat_id)
		 WHERE id = ?3
		   AND status IN ('starting', 'submitted')
		   AND (?1 <> 'submitted' OR status = 'starting')`,
	);
	const prepareReport = () =>
		db.query<null, [ProgramOutcome, string | null, string | null, string, number]>(
			`UPDATE program_runs
			 SET outcome = ?1, reason = ?2, message = ?3, updated_at = ?4
			 WHERE id = ?5
			   AND status IN ('starting', 'submitted')
			   AND outcome IS NULL
			   AND EXISTS (
			       SELECT 1 FROM programs
			       WHERE programs.id = program_runs.program_id AND programs.enabled = 1
			   )`,
		);
	let reportRow: ReturnType<typeof prepareReport> | null = null;
	const recentRows = db.query<unknown, [number, number]>(
		`SELECT id, scheduled_for, started_at, updated_at, status, outcome, reason, conversation_id, message, notice_chat_id, notice_message_id
		 FROM program_runs
		 WHERE program_id = ?
		 ORDER BY scheduled_for DESC
		 LIMIT ?`,
	);
	const previousRow = db.query<unknown, [number, number]>(
		`SELECT id, scheduled_for, started_at, updated_at, status, outcome, reason, conversation_id, message, notice_chat_id, notice_message_id
		 FROM program_runs
		 WHERE program_id = ?1
		   AND id <> ?2
		   AND scheduled_for < (SELECT scheduled_for FROM program_runs WHERE id = ?2)
		   AND (outcome IS NOT NULL OR status IN ('submit_failed', 'skipped_late', 'turn_completed', 'turn_failed', 'interrupted'))
		 ORDER BY scheduled_for DESC, id DESC
		 LIMIT 1`,
	);
	const getRow = db.query<unknown, [number]>(
		`SELECT id, scheduled_for, started_at, updated_at, status, outcome, reason, conversation_id, message, notice_chat_id, notice_message_id
		 FROM program_runs
		 WHERE id = ?`,
	);
	const prepareLinkConversation = () =>
		db.query(`UPDATE conversations SET program_run_id = ?1, program_home = (
				SELECT p.target FROM program_runs r JOIN programs p ON p.id = r.program_id WHERE r.id = ?1
			) WHERE id = ?2`);
	const prepareLinkRun = () =>
		db.query("UPDATE program_runs SET conversation_id = ?1 WHERE id = ?2");
	let linkConversationRow: ReturnType<typeof prepareLinkConversation> | null = null;
	let linkRunRow: ReturnType<typeof prepareLinkRun> | null = null;
	const withdrawRun = db.transaction((id: number, now: string): void => {
		finishRow.run("interrupted", now, id, null, null);
		db.query("DELETE FROM program_run_alerts WHERE run_id = ?").run(id);
	});
	return {
		withdraw(id, now) {
			withdrawRun(id, now.toISOString());
		},
		interruptPending(now) {
			return db.query(
				"UPDATE program_runs SET status = 'interrupted', updated_at = ? WHERE status IN ('starting', 'submitted')",
			).run(now.toISOString()).changes;
		},
		start(programId, scheduledFor, now) {
			return db.transaction(() => {
				const scheduled = scheduledFor.toISOString();
				const inserted = insert.get(programId, scheduled, now.toISOString());
				if (inserted !== null) {
					prune.run(programId, PROGRAM_RUNS_KEPT);
					return inserted.id;
				}
				const found = existing.get(programId, scheduled);
				if (found === null) throw new Error("program run missing after conflict");
				if (found.status === "starting" || found.status === "submitted") return found.id;
				reopen.run(now.toISOString(), found.id);
				return found.id;
			}).immediate();
		},
		finish(id, status, now, reply = null, chatId = null) {
			finishRow.run(status, now.toISOString(), id, reply, chatId);
		},
		report(id, outcome, reason, now, message = null) {
			reportRow ??= prepareReport();
			return reportRow.run(outcome, reason, message, now.toISOString(), id).changes > 0;
		},
		attachConversation(runId, conversationId) {
			db.transaction(() => {
				linkConversationRow ??= prepareLinkConversation();
				linkRunRow ??= prepareLinkRun();
				if (linkConversationRow.run(runId, conversationId).changes !== 1) {
					throw new Error(`program run ${runId}: conversation ${conversationId} not found`);
				}
				if (linkRunRow.run(conversationId, runId).changes !== 1) {
					throw new Error(`program run ${runId} not found for conversation ${conversationId}`);
				}
			}).immediate();
		},
		previousOutcome(programId, excludeRunId) {
			const row = previousRow.get(programId, excludeRunId);
			return row === null ? null : parseRun(row);
		},
		get(id) {
			const row = getRow.get(id);
			return row === null ? null : parseRun(row);
		},
		recent(programId, limit = PROGRAM_RUNS_KEPT) {
			return recentRows.all(programId, Math.min(PROGRAM_RUNS_KEPT, Math.max(0, limit))).map(parseRun);
		},
		latest(programId) {
			const row = recentRows.get(programId, 1);
			return row === null ? null : parseRun(row);
		},
	};
}
