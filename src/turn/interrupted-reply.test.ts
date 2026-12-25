import { describe, expect, test } from "bun:test";
import { appAddress } from "../conversation-address.ts";
import { openStore } from "../conversation.ts";
import type { Message } from "../message.ts";
import { tmpDb } from "../testkit.ts";
import { openTurnJournal } from "../turn-journal.ts";
import {
	appendInterruptedProgress,
	ringCutChats,
	unlandedProgressEvent,
} from "./unlanded-progress.ts";

type Store = ReturnType<typeof openStore>;

function boot(dbPath: string) {
	const store = openStore(dbPath);
	const journal = openTurnJournal(store.db, {
		onInterrupted: (run, calls) => appendInterruptedProgress(store, run, calls),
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

	test("child, guest and scheduled program turns keep their own notice", () => {
		const dbPath = tmpDb("goblin-cut-");
		const first = firstProcess(dbPath);
		const child = chat(first.store, "child");
		const guest = chat(first.store, "guest");
		const scheduled = chat(first.store, "scheduled");
		const mailed = chat(first.store, "mailed");
		first.store.db.run("UPDATE conversations SET agent_type = 'research' WHERE id = ?", [child.id]);
		first.store.db.run("UPDATE conversations SET persona = 'guest' WHERE id = ?", [guest.id]);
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
