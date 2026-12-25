import { foldSummary } from "../testkit/fake-summary.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "../message.ts";
import type { CompactionSplit } from "../conversation-events.ts";
import {
	chooseBoundary,
	estimateTokens,
	renderEventText,
	runCompaction,
	serializeSpan,
	prefixInstruction,
	type CompactionEvent,
	type CompactionStore,
} from "./compaction.ts";
import { attachmentPart } from "./attachments.ts";
import {
	auditSummary,
	composeSummary,
	correctiveInstruction,
	extractIdentifiers,
	mergeCodeMade,
	operatorText,
	parseSummary,
} from "./compaction-summary.ts";
import { setLogFile } from "../log.ts";
import { useHome } from "../testkit.ts";

const signal = () => new AbortController().signal;


function ev(
	seq: number,
	role: "user" | "assistant",
	text: string,
	anchorSeq: number | null = null,
): CompactionEvent {
	return {
		seq,
		anchorSeq,
		message: { id: `m${seq}`, role, parts: [{ type: "text", text }] },
	};
}

// Three complete exchanges: u/a pairs with the assistant anchored to
// its user event.
function sample(): CompactionEvent[] {
	return [
		ev(1, "user", "hello".repeat(200)),
		ev(2, "assistant", "hi there".repeat(200), 1),
		ev(3, "user", "do a thing".repeat(200)),
		ev(4, "assistant", "did it".repeat(200), 3),
		ev(5, "user", "and now".repeat(200)),
		ev(6, "assistant", "done".repeat(200), 5),
	];
}

describe("chooseBoundary", () => {
	test("an oversized exchange past the tail budget still folds instead of noop", () => {
		// Real shape (2026-11-08): one tool-heavy turn of ~110k tokens
		// after the previous boundary, then a small exchange. The walk
		// used to swallow the giant exchange into the tail and land the
		// cut on the previous boundary.
		const detail = [
			ev(1, "user", "old".repeat(200)),
			ev(2, "assistant", "old reply".repeat(200), 1),
			ev(3, "user", "research it"),
			ev(4, "assistant", "x".repeat(400_000), 3),
			ev(5, "user", "follow up"),
			ev(6, "assistant", "short", 5),
		];
		expect(chooseBoundary(detail, { tailTokenBudget: 30_000, previousBoundary: 2 })).toEqual({
			boundarySeq: 4,
			split: null,
		});
	});

	test("attachment summaries retain the stored path rather than saying unnamed", () => {
		const event = ev(1, "user", "please read this");
		event.message.parts.push(
			attachmentPart({
				path: "/workspace/attachments/a.pdf",
				filename: "a.pdf",
				mediaType: "application/pdf",
				size: 42,
			}),
		);
		expect(serializeSpan([event])).toContain("[attachment: /workspace/attachments/a.pdf]");
	});

	test("an attached note, a skill and a pin notice leave a trace in the folded span", () => {
		const event = ev(1, "user", "book these");
		event.message.parts.push(
			{ type: "data-note", data: { id: "note-7", title: "Trip plan", rev: 3, body: "private body", projectId: null } },
			{ type: "data-skill", data: { name: "book-travel" } },
			{ type: "data-chat-note-notices", data: { text: "Note pinned. \"Packing\" (note-9)", noteIds: ["note-9"] } },
			{ type: "data-ask-dismissals", data: { text: '[The operator closed your question "When?" with "No answer needed". It no longer waits for an answer.]', askIds: [1], otherChat: false } },
		);
		const text = serializeSpan([event]);
		expect(text).toContain('[attached note "Trip plan" (id note-7, rev 3)]');
		expect(text).toContain("[skill invoked: book-travel]");
		expect(text).toContain('Note pinned. "Packing" (note-9)');
		expect(text).toContain('The operator closed your question "When?"');
		expect(text).not.toContain("private body");
	});

	test("a clipped tool result never cuts an emoji in half", () => {
		const event = ev(1, "assistant", "");
		event.message.parts.push({
			type: "tool-bash",
			toolCallId: "t1",
			state: "output-available",
			input: { command: "cat" },
			output: `${"a".repeat(7_999)}\u{1F600}more`,
		} as Message["parts"][number]);
		const text = serializeSpan([event]);
		expect(text).toContain("[truncated]");
		expect(text.isWellFormed()).toBe(true);
	});

	test("tool summaries retain bounded command and result evidence", () => {
		const event = ev(2, "assistant", "");
		event.message.parts.push({
			type: "tool-bash",
			toolCallId: "t1",
			state: "output-available",
			input: { command: "pwd" },
			output: "/workspace",
		} as Message["parts"][number]);
		const text = serializeSpan([event]);
		expect(text).toContain("pwd");
		expect(text).toContain("/workspace");
	});

	test("a voice transcript rides into the serialized span — spoken words are not dropped at the cut", () => {
		const event = ev(1, "user", "here is a voice note");
		event.message.parts.push(
			attachmentPart({
				path: "/workspace/attachments/ogg-u1.oga",
				filename: "voice.oga",
				mediaType: "audio/ogg",
				size: 1024,
				speech: true,
				transcript: "water the fern before friday, and reply to Marta",
			}),
		);
		expect(serializeSpan([event])).toContain("water the fern before friday, and reply to Marta");
	});

	test("a video-note transcript rides into the serialized span too", () => {
		const event = ev(1, "user", "");
		event.message.parts.push(
			attachmentPart({
				path: "/workspace/attachments/mp4-u2.mp4",
				filename: "note.mp4",
				mediaType: "video/mp4",
				size: 4096,
				speech: true,
				transcript: "the garage code changed to 4471",
			}),
		);
		const text = serializeSpan([event]);
		expect(text).toContain("the garage code changed to 4471");
		// The path stays too — continuity of the file reference.
		expect(text).toContain("/workspace/attachments/mp4-u2.mp4");
	});

	test("an attachment with no transcript keeps the bare path reference", () => {
		const event = ev(1, "user", "please read this");
		event.message.parts.push(
			attachmentPart({
				path: "/workspace/attachments/report.pdf",
				filename: "report.pdf",
				mediaType: "application/pdf",
				size: 42,
			}),
		);
		expect(serializeSpan([event])).toContain("[attachment: /workspace/attachments/report.pdf]");
		expect(serializeSpan([event])).not.toContain("transcript");
	});
	test("the cut lands at a completed exchange — no anchored response is orphaned", () => {
		// Boundary = the assistant closing the second exchange; one earlier
		// would strand a2 from u2 while u3/a3 stay whole.
		const choice = chooseBoundary(sample(), { tailTokenBudget: 1, previousBoundary: null });
		const boundary = choice?.boundarySeq ?? null;
		expect(boundary).toBe(4);
	});

	test("Chinese and Japanese text counts about one token a character, so it folds in time", () => {
		expect(estimateTokens("今日はいい天気ですね".repeat(100))).toBeGreaterThanOrEqual(1000);
		expect(estimateTokens("오늘 날씨 좋네요".repeat(100))).toBeGreaterThanOrEqual(600);
		const detail = [
			ev(1, "user", "予定を教えて".repeat(100)),
			ev(2, "assistant", "明日は会議です".repeat(100), 1),
			ev(3, "user", "ありがとう"),
			ev(4, "assistant", "どういたしまして", 3),
		];
		expect(chooseBoundary(detail, { tailTokenBudget: 600, previousBoundary: null })?.boundarySeq).toBe(2);
	});

	test("a huge budget keeps everything — nothing to compact", () => {
		expect(
			chooseBoundary(sample(), { tailTokenBudget: 1_000_000, previousBoundary: null }),
		).toBeNull();
	});

	test("a trailing unanswered user message is never compacted", () => {
		const detail = [...sample(), ev(7, "user", "pending question".repeat(200))];
		const choice = chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null });
		expect(choice?.boundarySeq ?? null).toBe(6);
	});

	test("beforeSeq keeps the active exchange out of the fold — queued input, running request", () => {
		// P1 regression (review 2026-10-25): an input queued behind a
		// non-streaming turn is durable history with no reply yet. Alone it
		// dwarfs the tail budget, so the unconstrained walk breaks with the
		// boundary AT the running turn's user event — the reply would then
		// land anchored at that boundary and drop out of the model view,
		// unseen by the summary. The ceiling folds completed history only.
		const live = ev(7, "user", "run the probe".repeat(200));
		const queued = ev(8, "user", "y".repeat(4_000));
		const detail = [...sample(), live, queued];
		// Unconstrained: the queued bulk pushes the boundary onto the live
		// exchange's user event.
		expect(chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null })?.boundarySeq ?? null).toBe(7);
		// Constrained: the fold stops below the active exchange — the live
		// request and the queued input both stay in the tail.
		expect(
			chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null, beforeSeq: 7 })?.boundarySeq ?? null,
		).toBe(4);
		// Nothing completed left to fold stands down entirely.
		expect(
			chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: 4, beforeSeq: 7 }),
		).toBeNull();
		// A null ceiling is the unconstrained walk — unchanged semantics.
		expect(
			chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null, beforeSeq: null })?.boundarySeq ?? null,
		).toBe(7);
	});

	test("re-compaction stops at the previous boundary — nothing new to fold", () => {
		expect(chooseBoundary(sample(), { tailTokenBudget: 1, previousBoundary: 4 })).toBeNull();
	});

	test("an interleaved burst with a single-part reply stays whole — the split needs a step edge", () => {
		// u_b arrived mid-turn; a_a anchors to u_a — no seq between them is
		// a valid whole-event cut, so the whole burst is kept. The #403
		// split could halve the reply, but only at a step-start edge; a
		// single-part reply has none, so the retired never-split rule still
		// holds for it.
		const burst = [
			ev(1, "user", "first question".repeat(200)),
			ev(2, "user", "queued follow-up".repeat(200)),
			ev(3, "assistant", "the answer".repeat(200), 1),
		];
		expect(chooseBoundary(burst, { tailTokenBudget: 1, previousBoundary: null })).toBeNull();
	});

	test("a tiny span is not worth compacting", () => {
		const detail = [ev(1, "user", "hi"), ev(2, "assistant", "yo", 1)];
		expect(chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null })).toBeNull();
	});

	test("the minimum-span floor gates the delta, not total history", () => {
		// The floor must measure what would actually be summarized —
		// counting from index 0 would let already-folded bulk pass a tiny
		// delta through.
		const detail = [
			ev(1, "user", "old bulk".repeat(400)),
			ev(2, "assistant", "older bulk".repeat(400), 1),
			ev(3, "user", "hi"),
			ev(4, "assistant", "yo", 3),
			ev(5, "user", "pending question"),
		];
		expect(chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: 2 })).toBeNull();
	});

	// #403 — split turns. Sizes are chosen so whole-event cuts can never
	// bring the tail under budget and a step-edge cut can.
	const splitTail = (): CompactionEvent[] => [
		ev(1, "user", "research the deploy"),
		stepReplyEvent(2, 1, [
			{ text: "x".repeat(40_000) },
			{ text: "y".repeat(10_000) },
			{ text: "z".repeat(4_000) },
		]),
	];

	test("a turn bigger than the tail splits at a step edge — the prefix folds, the suffix stays", () => {
		// The whole exchange (~13.5k tokens) is over the 5k tail; the
		// suffix from the second step-start (~3.5k) fits. The boundary is
		// the trigger's own causal position, and the split names the reply
		// with the smallest fitting step-start index.
		expect(chooseBoundary(splitTail(), { tailTokenBudget: 5_000, previousBoundary: null })).toEqual({
			boundarySeq: 1,
			split: { seq: 2, part: 2 },
		});
	});

	test("a single-step oversized turn does not split — today's behaviour stands", () => {
		// The only step-start is part 0, and a cut there folds nothing.
		// Alone with its trigger the span below it is too small to be
		// worth a fold: a noop, exactly as before.
		const detail = [
			ev(1, "user", "research the deploy"),
			stepReplyEvent(2, 1, [{ text: "x".repeat(60_000) }]),
		];
		expect(chooseBoundary(detail, { tailTokenBudget: 5_000, previousBoundary: null })).toBeNull();
		// With completed history before it, the old rule applies: fold up
		// to the trigger, keep the giant reply whole in the tail.
		const withPast = [
			ev(1, "user", "old question".repeat(400)),
			ev(2, "assistant", "old answer".repeat(400), 1),
			ev(3, "user", "research it"),
			stepReplyEvent(4, 3, [{ text: "x".repeat(60_000) }]),
		];
		expect(chooseBoundary(withPast, { tailTokenBudget: 5_000, previousBoundary: null })).toEqual({
			boundarySeq: 2,
			split: null,
		});
	});

	test("beforeSeq keeps the running turn out of the split — completed history only", () => {
		const detail = [
			...splitTail(),
			ev(3, "user", "second task"),
			stepReplyEvent(4, 3, [
				{ text: "x".repeat(40_000) },
				{ text: "y".repeat(10_000) },
				{ text: "z".repeat(4_000) },
			]),
		];
		// Unconstrained: the newest oversized exchange is the split target.
		expect(chooseBoundary(detail, { tailTokenBudget: 5_000, previousBoundary: null })).toEqual({
			boundarySeq: 3,
			split: { seq: 4, part: 2 },
		});
		// The ceiling folds completed history only: the running exchange
		// never folds, whole or split — the split lands on the older one.
		expect(
			chooseBoundary(detail, { tailTokenBudget: 5_000, previousBoundary: null, beforeSeq: 3 }),
		).toEqual({ boundarySeq: 1, split: { seq: 2, part: 2 } });
	});

	test("re-compaction after a split moves forward — a larger part, then past the event", () => {
		const detail = [
			ev(1, "user", "research the deploy"),
			stepReplyEvent(2, 1, [
				{ text: "x".repeat(40_000) },
				{ text: "y".repeat(10_000) },
				{ text: "z".repeat(4_000) },
				{ text: "w".repeat(2_000) },
			]),
		];
		// Step edges are parts 2, 4, 6. Fresh split: the suffix from 2
		// (~4k tokens with three steps) fits the 5k tail.
		expect(chooseBoundary(detail, { tailTokenBudget: 5_000, previousBoundary: null })).toEqual({
			boundarySeq: 1,
			split: { seq: 2, part: 2 },
		});
		// Against the previous split row, the same boundary only counts
		// when the part advances.
		expect(
			chooseBoundary(detail, {
				tailTokenBudget: 5_000,
				previousBoundary: 1,
				previousSplit: { seq: 2, part: 2 },
			}),
		).toEqual({ boundarySeq: 1, split: { seq: 2, part: 4 } });
		// At the last edge nothing new can fold — stand down.
		expect(
			chooseBoundary(detail, {
				tailTokenBudget: 5_000,
				previousBoundary: 1,
				previousSplit: { seq: 2, part: 6 },
			}),
		).toBeNull();
		// With a later exchange to keep as the tail, the re-compaction
		// folds PAST the split event instead — whole events again.
		const withTail = [...detail, ev(3, "user", "and now?"), ev(4, "assistant", "done", 3)];
		expect(
			chooseBoundary(withTail, {
				tailTokenBudget: 5_000,
				previousBoundary: 1,
				previousSplit: { seq: 2, part: 4 },
			}),
		).toEqual({ boundarySeq: 2, split: null });
	});
});

function fakeStore(
	detail: CompactionEvent[],
	previous:
		| { boundarySeq: number; summary: string; split?: CompactionSplit | null }
		| null = null,
) {
	const writes: Parameters<CompactionStore["setCompaction"]>[1][] = [];
	const store: CompactionStore = {
		historyDetail: () => detail,
		getCompaction: () =>
			previous === null ? null : { ...previous, split: previous.split ?? null },
		setCompaction: (_id, compaction) => {
			writes.push(compaction);
		},
	};
	return { store, writes };
}

const validPrefixSummary = (tag: string, ask = "and now"): string =>
	`${tag}\n## Decisions\n## Open TODOs\n## Constraints/Rules\n## Pending user asks\n${ask}\n## Exact identifiers`;

describe("runCompaction prefix summary", () => {
	test("A — threshold fold stores prefix text, skips the text summarizer, and logs prefix mode", async () => {
		const home = useHome("goblin-compaction-prefix-a-");
		const logPath = join(home, "state/goblin.log");
		setLogFile(logPath);
		try {
			const { store, writes } = fakeStore(sample());
			let textCalls = 0;
			const order: string[] = [];
			const outcome = await runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					textCalls++;
					return validPrefixSummary("TEXT");
				},
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					flush: async () => {
						order.push("flush");
						return { noteCalls: 0 };
					},
					prefix: async () => {
						order.push("prefix");
						return {
							call: async () => validPrefixSummary("PREFIX-STORED", "do a thing".repeat(200)),
						};
					},
				},
				signal(),
			);
			expect(outcome.kind).toBe("compacted");
			if (outcome.kind === "compacted") expect(outcome.summary).toContain("PREFIX-STORED");
			expect(textCalls).toBe(0);
			expect(order).toEqual(["prefix", "flush"]);
			expect(writes).toHaveLength(1);
			expect(readFileSync(logPath, "utf8")).toContain('"msg":"compaction summary mode","conversation":"dm:1","mode":"prefix","reason":null');
		} finally {
			setLogFile(null);
		}
	});

	test("B — overflow does not build a prefix summarizer and uses the text walk", async () => {
		const { store } = fakeStore(sample());
		let prefixFactories = 0;
		let textCalls = 0;
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				textCalls++;
				return foldSummary("TEXT-FALLBACK", prompt);
			},
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				reason: "overflow",
				prefix: async () => {
					prefixFactories++;
					return { call: async () => validPrefixSummary("PREFIX") };
				},
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(prefixFactories).toBe(0);
		expect(textCalls).toBeGreaterThan(0);
	});

	test("C — prefix call failure falls back to text mode and logs prefix-failed", async () => {
		const home = useHome("goblin-compaction-prefix-c-");
		const logPath = join(home, "state/goblin.log");
		setLogFile(logPath);
		try {
			const { store } = fakeStore(sample());
			const outcome = await runCompaction(
				"dm:1",
				store,
				"m",
				async (_system, prompt) => foldSummary("TEXT-FALLBACK", prompt),
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					prefix: async () => ({
						call: async () => {
							throw new Error("prefix provider failed");
						},
					}),
				},
				signal(),
			);
			expect(outcome.kind).toBe("compacted");
			const logText = readFileSync(logPath, "utf8");
			expect(logText).toContain('"msg":"compaction prefix summary failed — falling back to text mode"');
			expect(logText).toContain('"mode":"text","reason":"prefix-failed"');
		} finally {
			setLogFile(null);
		}
	});

	test("D — prefix audit retry appends assistant and corrective user turns; abort never falls back", async () => {
		const { store } = fakeStore(sample());
		const calls: Array<readonly { role: "user" | "assistant"; text: string }[]> = [];
		let textCalls = 0;
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async () => {
				textCalls++;
				return validPrefixSummary("TEXT");
			},
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				prefix: async () => ({
					call: async (turns) => {
						calls.push(turns);
						return calls.length === 1
							? "rejected summary"
							: validPrefixSummary("AUDITED", "do a thing".repeat(200));
					},
				}),
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(calls).toHaveLength(2);
		expect(calls[1]).toHaveLength(3);
		expect(calls[1]![0]).toMatchObject({ role: "user" });
		expect(calls[1]![0]!.text).toBe(
			prefixInstruction({ keptExcerpt: "and now".repeat(200).slice(0, 200), hasPreviousSummary: false }),
		);
		expect(calls[1]![1]).toEqual({ role: "assistant", text: "rejected summary" });
		expect(calls[1]![2]!.role).toBe("user");
		expect(calls[1]![2]!.text).toContain("previous summary failed");
		expect(textCalls).toBe(0);

		const { store: abortStore } = fakeStore(sample());
		const controller = new AbortController();
		let fallbackCalls = 0;
		await expect(
			runCompaction(
				"dm:1",
				abortStore,
				"m",
				async () => {
					fallbackCalls++;
					return validPrefixSummary("TEXT");
				},
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					prefix: async () => ({
						call: async (_turns, callSignal) => {
							controller.abort(new Error("stopped"));
							return new Promise<string>((_, reject) =>
								callSignal.addEventListener("abort", () => reject(callSignal.reason), { once: true }),
							);
						},
					}),
				},
				controller.signal,
			),
		).rejects.toThrow("stopped");
		expect(fallbackCalls).toBe(0);
	});

	test("F — split checkpoint replays the prefix request and appends the exact checkpoint instruction", async () => {
		const splitEventParts: Message["parts"] = [
			{ type: "step-start" },
			{ type: "text", text: "x".repeat(40_000) },
			{ type: "step-start" },
			{ type: "text", text: "y".repeat(10_000) },
			{ type: "step-start" },
			{ type: "text", text: "z".repeat(4_000) },
		];
		const { store } = fakeStore([
			ev(1, "user", "research the deploy"),
			{ seq: 2, anchorSeq: 1, message: { id: "m2", role: "assistant", parts: splitEventParts } },
		]);
		const calls: { turns: readonly { role: "user" | "assistant"; text: string }[]; cut?: { seq: number; part: number } }[] = [];
		const instruction =
			"The latest user request above and the work after it are the beginning of one long turn that compaction split; the turn's later messages follow this checkpoint verbatim and do not need to be reconstructed. Earlier conversation is summarized separately.\n\n" +
			"Create a concise checkpoint of that request and the progress shown since it, in the operator's dominant language. This checkpoint will be placed before the later messages so the turn can continue with the necessary context.\n\n" +
			"## Original Request\n[What did the user ask for?]\n\n" +
			"## Progress So Far\n- [Key decisions and work completed in these messages]\n\n" +
			"## Context Needed to Continue\n- [Information from these messages needed to understand the later work]\n\n" +
			"Only summarize information explicitly present above. Do not infer or recreate later messages.";
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => foldSummary("history summary", prompt),
			{
				tailTokenBudget: 5_000,
				inputTokenBudget: 32_000,
				prefix: async () => ({
					call: async (turns, _signal, cut) => {
						calls.push({ turns, ...(cut !== undefined ? { cut } : {}) });
						return calls.length === 1
							? validPrefixSummary("history prefix", "research the deploy")
							: "split checkpoint";
					},
				}),
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(calls).toHaveLength(2);
		expect(calls[0]!.cut).toBeUndefined();
		expect(calls[1]!.cut).toEqual({ seq: 2, part: 2 });
		expect(calls[1]!.turns).toEqual([{ role: "user", text: instruction }]);
		if (outcome.kind === "compacted") {
			expect(outcome.summary).toContain("split checkpoint");
		}
	});
});

describe("runCompaction", () => {
	test("summarizes the span, folds the previous summary, writes the pointer", async () => {
		const { store, writes } = fakeStore(sample(), { boundarySeq: 2, summary: "earlier era" });
		const prompts: Array<{ system: string; prompt: string }> = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"zai/glm-5.3",
			async (system, prompt) => {
				prompts.push({ system, prompt });
				return foldSummary("the folded summary", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		if (outcome.kind !== "compacted") return;
		expect(outcome.boundarySeq).toBe(4);
		expect(outcome.summary).toStartWith("the folded summary");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]!.prompt).toContain("earlier era");
		expect(prompts[0]!.prompt).toContain("did it");
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({
			boundarySeq: 4,
			model: "zai/glm-5.3",
		});
	});

	test("an operator focus rides the summarizer prompt", async () => {
		const { store } = fakeStore(sample());
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000, focus: "keep the deploy notes" },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(prompts.every((p) => p.includes("[operator asked this compaction to emphasize: keep the deploy notes]"))).toBe(
			true,
		);
	});

	test("beforeSeq keeps the active exchange and queued input out of the fold", async () => {
		// P1 regression (review 2026-10-25): the fold must summarize
		// completed history only. A running turn's user event and an input
		// queued behind it never enter the span, the summary, or the
		// pointer — the landing reply would otherwise anchor at or below
		// the boundary and vanish from the model view.
		const detail = [
			...sample(),
			ev(7, "user", "run the probe".repeat(200)),
			ev(8, "user", "y".repeat(4_000)),
		];
		const { store, writes } = fakeStore(detail);
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000, beforeSeq: () => 7 },
			signal(),
		);
		expect(outcome).toMatchObject({ kind: "compacted", boundarySeq: 4 });
		expect(prompts.join("\n")).not.toContain("run the probe");
		expect(prompts.join("\n")).not.toContain("yyyy");
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({ boundarySeq: 4 });
	});

	test("spoken instructions survive into the summarizer prompt — the loss precedes any model judgment", async () => {
		// If serialization drops the transcript, no summarizer can
		// preserve it.
		const detail = [
			ev(1, "user", "here is a voice note".repeat(50)),
			ev(2, "assistant", "got it".repeat(200), 1),
			ev(3, "user", "do a thing".repeat(200)),
			ev(4, "assistant", "did it".repeat(200), 3),
			ev(5, "user", "and now".repeat(200)),
			ev(6, "assistant", "done".repeat(200), 5),
		];
		detail[0]!.message.parts.push(
			attachmentPart({
				path: "/workspace/attachments/ogg-u1.oga",
				filename: "voice.oga",
				mediaType: "audio/ogg",
				size: 1024,
				speech: true,
				transcript: "water the fern before friday, and reply to Marta",
			}),
		);
		const { store } = fakeStore(detail);
		const prompts: string[] = [];
		await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(prompts.join("\n")).toContain("water the fern before friday, and reply to Marta");
	});

	test("a summarizer failure propagates and writes nothing", async () => {
		const { store, writes } = fakeStore(sample());
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					throw new Error("provider down");
				},
				{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
				signal(),
			),
		).rejects.toThrow("provider down");
		expect(writes).toHaveLength(0);
	});

	test("a summarizer that resolves after abort cannot publish a pointer", async () => {
		const { store, writes } = fakeStore(sample());
		const controller = new AbortController();
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					controller.abort();
					return "late summary";
				},
				{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
				controller.signal,
			),
		).rejects.toThrow();
		expect(writes).toHaveLength(0);
	});

	test("a settings fence mid-summary cannot publish a pointer", async () => {
		// The abort never fires — only the epoch moves, like /memory
		// mid-summary.
		const { store, writes } = fakeStore(sample());
		let revoked = false;
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					revoked = true; // the epoch bumps while the call is in flight
					return "late summary";
				},
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					assertAuthority: () => {
						if (revoked) throw new Error("turn fenced");
					},
				},
				signal(),
			),
		).rejects.toThrow("turn fenced");
		expect(writes).toHaveLength(0);
	});

	test("a fence that landed before the compaction starts spends nothing", async () => {
		const { store, writes } = fakeStore(sample());
		let calls = 0;
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					calls++;
					return "must not run";
				},
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					assertAuthority: () => {
						throw new Error("turn fenced");
					},
				},
				signal(),
			),
		).rejects.toThrow("turn fenced");
		expect(calls).toBe(0);
		expect(writes).toHaveLength(0);
	});

	test("an empty summary is a failure, not a silent wipe", async () => {
		const { store, writes } = fakeStore(sample());
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => "  ",
				{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
				signal(),
			),
		).rejects.toThrow("empty summary");
		expect(writes).toHaveLength(0);
	});

	test("re-compaction serializes only the delta, never the folded past", async () => {
		// The fold must cover only the delta — re-serializing already-folded
		// events would grow the call with total history.
		const detail = [
			...sample(),
			ev(7, "user", "later question".repeat(200)),
			ev(8, "assistant", "later answer".repeat(200), 7),
			ev(9, "user", "newest question".repeat(200)),
			ev(10, "assistant", "newest answer".repeat(200), 9),
		];
		const { store, writes } = fakeStore(detail, { boundarySeq: 4, summary: "the early era" });
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("fold two", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		if (outcome.kind !== "compacted") return;
		expect(outcome.boundarySeq).toBe(8);
		expect(outcome.eventsCompacted).toBe(4);
		expect(prompts[0]).toContain("the early era");
		expect(prompts[0]).toContain("later question");
		expect(prompts[0]).not.toContain("hello");
		expect(prompts[0]).not.toContain("newest question");
		expect(writes[0]).toMatchObject({ boundarySeq: 8 });
		expect(writes[0]!.summary).toStartWith("fold two");
	});

	const tenExchanges = (): CompactionEvent[] => {
		const detail: CompactionEvent[] = [];
		for (let i = 0; i < 10; i++) {
			const u = 2 * i + 1;
			detail.push(ev(u, "user", `question ${i} `.repeat(50)));
			detail.push(ev(u + 1, "assistant", `answer ${i} `.repeat(50), u));
		}
		return detail;
	};

	for (const reason of ["threshold", "manual", "idle", "preempt", "overflow"] as const) {
		test(`a ${reason} fold summarizes the whole span in one call, even over the input budget`, async () => {
			const { store, writes } = fakeStore(tenExchanges());
			const prompts: string[] = [];
			const outcome = await runCompaction(
				"dm:1",
				store,
				"m",
				async (_system, prompt) => {
					prompts.push(prompt);
					return foldSummary("one fold", prompt);
				},
				{ tailTokenBudget: 1, inputTokenBudget: 1_200, reason },
				signal(),
			);
			expect(outcome.kind).toBe("compacted");
			expect(prompts).toHaveLength(1);
			expect(estimateTokens(prompts[0]!)).toBeGreaterThan(1_200);
			expect(prompts[0]).toContain("question 0");
			expect(prompts[0]).toContain("answer 8");
			expect(prompts[0]).not.toContain("running summary of the earlier part of this span");
			expect(writes[0]).toMatchObject({ model: "m" });
		});
	}

	test("an overflow fold sends an oversized event whole, never cut down", async () => {
		const detail = [
			ev(1, "user", "z".repeat(20_000)),
			ev(2, "assistant", "ok", 1),
			ev(3, "user", "follow up".repeat(100)),
			ev(4, "assistant", "done".repeat(100), 3),
		];
		const { store } = fakeStore(detail);
		const prompts: string[] = [];
		await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 1_200, reason: "overflow" },
			signal(),
		);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("z".repeat(20_000));
		expect(prompts[0]).not.toContain("chars truncated for summarization");
	});

	test("the summary input cuts each tool result to 2,000 characters and drops thinking; history_search's render is unchanged", async () => {
		const result = `${"r".repeat(2_000)}PAST_CUT${"s".repeat(5_000)}LATE_RESULT`;
		const reply: CompactionEvent = {
			seq: 2,
			anchorSeq: 1,
			message: {
				id: "m2",
				role: "assistant",
				parts: [
					{ type: "reasoning", text: "PRIVATE_THINKING" },
					{
						type: "tool-bash",
						toolCallId: "t1",
						state: "output-available",
						input: { command: "cat big.log" },
						output: result,
					} as Message["parts"][number],
					{ type: "text", text: "read the log" },
				],
			},
		};
		const { store } = fakeStore([
			ev(1, "user", "read the log".repeat(100)),
			reply,
			ev(3, "user", "next".repeat(100)),
			ev(4, "assistant", "ok".repeat(100), 3),
		]);
		const prompts: string[] = [];
		await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("cat big.log");
		expect(prompts[0]).toContain("r".repeat(2_000));
		expect(prompts[0]).not.toContain("PAST_CUT");
		expect(prompts[0]).not.toContain("LATE_RESULT");
		expect(prompts[0]).not.toContain("PRIVATE_THINKING");
		const searched = renderEventText(reply.message);
		expect(searched).toContain("PAST_CUT");
		expect(searched).toContain("s".repeat(5_000));
	});

	test("the identifier index keeps ids that appear only in a later event's tool result", async () => {
		const { store, writes } = fakeStore([
			ev(1, "user", "write the report".repeat(200)),
			toolEvent(2, 1, "writing", [
				{ id: "t1", input: { command: "ls" }, output: "wrote /srv/data/report-7731.csv ok" },
			]),
			ev(3, "user", "next".repeat(100)),
			ev(4, "assistant", "ok".repeat(100), 3),
		]);
		await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => foldSummary("folded", prompt),
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		const index = writes[0]!.summary.split("## Identifier index")[1] ?? "";
		expect(index).toContain("/srv/data/report-7731.csv");
	});

	test("a wedged summarizer still settles — the call timeout is an ordinary failure", async () => {
		const { store, writes } = fakeStore(sample());
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				// Ignores its abort — the race, not the model's good
				// behavior, bounds the call.
				() => new Promise<string>(() => {}),
				{ tailTokenBudget: 1, inputTokenBudget: 32_000, callTimeoutMs: 50 },
				signal(),
			),
		).rejects.toThrow(/timed out/);
		expect(writes).toHaveLength(0);
	});
});

// A call and its result are parts of one event and the boundary is
// always an event edge — compaction cannot orphan a tool result.
// toolEvent mirrors the persisted shape stream.ts writes.
function toolEvent(
	seq: number,
	anchorSeq: number,
	text: string,
	calls: { id: string; input: Record<string, string>; output: string }[],
): CompactionEvent {
	const event = ev(seq, "assistant", text, anchorSeq);
	for (const c of calls) {
		event.message.parts.push({
			type: "tool-bash",
			toolCallId: c.id,
			state: "output-available",
			input: c.input,
			output: c.output,
		} as Message["parts"][number]);
	}
	return event;
}

// One assistant reply with one part group per step — the shape
// finish.ts stores for a multi-step tool turn: step-start bookkeeping,
// optional reasoning, an optional tool call (call and result are one
// part in the SDK's shape), then the step's text.
function stepReplyEvent(
	seq: number,
	anchorSeq: number,
	steps: { text: string; reasoning?: string; tool?: { id: string; command: string } }[],
): CompactionEvent {
	const parts: Message["parts"] = [];
	for (const step of steps) {
		parts.push({ type: "step-start" });
		if (step.reasoning !== undefined) {
			parts.push({ type: "reasoning", text: step.reasoning });
		}
		if (step.tool !== undefined) {
			parts.push({
				type: "tool-bash",
				toolCallId: step.tool.id,
				state: "output-available",
				input: { command: step.tool.command },
				output: "ok",
			} as Message["parts"][number]);
		}
		parts.push({ type: "text", text: step.text });
	}
	return { seq, anchorSeq, message: { id: `m${seq}`, role: "assistant", parts } };
}

function toolHistory(): CompactionEvent[] {
	return [
		ev(1, "user", "run the deploy check".repeat(100)),
		toolEvent(2, 1, "checking", [
			{ id: "t1", input: { command: "bun run typecheck" }, output: "ok" },
			{ id: "t2", input: { command: "systemctl --user status goblin" }, output: "active" },
		]),
		ev(3, "user", "and the app?".repeat(100)),
		toolEvent(4, 3, "checking app", [
			{ id: "t3", input: { command: "bun run app:build" }, output: "built" },
		]),
		ev(5, "user", "pending question".repeat(100)),
	];
}

describe("tool-call atomicity across the cut", () => {
	test("whole-event cuts stay on event edges — a split only ever lands on a step edge", () => {
		const detail = toolHistory();
		const seqs = new Set(detail.map((e) => e.seq));
		for (const budget of [1, 5, 20, 100, 1_000, 100_000]) {
			const choice = chooseBoundary(detail, {
				tailTokenBudget: budget,
				previousBoundary: null,
			});
			if (choice === null) continue;
			// toolHistory's replies carry no step-start parts, so every cut
			// over them is a whole-event cut on an event edge.
			expect(choice.split, `budget ${budget}`).toBeNull();
			expect(seqs.has(choice.boundarySeq), `budget ${budget}`).toBe(true);
		}
	});

	test("a split never lands inside a step — reasoning stays ahead of its tool call", () => {
		// A budget of 1 cannot fit any suffix; the split then keeps the
		// LAST step-start so the final step stays verbatim — and even that
		// degenerate cut sits on a step edge, never between a reasoning
		// item and the tool call that follows it.
		const detail = [
			ev(1, "user", "run the deploy check".repeat(200)),
			stepReplyEvent(2, 1, [
				{
					text: "checking",
					reasoning: "plan the check",
					tool: { id: "t1", command: "bun run typecheck" },
				},
				{
					text: "checking services",
					reasoning: "now services",
					tool: { id: "t2", command: "systemctl --user status goblin" },
				},
			]),
		];
		const choice = chooseBoundary(detail, { tailTokenBudget: 1, previousBoundary: null });
		expect(choice).toEqual({ boundarySeq: 1, split: { seq: 2, part: 4 } });
		const parts = detail[1]!.message.parts;
		// The cut lands ON a step-start part — index 4, the second step's
		// edge; parts 1-3 (step one) fold together, parts 4-7 (step two)
		// stay together.
		expect((parts[4] as { type: string }).type).toBe("step-start");
		// Every reasoning part in the kept suffix still has its tool call
		// after it, inside the same suffix.
		for (const [i, p] of parts.entries()) {
			if (i < 4 || (p as { type: string }).type !== "reasoning") continue;
			expect(
				parts.slice(i + 1).some((q) => (q as { type: string }).type === "tool-bash"),
				`reasoning at ${i} keeps its tool in the suffix`,
			).toBe(true);
		}
	});

	test("the summarized span keeps every tool call next to its result", async () => {
		// Input AND output must reach the prompt together — a call
		// stripped of its result would let the summary invent an outcome.
		const { store } = fakeStore(toolHistory());
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				return foldSummary("folded", prompt);
			},
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		const span = prompts.join("\n");
		for (const [command, result] of [
			["bun run typecheck", "ok"],
			["systemctl --user status goblin", "active"],
			["bun run app:build", "built"],
		] as const) {
			expect(span).toContain(command);
			expect(span).toContain(result);
		}
	});
});

describe("runCompaction — split turns", () => {
	// One multi-step turn alone over the tail budget: parts are
	// [ss, x·40k, ss, y·10k, ss, z·4k]; the split keeps [2, end) verbatim.
	const splitDetail = (): CompactionEvent[] => [
		ev(1, "user", "research the deploy"),
		stepReplyEvent(2, 1, [
			{ text: "x".repeat(40_000) },
			{ text: "y".repeat(10_000) },
			{ text: "z".repeat(4_000) },
		]),
	];

	test("the summary carries a Turn Context checkpoint of the split turn's prefix", async () => {
		const { store, writes } = fakeStore(splitDetail());
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => {
				prompts.push(prompt);
				// Fake at the edge: the turn-prefix call is recognizable by
				// its instruction and answers with a fixed checkpoint.
				return prompt.includes("checkpoint of the user's request")
					? "THE TURN PREFIX CHECKPOINT"
					: foldSummary("the folded history", prompt);
			},
			{ tailTokenBudget: 5_000, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		// Two calls: the folded span (the trigger), then the prefix.
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("research the deploy");
		// The prefix call sees the trigger again plus the folded steps —
		// and never the kept suffix.
		expect(prompts[1]).toContain("research the deploy");
		expect(prompts[1]).toContain("x".repeat(200));
		expect(prompts[1]).not.toContain("y".repeat(200));
		expect(prompts[1]).not.toContain("z".repeat(200));
		if (outcome.kind !== "compacted") return;
		expect(outcome.summary).toContain("**Turn Context (split turn):**");
		expect(outcome.summary).toContain("THE TURN PREFIX CHECKPOINT");
		expect(writes[0]).toMatchObject({ boundarySeq: 1, split: { seq: 2, part: 2 } });
		// The split event is partially kept — it counts as tail, and the
		// fully folded span is the trigger alone.
		expect(writes[0]).toMatchObject({ tailEvents: 1 });
	});

	test("a fresh conversation whose one multi-step tool turn exceeds the tail now folds", async () => {
		// The design/compaction.md stage-1 regression pin: this exact shape
		// used to be a noop — no whole-event cut could fold anything.
		const { store, writes } = fakeStore(splitDetail());
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => foldSummary("folded", prompt),
			{ tailTokenBudget: 5_000, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		if (outcome.kind !== "compacted") return;
		expect(outcome.boundarySeq).toBe(1);
		expect(writes[0]).toMatchObject({ split: { seq: 2, part: 2 } });
	});

	test("a re-split of the same event folds only the delta — one call, no re-sent steps", async () => {
		// PR #555 F1/F2: the second fold of the same oversized reply. The
		// whole-event span is empty (the boundary does not move) — that is
		// legal, and the only spend is the turn-prefix call over the delta
		// parts [previous part, part). Content the previous row already
		// folded (step 1) and the kept suffix (steps 3-4) never reach the
		// summarizer.
		const detail = [
			ev(1, "user", "research the deploy"),
			stepReplyEvent(2, 1, [
				{ text: "x".repeat(40_000) },
				{ text: "y".repeat(10_000) },
				{ text: "z".repeat(4_000) },
				{ text: "w".repeat(2_000) },
			]),
		];
		const { store, writes } = fakeStore(detail, {
			boundarySeq: 1,
			summary: "era one",
			split: { seq: 2, part: 2 },
		});
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return prompt.includes("checkpoint of the user's request")
					? "DELTA CHECKPOINT"
					: foldSummary("refold", prompt);
			},
			{ tailTokenBudget: 5_000, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(writes[0]).toMatchObject({ boundarySeq: 1, split: { seq: 2, part: 4 } });
		// No whole events folded — the prefix call is the only call.
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("y".repeat(200));
		expect(prompts[0]).not.toContain("x".repeat(200));
		expect(prompts[0]).not.toContain("z".repeat(200));
		if (outcome.kind !== "compacted") return;
		// The history section is the previous row's summary, unchanged.
		expect(outcome.summary).toContain("era one");
		expect(outcome.summary).toContain("**Turn Context (split turn):**");
		expect(outcome.summary).toContain("DELTA CHECKPOINT");
	});

	test("a later fold past the split event re-sends only its unfolded suffix", async () => {
		// PR #555 F2: once a later tail lets the fold move PAST the split
		// event, the span carries that event sliced from the previous
		// row's part — its already-folded prefix never re-enters a summary.
		const detail = [
			ev(1, "user", "research the deploy"),
			stepReplyEvent(2, 1, [
				{ text: "x".repeat(40_000) },
				{ text: "y".repeat(10_000) },
				{ text: "z".repeat(4_000) },
			]),
			ev(3, "user", "and now?"),
			ev(4, "assistant", "done", 3),
		];
		const { store, writes } = fakeStore(detail, {
			boundarySeq: 1,
			summary: "era one",
			split: { seq: 2, part: 2 },
		});
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return foldSummary("refold", prompt);
			},
			{ tailTokenBudget: 5_000, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(writes[0]).toMatchObject({ boundarySeq: 2, split: null });
		// One chunk over the delta: the split event sliced from part 2 —
		// steps 2-3 yes, step 1 (already folded) and the trigger (already
		// folded) never.
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("era one");
		expect(prompts[0]).toContain("y".repeat(200));
		expect(prompts[0]).toContain("z".repeat(200));
		expect(prompts[0]).not.toContain("x".repeat(200));
		expect(prompts[0]).not.toContain("research the deploy");
	});

	test("a fold past the split event does not re-send media the split row folded", async () => {
		const detail = [
			ev(1, "user", "research the deploy"),
			ev(2, "assistant", "SIBLING-MEDIA-CAPTION", 1),
			stepReplyEvent(3, 1, [
				{ text: "x".repeat(40_000) },
				{ text: "y".repeat(10_000) },
				{ text: "z".repeat(4_000) },
			]),
			ev(4, "user", "and now?"),
			ev(5, "assistant", "done", 4),
		];
		const { store, writes } = fakeStore(detail, {
			boundarySeq: 1,
			summary: "era one",
			split: { seq: 3, part: 2 },
		});
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return foldSummary("refold", prompt);
			},
			{ tailTokenBudget: 5_000, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(writes[0]).toMatchObject({ boundarySeq: 3, split: null });
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("y".repeat(200));
		expect(prompts[0]).not.toContain("SIBLING-MEDIA-CAPTION");
		expect(prompts[0]).not.toContain("x".repeat(200));
	});
});

describe("opaque reasoning state", () => {
	// The codex namespace's encrypted reasoning is provider state, not
	// visible content — its size must not move the cut or the span
	// estimate, or a cipher-heavy turn compact-storms on its own state.
	const ciphered = (cipher: string): CompactionEvent[] => {
		const detail = sample();
		detail[1] = {
			seq: 2,
			anchorSeq: 1,
			message: {
				id: "m2",
				role: "assistant",
				parts: [
					{
						type: "reasoning",
						text: "",
						providerMetadata: {
							codex: {
								itemId: "rs_1",
								replayScope: "s1",
								reasoningEncryptedContent: cipher,
							},
						},
					},
					{ type: "text", text: "hi there".repeat(200) },
				],
			},
		};
		return detail;
	};

	test("the cut and the span estimate are invariant to cipher size", async () => {
		const small = ciphered("");
		const huge = ciphered("x".repeat(60_000));
		expect(chooseBoundary(huge, { tailTokenBudget: 1, previousBoundary: null })).toEqual(
			chooseBoundary(small, { tailTokenBudget: 1, previousBoundary: null }),
		);
		const summarize = async (_s: string, prompt: string) => foldSummary("folded", prompt);
		const a = fakeStore(small);
		const b = fakeStore(huge);
		const opts = { tailTokenBudget: 1, inputTokenBudget: 32_000 };
		const outA = await runCompaction("dm:1", a.store, "m", summarize, opts, signal());
		const outB = await runCompaction("dm:1", b.store, "m", summarize, opts, signal());
		expect(outA.kind).toBe("compacted");
		expect(outB.kind).toBe("compacted");
		if (outA.kind !== "compacted" || outB.kind !== "compacted") return;
		expect(outA.boundarySeq).toBe(outB.boundarySeq);
		expect(outA.tokensBefore).toBe(outB.tokensBefore);
	});

	test("only the codex namespace is exempt — foreign cipher still counts", async () => {
		const foreign = ciphered("");
		(foreign[1]!.message.parts[0] as { providerMetadata: unknown }).providerMetadata = {
			otherProvider: { reasoningEncryptedContent: "x".repeat(60_000) },
		};
		// 60k chars of non-codex state is ordinary serialized bulk — it
		// lands in tokensBefore where the codex cipher did not.
		const summarize = async (_s: string, prompt: string) => foldSummary("folded", prompt);
		const opts = { tailTokenBudget: 1, inputTokenBudget: 32_000 };
		const codexOut = await runCompaction(
			"dm:1",
			fakeStore(ciphered("x".repeat(60_000))).store,
			"m",
			summarize,
			opts,
			signal(),
		);
		const foreignOut = await runCompaction(
			"dm:1",
			fakeStore(foreign).store,
			"m",
			summarize,
			opts,
			signal(),
		);
		if (codexOut.kind !== "compacted" || foreignOut.kind !== "compacted") {
			throw new Error("expected both spans to fold");
		}
		expect(foreignOut.tokensBefore - codexOut.tokensBefore).toBeGreaterThan(10_000);
	});
});

describe("summary contents (design/compaction.md → The summary)", () => {
	const opts = { tailTokenBudget: 1, inputTokenBudget: 32_000 };
	// Clears the fold's 500-token minimum span.
	const pad = " filler".repeat(400);

	test("a summary missing its headings retries with a correction, then lands", async () => {
		const { store, writes } = fakeStore(sample());
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return prompts.length === 1 ? "free prose" : foldSummary("fixed", prompt);
			},
			opts,
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain("failed the quality check");
		expect(prompts[1]).toContain("missing section ## Pending user asks");
		expect(writes[0]!.summary).toStartWith("fixed");
	});

	test("a summary still failing after two retries writes nothing", async () => {
		const { store, writes } = fakeStore(sample());
		let calls = 0;
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					calls++;
					return "free prose";
				},
				opts,
				signal(),
			),
		).rejects.toThrow("quality audit");
		expect(calls).toBe(3);
		expect(writes).toHaveLength(0);
	});

	test("a summary with all headings passes the audit", () => {
		const good =
			"## Decisions\n## Open TODOs\n## Constraints/Rules\n## Pending user asks\nnothing\n## Exact identifiers";
		expect(auditSummary(good)).toEqual([]);
	});

	test("a summary still lands when the latest operator message is short", async () => {
		const detail = [
			ev(1, "user", "rename the backup bucket to herbert-archive"),
			ev(2, "assistant", `on it${pad}`, 1),
			ev(3, "user", "Thanks!"),
			ev(4, "assistant", "ok", 3),
			ev(5, "user", "next"),
			ev(6, "assistant", "ready", 5),
		];
		const { store, writes } = fakeStore(detail);
		const headingsOnly =
			"## Decisions\n## Open TODOs\n## Constraints/Rules\n## Pending user asks\nnothing\n## Exact identifiers";
		const prompts: string[] = [];
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return headingsOnly;
			},
			opts,
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("user: Thanks!");
		expect(writes).toHaveLength(1);
	});

	test("a model that copies the carried block into its summary does not break later folds", async () => {
		const headings =
			"## Decisions\n## Open TODOs\n## Constraints/Rules\n## Pending user asks\nnothing\n## Exact identifiers";
		const copied = `${headings}\n\n<!-- code-made below: carried verbatim across folds, never summarized -->\n## Operator messages, verbatim (newest first)\n- the earlier rename request`;
		const first = fakeStore(sample());
		await runCompaction("dm:1", first.store, "m", async () => copied, opts, signal());
		const stored = first.writes[0]!.summary;
		const next = [...sample(), ev(7, "user", `more${pad}`), ev(8, "assistant", `ok${pad}`, 7), ev(9, "user", "last")];
		const second = fakeStore(next, { boundarySeq: 4, summary: stored });
		const outcome = await runCompaction("dm:1", second.store, "m", async () => headings, opts, signal());
		expect(outcome.kind).toBe("compacted");
		expect(second.writes[0]!.summary).toContain("and now");
	});

	test("a stored summary holding a copied block still folds", async () => {
		const marker = "<!-- code-made below: carried verbatim across folds, never summarized -->";
		const stored = `text\n\n${marker}\n## Operator messages, verbatim (newest first)\n- not quoted\n\n${marker}\n## Operator messages, verbatim (newest first)\n- "keep this"`;
		const next = [...sample(), ev(7, "user", `more${pad}`), ev(8, "assistant", `ok${pad}`, 7), ev(9, "user", "last")];
		const { store, writes } = fakeStore(next, { boundarySeq: 4, summary: stored });
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => foldSummary("s", prompt),
			opts,
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(writes[0]!.summary).toContain('- "keep this"');
	});

	test("the words of a voice note are quoted, those of an audio file are not", async () => {
		const voice = ev(1, "user", "");
		voice.message.parts = [
			attachmentPart({ path: "/a/v.ogg", filename: "v.ogg", mediaType: "audio/ogg", size: 9, speech: true, transcript: "cancel the Friday booking" }),
		];
		const file = ev(3, "user", "listen to this");
		file.message.parts.push(
			attachmentPart({ path: "/a/s.mp3", filename: "s.mp3", mediaType: "audio/mpeg", size: 9, transcript: "lyrics of a song" }),
		);
		const detail = [voice, ev(2, "assistant", `ok${pad}`, 1), file, ev(4, "assistant", "ok", 3), ev(5, "user", "next"), ev(6, "assistant", "ready", 5)];
		const { store, writes } = fakeStore(detail);
		await runCompaction("dm:1", store, "m", async (_s, prompt) => foldSummary("s", prompt), opts, signal());
		const quoted = writes[0]!.summary.split("## Operator messages, verbatim (newest first)")[1]!.split("## Identifier index")[0]!;
		expect(quoted).toContain('- "cancel the Friday booking"');
		expect(quoted).toContain('- "listen to this"');
		expect(quoted).not.toContain("lyrics of a song");
	});

	test("operator words and identifiers survive a later fold verbatim, machinery and resumes do not count", async () => {
		const first = [
			ev(1, "user", "don't drop Herbert from the invite list, ever"),
			ev(2, "assistant", "noted — see https://example.test/invites and /srv/lists/invite.txt", 1),
			ev(3, "user", "[program: digest · trigger: daily]"),
			ev(4, "assistant", `digest sent${pad}`, 3),
			{
				seq: 5,
				anchorSeq: null,
				message: {
					id: "r",
					role: "user",
					metadata: { goblinResume: { sourceRunId: "run-1" } },
					parts: [{ type: "text", text: "[operator resumed interrupted run run-1]" }],
				},
			} satisfies CompactionEvent,
			ev(6, "assistant", "resumed", 5),
			ev(7, "user", "thanks"),
			ev(8, "assistant", "sure", 7),
		];
		const a = fakeStore(first);
		const summarizer = async (_s: string, prompt: string) => foldSummary("model text", prompt);
		await runCompaction("dm:1", a.store, "m", summarizer, opts, signal());
		const stored = a.writes[0]!.summary;
		expect(stored).toContain(JSON.stringify("don't drop Herbert from the invite list, ever"));
		expect(stored).toContain("https://example.test/invites");
		expect(stored).toContain("/srv/lists/invite.txt");
		expect(stored).not.toContain(JSON.stringify("[program: digest · trigger: daily]"));
		expect(stored).not.toContain(JSON.stringify("[operator resumed interrupted run run-1]"));

		// Second fold: the model only ever sees the model text; the code
		// carries the quote and identifiers forward untouched.
		const second = [
			...first,
			ev(9, "user", "now book the room"),
			ev(10, "assistant", `booked${pad}`, 9),
			ev(11, "user", "bye"),
			ev(12, "assistant", "bye", 11),
		];
		const b = fakeStore(second, { boundarySeq: a.writes[0]!.boundarySeq, summary: stored });
		const prompts: string[] = [];
		await runCompaction(
			"dm:1",
			b.store,
			"m",
			async (_s, prompt) => {
				prompts.push(prompt);
				return foldSummary("model text two", prompt);
			},
			opts,
			signal(),
		);
		expect(prompts[0]).not.toContain("code-made");
		const restored = b.writes[0]!.summary;
		expect(restored).toContain(JSON.stringify("don't drop Herbert from the invite list, ever"));
		expect(restored).toContain("/srv/lists/invite.txt");
		// Newest first.
		expect(restored.indexOf("now book the room")).toBeLessThan(restored.indexOf("Herbert"));
	});

	test("stamped watch, desktop and saved-key notices stay out of the operator quotes", async () => {
		const stamped = (seq: number, origin: string, text: string): CompactionEvent => ({
			seq,
			anchorSeq: null,
			message: {
				id: `m${seq}`,
				role: "user",
				metadata: { goblinOrigin: origin },
				parts: [{ type: "text", text }],
			},
		});
		const events = [
			ev(1, "user", "keep the harbour trip on friday"),
			ev(2, "assistant", `noted${pad}`, 1),
			stamped(3, "watch", "[watch #7 fired] Mail arrived in inbox: hi\n\nFrom: stranger@example.test\nSubject: meet at noon"),
			ev(4, "assistant", `mail seen${pad}`, 3),
			stamped(5, "desktop", "[desktop work] The operator took control of desktop work in the app and has handed it back."),
			ev(6, "assistant", `screen seen${pad}`, 5),
			stamped(7, "task-secret", "The operator saved the API key for request r-1 in Proton Pass. Use only this reference with masked pass-cli run: pass://vault/item/api_key"),
			ev(8, "assistant", `key ready${pad}`, 7),
			ev(9, "user", "thanks, see you at six"),
			ev(10, "assistant", `bye${pad}`, 9),
			ev(11, "user", "that is all for today"),
			ev(12, "assistant", "goodbye", 11),
		];
		const { store, writes } = fakeStore(events);
		await runCompaction("dm:1", store, "m", async (_s, prompt) => foldSummary("model text", prompt), opts, signal());
		const stored = writes[0]!.summary;
		expect(stored).toContain(JSON.stringify("keep the harbour trip on friday"));
		expect(stored).toContain(JSON.stringify("thanks, see you at six"));
		expect(stored).not.toContain("Mail arrived in inbox");
		expect(stored).not.toContain("[desktop work] The operator took control");
		expect(stored).not.toContain("saved the API key for request r-1");
	});
});

describe("runCompaction memory flush", () => {
	test("without a prefix snapshot, the text flush keeps its note-only mode and logs the reason", async () => {
		const home = useHome("goblin-flush-text-mode-");
		const logPath = join(home, "state/goblin.log");
		mkdirSync(join(home, "state"), { recursive: true });
		const { store } = fakeStore(sample());
		setLogFile(logPath);
		try {
			await runCompaction(
				"dm:1",
				store,
				"m",
				async (_s, prompt) => foldSummary("folded", prompt),
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					flush: async () => ({ noteCalls: 0 }),
					prefix: async () => null,
				},
				signal(),
			);
			expect(readFileSync(logPath, "utf8")).toContain('"mode":"text","reason":"no-prefix"');
		} finally {
			setLogFile(null);
		}
	});

	test("a last-turn tool set without note uses the text flush and logs no-note-tool", async () => {
		const home = useHome("goblin-flush-no-note-");
		const logPath = join(home, "state/goblin.log");
		mkdirSync(join(home, "state"), { recursive: true });
		const events = sample();
		events[4]!.message.parts[0] = { type: "text", text: "and now finish the task" };
		const { store } = fakeStore(events);
		setLogFile(logPath);
		try {
			await runCompaction(
				"dm:1",
				store,
				"m",
				async (_s, prompt) => foldSummary("folded", prompt),
				{
					tailTokenBudget: 1,
					inputTokenBudget: 32_000,
					flush: async () => ({ noteCalls: 0 }),
					prefix: async () => ({
						call: async () => validPrefixSummary("prefix", "do a thing"),
					}),
				},
				signal(),
			);
			expect(readFileSync(logPath, "utf8")).toContain('"mode":"text","reason":"no-note-tool"');
		} finally {
			setLogFile(null);
		}
	});

	test("flushes the span once, before the first summary call", async () => {
		const { store, writes } = fakeStore(sample());
		const order: string[] = [];
		let seen = "";
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				order.push("summary");
				return foldSummary("folded", prompt);
			},
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				flush: async (text) => {
					order.push("flush");
					seen = text;
					return { noteCalls: 1 };
				},
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(order).toEqual(["flush", "summary"]);
		expect(seen).toContain("did it");
		expect(seen).not.toContain("done");
		expect(writes).toHaveLength(1);
	});

	test("a failed flush still lands the fold", async () => {
		const { store, writes } = fakeStore(sample());
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => foldSummary("folded", prompt),
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				flush: async () => {
					throw new Error("provider 500");
				},
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(writes).toHaveLength(1);
	});

	test("a stop during the flush cancels the fold", async () => {
		const { store, writes } = fakeStore(sample());
		const controller = new AbortController();
		let summarized = false;
		const run = runCompaction(
			"dm:1",
			store,
			"m",
			async (_s, prompt) => {
				summarized = true;
				return foldSummary("folded", prompt);
			},
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				flush: async (_t, flushSignal) => {
					controller.abort(new Error("stopped"));
					throw flushSignal.reason;
				},
			},
			controller.signal,
		);
		await expect(run).rejects.toThrow("stopped");
		expect(summarized).toBe(false);
		expect(writes).toHaveLength(0);
	});
});

describe("runCompaction claude-code prefix fallbacks (#617)", () => {
	for (const reason of ["no-session-record", "session-behind-fold", "split-checkpoint", "fork-failed"]) {
		test(`${reason} is logged when the native prefix falls back to text`, async () => {
			const home = useHome(`goblin-claude-fallback-${reason}-`);
			const logPath = join(home, "state/goblin.log");
			mkdirSync(join(home, "state"), { recursive: true });
			const { store } = fakeStore(sample());
			setLogFile(logPath);
			try {
				await runCompaction(
					"dm:1",
					store,
					"m",
					async (_system, prompt) => foldSummary("text fallback", prompt),
					{
						tailTokenBudget: 1,
						inputTokenBudget: 32_000,
						prefix: async () => ({
							mode: "claude-code",
							call: async () => {
								const error = new Error(`fallback ${reason}`);
								error.name = "ClaudeSummaryFallbackError";
								Object.assign(error, { reason });
								throw error;
							},
						}),
					},
					signal(),
				);
				expect(readFileSync(logPath, "utf8")).toContain(`"mode":"text","reason":"${reason}"`);
			} finally {
				setLogFile(null);
			}
		});
	}

	test("audit retries preserve the rejected answer and corrective user message on the native lane", async () => {
		const { store } = fakeStore(sample());
		const turnsSeen: Array<readonly { role: "user" | "assistant"; text: string }[]> = [];
		let calls = 0;
		const outcome = await runCompaction(
			"dm:1",
			store,
			"m",
			async (_system, prompt) => foldSummary("text fallback", prompt),
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				prefix: async () => ({
					mode: "claude-code",
					call: async (turns, _signal, _cut, context) => {
						turnsSeen.push(turns);
						expect(context?.foldedText).toContain("do a thing");
						expect(context?.previousSummary).toBeNull();
						calls++;
						return calls === 1
							? "not a sufficient summary"
							: validPrefixSummary("audited", "do a thing");
					},
				}),
			},
			signal(),
		);
		expect(outcome.kind).toBe("compacted");
		expect(turnsSeen).toHaveLength(2);
		expect(turnsSeen[1]).toHaveLength(3);
		expect(turnsSeen[1]?.[1]).toMatchObject({ role: "assistant", text: "not a sufficient summary" });
		expect(turnsSeen[1]?.[2]?.role).toBe("user");
	});

	test("the native prefix call receives the previous goblin summary verbatim", async () => {
		const prior = "previous summary with exact spacing\n\n## Exact identifiers\n- /srv/a.txt";
		const first = fakeStore(sample());
		const folded = await runCompaction(
			"dm:1",
			first.store,
			"m",
			async (_system, prompt) => foldSummary("first folded", prompt),
			{ tailTokenBudget: 1, inputTokenBudget: 32_000 },
			signal(),
		);
		expect(folded.kind).toBe("compacted");
		const events = [
			...sample(),
			ev(7, "user", "follow up".repeat(200)),
			ev(8, "assistant", "completed".repeat(200), 7),
			ev(9, "user", "second follow up".repeat(200)),
			ev(10, "assistant", "completed again".repeat(200), 9),
		];
		const second = fakeStore(events, {
			boundarySeq: first.writes[0]!.boundarySeq,
			summary: prior,
		});
		let seen = null as string | null;
		await runCompaction(
			"dm:1",
			second.store,
			"m",
			async (_system, prompt) => foldSummary("text fallback", prompt),
			{
				tailTokenBudget: 1,
				inputTokenBudget: 32_000,
				prefix: async () => ({
					mode: "claude-code",
					call: async (_turns, _signal, _cut, context) => {
						seen = context?.previousSummary ?? null;
						return validPrefixSummary("previous carried", "follow up");
					},
				}),
			},
			signal(),
		);
		expect(seen).toBe(prior);
	});
});

test("a flush that ignores its abort still times out and the fold lands", async () => {
	const { store, writes } = fakeStore(sample());
	const outcome = await runCompaction(
		"dm:1",
		store,
		"m",
		async (_s, prompt) => foldSummary("folded", prompt),
		{
			tailTokenBudget: 1,
			inputTokenBudget: 32_000,
			callTimeoutMs: 20,
			flush: () => new Promise(() => {}),
		},
		signal(),
	);
	expect(outcome.kind).toBe("compacted");
	expect(writes).toHaveLength(1);
});

describe("compaction promises", () => {
	const complete = (text: string) => validPrefixSummary(text);
	const bounds = { tailTokenBudget: 1, inputTokenBudget: 32_000 };
	const bigTurn = (): CompactionEvent[] => [
		ev(1, "user", "research the deploy"),
		stepReplyEvent(2, 1, [
			{ text: `ticket #4242 ${"x".repeat(40_000)}` },
			{ text: "y".repeat(10_000) },
			{ text: "z".repeat(4_000) },
		]),
	];

	test("a good summary arriving after the chat was fenced off is not saved", async () => {
		const { store, writes } = fakeStore(sample());
		let revoked = false;
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => {
					revoked = true;
					return complete("late");
				},
				{
					...bounds,
					assertAuthority: () => {
						if (revoked) throw new Error("turn fenced");
					},
				},
				signal(),
			),
		).rejects.toThrow("turn fenced");
		expect(writes).toHaveLength(0);
	});

	test("a chat fenced off during the note save spends no summary call on the model's own request", async () => {
		const { store, writes } = fakeStore(sample());
		let revoked = false;
		let calls = 0;
		await expect(
			runCompaction(
				"dm:1",
				store,
				"m",
				async () => complete("text"),
				{
					...bounds,
					flush: async () => ({ noteCalls: 0 }),
					prefix: async () => ({
						call: async () => {
							calls++;
							return complete("prefix");
						},
						flush: async () => {
							revoked = true;
							return 0;
						},
					}),
					assertAuthority: () => {
						if (revoked) throw new Error("turn fenced");
					},
				},
				signal(),
			),
		).rejects.toThrow("turn fenced");
		expect(calls).toBe(0);
		expect(writes).toHaveLength(0);
	});

	test("a short chat is not split in half just because its first reply had several steps", () => {
		const detail = [
			ev(1, "user", "research the deploy"),
			stepReplyEvent(2, 1, [{ text: "x".repeat(4_000) }, { text: "y".repeat(400) }]),
		];
		expect(chooseBoundary(detail, { tailTokenBudget: 50_000, previousBoundary: null })).toBeNull();
	});

	test("what a failed tool said survives the fold", () => {
		const text = renderEventText({
			id: "m1",
			role: "assistant",
			parts: [
				{ type: "tool-bash", toolCallId: "t1", state: "output-error", input: { command: "ls" }, errorText: "denied" },
			],
		});
		expect(text).toContain("result: denied");
	});

	test("a note save too big for the model keeps the newest words, not the oldest", async () => {
		const detail = [
			ev(1, "user", `oldest-words ${"a".repeat(40_000)}`),
			ev(2, "assistant", "noted", 1),
			ev(3, "user", `${"b".repeat(2_000)} newest-words`),
			ev(4, "assistant", "noted", 3),
			ev(5, "user", "c".repeat(400)),
			ev(6, "assistant", "noted", 5),
		];
		const { store } = fakeStore(detail);
		let offered = "";
		await runCompaction(
			"dm:1",
			store,
			"m",
			async () => complete("text"),
			{
				tailTokenBudget: 1,
				inputTokenBudget: 2_000,
				flush: async (span) => {
					offered = span;
					return { noteCalls: 0 };
				},
			},
			signal(),
		);
		expect(offered).toContain("newest-words");
		expect(offered).not.toContain("oldest-words");
		expect(offered).toContain("older chars omitted");
	});

	test("the folded half of a split turn is offered to the note save and keeps its identifiers", async () => {
		const { store, writes } = fakeStore(bigTurn());
		let offered = "";
		await runCompaction(
			"dm:1",
			store,
			"m",
			async () => complete("folded"),
			{
				tailTokenBudget: 5_000,
				inputTokenBudget: 32_000,
				flush: async (span) => {
					offered = span;
					return { noteCalls: 0 };
				},
			},
			signal(),
		);
		expect(offered).toContain("ticket #4242");
		expect(writes[0]?.summary).toContain('- "#4242"');
	});

	test("a split checkpoint the model's own request cannot make is made as plain text", async () => {
		const { store, writes } = fakeStore(bigTurn());
		let prefixCalls = 0;
		await runCompaction(
			"dm:1",
			store,
			"m",
			async () => "PLAIN CHECKPOINT",
			{
				tailTokenBudget: 5_000,
				inputTokenBudget: 32_000,
				prefix: async () => ({
					call: async () => {
						if (++prefixCalls === 2) throw new Error("replay refused");
						return complete("history");
					},
				}),
			},
			signal(),
		);
		expect(writes[0]?.summary).toContain("PLAIN CHECKPOINT");
	});

	test("the operator's words are kept newest first, and the mark says how many messages stayed", async () => {
		const { store, writes } = fakeStore(sample());
		await runCompaction("dm:1", store, "m", async () => complete("folded"), bounds, signal());
		const summary = writes[0]?.summary ?? "";
		expect(summary.indexOf("do a thing")).toBeGreaterThan(-1);
		expect(summary.lastIndexOf('- "do a thing')).toBeLessThan(summary.lastIndexOf('- "hello'));
		expect(writes[0]?.tailEvents).toBe(2);
	});

	test("a later fold counts only the messages after it as staying", async () => {
		const { store, writes } = fakeStore(sample(), { boundarySeq: 2, summary: "earlier" });
		await runCompaction("dm:1", store, "m", async () => complete("folded"), bounds, signal());
		expect(writes[0]?.tailEvents).toBe(2);
	});

	for (const [when, fencedAt, detail, tail] of [
		["the summary", 1, sample, 1],
		["the split checkpoint", 2, bigTurn, 5_000],
	] as const) {
		test(`a chat fenced off while the model's own request made ${when} saves nothing`, async () => {
			const { store, writes } = fakeStore(detail());
			let calls = 0;
			let revoked = false;
			await expect(
				runCompaction(
					"dm:1",
					store,
					"m",
					async () => complete("text"),
					{
						tailTokenBudget: tail,
						inputTokenBudget: 32_000,
						prefix: async () => ({
							call: async () => {
								if (++calls === fencedAt) revoked = true;
								return complete("prefix");
							},
						}),
						assertAuthority: () => {
							if (revoked) throw new Error("turn fenced");
						},
					},
					signal(),
				),
			).rejects.toThrow("turn fenced");
			expect(writes).toHaveLength(0);
		});
	}
});

describe("what a fold carries forward by code", () => {
	const none = { quotes: [], identifiers: [] };

	test("only the operator's own messages are quoted", () => {
		const message = (role: "user" | "assistant") => ({ id: "m", role, parts: [{ type: "text" as const, text: "hi" }] });
		expect(operatorText(message("user"))).toBe("hi");
		expect(operatorText(message("assistant"))).toBeNull();
	});

	test("identifiers are listed once each, newest first", () => {
		expect(extractIdentifiers(["see #11 and #22", "then #22 again and #33"])).toEqual(["#22", "#33", "#11"]);
	});

	test("the newest words come first and the oldest fall off when the list is full", () => {
		const old = Array.from({ length: 100 }, (_, i) => `old ${i} ${"o".repeat(400)}`);
		const merged = mergeCodeMade({ quotes: ["new words"], identifiers: [] }, { quotes: old, identifiers: [] });
		expect(merged.quotes[0]).toBe("new words");
		expect(merged.quotes.length).toBeLessThan(old.length);
		expect(merged.quotes.join("").length).toBeLessThanOrEqual(16_000);
	});

	test("one huge message is kept cut short, never through the middle of an emoji", () => {
		const huge = `${"a".repeat(15_959)}😀${"b".repeat(5_000)}`;
		const [kept] = mergeCodeMade({ quotes: [huge], identifiers: [] }, none).quotes;
		expect(kept).toEndWith("… [truncated]");
		expect(kept?.isWellFormed()).toBe(true);
		expect(kept?.length).toBeLessThan(huge.length);
	});

	test("quoted words and identifiers come back unchanged from a stored summary", () => {
		const parts = { quotes: ['say "hi"\nto them', "plain"], identifiers: ["/tmp/a b", "#7"] };
		const stored = composeSummary("the summary", parts);
		expect(parseSummary(stored)).toEqual({ modelText: "the summary", parts });
	});

	test("a marker copied into the model's text does not survive into the new summary", () => {
		const earlier = composeSummary("earlier", { quotes: ["q"], identifiers: [] });
		const stored = composeSummary(earlier, { quotes: ["real"], identifiers: [] });
		expect(stored.match(/code-made below/g)).toHaveLength(1);
		expect(parseSummary(stored).parts.quotes).toEqual(["real"]);
	});

	test("a heading counts only as a line of its own, however the line ends", () => {
		const headings = ["## Decisions", "## Open TODOs", "## Constraints/Rules", "## Pending user asks", "## Exact identifiers"];
		expect(auditSummary(headings.join("  \r\n"))).toEqual([]);
		expect(auditSummary(`I left out ${headings.join(" and ")}.`)).toHaveLength(5);
	});

	test("a retry reminds the model of the operator's latest request", () => {
		expect(correctiveInstruction(["missing section ## Decisions"], "book the table")).toContain("book the table");
	});
});
