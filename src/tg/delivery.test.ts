import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import type { Conversation } from "../conversation-read.ts";
import { setLogFile, setLogWriter } from "../log.ts";
import type { TurnDone } from "../turn/sink.ts";
import { TelegramTimeoutError } from "./deadline.ts";
import { DeliveryUncertainError, type OutgoingFile } from "../agent/tools/send.ts";
import { isMessageGoneError, isNotModifiedError } from "./delivery-errors.ts";
import { makeDeliverySink, parsedTextLength } from "./delivery.ts";
import { SPEAK_CALLBACK } from "./speak-button.ts";

const CHUNK = 3800;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const conv: Conversation = {
	id: "dm:1",
	chatId: 1,
	threadId: null,
	title: null,
	titleImplicit: false,
	model: null,
	thinking: null,
	voice: false,
	memoryExcluded: false,
	memoryExcludedByProject: false,
	projectId: null,
	parentId: null,
	agentType: null,
	programRunId: null,
	persona: "personal",
	archivedAt: null,
	pinnedAt: null,
	epoch: 0,
	createdAt: "",
};

// gate.current holds sends while set. rejectEntities makes Telegram
// throw a definite 400 parse error for every HTML send/edit.
function fakeApi(opts: {
	gate?: { current: Promise<void> | null };
	failSends?: boolean;
	rejectEntities?: boolean;
}) {
	const msgs: string[] = [];
	const voices: number[] = [];
	const actions: string[] = [];
	const reactions: Array<{ chat: number; id: number; emoji: string }> = [];
	const markups: unknown[] = [];
	// Every send/edit in order, with the parse_mode Telegram was given.
	const calls: Array<{ kind: "send" | "edit"; id?: number; text: string; parseMode?: string }> =
		[];
	// Options handed to each sendMessage, in order — threads, reply
	// parameters, parse modes all land here.
	const sendOptions: unknown[] = [];
	const deleted: number[] = [];
	const api = {
		deleteMessage: async (_chat: number, id: number) => {
			deleted.push(id);
			msgs[id - 1] = "";
			return true;
		},
		sendChatAction: async (_chat: number, action: string) => {
			actions.push(action);
			return true;
		},
		sendMessage: async (_chat: number, text: string, o?: { parse_mode?: string }) => {
			if (opts.gate?.current) await opts.gate.current;
			if (opts.failSends) throw new Error("sendMessage failed");
			if (opts.rejectEntities && o?.parse_mode === "HTML")
				throw Object.assign(new Error("Bad Request: can't parse entities"), {
					error_code: 400,
				});
			calls.push({ kind: "send", text, ...(o?.parse_mode ? { parseMode: o.parse_mode } : {}) });
			sendOptions.push(o);
			msgs.push(text);
			return { message_id: msgs.length };
		},
		editMessageText: async (_chat: number, id: number, text: string, o?: { parse_mode?: string }) => {
			if (opts.rejectEntities && o?.parse_mode === "HTML")
				throw Object.assign(new Error("Bad Request: can't parse entities"), {
					error_code: 400,
				});
			calls.push({ kind: "edit", id, text, ...(o?.parse_mode ? { parseMode: o.parse_mode } : {}) });
			msgs[id - 1] = text;
			return true;
		},
		sendVoice: async () => {
			voices.push(voices.length + 1);
			return { message_id: 100 + voices.length };
		},
		editMessageReplyMarkup: async (_chat: number, _id: number, markup: unknown) => {
			markups.push(markup);
			return true;
		},
		setMessageReaction: async (
			chat: number,
			id: number,
			reaction: Array<{ type: string; emoji: string }>,
		) => {
			reactions.push({ chat, id, emoji: reaction[0]!.emoji });
			return true;
		},
	} as unknown as Api;
	return { api, msgs, voices, actions, reactions, markups, calls, sendOptions, deleted };
}

describe("delivery", () => {
	test("short reply → one message, edited in place", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("hello");
		await sleep(0);
		sink.onTextDelta(" world");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["hello world"]);
	});

	test("text a retry replaced is edited out of the message already sent", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("Kept. ");
		await sleep(0);
		sink.onTextDelta("BROKEN half");
		await sleep(0);
		expect(msgs).toEqual(["Kept. BROKEN half"]);
		sink.onRetract?.({ text: "BROKEN half".length, reasoning: 0 });
		sink.onTextDelta("whole answer");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["Kept. whole answer"]);
	});

	test("a replaced reply that had spilled into a second message leaves no leftover bubble", async () => {
		const { api, msgs, deleted, reactions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("a".repeat(CHUNK));
		await sleep(0);
		sink.onTextDelta("b".repeat(100));
		await sleep(0);
		expect(msgs.length).toBe(2);
		sink.onRetract?.({ text: CHUNK + 100, reasoning: 0 });
		sink.onTextDelta("short answer");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["short answer", ""]);
		expect(deleted).toEqual([2]);
		expect(reactions.map((r) => r.id)).toEqual([1]);
	});

	test("a chunk sent early is patched when its window fills — nothing dropped", async () => {
		const gate: { current: Promise<void> | null } = { current: null };
		const { api, msgs } = fakeApi({ gate });
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });

		sink.onTextDelta("a".repeat(CHUNK));
		await sleep(0);
		expect(msgs).toEqual(["a".repeat(CHUNK)]);

		// Hold msg2's send in flight with a partial window.
		let release: () => void = () => {};
		gate.current = new Promise<void>((r) => {
			release = r;
		});
		sink.onTextDelta("b".repeat(100));
		await sleep(0);
		expect(msgs.length).toBe(1);

		// The window fills while msg2's send is still in flight.
		sink.onTextDelta("b".repeat(CHUNK));
		gate.current = null;
		release();
		await sink.onDone({ kind: "completed" });

		// msg2 must be patched to its full window — a short message
		// would silently drop the slice up to the boundary.
		expect(msgs).toEqual(["a".repeat(CHUNK), "b".repeat(CHUNK), "b".repeat(100)]);
	});

	test("failed send at final flush is retried, not dropped", async () => {
		let calls = 0;
		const msgs: string[] = [];
		const reactions: number[] = [];
		const api = {
			sendChatAction: () => Promise.resolve(true),
			sendMessage: async (_chat: number, text: string) => {
				calls++;
				if (calls === 1) throw new Error("transient failure");
				msgs.push(text);
				return { message_id: msgs.length };
			},
			editMessageText: () => Promise.resolve(true),
			setMessageReaction: async (_chat: number, id: number) => {
				reactions.push(id);
				return true;
			},
		} as unknown as Api;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("tail");
		// The first send fails inside onDone's flush — the drain retries it.
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["tail"]);
		expect(reactions).toEqual([1]);
	});

	test("ambiguous text send stops the drain and completion, notifies once", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let calls = 0;
		const original = api.sendMessage.bind(api);
		api.sendMessage = async (...args) => {
			calls++;
			if (calls === 1) throw new TelegramTimeoutError("sendMessage", 30_000);
			return original(...args);
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: Number.POSITIVE_INFINITY });
		sink.onTextDelta("a".repeat(CHUNK * 2));
		await sink.onDone({ kind: "completed" });
		expect(calls).toBe(2); // original attempt + distinct notice, never a chunk retry
		expect(msgs).toEqual(["⚠ Delivery uncertain—check Telegram before retrying."]);
		expect(reactions).toEqual([]);
	});

	test("uncertain streamed send fences queued output and skips notice if superseded", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let live = true;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started: () => void = () => {};
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		let calls = 0;
		api.sendMessage = async () => {
			calls++;
			started();
			await gate;
			live = false;
			throw new TelegramTimeoutError("sendMessage", 30_000);
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("a".repeat(CHUNK * 2));
		const done = sink.onDone({ kind: "completed" });
		await entered;
		release();
		await done;
		expect(calls).toBe(1);
		expect(msgs).toEqual([]);
		expect(reactions).toEqual([]);
	});

	test("a stop during an uncertain send marks an already-visible reply instead of sending a notice", async () => {
		const { api, msgs } = fakeApi({});
		const original = api.sendMessage.bind(api);
		let calls = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started: () => void = () => {};
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		api.sendMessage = async (...args) => {
			calls++;
			if (calls === 2) {
				started();
				await gate;
				throw new TelegramTimeoutError("sendMessage", 30_000);
			}
			return original(...args);
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("first");
		await sleep(0);
		sink.onTextDelta("x".repeat(CHUNK * 2));
		await entered;
		const done = sink.onDone({ kind: "fenced" });
		release();
		await done;
		expect(calls).toBe(2);
		expect(msgs).toHaveLength(1);
		expect(msgs[0]).toContain("⏹ superseded");
		expect(msgs[0]).not.toContain("Delivery uncertain");
	});

	test("uncertainty notice failure is not retried", async () => {
		const { api, reactions } = fakeApi({});
		let calls = 0;
		api.sendMessage = async () => {
			calls++;
			throw new TelegramTimeoutError("sendMessage", 30_000);
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: Number.POSITIVE_INFINITY });
		sink.onTextDelta("lost");
		await sink.onDone({ kind: "completed" });
		expect(calls).toBe(2);
		expect(reactions).toEqual([]);
	});

	test("voice-mode sendVoice timeout never falls back to duplicate text", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let voiceCalls = 0;
		api.sendVoice = async () => {
			voiceCalls++;
			throw new TelegramTimeoutError("sendVoice", 30_000);
		};
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => [new Uint8Array([1])],
			},
		});
		sink.onTextDelta("spoken answer");
		await sink.onDone({ kind: "completed" });
		expect(voiceCalls).toBe(1);
		expect(msgs).toEqual(["⚠ Delivery uncertain—check Telegram before retrying."]);
		expect(reactions).toEqual([]);
	});

	test("a later speak call cannot claim success after a voice send timed out", async () => {
		const { api } = fakeApi({});
		let calls = 0;
		api.sendVoice = async () => {
			calls++;
			throw new TelegramTimeoutError("sendVoice", 30_000);
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		await expect(sink.onVoiceNote!(new Uint8Array([1]))).rejects.toThrow("timed out");
		await expect(sink.onVoiceNote!(new Uint8Array([2]))).rejects.toThrow("delivery uncertain");
		expect(calls).toBe(1);
		await sink.onDone({ kind: "completed" });
	});

	test("voice-mode supplemental text timeout prevents audio and fallback", async () => {
		const { api, msgs, voices } = fakeApi({});
		let calls = 0;
		const original = api.sendMessage.bind(api);
		api.sendMessage = async (...args) => {
			calls++;
			if (calls === 1) throw new TelegramTimeoutError("sendMessage", 30_000);
			return original(...args);
		};
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => [new Uint8Array([1])],
			},
		});
		sink.onTextDelta("spoken answer\n```\ncode\n```\nend");
		await sink.onDone({ kind: "completed" });
		expect(calls).toBe(2);
		expect(voices).toEqual([]);
		expect(msgs).toEqual(["⚠ Delivery uncertain—check Telegram before retrying."]);
	});

	test("voice-mode sendVoice timeout suppresses notice after authority loss", async () => {
		const { api, msgs } = fakeApi({});
		let live = true;
		api.sendVoice = async () => {
			live = false;
			throw new TelegramTimeoutError("sendVoice", 30_000);
		};
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => [new Uint8Array([1])],
			},
		});
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("spoken answer");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual([]);
	});

	test("a surrogate pair is never split across the chunk boundary", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// 😀 is one code point but two UTF-16 units — placed so the naive
		// 3800-unit cut lands inside the pair.
		const emoji = "\u{1f600}";
		sink.onTextDelta("a".repeat(CHUNK - 1) + emoji + "b".repeat(50));
		await sink.onDone({ kind: "completed" });
		expect(msgs[0]).toBe("a".repeat(CHUNK - 1));
		expect(msgs[1]).toBe(emoji + "b".repeat(50));
	});

	test("a seam computed against the status tail re-seats when status changes", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// The first send goes out before the status tail exists — the
		// tool call pushes body past CHUNK, so the seam is computed
		// against still-provisional status chars.
		sink.onTextDelta("a".repeat(3791));
		sink.onToolCall("t", { path: "pppppp" });
		await sleep(0);
		expect(msgs).toEqual(["a".repeat(3791)]);

		// Five more tool calls push that entry out of the last-5 status
		// window — the new first entry puts a surrogate pair exactly on
		// the seam. The sent chunk must be re-edited, the pair landing
		// intact in the next message.
		sink.onToolCall("t", { path: "\u{1f600}" });
		for (let i = 0; i < 4; i++) sink.onToolCall("t", { path: "p" });
		await sink.onDone({ kind: "completed" });
		// The seam snaps to the paragraph break — the pair lands whole
		// inside the second window rather than split on the cap.
		expect(msgs[0]).toBe(`${"a".repeat(3791)}\n\n`);
		expect(msgs[1]!.startsWith("—\n⚙ t \u{1f600}")).toBe(true);
		expect(msgs.join("")).toBe("a".repeat(3791) + "\n\n—\n⚙ t \u{1f600}" + "\n⚙ t p".repeat(4));
	});

	test("a long command in the status line is cut between characters", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("done");
		sink.onToolCall("bash", { command: `${"a".repeat(59)}\u{1f600}tail` });
		await sink.onDone({ kind: "completed" });
		expect(msgs.join("").isWellFormed()).toBe(true);
	});

	test("a reply splits on the last paragraph break under the cap, not the cap itself", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// A paragraph break just under the cap is the seam — the second
		// bubble opens on fresh text, never mid-paragraph.
		sink.onTextDelta("a".repeat(3790) + "\n\n" + "b".repeat(200));
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["a".repeat(3790) + "\n\n", "b".repeat(200)]);
	});

	test("a code fence split across the cap is closed and reopened with its info string", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		const fence = "```ts\n";
		const code = "c".repeat(CHUNK);
		sink.onTextDelta(fence + code + "\n```");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(2);
		// The window boundary closes the fence and reopens it with the
		// same info string — each window's HTML is one whole <pre>.
		expect(msgs[0]).toBe(
			`<pre><code class="language-ts">${"c".repeat(CHUNK - fence.length)}</code></pre>`,
		);
		expect(msgs[1]).toBe(`<pre><code class="language-ts">${"c".repeat(fence.length)}</code></pre>`);
	});

	test("a fence still open at the reply's end is closed on the last chunk only", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("```\n" + "c".repeat(CHUNK + 100));
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(2);
		expect(msgs[0]!.endsWith("</pre>")).toBe(true);
		// The model's own fence never arrived — the trailing close the
		// window adds is what keeps the tail monospaced.
		expect(msgs[1]!.startsWith("<pre>")).toBe(true);
		expect(msgs[1]!.endsWith("</pre>")).toBe(true);
	});

	test("an inline ```code``` span at line start is not a fence opener", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// CommonMark: a backtick fence's info string may not contain
		// backticks — this line is an inline code span, so no fence is
		// open and nothing is injected at the seams.
		const body =
			"para one.\n\n```npm install -g little-goblin``` installs it.\n\n" + "p".repeat(4200);
		sink.onTextDelta(body);
		await sink.onDone({ kind: "completed" });
		// The line renders as an inline code span — the command survives
		// and nothing after it turns into a code block.
		expect(msgs.join("")).toContain("<code>npm install -g little-goblin</code> installs it.");
		expect(msgs.join("")).not.toContain("<pre>");
		for (const m of msgs) expect(m.length).toBeLessThanOrEqual(4096);
	});

	test("a fence with a huge info string reopens with the bare marker", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// The injected reopen is bounded: past 64 chars the info is
		// dropped so every window stays under Telegram's 4096.
		const body = "```" + "i".repeat(300) + "\n" + "c".repeat(CHUNK * 2);
		sink.onTextDelta(body);
		await sink.onDone({ kind: "completed" });
		for (const m of msgs) expect(parsedTextLength(m)).toBeLessThanOrEqual(4096);
		expect(msgs[1]!.startsWith("<pre>")).toBe(true);
		expect(msgs[2]!.startsWith("<pre>")).toBe(true);
	});

	test("a fence lands the unflushed tail instead of retracting shown text", async () => {
		const { api, msgs } = fakeApi({});
		// Huge interval: only the first delta flushes (lastEdit starts
		// cold) — the bubble shows 3700 chars, the +200 tail is pending.
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 3_600_000 });
		sink.onTextDelta("a".repeat(2500) + "\n\n" + "b".repeat(1198));
		await sleep(0);
		expect(msgs).toEqual(["a".repeat(2500) + "\n\n" + "b".repeat(1198)]);
		// The +200 tail crosses the cap — a fresh chunk pass would snap
		// the window back to the paragraph break at 2500, retracting
		// 1198 shown chars. Shown text wins: the tail is its own window.
		sink.onTextDelta("c".repeat(200));
		await sink.onDone({ kind: "fenced" });
		expect(msgs).toEqual([
			"a".repeat(2500) + "\n\n" + "b".repeat(1198),
			`${"c".repeat(200)}\n\n—\n⏹ superseded`,
		]);
	});

	test("a fence closed inside a window is not carried past it", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		const body = "```\n" + "c".repeat(100) + "\n```\n" + "t".repeat(CHUNK);
		sink.onTextDelta(body);
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(2);
		expect(msgs[0]).toBe(`<pre>${"c".repeat(100)}</pre>\n${"t".repeat(CHUNK - 109)}`);
		// No opener leaked into chunk two — the fence ended in chunk one.
		expect(msgs[1]).toBe("t".repeat(109));
	});

	test("a failed final edit is retried by the drain, not declared done", async () => {
		let edits = 0;
		const msgs: string[] = [];
		const api = {
			sendChatAction: () => Promise.resolve(true),
			sendMessage: async (_chat: number, text: string) => {
				msgs.push(text);
				return { message_id: msgs.length };
			},
			editMessageText: async (_chat: number, id: number, text: string) => {
				edits++;
				// Two transient failures — the drain must keep retrying a
				// stale shown window rather than exit on zero unsent sends.
				if (edits <= 2) throw new Error("transient edit failure");
				msgs[id - 1] = text;
				return true;
			},
		} as unknown as Api;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("a".repeat(3791));
		await sleep(0);
		expect(msgs).toEqual(["a".repeat(3791)]);
		// The error status entry lands at done time — the seam under
		// msg1 moves only in the final flush, so its edit must be
		// drained, not declared done.
		await sink.onDone({ kind: "error", message: "boom" });
		expect(msgs.join("")).toBe("a".repeat(3791) + "\n\n—\n⚠ boom");
	});

	test("a chunk edited to the empty-window ellipsis is not re-edited", async () => {
		let ellipsisEdits = 0;
		const msgs: string[] = [];
		const reactions: number[] = [];
		const api = {
			sendChatAction: () => Promise.resolve(true),
			sendMessage: async (_chat: number, text: string) => {
				msgs.push(text);
				return { message_id: msgs.length };
			},
			editMessageText: async (_chat: number, id: number, text: string) => {
				if (text === "…") ellipsisEdits++;
				msgs[id - 1] = text;
				return true;
			},
			setMessageReaction: async (_chat: number, id: number) => {
				reactions.push(id);
				return true;
			},
		} as unknown as Api;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		// Two long status entries (the hint caps at 60 chars) push the
		// body past the chunk limit — a second message goes out.
		sink.onTextDelta("a".repeat(3700));
		sink.onToolCall("t", { path: "p".repeat(200) });
		sink.onToolCall("t", { path: "p".repeat(200) });
		await sleep(0);
		// Tiny entries roll the long ones out of the last-5 window —
		// the tail shrinks back under the limit and msg2's window empties.
		for (let i = 0; i < 6; i++) sink.onToolCall("t", { path: "p" });
		await sink.onDone({ kind: "completed" });
		expect(msgs[1]).toBe("…");
		// shown already holds "…" — comparing against the rendered value
		// means a later flush sees no diff and would re-edit otherwise.
		expect(ellipsisEdits).toBe(1);
		expect(reactions).toEqual([2]);
	});

	test("permanently failing sends don't make onDone throw", async () => {
		const { api } = fakeApi({ failSends: true });
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("lost");
		await expect(sink.onDone({ kind: "completed" })).resolves.toBeUndefined();
	});

	test("completed turn reacts 🫡 on the last bubble", async () => {
		const { api, msgs, reactions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("a".repeat(CHUNK));
		sink.onTextDelta("tail");
		await sink.onDone({ kind: "completed" });
		expect(msgs.length).toBe(2);
		expect(reactions).toEqual([{ chat: 1, id: 2, emoji: "🫡" }]);
	});

	test("error turn gets no reaction", async () => {
		const { api, reactions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("partial");
		await sink.onDone({ kind: "error", message: "boom" });
		expect(reactions).toEqual([]);
	});

	test("a backlog past the drain budget warns instead of dropping the tail silently", async () => {
		const { api, msgs, reactions } = fakeApi({});
		// editIntervalMs ∞ → nothing sends while streaming; the drain
		// sends one chunk per flush and gets two iterations. Progress is
		// steady (stagnant never trips) — the loop must still announce
		// the dropped tail.
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: Number.POSITIVE_INFINITY,
			typingIntervalMs: 4_000, // the module default, irrelevant here
			maxDrainIterations: 2,
		});
		const captured: string[] = [];
		setLogFile("delivery-drain-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			sink.onTextDelta("a".repeat(CHUNK * 4));
			await sink.onDone({ kind: "completed" });
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		expect(msgs).toHaveLength(3); // two chunks out, two dropped, plus the truncation notice
		expect(msgs[2]).toContain("truncated");
		expect(reactions).toEqual([]); // no 🫡 on an unfinished drain
		const gaveUp = captured
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((l) => l.msg === "delivery gave up on unsent chunks");
		expect(gaveUp).toHaveLength(1);
		expect(gaveUp[0]).toMatchObject({ level: "warn", conversation: "dm:1", unsent: 2 });
	});

	test("a drain that gives up tells the chat the reply was truncated", async () => {
		const { api, msgs, reactions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: Number.POSITIVE_INFINITY,
			typingIntervalMs: 4_000,
			maxDrainIterations: 2,
		});
		sink.onTextDelta("a".repeat(CHUNK * 4));
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(3); // two chunks out + the truncation notice
		expect(msgs[2]).toContain("truncated");
		expect(reactions).toEqual([]);
	});

	test("a completed turn that renders empty warns with the conversation id", async () => {
		// An empty final message warns — the delivery contract sanctions
		// a short message for errors only, never an invented bubble.
		const { api, msgs } = fakeApi({});
		const captured: string[] = [];
		setLogFile("delivery-empty-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await sink.onDone({ kind: "completed" });
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		expect(msgs).toEqual([]);
		const empties = captured
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((l) => l.msg === "completed turn rendered empty");
		expect(empties).toHaveLength(1);
		expect(empties[0]).toMatchObject({ level: "warn", conversation: "dm:1", chat: 1 });
	});

	test("a completed plain turn logs its delivery with the send target", async () => {
		// The log bar: a screenshot plus the log file must name the chat
		// and thread the reply landed in.
		const { api, msgs } = fakeApi({});
		const topic: Conversation = { ...conv, id: "topic:1:7", threadId: 7 };
		const captured: string[] = [];
		setLogFile("delivery-plain-boundary-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			const sink = makeDeliverySink(api, topic, { editIntervalMs: 0 });
			sink.onTextDelta("landed");
			await sink.onDone({ kind: "completed" });
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		expect(msgs).toEqual(["landed"]);
		const delivered = captured
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((l) => l.msg === "delivered plain");
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({
			level: "info",
			conversation: "topic:1:7",
			chat: 1,
			thread: 7,
			messages: 1,
		});
	});

	test("a voice-mode turn that renders empty warns instead of going silent", async () => {
		const { api, msgs, voices } = fakeApi({});
		const synthesized: string[] = [];
		const captured: string[] = [];
		setLogFile("delivery-empty-voice-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			const sink = makeDeliverySink(api, conv, {
				editIntervalMs: 0,
				voice: {
					voiceMode: true,
					synthesize: async (t: string) => {
						synthesized.push(t);
						return [];
					},
				},
			});
			await sink.onDone({ kind: "completed" });
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		expect(msgs).toEqual([]);
		expect(voices).toEqual([]);
		expect(synthesized).toEqual([]); // nothing to speak — no synthesis call
		const empties = captured
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((l) => l.msg === "completed turn rendered empty");
		expect(empties).toHaveLength(1);
		expect(empties[0]).toMatchObject({ level: "warn", conversation: "dm:1", chat: 1 });
	});

	test("configured text delivery stamps a speak button and records every landed bubble", async () => {
		const { api, markups } = fakeApi({});
		const recorded: Array<{ conv: string; messageId: number; seq: number }> = [];
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: false,
				synthesize: async () => [],
			},
			deliveries: {
				lastEntry: () => ({ seq: 42, message: { id: "r1", role: "assistant", parts: [] } }),
				recordDelivery: (convId, messageId, seq) =>
					recorded.push({ conv: convId, messageId, seq }),
			},
		});
		sink.onTextDelta("a".repeat(CHUNK) + "tail");
		await sink.onDone({ kind: "completed" });
		expect(markups).toEqual([
			{ reply_markup: { inline_keyboard: [[{ text: "🔊", callback_data: SPEAK_CALLBACK }]] } },
		]);
		// Both chunks of the split reply bind to the one reply event —
		// a tap on either resolves the full text.
		expect(recorded).toEqual([
			{ conv: "dm:1", messageId: 1, seq: 42 },
			{ conv: "dm:1", messageId: 2, seq: 42 },
		]);
	});

	test("a completed reply stamps the rating row — payload carries conv + anchor", async () => {
		const { api, markups } = fakeApi({});
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			rating: {
				lastReplyAnchor: () => 7,
			},
		});
		sink.onTextDelta("answer");
		await sink.onDone({ kind: "completed" });
		expect(markups).toEqual([
			{
				reply_markup: {
					inline_keyboard: [
						[
							{ text: "👍", callback_data: "rate:up|dm:1|7" },
							{ text: "👎", callback_data: "rate:down|dm:1|7" },
						],
					],
				},
			},
		]);
	});

	test("rating and 🔊 share one row in one keyboard edit — neither erases the other", async () => {
		const { api, markups } = fakeApi({});
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: { voiceMode: false, synthesize: async () => [] },
			rating: { lastReplyAnchor: () => 7 },
		});
		sink.onTextDelta("answer");
		await sink.onDone({ kind: "completed" });
		expect(markups).toEqual([
			{
				reply_markup: {
					inline_keyboard: [
						[
							{ text: "👍", callback_data: "rate:up|dm:1|7" },
							{ text: "👎", callback_data: "rate:down|dm:1|7" },
							{ text: "🔊", callback_data: SPEAK_CALLBACK },
						],
					],
				},
			},
		]);
	});

	test("a landed reply with no user anchor still gets the row — x payload", async () => {
		const { api, markups } = fakeApi({});
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			rating: {
				lastReplyAnchor: () => null,
			},
		});
		sink.onTextDelta("answer");
		await sink.onDone({ kind: "completed" });
		expect(markups).toEqual([
			{
				reply_markup: {
					inline_keyboard: [
						[
							{ text: "👍", callback_data: "rate:up|dm:1|x" },
							{ text: "👎", callback_data: "rate:down|dm:1|x" },
						],
					],
				},
			},
		]);
	});

	test("a turn's error is said once when a second message joined it", async () => {
		const { api, msgs } = fakeApi({});
		const head = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		const joined = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		const done = { kind: "error", message: "boom" } as const;
		await head.onDone(done);
		await joined.onDone(done);
		expect(msgs).toEqual([expect.stringContaining("⚠ boom")]);
	});

	test("a model fallback is announced once when a second message joined the turn", async () => {
		const { api, msgs } = fakeApi({});
		const head = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		const joined = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		head.onTextDelta("the answer");
		const done: TurnDone = {
			kind: "completed",
			fallback: { servedBy: "b/two", misses: [{ ref: "a/one", reason: "quota exhausted" }] },
		};
		await head.onDone(done);
		await joined.onDone(done);
		expect(msgs).toHaveLength(1);
		expect(msgs[0]).toContain("the answer");
	});

	test("a stopped turn still tells each joined message it was not answered", async () => {
		const { api, msgs } = fakeApi({});
		const head = makeDeliverySink(api, conv, { editIntervalMs: 0, replyTo: 1 });
		const joined = makeDeliverySink(api, conv, { editIntervalMs: 0, replyTo: 2 });
		const done = { kind: "fenced" } as const;
		await head.onDone(done);
		await joined.onDone(done);
		expect(msgs).toHaveLength(2);
	});

	test("error and fenced turns stamp no rating row", async () => {
		const { api, markups } = fakeApi({});
		const rating = { lastReplyAnchor: () => 7 };
		const first = makeDeliverySink(api, conv, { editIntervalMs: 0, rating: rating });
		first.onTextDelta("partial");
		await first.onDone({ kind: "error", message: "boom" });
		const second = makeDeliverySink(api, conv, { editIntervalMs: 0, rating: rating });
		second.onTextDelta("partial");
		await second.onDone({ kind: "fenced" });
		expect(markups).toEqual([]);
	});

	test("voice mode skips streamed text and sends synthesized ogg chunks", async () => {
		const { api, msgs, voices } = fakeApi({});
		const spoken: string[] = [];
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async (text) => {
					spoken.push(text);
					return [new Uint8Array([1]), new Uint8Array([2])];
				},
			},
		});
		sink.onTextDelta("**hello**");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual([]);
		expect(spoken).toEqual(["hello"]);
		expect(voices).toHaveLength(2);
	});

	test("a rejected voice send fails its caller instead of claiming delivery", async () => {
		const { api } = fakeApi({});
		api.sendVoice = async () => {
			throw new Error("voice send failed");
		};
		const sink = makeDeliverySink(api, conv, {});
		await expect(sink.onVoiceNote!(new Uint8Array([1]))).rejects.toThrow("voice send failed");
		await sink.onDone({ kind: "fenced" });
	});

	test("a queued voice-mode error notice cannot send after authority is revoked", async () => {
		const { api, msgs } = fakeApi({});
		let authoritative = true;
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => [],
			},
		});
		sink.setAuthorityCheck?.(() => authoritative);
		const done = sink.onDone({ kind: "error", message: "failed" });
		authoritative = false;
		await done;
		expect(msgs).toEqual([]);
	});

	test("voice-mode send failure falls back in Telegram-sized text chunks", async () => {
		const { api, msgs } = fakeApi({});
		api.sendVoice = async () => {
			throw new Error("voice send failed");
		};
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => [new Uint8Array([1])],
			},
		});
		const text = "x".repeat(CHUNK + 100);
		sink.onTextDelta(text);
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(2);
		expect(msgs.join("")).toBe(text);
	});

	test("an epoch change during synthesis fences the voice reply", async () => {
		const { api, msgs, voices } = fakeApi({});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let authoritative = true;
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async () => {
					await gate;
					return [new Uint8Array([1])];
				},
			},
		});
		sink.setAuthorityCheck?.(() => authoritative);
		sink.onTextDelta("hello");
		const done = sink.onDone({ kind: "completed" });
		authoritative = false;
		release();
		await done;
		expect(msgs).toEqual([]);
		expect(voices).toEqual([]);
	});

	test("a benign 'message is not modified' edit counts as success — 🫡 still lands", async () => {
		const msgs: string[] = [];
		const reactions: Array<{ id: number; emoji: string }> = [];
		const api = {
			sendChatAction: () => Promise.resolve(true),
			sendMessage: async (_chat: number, text: string) => {
				msgs.push(text);
				return { message_id: msgs.length };
			},
			editMessageText: async () => {
				// Telegram 400s when the edit changes nothing — it must
				// not wedge the drain or skip the end-marker reaction.
				throw new Error(
					"Call to 'editMessageText' failed! (400: Bad Request: message is not modified)",
				);
			},
			setMessageReaction: async (_chat: number, id: number, reaction: Array<{ emoji: string }>) => {
				reactions.push({ id, emoji: reaction[0]!.emoji });
				return true;
			},
		} as unknown as Api;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("a".repeat(3791));
		await sleep(0);
		expect(msgs).toEqual(["a".repeat(3791)]);
		// The status tail moves msg1's window at done time — the benign
		// 400 must clear as success, not stagnate the drain and skip the 🫡.
		sink.onToolCall("t", { path: "p" });
		await sink.onDone({ kind: "completed" });
		expect(reactions).toEqual([{ id: 1, emoji: "🫡" }]);
	});

	test("overlapping speak syntheses keep independent recording indicators", async () => {
		// Parallel speak calls open overlapping synthesis windows on one
		// sink — a shared recording handle would orphan all but the newest
		// interval, let a stopper clear another window's, and resume
		// typing while a synthesis is still live.
		const actions: string[] = [];
		const api = {
			sendChatAction: async (_chat: number, action: string) => {
				actions.push(action);
				return true;
			},
		} as unknown as Api;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, typingIntervalMs: 2 });
		await sleep(3);
		expect(actions[0]).toBe("typing"); // construction's immediate ping
		expect(actions.every((a) => a === "typing")).toBe(true);

		const stopA = sink.onVoiceSynthesisStart!();
		const stopB = sink.onVoiceSynthesisStart!();
		stopB(); // B ends while A is still synthesizing
		actions.length = 0;
		await sleep(12);
		expect(actions.length).toBeGreaterThan(0);
		expect(actions.every((a) => a === "record_voice")).toBe(true);

		stopA();
		actions.length = 0;
		await sleep(12);
		expect(actions).toContain("typing");

		await sink.onDone({ kind: "completed" });
		actions.length = 0;
		await sleep(12);
		// Terminal sink — no orphaned record_voice, no ghost typing.
		expect(actions).toEqual([]);
	});

	// Telegram clears the chat action when a real message lands — every
	// mid-turn send must re-ping immediately or the indicator dies. The
	// interval here is 60 s: any "typing" below is a re-ping, never the
	// tick.
	test("a mid-turn voice note re-pings typing immediately", async () => {
		const { api, actions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, typingIntervalMs: 60_000 });
		actions.length = 0; // drop construction's immediate ping
		await sink.onVoiceNote!(new Uint8Array([1]));
		await sleep(0);
		// record_voice announces the note; typing re-pings on its landing.
		expect(actions).toEqual(["record_voice", "typing"]);
	});

	test("a mid-turn send inside a synthesis window never stomps record_voice with typing", async () => {
		const { api, actions, voices } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, typingIntervalMs: 60_000 });
		const stop = sink.onVoiceSynthesisStart!();
		actions.length = 0; // construction ping + synthesis-start record_voice
		await sink.onVoiceNote!(new Uint8Array([1]));
		await sleep(0);
		expect(voices).toHaveLength(1); // the note landed — its re-ping was gated
		expect(actions.every((a) => a === "record_voice")).toBe(true);
		stop();
		await sink.onDone({ kind: "completed" });
	});

	test("a landed chunk re-pings typing while the turn continues", async () => {
		const { api, actions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, typingIntervalMs: 60_000 });
		actions.length = 0;
		sink.onTextDelta("a".repeat(CHUNK + 10));
		await sleep(0);
		expect(actions).toEqual(["typing"]);
	});

	test("finalize sends after onDone ghost no typing", async () => {
		const { api, actions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, typingIntervalMs: 60_000 });
		sink.onTextDelta("a".repeat(CHUNK + 10));
		await sleep(0);
		actions.length = 0;
		sink.onTextDelta(" tail");
		await sink.onDone({ kind: "completed" });
		// The drain's post-done send must not resurrect the indicator on
		// a finished turn.
		expect(actions).toEqual([]);
	});

	test("isNotModifiedError matches grammy 400 shapes", () => {
		expect(isNotModifiedError(new Error("400: Bad Request: message is not modified"))).toBe(true);
		expect(
			isNotModifiedError({ description: "Bad Request: message is not modified", error_code: 400 }),
		).toBe(true);
		expect(isNotModifiedError(new Error("transient edit failure"))).toBe(false);
	});

	test("isMessageGoneError matches the phrase only at 400 — other codes stay loud", () => {
		expect(isMessageGoneError(new Error("400: Bad Request: message to edit not found"))).toBe(true);
		expect(
			isMessageGoneError({ description: "Bad Request: message not found", error_code: 400 }),
		).toBe(true);
		// A structured non-400 carrying the words (wrapped proxy error,
		// 502 page) is a different failure class — the sink must not die.
		expect(
			isMessageGoneError({ description: "upstream: message not found", error_code: 502 }),
		).toBe(false);
		expect(isMessageGoneError(new Error("socket hangup"))).toBe(false);
	});

	test("fenced completion stamps an existing bubble even if the authority check still passes", async () => {
		const { api, msgs, reactions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("visible");
		await sleep(0);
		sink.onTextDelta(" queued");
		await sink.onDone({ kind: "fenced" });
		// The stamp flushes the pending delta — the queued text rides the
		// superseded edit instead of vanishing.
		expect(msgs).toEqual(["visible queued\n\n—\n⏹ superseded"]);
		expect(reactions).toEqual([]);
	});

	test("a queued send loses authority before execution — no new bubble or drain retry", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let live = true;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("stale");
		live = false; // before the serialized send starts
		await sink.onDone({ kind: "fenced" });
		expect(msgs).toEqual([]);
		expect(reactions).toEqual([]);
	});

	test("fencing lands the pending tail as its own bubble and stamps the last one", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let live = true;
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("partial");
		await sleep(0); // first bubble is visible
		sink.onTextDelta(" stale"); // edit queued, not yet executed
		sink.onTextDelta("x".repeat(CHUNK)); // tail a window boundary away
		live = false;
		await sink.onDone({ kind: "fenced" });
		// Shown text is never edited back — the pending tail goes out as
		// its own window and the stamp marks the last bubble.
		expect(msgs).toEqual([
			`${"partial stale"}${"x".repeat(CHUNK - 13)}`,
			`${"x".repeat(13)}\n\n—\n⏹ superseded`,
		]);
		expect(reactions).toEqual([]);
	});

	test("authority loss during final drain does not retry fenced chunks", async () => {
		const { api, msgs, reactions } = fakeApi({});
		let live = true;
		const originalSend = api.sendMessage.bind(api);
		api.sendMessage = async (...args) => {
			const result = await originalSend(...args);
			live = false; // first send lands, before the next drain pass
			return result;
		};
		const sink = makeDeliverySink(api, conv, { editIntervalMs: Number.POSITIVE_INFINITY });
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("a".repeat(CHUNK * 2));
		await sink.onDone({ kind: "completed" });
		// The unsent second window still lands — the stamp marks the
		// last bubble, not the one that went out before authority fell.
		expect(msgs).toEqual(["a".repeat(CHUNK), `a{"x"}`.length === 0 ? "" : "a".repeat(CHUNK) + "\n\n—\n⏹ superseded"]);
		expect(reactions).toEqual([]);
	});

	test("queued completion button is fenced after an in-flight reaction", async () => {
		const { api, msgs, markups } = fakeApi({});
		let live = true;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reactionStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			reactionStarted = resolve;
		});
		api.setMessageReaction = async () => {
			reactionStarted();
			await gate;
			return true;
		};
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: false,
				synthesize: async () => [],
			},
		});
		sink.setAuthorityCheck?.(() => live);
		sink.onTextDelta("partial");
		const done = sink.onDone({ kind: "completed" });
		await started;
		live = false;
		release();
		await done;
		expect(markups).toEqual([]);
		expect(msgs).toEqual(["partial\n\n—\n⏹ superseded"]);
	});
});

describe("delivery files", () => {
	function fileApi(fail?: { photo?: boolean; document?: boolean; group?: boolean | "timeout" }) {
		const photos: Array<{ caption?: string }> = [];
		const documents: Array<{ caption?: string }> = [];
		const mediaGroups: Array<{ files: number; captions: Array<string | undefined> }> = [];
		let groupAttempts = 0;
		const api = {
			sendChatAction: () => Promise.resolve(true),
			sendMessage: async () => ({ message_id: 1 }),
			editMessageText: async () => true,
			sendPhoto: async (_chat: number, _photo: unknown, other?: { caption?: string }) => {
				if (fail?.photo) throw new Error("sendPhoto wedged");
				photos.push({ ...(other?.caption !== undefined ? { caption: other.caption } : {}) });
				return { message_id: 10 + photos.length };
			},
			sendDocument: async (_chat: number, _doc: unknown, other?: { caption?: string }) => {
				if (fail?.document) throw new Error("sendDocument wedged");
				documents.push({ ...(other?.caption !== undefined ? { caption: other.caption } : {}) });
				return { message_id: 20 + documents.length };
			},
			sendMediaGroup: async (_chat: number, media: Array<{ caption?: string }>) => {
				groupAttempts++;
				if (fail?.group === true) throw new Error("sendMediaGroup wedged");
				if (fail?.group === "timeout") throw new TelegramTimeoutError("sendMediaGroup", 30_000);
				mediaGroups.push({
					files: media.length,
					captions: media.map((m) => m.caption),
				});
				return media.map((_, i) => ({ message_id: 30 + mediaGroups.length * 10 + i }));
			},
			setMessageReaction: async () => true,
		} as unknown as Api;
		return { api, photos, documents, mediaGroups, groupAttempts: () => groupAttempts };
	}

	function pngFile(dir: string): string {
		// Minimal PNG head: signature + IHDR dims — enough for magic sniffing.
		const head = Buffer.alloc(24);
		head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		head.writeUInt32BE(2, 16);
		head.writeUInt32BE(3, 20);
		const f = join(dir, "chart.png");
		writeFileSync(f, head);
		return f;
	}

	test("an image goes as a photo preview", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, documents } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 50 });
			await sink.onFile!({ path: pngFile(dir), filename: "chart.png" });
			expect(photos).toHaveLength(1);
			expect(documents).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// Joins are synchronous (the stat lives in the batch link), so
	// onDone's post-drain flush sends exactly the burst — no fs race.
	async function settledBurst(
		sink: ReturnType<typeof makeDeliverySink>,
		files: OutgoingFile[],
	): Promise<PromiseSettledResult<void>[]> {
		const pending = files.map((f) => sink.onFile!(f));
		const done = sink.onDone({ kind: "completed" });
		const results = await Promise.allSettled([...pending, done]);
		return results.slice(0, files.length);
	}

	test("a burst of photos rides one sendMediaGroup, captions per item", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, documents, mediaGroups } = fileApi();
			// A huge window makes the onDone flush the only one — no
			// timer race against real fs stat latencies.
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			await settledBurst(sink, [
				{ path: pngFile(dir), filename: "a.png" },
				{ path: pngFile(dir), filename: "b.png", caption: "second" },
				{ path: pngFile(dir), filename: "c.png" },
			]);
			expect(mediaGroups).toEqual([{ files: 3, captions: [undefined, "second", undefined] }]);
			expect(photos).toHaveLength(0);
			expect(documents).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a document in the burst stays solo and doesn't join the album", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const pdf = join(dir, "report.pdf");
			writeFileSync(pdf, "pdf-bytes");
			const { api, photos, documents, mediaGroups } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			await settledBurst(sink, [
				{ path: pngFile(dir), filename: "a.png" },
				{ path: pdf, filename: "report.pdf" },
				{ path: pngFile(dir), filename: "b.png" },
			]);
			expect(mediaGroups).toEqual([{ files: 2, captions: [undefined, undefined] }]);
			expect(documents).toHaveLength(1);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed album degrades to solo photo sends", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, mediaGroups, groupAttempts } = fileApi({ group: true });
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			await settledBurst(sink, [
				{ path: pngFile(dir), filename: "a.png" },
				{ path: pngFile(dir), filename: "b.png" },
			]);
			expect(groupAttempts()).toBe(1);
			expect(mediaGroups).toHaveLength(0);
			expect(photos).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a second album's failure resends only that group — delivered groups never go twice", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, mediaGroups } = fileApi();
			let attempt = 0;
			api.sendMediaGroup = (async (_chat: number, media: ReadonlyArray<{ caption?: string }>) => {
				attempt++;
				if (attempt === 2) throw new Error("sendMediaGroup wedged");
				mediaGroups.push({
					files: media.length,
					captions: media.map((m) => m.caption),
				});
				return media.map((_, i) => ({ message_id: 100 + i }));
			}) as unknown as typeof api.sendMediaGroup;
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			const results = await settledBurst(
				sink,
				Array.from({ length: 12 }, (_, i) => ({
					path: pngFile(dir),
					filename: `${i}.png`,
				})),
			);
			expect(attempt).toBe(2);
			// Delivered groups never resend — only the failed group's
			// files degrade to solo sends.
			expect(mediaGroups).toEqual([{ files: 10, captions: Array(10).fill(undefined) }]);
			expect(photos).toHaveLength(2);
			for (const r of results.slice(0, 10)) expect(r.status).toBe("fulfilled");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a lone photo timeout reports uncertain — never a second send attempt", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api } = fileApi();
			let photoAttempts = 0;
			api.sendPhoto = async () => {
				photoAttempts++;
				throw new TelegramTimeoutError("sendPhoto", 30_000);
			};
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			const results = await settledBurst(sink, [{ path: pngFile(dir), filename: "a.png" }]);
			// The upload may be live — one attempt, one uncertain verdict,
			// never a retry.
			expect(photoAttempts).toBe(1);
			expect(results[0]!.status).toBe("rejected");
			if (results[0]!.status === "rejected")
				expect(results[0]!.reason).toBeInstanceOf(DeliveryUncertainError);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("authority lost mid-burst fences the next album — nothing more sends", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, mediaGroups } = fileApi();
			let revoke: (() => void) | null = null;
			api.sendMediaGroup = (async (_chat: number, media: ReadonlyArray<{ caption?: string }>) => {
				mediaGroups.push({
					files: media.length,
					captions: media.map((m) => m.caption),
				});
				revoke?.();
				return media.map((_, i) => ({ message_id: 100 + i }));
			}) as unknown as typeof api.sendMediaGroup;
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			// /stop lands while the first album is in flight.
			revoke = () => sink.setAuthorityCheck?.(() => false);
			await settledBurst(
				sink,
				Array.from({ length: 12 }, (_, i) => ({
					path: pngFile(dir),
					filename: `${i}.png`,
				})),
			);
			expect(mediaGroups).toEqual([{ files: 10, captions: Array(10).fill(undefined) }]);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a group timeout fails every file as uncertain", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, mediaGroups, groupAttempts } = fileApi({ group: "timeout" });
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, mediaGroupWindowMs: 60_000 });
			const results = await settledBurst(sink, [
				{ path: pngFile(dir), filename: "a.png" },
				{ path: pngFile(dir), filename: "b.png" },
			]);
			expect(groupAttempts()).toBe(1);
			expect(mediaGroups).toHaveLength(0);
			expect(photos).toHaveLength(0); // never resent — the album may be live
			for (const r of results) {
				expect(r.status).toBe("rejected");
				if (r.status === "rejected") expect(r.reason).toBeInstanceOf(DeliveryUncertainError);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a non-image goes as a document, caption carried", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "report.pdf");
			writeFileSync(f, "pdf-bytes");
			const { api, photos, documents } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await sink.onFile!({ path: f, filename: "report.pdf", caption: "here you go" });
			expect(documents).toEqual([{ caption: "here you go" }]);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("as_file forces a document even for an image", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, photos, documents } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await sink.onFile!({ path: pngFile(dir), filename: "chart.png", asFile: true });
			expect(documents).toHaveLength(1);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a GIF goes as a document — sendPhoto strips animation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "loop.gif");
			// Minimal GIF head: the "GIF8" magic is all the sniffer needs.
			writeFileSync(f, Buffer.from("GIF89a"));
			const { api, photos, documents } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await sink.onFile!({ path: f, filename: "loop.gif" });
			expect(documents).toHaveLength(1);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed document send rejects onFile — no false success for send_file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "report.pdf");
			writeFileSync(f, "pdf-bytes");
			const { api, photos } = fileApi({ document: true });
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await expect(sink.onFile!({ path: f, filename: "report.pdf" })).rejects.toThrow(
				"sendDocument wedged",
			);
			expect(photos).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a file-send timeout marks the sink uncertain, notices, and fences the rest", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "report.pdf");
			writeFileSync(f, "pdf-bytes");
			const { api } = fileApi();
			const sent: string[] = [];
			const reactions: number[] = [];
			const originalSend = api.sendMessage.bind(api);
			api.sendMessage = async (...args) => {
				sent.push(args[1]!);
				return originalSend(...args);
			};
			api.setMessageReaction = async (_chat: number, id: number) => {
				reactions.push(id);
				return true;
			};
			// The upload request was abandoned by its timeout — it may still land.
			api.sendDocument = async () => {
				throw new TelegramTimeoutError("sendDocument", 30_000);
			};
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			// The tool sees the ambiguity made explicit — a bare timeout
			// could read as "didn't arrive — resend it".
			await expect(sink.onFile!({ path: f, filename: "report.pdf" })).rejects.toBeInstanceOf(
				DeliveryUncertainError,
			);
			// Uncertainty fences the turn's remaining output — no text,
			// no completion reaction, just the distinct notice.
			sink.onTextDelta("tail that must not go out");
			await sink.onDone({ kind: "completed" });
			expect(sent).toEqual(["⚠ Delivery uncertain—check Telegram before retrying."]);
			expect(reactions).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed photo send rejects onFile too", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const { api, documents } = fileApi({ photo: true });
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await expect(sink.onFile!({ path: pngFile(dir), filename: "chart.png" })).rejects.toThrow(
				"sendPhoto wedged",
			);
			expect(documents).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed file send leaves the chain usable — later sends still go out", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "a.txt");
			writeFileSync(f, "data");
			let failOnce = true;
			const sent: number[] = [];
			const api = {
				sendChatAction: () => Promise.resolve(true),
				sendMessage: async () => ({ message_id: 1 }),
				editMessageText: async () => true,
				sendDocument: async () => {
					if (failOnce) {
						failOnce = false;
						throw new Error("sendDocument wedged");
					}
					sent.push(1);
					return { message_id: 21 };
				},
				setMessageReaction: async () => true,
			} as unknown as Api;
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			await expect(sink.onFile!({ path: f, filename: "a.txt" })).rejects.toThrow(
				"sendDocument wedged",
			);
			// The send chain must survive a rejection.
			await sink.onFile!({ path: f, filename: "a.txt" });
			expect(sent).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a fenced turn sends nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-delivery-file-"));
		try {
			const f = join(dir, "a.txt");
			writeFileSync(f, "data");
			const { api, photos, documents } = fileApi();
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			sink.setAuthorityCheck?.(() => false);
			await sink.onFile!({ path: f, filename: "a.txt" });
			expect(photos).toHaveLength(0);
			expect(documents).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("channel guard", () => {
	// app/<id> has no chat — a routing bug must throw here, never
	// silently address the chat_id 0 filler.
	test("an app conversation cannot get a telegram sink", () => {
		const { api, msgs } = fakeApi({});
		expect(() =>
			makeDeliverySink(api, { ...conv, id: "app/chat-01", chatId: 0 }, { editIntervalMs: 0 }),
		).toThrow("app conversation");
		expect(msgs).toHaveLength(0);
	});
});

// A loop-cut answer is degraded goods — the stamp rides the reply
// itself.
describe("forced-completion stamp", () => {
	const TAIL = "\n\n—\n";

	test("each landing kind stamps the reply's last bubble", async () => {
		const cases: { forced: "repeat" | "watchdog" | "context"; stamp: string }[] = [
			{ forced: "repeat", stamp: "⚠ loop detector — answer forced" },
			{ forced: "watchdog", stamp: "⚠ loop watchdog — answer forced" },
			{ forced: "context", stamp: "⚠ context nearly full — answer forced" },
		];
		for (const { forced, stamp } of cases) {
			const { api, msgs } = fakeApi({});
			const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
			sink.onTextDelta("the wrapped answer");
			await sleep(0);
			await sink.onDone({ kind: "completed", forced });
			expect(msgs).toEqual([`the wrapped answer${TAIL}${stamp}`]);
		}
	});

	test("a fallback-served reply names who served and why the others didn't", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("answer from the fallback");
		await sleep(0);
		await sink.onDone({
			kind: "completed",
			fallback: {
				servedBy: "zai/glm-5.3",
				misses: [{ ref: "codex/gpt-6.1-terra", reason: "quota exhausted" }],
			},
		});
		expect(msgs).toEqual([
			`answer from the fallback${TAIL}via zai/glm-5.3 — codex/gpt-6.1-terra: quota exhausted`,
		]);
	});

	test("natural completion adds no stamp", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("plain answer");
		await sleep(0);
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["plain answer"]);
	});

	test("voice mode ships the stamp as its own notice line — never spoken", async () => {
		const { api, msgs, voices } = fakeApi({});
		const sink = makeDeliverySink(api, conv, {
			editIntervalMs: 0,
			voice: {
				voiceMode: true,
				synthesize: async (text: string) => {
					// The spoken payload must not carry the stamp.
					expect(text).not.toContain("answer forced");
					return [new Uint8Array([1])];
				},
			},
		});
		sink.onTextDelta("spoken answer");
		await sink.onDone({ kind: "completed", forced: "repeat" });
		expect(voices).toEqual([1]);
		expect(msgs).toEqual(["⚠ loop detector — answer forced"]);
	});
});

describe("telegram HTML", () => {
	// A topic conversation — the plain path must render the same in
	// groups and topics as it does in DMs.
	const topic: Conversation = { ...conv, id: "topic:-100:7", chatId: -100, threadId: 7 };

	test("group replies render markdown as Telegram HTML", async () => {
		const { api, msgs, calls } = fakeApi({});
		const sink = makeDeliverySink(api, topic, { editIntervalMs: 0 });
		sink.onTextDelta("**bold** and `x<y` [link](https://e.example)");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual([
			'<b>bold</b> and <code>x&lt;y</code> <a href="https://e.example">link</a>',
		]);
		expect(calls).toEqual([
			{
				kind: "send",
				text: '<b>bold</b> and <code>x&lt;y</code> <a href="https://e.example">link</a>',
				parseMode: "HTML",
			},
		]);
	});

	test("a rejected HTML send retries the chunk raw and stays raw", async () => {
		const { api, msgs, calls } = fakeApi({ rejectEntities: true });
		const sink = makeDeliverySink(api, topic, { editIntervalMs: 0 });
		sink.onTextDelta("**kept literal**");
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["**kept literal**"]);
		const sends = calls.filter((c) => c.kind === "send");
		expect(sends).toHaveLength(1);
		expect(sends[0]!.parseMode).toBeUndefined();
	});

	test("a code fence split across chunks stays monospace on both sides", async () => {
		const { api, msgs, calls } = fakeApi({});
		const sink = makeDeliverySink(api, topic, { editIntervalMs: 0 });
		sink.onTextDelta(`\`\`\`js\n${"x".repeat(CHUNK)}\nafter\n\`\`\``);
		await sink.onDone({ kind: "completed" });
		expect(msgs).toHaveLength(2);
		expect(msgs[0]!.endsWith("</pre>")).toBe(true);
		expect(msgs[0]!).toContain('<code class="language-js">');
		expect(msgs[1]!.startsWith("<pre><code class=\"language-js\">")).toBe(true);
		expect(msgs[1]!).toContain("after");
		expect(calls.every((c) => c.parseMode === "HTML")).toBe(true);
	});

	test("markup over 4096 still sends as HTML — the cap is the parsed text", async () => {
		const { api, msgs, calls } = fakeApi({});
		const sink = makeDeliverySink(api, topic, { editIntervalMs: 0 });
		// Every < escapes to &lt; — the markup is far over 4096 but the
		// text Telegram counts after entity parsing is the 3800 chars.
		sink.onTextDelta("<".repeat(CHUNK));
		await sink.onDone({ kind: "completed" });
		expect(msgs).toEqual(["&lt;".repeat(CHUNK)]);
		expect(calls.filter((c) => c.kind === "send").every((c) => c.parseMode === "HTML")).toBe(
			true,
		);
	});

	test("a tool call while a fence is open adds no stray marker", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("Here is the code:\n```\nlet a = 1;");
		sink.onToolCall("bash", { command: "ls -la" });
		await sink.onDone({ kind: "completed" });
		const last = msgs[msgs.length - 1]!;
		// The code block closes in HTML before the status line, the
		// status shows verbatim, and no fence marker leaks after it.
		expect(last).toContain("<pre>");
		expect(last.indexOf("</pre>")).toBeLessThan(last.indexOf("⚙ bash ls -la"));
		expect(last).toContain("⚙ bash ls -la");
		expect(last).not.toContain("```");
	});

	test("a code-heavy window sends HTML — parsed text is what Telegram caps", async () => {
		const { api, msgs, calls } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("```html\n" + "<div><span>a & b</span></div>\n".repeat(110) + "```");
		await sink.onDone({ kind: "completed" });
		expect(msgs.join("")).toContain("&lt;div&gt;");
		expect(calls.filter((c) => c.kind === "send").every((c) => c.parseMode === "HTML")).toBe(
			true,
		);
	});

	test("a tool-status line is escaped raw text, never markdown", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		sink.onTextDelta("working");
		sink.onToolCall("bash", { command: 'find . -name "*.ts" -o -name "*.tsx"' });
		await sink.onDone({ kind: "completed" });
		// The command shows verbatim — no italics eat the glob stars.
		expect(msgs.join("")).toContain('⚙ bash find . -name "*.ts" -o -name "*.tsx"');
		expect(msgs.join("")).not.toContain("<i>");
	});
});

describe("drop acknowledgement", () => {
	test("a fenced turn that never streamed sends one ack replying to the user's message", async () => {
		const { api, msgs, sendOptions } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, replyTo: 42 });
		await sink.onDone({ kind: "fenced" });
		expect(msgs).toEqual([
			"⏹ Stopped before I answered — your message is kept in history.",
		]);
		expect(sendOptions).toEqual([{ reply_parameters: { message_id: 42 } }]);
	});

	test("a fenced turn that did stream keeps the superseded stamp — no extra ack", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0, replyTo: 42 });
		sink.onTextDelta("partial");
		await sleep(0);
		await sink.onDone({ kind: "fenced" });
		expect(msgs).toEqual(["partial\n\n—\n⏹ superseded"]);
	});

	test("a fenced turn with no triggering message stays silent", async () => {
		const { api, msgs } = fakeApi({});
		const sink = makeDeliverySink(api, conv, { editIntervalMs: 0 });
		await sink.onDone({ kind: "fenced" });
		expect(msgs).toEqual([]);
	});
});
