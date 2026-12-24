import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { tmpDb } from "./testkit.ts";
import { openWakeStore } from "./wake-store.ts";
import { makeReminders } from "./reminders.ts";
import { ensureWatchesSchema, makeWatches } from "./watches.ts";
import type { Config } from "./config-schema.ts";

const appConfig = {
	model: "unused/m",
	thinking: "medium",
	providers: {},
	tts: false,
	favorites: [],
	modelFallbacks: [],
	operators: [],
	allowedUsers: [],
	telegram: { enabled: false, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
} as unknown as Config;

describe("watches store", () => {
	test("rolled-back watch readers still load thread, PR and time watches and cannot see mailbox watches", () => {
		const path = tmpDb("goblin-watches-rollback-");
		const store = openStore(path);
		const conv = store.resolve({ kind: "dm", chatId: 15 }, "/tmp");
		const at = "2026-11-22T00:00:00.000Z";
		const now = () => new Date(at);
		const watches = makeWatches(store.db, now);
		const options = { conversationId: conv.id, reason: "rollback test" };
		const other = [
			watches.add({ ...options, target: { kind: "thread", thread: "fixture" }, baseline: { status: "idle", latestRunId: null, itemCount: 2 } }),
			watches.add({ ...options, target: { kind: "pr", repository: "test/fixture", number: 1 }, baseline: { state: "OPEN", headSha: "fixture", checks: [] } }),
			watches.add({ ...options, target: { kind: "time", at }, baseline: { at } }),
		];
		const mailbox = watches.add({
			...options, target: { kind: "mailbox", mailbox: "goblin@example.test", mailboxId: "fixture", filter: {} },
			baseline: { validity: "101", uidNext: 2 },
		});
		store.close();

		const legacyTarget = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("thread"), thread: z.string() }),
			z.object({ kind: z.literal("pr"), repository: z.string(), number: z.number() }),
			z.object({ kind: z.literal("time"), at: z.string() }),
		]);
		const parse = ({ target_json }: { target_json: string }) => legacyTarget.parse(JSON.parse(target_json));
		const older = new Database(path);
		let afterRollback: number;
		try {
			const active = older.query<{ target_json: string }, []>("SELECT * FROM watches WHERE state = 'active' ORDER BY id");
			const forConversation = older.query<{ target_json: string }, [string]>("SELECT * FROM watches WHERE conversation_id = ? AND state = 'active' ORDER BY id");
			const expected = other.map(({ target }) => legacyTarget.parse(target));
			expect(active.all().map(parse)).toEqual(expected);
			expect(forConversation.all(conv.id).map(parse)).toEqual(expected);
			expect(older.query("SELECT * FROM watches WHERE id = ?").get(mailbox.id)).toBeNull();
			afterRollback = Number(older.query(`INSERT INTO watches
				(conversation_id,target_json,reason,baseline_json,state,created_at) VALUES (?,?,?,?,'active',?)`)
				.run(conv.id, JSON.stringify({ kind: "time", at }), "added after rollback", JSON.stringify({ at }), at).lastInsertRowid);
			expect(afterRollback).toBeGreaterThan(mailbox.id);
		} finally {
			older.close();
		}
		const upgraded = openStore(path);
		try {
			const current = makeWatches(upgraded.db, now);
			expect(current.forConversation(conv.id).map(({ id }) => id)).toEqual([...other.map(({ id }) => id), mailbox.id, afterRollback]);
			upgraded.deleteConversation(conv.id);
			expect(current.get(mailbox.id)).toBeNull();
		} finally {
			upgraded.close();
		}
	});

	test("moving a mailbox watch from the preview table preserves its ID and baseline", () => {
		using db = new Database(":memory:");
		db.run("CREATE TABLE conversations (id TEXT PRIMARY KEY)");
		db.run("INSERT INTO conversations VALUES ('app/fixture')");
		db.run("PRAGMA foreign_keys = ON");
		db.run(`CREATE TABLE watches (
			id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES conversations(id),
			target_json TEXT NOT NULL, reason TEXT NOT NULL, baseline_json TEXT NOT NULL,
			state TEXT NOT NULL, created_at TEXT NOT NULL, fired_at TEXT, cancelled_at TEXT, handover_roots_json TEXT
		)`);
		const at = "2026-11-22T00:00:00.000Z";
		const baseline = { validity: "202", uidNext: 10 };
		const target = { kind: "mailbox", mailbox: "goblin@example.test", mailboxId: "preview-inbox", filter: { subject: "report" } };
		db.run(`INSERT INTO watches (id,conversation_id,target_json,reason,baseline_json,state,created_at)
			VALUES (12,'app/fixture',?,'preview watch',?,'active',?)`, [JSON.stringify(target), JSON.stringify(baseline), at]);
		ensureWatchesSchema(db);
		const watches = makeWatches(db, () => new Date(at));
		expect(db.query("SELECT * FROM watches WHERE id = 12").get()).toBeNull();
		expect(watches.get(12)).toMatchObject({ target, baseline, state: "active" });
		expect(watches.add({ conversationId: "app/fixture", target: { kind: "time", at }, baseline: { at }, reason: "new" }).id).toBe(13);
	});

	test("adds, lists and cancels only within the conversation; caps active rows", () => {
		const store = openStore(":memory:");
		try {
			const first = store.resolve({ kind: "dm", chatId: 11 }, "/tmp");
			const second = store.resolve({ kind: "dm", chatId: 12 }, "/tmp");
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const row = watches.add({
				conversationId: first.id,
				target: { kind: "time", at: "2026-11-21T01:00:00.000Z" },
				reason: "test",
				baseline: { at: "2026-11-21T01:00:00.000Z" },
			});
			expect(watches.forConversation(first.id).map((w) => w.id)).toEqual([row.id]);
			expect(watches.cancel(row.id, second.id)).toBe(false);
			expect(watches.cancel(row.id, first.id)).toBe(true);
			for (let i = 0; i < 32; i++) {
				watches.add({
					conversationId: second.id,
					target: { kind: "time", at: "2026-11-22T00:00:00.000Z" },
					reason: "cap",
					baseline: { at: "2026-11-22T00:00:00.000Z" },
				});
			}
			expect(() => watches.add({
				conversationId: second.id,
				target: { kind: "time", at: "2026-11-22T00:00:00.000Z" },
				reason: "cap",
				baseline: { at: "2026-11-22T00:00:00.000Z" },
			})).toThrow("at most 32");
		} finally {
			store.close();
		}
	});

	test("fire is idempotent and records one development", () => {
		const store = openStore(":memory:");
		try {
			const conv = store.resolve({ kind: "dm", chatId: 13 }, "/tmp");
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const wakes = openWakeStore(store.db);
			const row = watches.add({
				conversationId: conv.id,
				target: { kind: "time", at: "2026-11-21T01:00:00.000Z" },
				reason: "test",
				baseline: { at: "2026-11-21T01:00:00.000Z" },
			});
			const development = {
				conversationId: conv.id,
				text: "[watch fired] test",
				facts: {},
				origin: "watch",
			};
			expect(watches.fire(row.id, wakes, development)).toBe(true);
			expect(watches.fire(row.id, wakes, development)).toBe(false);
			expect(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM work_events").get()?.n).toBe(1);
		} finally {
			store.close();
		}
	});

	test("rolling chats share active watches and their limit without sharing with side chats", () => {
		const store = openStore(":memory:");
		try {
			const first = store.rollApp(appConfig);
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const at = "2026-11-21T17:00:00.000Z";
			const add = (conversationId: string) => watches.add({
				conversationId, target: { kind: "time", at }, reason: "call Ana", baseline: { at },
			});
			const original = add(first.id);
			const mail = watches.add({
				conversationId: first.id, reason: "mail",
				target: { kind: "mailbox", mailbox: "goblin@example.test", mailboxId: "fixture", filter: {} },
				baseline: { validity: "101", uidNext: 2 },
			});
			const next = store.rollApp(appConfig);
			const side = store.resolve(appAddress("side"), "/tmp", appConfig);
			expect(watches.forConversation(next.id)).toEqual([original, mail]);
			expect(watches.forConversation(side.id)).toEqual([]);
			expect(watches.cancel(original.id, side.id)).toBe(false);
			for (let i = 0; i < 30; i++) add(next.id);
			expect(() => add(next.id)).toThrow("32 active watches");
			add(side.id);
			expect(watches.cancel(original.id, next.id)).toBe(true);
			expect(watches.cancel(mail.id, next.id)).toBe(true);
			expect(watches.fire(original.id, openWakeStore(store.db), {
				conversationId: first.id, text: "old time", facts: {}, origin: "watch",
			})).toBe(false);
			expect(watches.forConversation(next.id)).toHaveLength(30);
			add(next.id);
		} finally {
			store.close();
		}
	});

	test("a watch added in an old roll commits its wake into the newest roll", () => {
		const store = openStore(":memory:");
		try {
			const first = store.rollApp(appConfig);
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const wakes = openWakeStore(store.db);
			const row = watches.add({
				conversationId: first.id,
				target: { kind: "time", at: "2026-11-21T01:00:00.000Z" },
				reason: "test",
				baseline: { at: "2026-11-21T01:00:00.000Z" },
			});
			const newest = store.rollApp(appConfig);
			expect(watches.fire(row.id, wakes, {
				conversationId: first.id,
				text: "[watch fired] test",
				facts: {},
				origin: "watch",
			})).toBe(true);
			const pending = wakes.pending()[0]!;
			const claimed = wakes.commit(pending.wakeId, (trigger) => {
				store.append(trigger.conversationId, [{
					id: trigger.id,
					role: "user",
					parts: [{ type: "text", text: trigger.text }],
				}]);
			});
			expect(claimed.conversationId).toBe(newest.id);
			expect(store.history(first.id)).toEqual([]);
			expect(store.history(newest.id).some((message) => message.id === claimed.messageId)).toBe(true);
		} finally {
			store.close();
		}
	});

	test("conversation deletion removes its watches", () => {
		const store = openStore(":memory:");
		try {
			const conv = store.resolve({ kind: "dm", chatId: 14 }, "/tmp");
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const watch = watches.add({
				conversationId: conv.id,
				target: { kind: "time", at: "2026-11-22T00:00:00.000Z" },
				reason: "delete test",
				baseline: { at: "2026-11-22T00:00:00.000Z" },
			});
			store.deleteConversation(conv.id);
			expect(watches.get(watch.id)).toBeNull();
		} finally {
			store.close();
		}
	});

	test("an old database gains the handover column and keeps the roots up to the wake", () => {
		const store = openStore(":memory:");
		try {
			const conv = store.resolve({ kind: "dm", chatId: 17 }, "/tmp");
			store.db.run("ALTER TABLE watches DROP COLUMN handover_roots_json");
			ensureWatchesSchema(store.db);
			const watches = makeWatches(store.db, () => new Date("2026-11-21T00:00:00.000Z"));
			const at = "2026-11-21T01:00:00.000Z";
			const row = watches.add({
				conversationId: conv.id, target: { kind: "time", at }, reason: "report back", baseline: { at },
				handoverRoots: ["watch:1"],
			});
			watches.fire(row.id, openWakeStore(store.db), { conversationId: conv.id, text: "[watch fired]", facts: { after: at }, origin: "watch" });
			const facts = store.db.query<{ facts_json: string }, []>("SELECT facts_json FROM work_events").get()?.facts_json;
			expect(JSON.parse(facts ?? "null")).toEqual({ observation: { after: at }, handoverRoots: ["watch:1"] });
		} finally {
			store.close();
		}
	});

	test("repeating reminders use the same limit, and a fired watch cannot be cancelled", () => {
		const store = openStore(":memory:");
		try {
			const first = store.rollApp(appConfig);
			const now = () => new Date("2026-11-21T00:00:00.000Z");
			const watches = makeWatches(store.db, now);
			const reminders = makeReminders(store.db, watches, now);
			const at = "2026-11-21T17:00:00.000Z";
			const add = () => watches.add({ conversationId: first.id, target: { kind: "time", at }, reason: "call Ana", baseline: { at } });
			reminders.add({ conversationId: first.id, cron: "0 8 * * *", text: "pills", from: null, until: null, everyDays: null, everyWeeks: null });
			const rows = Array.from({ length: 31 }, add);
			expect(add).toThrow("32 active watches");
			const fired = rows[0]!;
			watches.fire(fired.id, openWakeStore(store.db), { conversationId: first.id, text: "[watch fired]", facts: {}, origin: "watch" });
			expect(watches.cancel(fired.id, first.id)).toBe(false);
			expect(watches.get(fired.id)?.state).toBe("fired");
		} finally {
			store.close();
		}
	});
});
