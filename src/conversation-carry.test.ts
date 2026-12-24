import { describe, expect, test } from "bun:test";
import type { Config } from "./config-schema.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { openDelegations } from "./delegations.ts";
import { deliverProgramAlerts } from "./program-alert-delivery.ts";
import { openPrograms } from "./programs.ts";
import { makeReminders } from "./reminders.ts";
import { tmpDb } from "./testkit.ts";
import { openWakeStore } from "./wake-store.ts";
import { makeWatches } from "./watches.ts";

const config = {
	model: "zai/m",
	thinking: "medium",
	providers: { zai: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "zai" } },
} as unknown as Config;

const NOW = new Date("2026-12-23T10:00:00.000Z");

function rig() {
	const path = tmpDb("goblin-carry-");
	const store = openStore(path);
	const programs = openPrograms(path);
	const watches = makeWatches(store.db, () => NOW);
	const reminders = makeReminders(store.db, watches, () => NOW);
	const wakes = openWakeStore(store.db);
	const texts = (id: string): string =>
		store.db
			.query<{ data: string }, [string]>("SELECT data FROM events WHERE conversation_id = ? ORDER BY seq")
			.all(id)
			.map((row) => row.data)
			.join("\n");
	const setUp = (conversationId: string) => {
		const program = programs.create({ name: "Daily", charter: "check", cron: "0 9 * * *", address: { target: conversationId } }, NOW);
		const reminder = reminders.add({ conversationId, cron: "0 9 * * *", text: "water", until: null });
		const once = watches.add({
			conversationId,
			target: { kind: "time", at: "2026-12-30T09:00:00.000Z" },
			reason: "call",
			baseline: { at: "2026-12-30T09:00:00.000Z" },
		});
		return { program: program.id, reminder: reminder.id, once: once.id };
	};
	const owners = (ids: ReturnType<typeof setUp>) => ({
		program: programs.get(ids.program)?.target ?? null,
		reminder: reminders.get(ids.reminder)?.conversationId ?? null,
		once: watches.get(ids.once)?.conversationId ?? null,
	});
	return { path, store, programs, watches, reminders, wakes, texts, setUp, owners };
}

describe("deleting a day of the main chat", () => {
	test("an old day gives its programs, reminders and watches to today's chat", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const ids = r.setUp(old.id);
		r.store.deleteConversationTree(old.id);
		expect(r.store.get(old.id)).toBeNull();
		expect(r.owners(ids)).toEqual({ program: today.id, reminder: today.id, once: today.id });
		expect(r.watches.get(ids.once)?.state).toBe("active");
		r.store.close();
		r.programs.close();
	});

	test("an old day gives a delegation that still runs to today's chat", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const delegations = openDelegations(r.path);
		const start = (name: string) =>
			delegations.create({ name, harness: "codex", cwd: "/tmp", task: "t", address: { chatId: 1, threadId: null }, appConversation: old.id }, NOW);
		const running = start("running");
		const finished = start("finished");
		delegations.markRunning(running.id, 0, NOW);
		delegations.setStatus(finished.id, "done", NOW);
		r.store.deleteConversationTree(old.id);
		expect(delegations.get(running.id)?.appConversation).toBe(today.id);
		expect(delegations.get(finished.id)?.appConversation).toBe(old.id);
		delegations.close();
		r.store.close();
		r.programs.close();
	});

	test("deleting today's chat keeps them in the day that becomes current", () => {
		const r = rig();
		const earlier = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const ids = r.setUp(today.id);
		r.store.deleteConversationTree(today.id);
		expect(r.store.currentAppRoll()?.id).toBe(earlier.id);
		expect(r.owners(ids)).toEqual({ program: earlier.id, reminder: earlier.id, once: earlier.id });
		r.store.close();
		r.programs.close();
	});

	test("deleting the only day starts a new one that holds them", () => {
		const r = rig();
		const only = r.store.rollApp(config);
		r.store.setMeta(only.id, { model: "zai/other", thinking: "low" });
		const ids = r.setUp(only.id);
		r.store.deleteConversationTree(only.id);
		const next = r.store.currentAppRoll();
		expect(next).not.toBeNull();
		expect(next?.id).not.toBe(only.id);
		expect(next).toMatchObject({ model: "zai/other", thinking: "low" });
		expect(r.owners(ids)).toEqual({ program: next!.id, reminder: next!.id, once: next!.id });
		r.store.close();
		r.programs.close();
	});

	test("deleting the only day with nothing set starts nothing", () => {
		const r = rig();
		const only = r.store.rollApp(config);
		r.store.deleteConversationTree(only.id);
		expect(r.store.currentAppRoll()).toBeNull();
		r.store.close();
		r.programs.close();
	});

	test("an ordinary chat still takes its reminders with it", () => {
		const r = rig();
		r.store.rollApp(config);
		const side = r.store.resolve(appAddress("side"), "/tmp", config);
		const ids = r.setUp(side.id);
		r.store.deleteConversationTree(side.id);
		expect(r.owners(ids)).toEqual({ program: side.id, reminder: null, once: null });
		r.store.close();
		r.programs.close();
	});

	test("waiting program and bot requests move, get a card, and can still be approved", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const existing = r.programs.create({ name: "Old", charter: "look", cron: "0 9 * * *", address: { target: old.id } }, NOW);
		const update = r.programs.proposals.proposeUpdate(existing.id, { charter: "look harder" }, { target: old.id }, NOW);
		const create = r.programs.proposals.proposeCreate(
			{ name: "New", charter: "watch", cron: "0 8 * * *", maxLatenessMinutes: null, hook: false, mailFilter: null, runMode: "chat" },
			{ target: old.id },
			NOW,
		);
		r.store.db.run(
			"INSERT INTO bot_proposals (conversation_id, name, instructions, state, created_at) VALUES (?, 'Helper', 'help', 'pending', ?)",
			[old.id, NOW.toISOString()],
		);
		r.store.deleteConversationTree(old.id);
		expect(r.programs.proposals.get(create.id)?.target).toBe(today.id);
		expect(r.programs.proposals.get(update.id)?.target).toBe(today.id);
		expect(r.store.db.query<{ conversation_id: string }, []>("SELECT conversation_id FROM bot_proposals").get()?.conversation_id).toBe(today.id);
		expect(r.texts(today.id).match(/data-approval/g)).toHaveLength(3);
		expect(r.programs.proposals.approve(update.id, "app", { now: NOW })).toMatchObject({ kind: "activated" });
		expect(r.programs.proposals.approve(create.id, "app", { now: NOW })).toMatchObject({ kind: "activated" });
		r.store.close();
		r.programs.close();
	});

	test("a reminder that fired and has not reached the chat yet moves too", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const watch = r.wakes.record({ sourceKey: "watch:1", conversationId: old.id, kind: "watch", text: "call them", facts: {}, origin: "watch" });
		r.wakes.record({ sourceKey: "child:1", conversationId: old.id, kind: "done", text: "child finished", facts: {}, origin: "test" });
		r.store.deleteConversationTree(old.id);
		expect(r.wakes.pending()).toMatchObject([{ wakeId: watch.wakeId, conversationId: today.id, text: "call them" }]);
		r.store.close();
		r.programs.close();
	});

	test("a waiting alert about a program still names it in today's chat", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const program = r.programs.create({ name: "Daily", charter: "check", cron: "0 9 * * *", address: { target: old.id } }, NOW);
		const run = r.programs.runs.start(program.id, NOW, NOW);
		r.programs.runs.finish(run, "turn_failed", NOW, null, old.id);
		r.store.deleteConversationTree(old.id);
		deliverProgramAlerts({
			store: r.store,
			sources: { markConversation: () => {} },
			config: () => config,
			emitHistory: () => {},
			push: { notifyNotice: async () => {} },
		});
		expect(r.texts(today.id)).toContain('Program \\"Daily\\"');
		r.store.close();
		r.programs.close();
	});

	test("a mail watch follows the other work to today's chat", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const today = r.store.rollApp(config);
		const watch = r.watches.add({
			conversationId: old.id,
			target: { kind: "mailbox", mailbox: "goblin@example.test", mailboxId: "fixture", filter: {} },
			reason: "reply",
			baseline: null,
		});
		r.store.deleteConversationTree(old.id);
		expect(r.watches.get(watch.id)?.conversationId).toBe(today.id);
		r.store.close();
		r.programs.close();
	});

	test("an alert raised by a chat that is kept out of memory stays with that chat's run", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		r.store.rollApp(config);
		r.store.setMeta(old.id, { memoryExcluded: true });
		const program = r.programs.create({ name: "Daily", charter: "check", cron: "0 9 * * *", address: { target: old.id } }, NOW);
		const run = r.programs.runs.start(program.id, NOW, NOW);
		r.programs.runs.finish(run, "turn_failed", NOW, null, old.id);
		r.store.deleteConversationTree(old.id);
		expect(r.store.db.query("SELECT chat_id FROM program_runs").get()).toEqual({ chat_id: old.id });
		r.store.close();
		r.programs.close();
	});

	test("a new day made for leftover work never reuses a day number", () => {
		const r = rig();
		r.store.rollApp(config);
		const second = r.store.rollApp(config);
		const third = r.store.rollApp(config);
		r.store.deleteConversationTree(third.id);
		r.store.deleteConversationTree(second.id);
		const only = r.store.currentAppRoll();
		r.setUp(only?.id ?? "");
		r.store.deleteConversationTree(only?.id ?? "");
		expect(r.store.db.query("SELECT n FROM app_rolls").all()).toEqual([{ n: 4 }]);
		r.store.close();
		r.programs.close();
	});
});
