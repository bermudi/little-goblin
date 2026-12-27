import { describe, expect, test } from "bun:test";
import { appAddress } from "../conversation-address.ts";
import { openAppPush } from "../app-push.ts";
import { openStore } from "../conversation.ts";
import { memoryConfigSchema } from "../config-schema.ts";
import type { HindsightClient } from "../memory/hindsight.ts";
import type { Message } from "../message.ts";
import { openPrograms } from "../programs.ts";
import { flushProgramAlerts } from "../program-alerts.ts";
import { Runtime } from "../runtime.ts";
import { deferred, RecordingSink, tmpDb, useHome } from "../testkit.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { openTurnJournal } from "../turn-journal.ts";
import {
	appendInterruptedProgress,
	appendUnstartedInterruption,
	ringCutChats,
	unlandedProgressEvent,
} from "./unlanded-progress.ts";

type Store = ReturnType<typeof openStore>;

function boot(dbPath: string) {
	const store = openStore(dbPath);
	const journal = openTurnJournal(store.db, {
		onInterrupted: (run, calls) => appendInterruptedProgress(store, run, calls),
		onUnstarted: (conversationId, inputSeqs) => appendUnstartedInterruption(store, conversationId, inputSeqs),
	});
	return { store, journal };
}

function firstProcess(dbPath: string) {
	const store = openStore(dbPath);
	return { store, journal: openTurnJournal(store.db) };
}

function chat(store: Store, name = "cut") {
	return store.resolve(appAddress(name), "/w");
}

function running(
	{ store, journal }: ReturnType<typeof firstProcess>,
	convId: string,
	runId: string,
	input: { text?: string; origin?: string; partial?: unknown } = {},
) {
	const [seq] = store.append(convId, [
		{
			id: `u-${runId}`,
			role: "user",
			parts: [{ type: "text", text: input.text ?? "do it" }],
			...(input.origin === undefined ? {} : { metadata: { goblinOrigin: input.origin } }),
		},
	]);
	journal.beginRun({
		runId,
		conversationId: convId,
		epoch: 0,
		anchorSeq: seq ?? null,
		steerMark: seq ?? null,
		convSnapshot: {},
		toolNames: [],
		startedAt: "2026-12-25T10:00:00.000Z",
		ownedInputSeqs: seq === undefined ? [] : [seq],
	});
	if (input.partial !== undefined) journal.checkpoint(runId, { partial: input.partial });
}

function records(store: Store, convId: string) {
	return store.history(convId).filter((m) => m.role === "system");
}

function fakePush() {
	const rings: { conversationId: string; key: string; body: string }[] = [];
	return {
		rings,
		push: {
			notifyNotice: async (conversationId: string, notice: { key: string; body: string }) => {
				rings.push({ conversationId, ...notice });
			},
		},
	};
}

describe("a reply cut by a restart", () => {
	test("keeps the words written so far on the record, for display", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1", {
			partial: [
				{ role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "First step." }] },
				{ role: "tool", content: [] },
				{ role: "assistant", content: [{ type: "text", text: "Second step, half wr" }] },
			],
		});
		first.store.close();

		const { store } = boot(dbPath);
		const [record] = records(store, conv.id);
		expect(record?.metadata).toMatchObject({
			unlanded: {
				kind: "interrupted",
				reply: [
					{ type: "text", text: "First step." },
					{ type: "text", text: "Second step, half wr" },
				],
			},
		});
		store.close();
	});

	test("leaves a record with no model text when nothing was written", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1");
		first.store.close();

		const { store, journal } = boot(dbPath);
		const found = records(store, conv.id);
		expect(found).toHaveLength(1);
		expect(found[0]?.parts).toEqual([]);
		expect(found[0]?.metadata).toEqual({ unlanded: { kind: "interrupted", runId: "run-1" } });
		expect(journal.pendingRings().map((r) => r.conversationId)).toEqual([conv.id]);
		store.close();
	});

	test("a stop whose record landed before the crash is not recorded or rung again", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1", { partial: [{ role: "assistant", content: "half" }] });
		first.store.append(conv.id, [
			unlandedProgressEvent("The previous turn was stopped (run run-1): /stop", {
				kind: "aborted",
				runId: "run-1",
				reply: null,
			}),
		]);
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(records(store, conv.id)).toHaveLength(1);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("a stop that had no time to leave its record reads as stopped, and does not ring", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1", { partial: [{ role: "assistant", content: "half" }] });
		first.journal.noteStopped(conv.id);
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(records(store, conv.id).map((m) => m.metadata)).toEqual([
			{ unlanded: { kind: "aborted", runId: "run-1", reply: [{ type: "text", text: "half" }] } },
		]);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("editing the message removes the record of its cut turn", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1");
		first.store.close();

		const { store } = boot(dbPath);
		const again: Message = { id: "u-again", role: "user", parts: [{ type: "text", text: "do it again" }] };
		expect(store.editUserMessage(conv.id, "u-run-1", again)).not.toBeNull();
		expect(store.history(conv.id).map((m) => m.id)).toEqual(["u-again"]);
		store.close();
	});

	test("rings once per cut chat, and a second boot does not ring again", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		const other = chat(first.store, "other");
		running(first, conv.id, "run-1");
		running(first, conv.id, "run-2");
		running(first, other.id, "run-3");
		first.store.close();

		const second = boot(dbPath);
		second.store.close();

		const third = boot(dbPath);
		const sent = fakePush();
		await ringCutChats(third.journal, sent.push);
		expect(sent.rings).toEqual([
			{ conversationId: conv.id, key: "interrupted:run-2", body: "Your reply was interrupted" },
			{ conversationId: other.id, key: "interrupted:run-3", body: "Your reply was interrupted" },
		]);
		expect(records(third.store, conv.id)).toHaveLength(2);
		third.store.close();

		const fourth = boot(dbPath);
		const again = fakePush();
		await ringCutChats(fourth.journal, again.push);
		expect(again.rings).toEqual([]);
		fourth.store.close();
	});

	test("a ring that could not be sent stays owed", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		running(first, conv.id, "run-1");
		first.store.close();

		const { store, journal } = boot(dbPath);
		await ringCutChats(journal, {
			notifyNotice: async () => {
				throw new Error("push store unavailable");
			},
		});
		expect(journal.pendingRings()).toHaveLength(1);
		store.close();
	});

	test("child, guest and scheduled runs in their own chat keep their own notice", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const child = chat(first.store, "child");
		const guest = chat(first.store, "guest");
		const scheduled = chat(first.store, "scheduled");
		const mailed = chat(first.store, "mailed");
		first.store.db.run("UPDATE conversations SET agent_type = 'research' WHERE id = ?", [child.id]);
		first.store.db.run("UPDATE conversations SET persona = 'guest' WHERE id = ?", [guest.id]);
		first.store.db.run("UPDATE conversations SET program_run_id = 7 WHERE id = ?", [scheduled.id]);
		running(first, child.id, "run-child");
		running(first, guest.id, "run-guest");
		running(first, scheduled.id, "run-scheduled", {
			origin: "program",
			text: "[program: digest · trigger: schedule · occurrence: 2026-12-25 10:00]\ndo the digest",
		});
		running(first, mailed.id, "run-mailed", {
			origin: "program",
			text: "[program: mail triage · trigger: mail]\nsort it",
		});
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(journal.pendingRings().map((r) => r.conversationId)).toEqual([mailed.id]);
		store.close();
	});
});

const SCHEDULE_FIRE = "[program: digest · trigger: schedule · occurrence: 2026-12-25 10:00]\ndo the digest";

function fires(store: Store, convId: string, text = SCHEDULE_FIRE) {
	store.append(convId, [
		{ id: "u-fire", role: "user", parts: [{ type: "text", text }], metadata: { goblinOrigin: "program" } },
	]);
}

function realPush(store: Store) {
	const sent: string[] = [];
	const push = openAppPush(store.db, {
		auth: { has: () => true, resolve: async () => JSON.stringify({ publicKey: "public", privateKey: "private" }) },
		store,
		subject: () => "mailto:goblin@example.test",
		send: async (_subscription, payload) => {
			sent.push(payload);
			return { statusCode: 201, body: "", headers: {} };
		},
	});
	return { push, sent };
}

const DEVICE = { endpoint: "https://push.example.test/device", keys: { p256dh: "p256dh", auth: "auth" } };

describe("a scheduled run in a chat, cut by a restart", () => {
	test.each(["running", "not started"] as const)("rings once in total when it was %s", async (state) => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		const programs = openPrograms(dbPath);
		const at = new Date();
		const program = programs.create(
			{ name: "digest", charter: "do the digest", cron: "0 9 * * *", address: { target: conv.id }, runMode: "chat" },
			at,
		);
		programs.runs.finish(programs.runs.start(program.id, at, at), "submitted", at);
		if (state === "running") running(first, conv.id, "run-1", { origin: "program", text: SCHEDULE_FIRE });
		else fires(first.store, conv.id);
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(programs.runs.interruptPending(new Date())).toBe(1);
		const notices: string[] = [];
		const alertBells: string[] = [];
		flushProgramAlerts(store.db, (text) => notices.push(text), undefined, (bell) => alertBells.push(bell.body));
		const sent = fakePush();
		await ringCutChats(journal, sent.push);
		expect(notices).toHaveLength(1);
		expect(alertBells).toEqual([]);
		expect(sent.rings.map((ring) => ring.conversationId)).toEqual([conv.id]);
		expect(records(store, conv.id)).toHaveLength(1);
		store.close();
	});

	test("in a chat of its own stays with its alert when it had not started", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		first.store.db.run("UPDATE conversations SET program_run_id = 7 WHERE id = ?", [conv.id]);
		fires(first.store, conv.id);
		first.store.close();
		const { store, journal } = boot(dbPath);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});
});

describe("a message cut before its turn began", () => {
	async function heldInRecall(dbPath: string) {
		useHome("goblin-cut-home-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		const recalling = deferred<void>();
		const answered = deferred<never[]>();
		const client = {
			target: "a".repeat(64),
			recall: (_query: string, options: { signal?: AbortSignal }) => {
				options.signal?.addEventListener("abort", () => answered.reject(new Error("recall aborted")));
				recalling.resolve();
				return answered.promise;
			},
		};
		const script = sdkScript();
		const runtime = new Runtime({
			store: first.store,
			engines: script.engines,
			buildStep: () => script.step(),
			turnJournal: first.journal,
			memory: {
				client: client as unknown as HindsightClient,
				config: memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:1", bankId: "g" }),
				contexts: first.store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		runtime.submit(conv, { id: "u-1", role: "user", parts: [{ type: "text", text: "what did we decide about the garden fence last week" }] }, new RecordingSink());
		await recalling.promise;
		return { first, conv, runtime, release: () => answered.resolve([]) };
	}

	test.each(["shutdown", "crash"] as const)("reads as interrupted and rings once after a %s", async (how) => {
		const dbPath = tmpDb("goblin-cut-");
		const held = await heldInRecall(dbPath);
		if (how === "shutdown") await held.runtime.shutdown();

		const second = boot(dbPath);
		expect(second.store.history(held.conv.id).map((m) => m.role)).toEqual(["user", "system"]);
		expect(records(second.store, held.conv.id)[0]).toMatchObject({
			parts: [],
			metadata: { unlanded: { kind: "interrupted" } },
		});
		const sent = fakePush();
		await ringCutChats(second.journal, sent.push);
		expect(sent.rings).toMatchObject([{ conversationId: held.conv.id, body: "Your reply was interrupted" }]);
		second.store.close();

		const third = boot(dbPath);
		expect(records(third.store, held.conv.id)).toHaveLength(1);
		expect(third.journal.pendingRings()).toEqual([]);
		third.store.close();
		held.release();
		if (how === "crash") await held.runtime.shutdown();
		held.first.store.close();
	});

	test("stays quiet when the operator had stopped it", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const held = await heldInRecall(dbPath);
		await held.runtime.stop(held.conv.id).settled;
		await held.runtime.shutdown();
		held.first.store.close();

		const { store, journal } = boot(dbPath);
		expect(records(store, held.conv.id)).toEqual([]);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("counts again when it is sent again after a stop", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		const message: Message = { id: "u-1", role: "user", parts: [{ type: "text", text: "do it" }] };
		first.store.append(conv.id, [message]);
		first.journal.noteStopped(conv.id);
		first.store.editUserMessage(conv.id, "u-1", message);
		first.store.close();
		const { store, journal } = boot(dbPath);
		expect(records(store, conv.id)).toHaveLength(1);
		expect(journal.pendingRings()).toHaveLength(1);
		store.close();
	});

	test("gets no second record when its failure was already written", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const conv = chat(first.store);
		const [seq] = first.store.append(conv.id, [{ id: "u-1", role: "user", parts: [{ type: "text", text: "do it" }] }]);
		first.store.append(
			conv.id,
			[unlandedProgressEvent("failed", { kind: "failed", failure: "no model", runId: "", reply: null })],
			{ anchorSeq: seq ?? null },
		);
		first.store.close();
		const { store, journal } = boot(dbPath);
		expect(records(store, conv.id)).toHaveLength(1);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("leaves subagent chats and wakes to their own recovery", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const child = chat(first.store, "child");
		const woken = chat(first.store, "woken");
		first.store.db.run("UPDATE conversations SET agent_type = 'research' WHERE id = ?", [child.id]);
		first.store.append(child.id, [{ id: "u-child", role: "user", parts: [{ type: "text", text: "research it" }] }]);
		first.store.append(woken.id, [
			{ id: "u-wake", role: "user", parts: [{ type: "text", text: "wake up" }], metadata: { goblinOrigin: "watch" } },
		]);
		first.store.close();
		const { store, journal } = boot(dbPath);
		expect(records(store, child.id)).toEqual([]);
		expect(records(store, woken.id)).toEqual([]);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});
});

describe("a reply that landed just before a crash", () => {
	function landed(dbPath: string, name = "cut", input: { text?: string; origin?: string } = {}) {
		const first = firstProcess(dbPath);
		const conv = chat(first.store, name);
		running(first, conv.id, "run-1", input);
		const [seq] = first.store.append(conv.id, [
			{ id: "a-1", role: "assistant", parts: [{ type: "text", text: "Done." }] },
		]);
		first.journal.noteReplyLanded("run-1", seq ?? null);
		return { first, conv, seq: seq ?? 0 };
	}

	test("rings each device once after the restart", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const { first, conv } = landed(dbPath);
		await realPush(first.store).push.register(DEVICE, null);
		first.store.close();

		const second = boot(dbPath);
		expect(records(second.store, conv.id)).toEqual([]);
		const after = realPush(second.store);
		await ringCutChats(second.journal, after.push);
		expect(after.sent.map((payload): unknown => JSON.parse(payload))).toMatchObject([{ body: "Your reply is ready" }]);
		second.store.close();

		const third = boot(dbPath);
		const again = realPush(third.store);
		await ringCutChats(third.journal, again.push);
		expect(again.sent).toEqual([]);
		third.store.close();
	});

	test("does not ring a device that the first process already rang", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const { first, conv } = landed(dbPath);
		const before = realPush(first.store);
		await before.push.register(DEVICE, null);
		await before.push.notifyDone(conv, { kind: "completed" }, "foreground");
		expect(before.sent).toHaveLength(1);
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(journal.pendingRings()).toHaveLength(1);
		const after = realPush(store);
		await ringCutChats(journal, after.push);
		expect(after.sent).toEqual([]);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("does not ring for a chat the operator has read", async () => {
		const dbPath = tmpDb("goblin-cut-");
		const { first, conv, seq } = landed(dbPath);
		first.store.markRead(conv.id, seq);
		first.store.close();

		const { store, journal } = boot(dbPath);
		expect(journal.pendingRings()).toHaveLength(1);
		const sent = fakePush();
		await ringCutChats(journal, sent.push);
		expect(sent.rings).toEqual([]);
		expect(journal.pendingRings()).toEqual([]);
		store.close();
	});

	test("does not ring for a child, a guest or a scheduled run in its own chat", () => {
		for (const column of ["agent_type = 'research'", "persona = 'guest'", "program_run_id = 7"]) {
			const dbPath = tmpDb("goblin-cut-");
			const { first, conv } = landed(dbPath, "cut", { origin: "program", text: SCHEDULE_FIRE });
			first.store.db.run(`UPDATE conversations SET ${column} WHERE id = ?`, [conv.id]);
			first.store.close();
			const { store, journal } = boot(dbPath);
			expect(journal.pendingRings()).toEqual([]);
			store.close();
		}
	});
});
