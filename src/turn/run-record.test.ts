import { describe, expect, test } from "bun:test";
import { type ConversationStore, openStore } from "../conversation.ts";
import { tmpDb, useHome } from "../testkit.ts";
import type { TurnJournal, TurnRun } from "../turn-journal.ts";
import type { TurnRecovery } from "./overflow.ts";
import { openRunRecord, type RunRecordDeps } from "./run-record.ts";
import { appendInterruptedProgress } from "./unlanded-progress.ts";

function twoInputs(label: string) {
	useHome(label);
	const store = openStore(tmpDb(label));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	for (const id of ["asked", "steered"]) {
		store.append(conv.id, [{ id, role: "user", parts: [{ type: "text", text: id }] }]);
	}
	const seqs = store.historyDetail(conv.id).map((entry) => entry.seq);
	return { store, conv, seqs };
}

const lastAnchor = (store: ConversationStore, convId: string): number | null | undefined =>
	store.historyDetail(convId).at(-1)?.anchorSeq;

const journal = { callsFor: () => [], get: () => null } as unknown as TurnJournal;

function record(over: Partial<RunRecordDeps> & Pick<RunRecordDeps, "store">) {
	return openRunRecord({
		journal,
		convId: "c1",
		epoch: 0,
		convModel: "a/model",
		recovery: undefined,
		ownedInputSeqs: new Set(),
		modelFallbacks: () => ["b/model"],
		runId: () => "run-1",
		...over,
	});
}

describe("the record of a turn that did not finish", () => {
	test("answers the latest message a stopped turn had taken in", () => {
		const { store, conv, seqs } = twoInputs("goblin-run-record-anchor-");
		try {
			record({ store, convId: conv.id, epoch: conv.epoch, ownedInputSeqs: new Set(seqs) })
				.recordUnlandedProgress({ kind: "failed", failure: "provider gone" }, null);
			expect(lastAnchor(store, conv.id)).toBe(seqs[1]);
		} finally {
			store.close();
		}
	});

	test("answers the latest message an interrupted turn had taken in", () => {
		const { store, conv, seqs } = twoInputs("goblin-run-record-boot-");
		try {
			const run = {
				runId: "run-1",
				conversationId: conv.id,
				anchorSeq: seqs[0]!,
				ownedInputSeqs: [...seqs],
				replyLanded: false,
				partial: [{ role: "assistant", content: "half an answer" }],
			} as unknown as TurnRun;
			appendInterruptedProgress(store, run, []);
			expect(lastAnchor(store, conv.id)).toBe(seqs[1]);
		} finally {
			store.close();
		}
	});
});

describe("switching to a fallback model", () => {
	const resumed = (over: Partial<TurnRecovery>): TurnRecovery =>
		({
			partial: null,
			toolCalls: [],
			fallback: { configured: "a/model", tried: [] },
			...over,
		}) as TurnRecovery;

	test("is offered to a resumed turn only while it has produced nothing", () => {
		useHome("goblin-run-record-fallback-");
		const store = openStore(tmpDb("goblin-run-record-fallback-"));
		try {
			const next = (recovery: TurnRecovery) => record({ store, recovery }).fallback.next();
			expect(next(resumed({}))).toBe("b/model");
			expect(next(resumed({ toolCalls: ["bash"] }))).toBeUndefined();
			expect(
				next(resumed({ partial: { id: "p", role: "assistant", parts: [{ type: "text", text: "so far" }] } })),
			).toBeUndefined();
			expect(next(resumed({ overflowed: true }))).toBeUndefined();
		} finally {
			store.close();
		}
	});
});
