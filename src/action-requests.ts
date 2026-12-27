import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { log } from "./log.ts";

export const ACTION_REQUEST_STATES = [
	"pending",
	"approved",
	"declined",
	"expired",
	"cancelled",
	"running",
	"done",
	"failed",
	"uncertain",
] as const;
export type ActionRequestState = (typeof ACTION_REQUEST_STATES)[number];

export interface ActionRequest {
	id: number;
	conversationId: string;
	runId: string;
	toolCallId: string;
	epoch: number;
	proposer: "model";
	tool: string;
	args: unknown;
	target: unknown | null;
	origins: string[];
	key: string | null;
	state: ActionRequestState;
	createdAt: string;
	decidedAt: string | null;
	decidedBy: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	outcome: unknown | null;
	reason: string | null;
}

const rowSchema = z.object({
	id: z.number(),
	conversation_id: z.string(),
	run_id: z.string(),
	tool_call_id: z.string(),
	epoch: z.number(),
	proposer: z.literal("model"),
	tool: z.string(),
	args_json: z.string(),
	target_json: z.string().nullable(),
	origins_json: z.string(),
	key: z.string().nullable(),
	state: z.enum(ACTION_REQUEST_STATES),
	created_at: z.string(),
	decided_at: z.string().nullable(),
	decided_by: z.string().nullable(),
	started_at: z.string().nullable(),
	finished_at: z.string().nullable(),
	outcome_json: z.string().nullable(),
	reason: z.string().nullable(),
});

function parseJson(text: string | null): unknown | null {
	return text === null ? null : JSON.parse(text);
}

function mapRow(input: unknown): ActionRequest {
	const row = rowSchema.parse(input);
	return {
		id: row.id,
		conversationId: row.conversation_id,
		runId: row.run_id,
		toolCallId: row.tool_call_id,
		epoch: row.epoch,
		proposer: row.proposer,
		tool: row.tool,
		args: JSON.parse(row.args_json),
		target: parseJson(row.target_json),
		origins: z.array(z.string()).parse(JSON.parse(row.origins_json)),
		key: row.key,
		state: row.state,
		createdAt: row.created_at,
		decidedAt: row.decided_at,
		decidedBy: row.decided_by,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		outcome: parseJson(row.outcome_json),
		reason: row.reason,
	};
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function addColumn(db: Database, name: string, declaration: string): void {
	const columns = db.query<{ name: string }, []>("PRAGMA table_info(action_requests)").all();
	if (!columns.some((column) => column.name === name)) {
		db.run(`ALTER TABLE action_requests ADD COLUMN ${name} ${declaration}`);
	}
}

export function openActionRequests(db: Database, now: () => Date) {
	const nowIso = (): string => now().toISOString();
	db.run(`CREATE TABLE IF NOT EXISTS action_requests (
		id INTEGER PRIMARY KEY,
		conversation_id TEXT NOT NULL,
		run_id TEXT NOT NULL,
		tool_call_id TEXT NOT NULL,
		epoch INTEGER NOT NULL,
		proposer TEXT NOT NULL CHECK (proposer = 'model'),
		tool TEXT NOT NULL,
		args_json TEXT NOT NULL,
		target_json TEXT,
		origins_json TEXT NOT NULL,
		key TEXT,
		state TEXT NOT NULL CHECK (state IN (${ACTION_REQUEST_STATES.map((s) => `'${s}'`).join(",")})),
		created_at TEXT NOT NULL,
		decided_at TEXT,
		decided_by TEXT,
		started_at TEXT,
		finished_at TEXT,
		outcome_json TEXT,
		reason TEXT,
		recovery_notice_pending INTEGER NOT NULL DEFAULT 0,
		delete_after_run INTEGER NOT NULL DEFAULT 0,
		UNIQUE(conversation_id, run_id, tool_call_id)
	)`);
	addColumn(db, "key", "TEXT");
	addColumn(db, "recovery_notice_pending", "INTEGER NOT NULL DEFAULT 0");
	addColumn(db, "delete_after_run", "INTEGER NOT NULL DEFAULT 0");
	db.run("CREATE INDEX IF NOT EXISTS action_requests_pending ON action_requests(conversation_id, state, created_at)");
	const qGet = db.query("SELECT * FROM action_requests WHERE id = ?");
	const qKey = db.query("SELECT * FROM action_requests WHERE conversation_id = ? AND run_id = ? AND tool_call_id = ?");
	const qPending = db.query("SELECT * FROM action_requests WHERE state = 'pending' ORDER BY created_at, id");
	const qWorking = db.query<{ id: number }, []>("SELECT id FROM action_requests WHERE state IN ('approved', 'running') ORDER BY id");
	const qCount = db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM action_requests WHERE conversation_id = ? AND state = 'pending'");
	const qFile = db.query(`INSERT INTO action_requests
		(conversation_id, run_id, tool_call_id, epoch, proposer, tool, args_json, target_json, origins_json, key, state, created_at)
		VALUES (?, ?, ?, ?, 'model', ?, ?, ?, ?, ?, 'pending', ?)`);
	const get = (id: number): ActionRequest | null => {
		const row = qGet.get(id);
		return row === null ? null : mapRow(row);
	};
	const changes = (sql: string, ...args: (string | number | null)[]): boolean =>
		Number(db.query(sql).run(...args).changes) === 1;
	return {
		file(input: { conversationId: string; runId: string; toolCallId: string; epoch: number; tool: string; args: unknown; target: unknown | null; origins: string[] }): ActionRequest {
			const existing = qKey.get(input.conversationId, input.runId, input.toolCallId);
			if (existing !== null) return mapRow(existing);
			try {
				qFile.run(input.conversationId, input.runId, input.toolCallId, input.epoch, input.tool, canonical(input.args), input.target === null ? null : canonical(input.target), canonical(input.origins), randomUUID(), nowIso());
			} catch (err) {
				const raced = qKey.get(input.conversationId, input.runId, input.toolCallId);
				if (raced !== null) return mapRow(raced);
				throw err;
			}
			const row = qKey.get(input.conversationId, input.runId, input.toolCallId);
			if (row === null) throw new Error("action request insert was not visible");
			return mapRow(row);
		},
		get,
		getForCall: (conversationId: string, runId: string, toolCallId: string): ActionRequest | null => {
			const row = qKey.get(conversationId, runId, toolCallId);
			return row === null ? null : mapRow(row);
		},
		pending: () => qPending.all().map(mapRow),
		workingIds: () => qWorking.all().map(({ id }) => id),
		pendingCount: (conversationId: string) => qCount.get(conversationId)?.n ?? 0,
		claim(id: number, actor: string, key?: string): ActionRequest | null {
			const claimed = key === undefined
				? changes("UPDATE action_requests SET state = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND state = 'pending'", nowIso(), actor, id)
				: changes("UPDATE action_requests SET state = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND state = 'pending' AND key = ?", nowIso(), actor, id, key);
			if (!claimed) return null;
			return get(id);
		},
		start(id: number): boolean {
			return changes("UPDATE action_requests SET state = 'running', started_at = ? WHERE id = ? AND state = 'approved'", nowIso(), id);
		},
		finish(id: number, state: "done" | "failed" | "uncertain", outcome: unknown): boolean {
			const serialized = JSON.stringify(outcome) ?? "null";
			const bounded = serialized.length > 16 * 1024
				? JSON.stringify({ truncated: true, preview: serialized.slice(0, 16 * 1024 - 128) })
				: serialized;
			return db.transaction(() => {
				const updated = changes(
					"UPDATE action_requests SET state = ?, finished_at = ?, outcome_json = ? WHERE id = ? AND state = 'running'",
					state,
					nowIso(),
					bounded,
					id,
				);
				if (!updated) {
					const deletedDuringRun = changes(
						"UPDATE action_requests SET state = ?, finished_at = ?, outcome_json = ? WHERE id = ? AND state = 'uncertain' AND delete_after_run = 1",
						state,
						nowIso(),
						bounded,
						id,
					);
					if (!deletedDuringRun) return false;
				}
				db.run("DELETE FROM action_requests WHERE id = ? AND delete_after_run = 1", [id]);
				return true;
			})();
		},
		decline(id: number, actor: string, key?: string): ActionRequest | null {
			const declined = key === undefined
				? changes("UPDATE action_requests SET state = 'declined', decided_at = ?, decided_by = ?, finished_at = ? WHERE id = ? AND state = 'pending'", nowIso(), actor, nowIso(), id)
				: changes("UPDATE action_requests SET state = 'declined', decided_at = ?, decided_by = ?, finished_at = ? WHERE id = ? AND state = 'pending' AND key = ?", nowIso(), actor, nowIso(), id, key);
			if (!declined) return null;
			return get(id);
		},
		expire(id: number, reason: string): boolean {
			return changes("UPDATE action_requests SET state = 'expired', reason = ?, finished_at = ? WHERE id = ? AND state IN ('pending', 'approved')", reason, nowIso(), id);
		},
		recover(): void {
			const changedRows = z.array(z.object({ id: z.number(), conversation_id: z.string(), tool: z.string() }));
			const approved = changedRows.parse(db.query("SELECT id, conversation_id, tool FROM action_requests WHERE state = 'approved'").all());
			const running = changedRows.parse(db.query("SELECT id, conversation_id, tool FROM action_requests WHERE state = 'running'").all());
			db.transaction(() => {
				db.run("UPDATE action_requests SET state = 'pending', decided_at = NULL, decided_by = NULL WHERE state = 'approved'");
				db.query("UPDATE action_requests SET state = 'uncertain', finished_at = ?, recovery_notice_pending = 1 WHERE state = 'running'").run(nowIso());
				db.run("DELETE FROM action_requests WHERE state = 'uncertain' AND delete_after_run = 1");
			})();
			for (const row of approved) {
				log.info("action request state changed", { request: row.id, conversation: row.conversation_id, tool: row.tool, state: "pending", recovery: true });
			}
			for (const row of running) {
				log.warn("action request state changed", { request: row.id, conversation: row.conversation_id, tool: row.tool, state: "uncertain", recovery: true });
			}
		},
		recoveryNotices: () => db.query("SELECT * FROM action_requests WHERE recovery_notice_pending = 1 ORDER BY id").all().map(mapRow),
		ackRecoveryNotice(id: number): boolean {
			return changes("UPDATE action_requests SET recovery_notice_pending = 0 WHERE id = ? AND recovery_notice_pending = 1", id);
		},
		deleteConversation(conversationId: string): void {
			const running = z.array(z.object({ id: z.number(), tool: z.string() })).parse(
				db.query("SELECT id, tool FROM action_requests WHERE conversation_id = ? AND state = 'running'").all(conversationId),
			);
			db.transaction(() => {
				db.run(
					"UPDATE action_requests SET state = 'uncertain', delete_after_run = 1, finished_at = ? WHERE conversation_id = ? AND state = 'running'",
					[nowIso(), conversationId],
				);
				db.run("DELETE FROM action_requests WHERE conversation_id = ? AND delete_after_run = 0", [conversationId]);
			})();
			for (const row of running) {
				log.warn("action request state changed", {
					request: row.id,
					conversation: conversationId,
					tool: row.tool,
					state: "uncertain",
					reason: "chat deleted while action was running",
				});
			}
		},
	};
}
