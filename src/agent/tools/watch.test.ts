import { expect, test } from "bun:test";
import { appAddress } from "../../conversation-address.ts";
import { openStore } from "../../conversation.ts";
import { tmpDb } from "../../testkit.ts";
import { makeWatches } from "../../watches.ts";
import { makeReminders } from "../../reminders.ts";
import { localTime } from "../../local-time.ts";
import { watchTool } from "./watch.ts";
import type { PrSnapshot } from "../../watches.ts";
import type { T3ShowResult } from "../../t3.ts";

const now = () => new Date("2026-12-21T17:00:00.000Z");

test("a list counts the reminders set in other chats without showing them", async () => {
	const store = openStore(tmpDb("goblin-watch-tool-"));
	const here = store.resolve({ kind: "dm", chatId: 15 }, "/tmp");
	const other = store.resolve({ kind: "dm", chatId: 16 }, "/tmp");
	const watches = makeWatches(store.db, now);
	const tool = watchTool({
		watches,
		reminders: makeReminders(store.db, watches, now),
		conversationId: here.id,
		showThread: async () => null,
		readPr: async () => { throw new Error("offline"); },
		now,
	});
	const run = (input: unknown): Promise<unknown> =>
		(tool as unknown as { execute: (value: unknown) => Promise<unknown> }).execute(input);

	expect(await run({ action: "list" })).toEqual({ watches: [] });
	watches.add({ conversationId: other.id, reason: "private to the other chat", target: { kind: "time", at: "2026-12-22T15:00:00.000Z" }, baseline: { at: "2026-12-22T15:00:00.000Z" } });
	expect(await run({ action: "list" })).toEqual({ watches: [], set_in_other_chats: 1 });
	await run({ action: "add", at: "2026-12-22T09:00:00-06:00", reason: "Water the plants" });
	expect(await run({ action: "list" })).toMatchObject({ watches: [{ reason: "Water the plants" }], set_in_other_chats: 1 });
	store.close();
});

function cronRig() {
	const store = openStore(tmpDb("goblin-watch-cron-"));
	const app = store.resolve(appAddress("main"), "/tmp");
	const dm = store.resolve({ kind: "dm", chatId: 15 }, "/tmp");
	const watches = makeWatches(store.db, now);
	const reminders = makeReminders(store.db, watches, now);
	const toolFor = (conversationId: string) => {
		const tool = watchTool({
			watches,
			reminders,
			conversationId,
			showThread: async () => null,
			readPr: async () => { throw new Error("offline"); },
			now,
		});
		return (input: unknown): Promise<unknown> =>
			(tool as unknown as { execute: (value: unknown) => Promise<unknown> }).execute(input);
	};
	return { store, app, dm, watches, reminders, toolFor };
}

test("a cron add in an app chat sets a repeating reminder that list and cancel cover", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	const added = await run({ action: "add", cron: "0 8 * * 1-5", until: "2026-12-31T23:59:00Z", reason: "Take your pills" });
	const id = (added as { id: number }).id;
	expect(added).toEqual({ id, target: { kind: "cron", cron: "0 8 * * 1-5", until: localTime("2026-12-31T23:59:00Z") }, nextFire: expect.any(String) });
	const once = await run({ action: "add", at: "2026-12-22T09:00:00-06:00", reason: "Water the plants" });
	expect((once as { id: number }).id).not.toBe(id);
	const listed = (await run({ action: "list" })) as { watches: { id: number; reason: string }[] };
	expect(listed.watches.map((w) => w.reason)).toEqual(["Take your pills", "Water the plants"]);
	expect(await run({ action: "cancel", id })).toEqual({ cancelled: id });
	expect(await run({ action: "cancel", id })).toEqual({ error: "active watch not found in this conversation" });
	expect(r.reminders.active()).toEqual([]);
	r.store.close();
});

test("times in results are on the operator's clock, not UTC", async () => {
	const effective = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = "America/Monterrey";
	const r = cronRig();
	try {
		const run = r.toolFor(r.app.id);
		expect(await run({ action: "add", cron: "0 8,22 * * *", reason: "Take your pills" })).toMatchObject({
			nextFire: "Mon 2026-12-21 22:00 -06:00",
		});
		expect(await run({ action: "add", at: "2026-12-26T02:00:00Z", reason: "Pick up the dry cleaning" })).toMatchObject({
			target: { kind: "time", at: "Fri 2026-12-25 20:00 -06:00" },
		});
		const listed = JSON.stringify(await run({ action: "list" }));
		expect(listed).toContain("Mon 2026-12-21 22:00 -06:00");
		expect(listed).toContain("Fri 2026-12-25 20:00 -06:00");
		expect(listed).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
	} finally {
		process.env.TZ = effective;
		r.store.close();
	}
});

test("a Telegram chat is told to use a program for a repeating schedule", async () => {
	const r = cronRig();
	const refused = await r.toolFor(r.dm.id)({ action: "add", cron: "0 8 * * *", reason: "Take your pills" });
	expect(refused).toEqual({ error: "Repeating reminders work in the app only. In this chat, use a program for a repeating schedule." });
	expect(r.reminders.active()).toEqual([]);
	r.store.close();
});

test("a cron add refuses a bad cron, a too frequent one and an end time in the past with plain errors", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	expect(await run({ action: "add", cron: "nope", reason: "x" })).toMatchObject({ error: expect.stringContaining("not valid") });
	expect(await run({ action: "add", cron: "*/5 * * * *", reason: "x" })).toMatchObject({ error: expect.stringContaining("every 15 minutes") });
	expect(await run({ action: "add", cron: "0 8 * * *", until: "2026-12-01T00:00:00Z", reason: "x" })).toMatchObject({ error: expect.stringContaining("in the past") });
	expect(r.reminders.active()).toEqual([]);
	r.store.close();
});

test("a one-time reminder may be months away, but not a mistyped year", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	const at = "2027-07-01T15:00:00Z";
	expect(await run({ action: "add", at, reason: "Renew your passport" })).toMatchObject({ target: { kind: "time", at: localTime(at) } });
	expect(await run({ action: "add", at: "2072-07-01T15:00:00Z", reason: "x" })).toEqual({ error: "watch time must be within 5 years. Check the year" });
	r.store.close();
});

test("a paused repeating reminder comes back on its start date", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	const from = "2027-02-01T12:00:00Z";
	const added = await run({ action: "add", cron: "0 8 * * *", from, reason: "Take your pills" }) as { nextFire: string };
	const wait = r.reminders.active()[0]!.nextFire;
	expect(added.nextFire).toBe(localTime(wait));
	expect(Date.parse(wait)).toBeGreaterThanOrEqual(Date.parse(from));
	expect(Date.parse(wait) - Date.parse(from)).toBeLessThan(24 * 60 * 60_000);
	await expect(run({ action: "add", at: "2026-12-22T09:00:00Z", from, reason: "x" })).rejects.toThrow("from only goes with cron");
	r.store.close();
});

test("every other week is one reminder, and the list says so", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	expect(await run({ action: "add", cron: "0 9 * * 5", everyWeeks: 2, reason: "Submit your hours" })).toMatchObject({
		target: { kind: "cron", cron: "0 9 * * 5", everyWeeks: 2, until: null },
	});
	expect(await run({ action: "list" })).toMatchObject({ watches: [{ target: { everyWeeks: 2 } }] });
	await expect(run({ action: "add", cron: "0 9 * * *", everyWeeks: 2, everyDays: 3, reason: "x" })).rejects.toThrow("not both");
	await expect(run({ action: "add", at: "2026-12-22T09:00:00Z", everyDays: 3, reason: "x" })).rejects.toThrow("everyDays only goes with cron");
	r.store.close();
});

test("a cron add needs exactly one target and until only goes with cron", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	await expect(run({ action: "add", cron: "0 8 * * *", at: "2026-12-22T09:00:00Z", reason: "x" })).rejects.toThrow("exactly one target");
	await expect(run({ action: "add", at: "2026-12-22T09:00:00Z", until: "2026-12-31T00:00:00Z", reason: "x" })).rejects.toThrow("until only goes with cron");
	r.store.close();
});

test("a watch on a finished pull request is refused, unless checks are still running", async () => {
	const store = openStore(tmpDb("goblin-watch-pr-"));
	const app = store.resolve(appAddress("main"), "/tmp");
	const watches = makeWatches(store.db, now);
	let pr: PrSnapshot = { state: "MERGED", headSha: "abc", checks: [{ name: "check", status: "COMPLETED", conclusion: "SUCCESS" }] };
	const tool = watchTool({
		watches,
		reminders: makeReminders(store.db, watches, now),
		conversationId: app.id,
		showThread: async () => null,
		readPr: async () => pr,
		now,
	});
	const add = (): Promise<unknown> =>
		(tool as unknown as { execute: (value: unknown) => Promise<unknown> }).execute({ action: "add", pr: { repository: "o/r", number: 7 }, reason: "Tell me when it lands" });

	expect(await add()).toEqual({ error: "o/r#7 is already merged, so this watch would never fire" });
	pr = { ...pr, state: "CLOSED", checks: [] };
	expect(await add()).toEqual({ error: "o/r#7 is already closed, so this watch would never fire" });
	expect(watches.active()).toEqual([]);
	pr = { state: "MERGED", headSha: "abc", checks: [{ name: "deploy", status: "IN_PROGRESS", conclusion: null }] };
	expect(await add()).toMatchObject({ target: { kind: "pr" } });
	expect(watches.active()).toHaveLength(1);
	store.close();
});

test("an add that cannot work is refused in plain words and stores nothing", async () => {
	const r = cronRig();
	const run = r.toolFor(r.app.id);
	await expect(run({ action: "add", at: "2026-12-22T09:00:00Z" })).rejects.toThrow("add needs a reason");
	await expect(run({ action: "cancel" })).rejects.toThrow("cancel needs an id");
	expect(await run({ action: "add", at: now().toISOString(), reason: "x" })).toEqual({ error: "watch time must be in the future" });
	expect(await run({ action: "add", thread: "thread-9", reason: "x" })).toEqual({ error: "T3 thread thread-9 is gone" });
	expect(await run({ action: "add", pr: { repository: "o/r", number: 7 }, reason: "x" })).toEqual({ error: "offline" });
	expect(r.watches.active()).toEqual([]);
	r.store.close();
});

test("every third day is kept on the reminder", async () => {
	const r = cronRig();
	const added = await r.toolFor(r.app.id)({ action: "add", cron: "0 8 * * *", everyDays: 3, reason: "Water the plants" });
	expect(added).toMatchObject({ target: { everyDays: 3 } });
	r.store.close();
});

test("a watch keeps the handover it came from", async () => {
	const store = openStore(tmpDb("goblin-watch-roots-"));
	const app = store.resolve(appAddress("main"), "/tmp");
	const watches = makeWatches(store.db, now);
	const tool = watchTool({
		watches,
		reminders: makeReminders(store.db, watches, now),
		conversationId: app.id,
		showThread: async () => null,
		readPr: async () => { throw new Error("offline"); },
		now,
		handoverRoots: () => ["watch:1"],
	});
	await (tool as unknown as { execute: (value: unknown) => Promise<unknown> }).execute({ action: "add", at: "2026-12-22T09:00:00Z", reason: "report back" });
	expect(store.db.query("SELECT handover_roots_json AS roots FROM watches").get()).toEqual({ roots: '["watch:1"]' });
	store.close();
});

test.each([
	["thread", { thread: "thread-9" }],
	["pull request", { pr: { repository: "o/r", number: 7 } }],
] as const)("a %s watch is not stored when the turn is stopped during its read", async (_name, target) => {
	const store = openStore(tmpDb("goblin-watch-stop-"));
	try {
		const app = store.resolve(appAddress("main"), "/tmp");
		const watches = makeWatches(store.db, now);
		const gate = Promise.withResolvers<void>();
		const tool = watchTool({
			watches,
			reminders: makeReminders(store.db, watches, now),
			conversationId: app.id,
			showThread: async () => {
				await gate.promise;
				return { thread: { id: "thread-9", status: "running" }, messages: [] } as unknown as T3ShowResult;
			},
			readPr: async () => {
				await gate.promise;
				return { state: "OPEN", headSha: "abc", checks: [] };
			},
			now,
		});
		const add = (signal: AbortSignal): Promise<unknown> =>
			(tool as unknown as { execute: (value: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown> })
				.execute({ action: "add", ...target, reason: "Tell me" }, { abortSignal: signal });
		const stop = new AbortController();
		const stopped = add(stop.signal);
		stop.abort();
		gate.resolve();
		expect(await stopped).toEqual({ error: "the watch was cancelled because the turn was stopped" });
		expect(watches.active()).toEqual([]);
		expect(await add(new AbortController().signal)).toMatchObject({ id: expect.any(Number) });
		expect(watches.active()).toHaveLength(1);
	} finally {
		store.close();
	}
});
