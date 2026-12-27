import type { Database } from "bun:sqlite";
import { makeAppRollDestination } from "./conversation-app-rolling.ts";
import { z } from "zod";
import { handoverWorkSchema } from "./handover-message.ts";
import type { WakeStore } from "./wake-store.ts";
import { log } from "./log.ts";
import { mailboxFilterSchema, mailboxPositionSchema } from './mailbox.ts';
import type { MailboxFilter, MailboxPosition } from './mailbox.ts';
import { ensureRemindersSchema } from "./reminders-schema.ts";
import { reserveSiblingRowId } from "./sqlite.ts";

export const prSnapshotSchema = z.object({
	state: z.enum(["OPEN", "CLOSED", "MERGED"]),
	headSha: z.string(),
	checks: z.array(z.object({
		name: z.string(),
		status: z.string(),
		conclusion: z.string().nullable(),
	})),
});
export type PrSnapshot = z.infer<typeof prSnapshotSchema>;
export const threadCursorSchema = z.object({
	status: z.string(),
	latestRunId: z.string().nullable(),
	itemCount: z.number(),
});
export type ThreadCursor = z.infer<typeof threadCursorSchema>;

export type MailWatchTarget = { kind: "mailbox"; mailbox: string; mailboxId: string; filter: MailboxFilter };

export type WatchTarget =
	| { kind: "thread"; thread: string }
	| { kind: "pr"; repository: string; number: number }
	| { kind: "time"; at: string }
	| MailWatchTarget;
export type WatchState = "active" | "fired" | "cancelled";
interface WatchBase {
	id: number;
	conversationId: string;
	reason: string;
	state: WatchState;
	createdAt: string;
	firedAt: string | null;
	cancelledAt: string | null;
}
export type Watch =
	| (WatchBase & { target: { kind: "thread"; thread: string }; baseline: ThreadCursor })
	| (WatchBase & { target: { kind: "pr"; repository: string; number: number }; baseline: PrSnapshot })
	| (WatchBase & { target: { kind: "time"; at: string }; baseline: { at: string } })
	| (WatchBase & { target: MailWatchTarget; baseline: MailboxPosition | null });

const targetSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("thread"), thread: z.string() }),
	z.object({ kind: z.literal("pr"), repository: z.string(), number: z.number() }),
	z.object({ kind: z.literal("time"), at: z.string() }),
	z.object({ kind: z.literal("mailbox"), mailbox: z.email(), mailboxId: z.string(), filter: mailboxFilterSchema }),
]);
const rowSchema = z.object({
	id: z.number(),
	conversation_id: z.string(),
	target_json: z.string(),
	reason: z.string(),
	baseline_json: z.string(),
	handover_roots_json: z.string().nullable(),
	state: z.enum(["active", "fired", "cancelled"]),
	created_at: z.string(),
	fired_at: z.string().nullable(),
	cancelled_at: z.string().nullable(),
});
type Row = z.infer<typeof rowSchema>;

function parseWatch(row: unknown): Watch {
	const r = rowSchema.parse(row);
	const target = targetSchema.parse(JSON.parse(r.target_json));
	const base = {
		id: r.id,
		conversationId: r.conversation_id,
		reason: r.reason,
		state: r.state,
		createdAt: r.created_at,
		firedAt: r.fired_at,
		cancelledAt: r.cancelled_at,
	};
	const baseline: unknown = JSON.parse(r.baseline_json);
	switch (target.kind) {
		case "thread":
			return { ...base, target, baseline: threadCursorSchema.parse(baseline) };
		case "pr":
			return { ...base, target, baseline: prSnapshotSchema.parse(baseline) };
		case "time":
			return { ...base, target, baseline: z.object({ at: z.string() }).parse(baseline) };
		case "mailbox":
			return { ...base, target, baseline: mailboxPositionSchema.nullable().parse(baseline) };
	}
}

function readableWatches(rows: readonly Row[]): Watch[] {
	return rows.flatMap((row) => {
		try {
			return [parseWatch(row)];
		} catch (err) {
			log.error("unreadable watch skipped", err, { watch: row.id });
			return [];
		}
	});
}

const watchFields = `id, conversation_id, target_json, reason, baseline_json, state,
	created_at, fired_at, cancelled_at, handover_roots_json`;

export function ensureWatchesSchema(db: Database): void {
	db.transaction(() => {
		ensureRemindersSchema(db);
		const needsMigration = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'mailbox_watches'").get() === null;
		for (const table of ["watches", "mailbox_watches"] as const) {
			const legacy = table === "watches";
			db.run(`CREATE TABLE IF NOT EXISTS ${table} (
				id INTEGER PRIMARY KEY ${legacy ? "AUTOINCREMENT" : ""},
				conversation_id TEXT NOT NULL REFERENCES conversations(id) ${legacy ? "" : "ON DELETE CASCADE"},
				target_json TEXT NOT NULL,
				reason TEXT NOT NULL,
				baseline_json TEXT NOT NULL,
				state TEXT NOT NULL CHECK (state IN ('active','fired','cancelled')),
				created_at TEXT NOT NULL,
				fired_at TEXT,
				cancelled_at TEXT,
				handover_roots_json TEXT
			)`);
			db.run(`CREATE INDEX IF NOT EXISTS ${table}_state_id ON ${table}(state, id)`);
			db.run(`CREATE INDEX IF NOT EXISTS ${table}_conversation_state ON ${table}(conversation_id, state, id)`);
		}
		if (!db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().some(({ name }) => name === "handover_roots_json")) {
			db.run("ALTER TABLE watches ADD COLUMN handover_roots_json TEXT");
		}
		if (needsMigration) {
			const where = "CASE WHEN json_valid(target_json) THEN json_extract(target_json, '$.kind') END = 'mailbox'";
			const moved = db.run(`INSERT INTO mailbox_watches (${watchFields}) SELECT ${watchFields} FROM watches WHERE ${where}`).changes;
			if (moved > 0) {
				db.run(`DELETE FROM watches WHERE ${where}`);
				log.info("mailbox watches moved out of legacy watches", { count: moved });
			}
		}
	}).immediate();
}

export interface Watches {
	add(input: { conversationId: string; target: WatchTarget; reason: string; baseline: unknown; handoverRoots?: readonly string[] }): Watch;
	get(id: number): Watch | null;
	active(): Watch[];
	forConversation(id: string): Watch[];
	cancel(id: number, conversationId: string): boolean;
	fire(id: number, wakes: WakeStore, development: {
		conversationId: string; text: string; facts: unknown; origin: string;
	}): boolean;
}

export function makeWatches(db: Database, now: () => Date): Watches {
	const all = `(SELECT ${watchFields} FROM watches UNION ALL SELECT ${watchFields} FROM mailbox_watches)`;
	const select = db.query<Row, [number]>(`SELECT * FROM ${all} WHERE id = ?`);
	let destination: ReturnType<typeof makeAppRollDestination> | undefined;
	function sameChat(left: string, right: string): boolean {
		if (left === right) return true;
		destination ??= makeAppRollDestination(db);
		return destination(left) === destination(right);
	}
	const activeRows = db.query<Row, []>(`SELECT * FROM ${all} WHERE state = 'active' ORDER BY id`);
	function scopedRows(id: string) {
		return activeRows.all().filter(row => sameChat(row.conversation_id, id));
	}
	const reminderChats = db.query<{ conversation_id: string }, []>("SELECT conversation_id FROM repeating_reminders WHERE state = 'active'");
	function add(input: Parameters<Watches["add"]>[0]): Watch {
		const result = db.transaction(() => {
			const n = scopedRows(input.conversationId).length +
				reminderChats.all().filter(row => sameChat(row.conversation_id, input.conversationId)).length;
			if (n >= 32) throw new Error("a conversation can have at most 32 active watches and reminders");
			const createdAt = now().toISOString();
			const mailbox = input.target.kind === "mailbox";
			const table = mailbox ? "mailbox_watches" : "watches";
			const id = mailbox ? reserveSiblingRowId(db, "watches") : null;
			const inserted = db.query<Row, [number | null, string, string, string, string, string, string | null]>(
				`INSERT INTO ${table} (id,conversation_id,target_json,reason,baseline_json,state,created_at,handover_roots_json)
				 VALUES (?,?,?,?,?,'active',?,?) RETURNING *`,
			).get(id, input.conversationId, JSON.stringify(input.target), input.reason, JSON.stringify(input.baseline), createdAt,
				input.handoverRoots?.length ? JSON.stringify(input.handoverRoots) : null);
			if (inserted === null) throw new Error("watch insert returned no row");
			log.info("watch added", { watch: inserted.id, conversation: input.conversationId, target: input.target.kind });
			return parseWatch(inserted);
		}).immediate();
		return result;
	}
	const cancelIn = (table: "watches" | "mailbox_watches", id: number, conversationId: string, at: string) =>
		db.query(`UPDATE ${table} SET state='cancelled', cancelled_at=? WHERE id=? AND conversation_id=? AND state='active'`)
			.run(at, id, conversationId).changes > 0;
	return {
		add,
		get(id) { const row = select.get(id); return row === null ? null : parseWatch(row); },
		active() {
			return readableWatches(activeRows.all());
		},
		forConversation(id) {
			return db.transaction(() => readableWatches(scopedRows(id)))();
		},
		cancel(id, conversationId) {
			const at = now().toISOString();
			const changed = db.transaction(() => {
				const row = select.get(id);
				if (!row || row.state !== "active" || !sameChat(row.conversation_id, conversationId)) return false;
				return cancelIn("watches", id, row.conversation_id, at) || cancelIn("mailbox_watches", id, row.conversation_id, at);
			}).immediate();
			if (changed) log.info("watch cancelled", { watch: id, conversation: conversationId });
			return changed;
		},
		fire(id, wakes, development) {
			return db.transaction(() => {
				const row = select.get(id);
				if (row === null || row.state !== "active") return false;
				const watch = parseWatch(row);
				const table = watch.target.kind === "mailbox" ? "mailbox_watches" : "watches";
				const changed = db.query(`UPDATE ${table} SET state='fired', fired_at=? WHERE id=? AND state='active'`)
					.run(now().toISOString(), id).changes > 0;
				if (!changed) return false;
				wakes.record({
					sourceKey: `watch:${id}`,
					conversationId: development.conversationId,
					kind: "watch",
					text: development.text,
					facts: row.handover_roots_json === null ? development.facts : {
						observation: development.facts,
						handoverRoots: handoverWorkSchema.parse(JSON.parse(row.handover_roots_json)),
					},
					origin: development.origin,
				});
				log.info("watch fired", { watch: id, conversation: watch.conversationId });
				return true;
			})();
		},
	};
}
