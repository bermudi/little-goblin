import { describe, expect, test } from "bun:test";
import type { Message } from "../message.ts";
import type { Conversation } from "../conversation-read.ts";
import { ProviderContentFilterError, ProviderError } from "../agent/provider-errors.ts";
import {
	ContextOverflowError,
	failureFromStream,
	type OverflowDeps,
	overflowHoldable,
	PreemptCompactError,
	preemptArm,
	recoverFromOverflow,
	type StreamFailure,
	type TurnRecovery,
	terminalFailureMessage,
	transportFailureText,
} from "./overflow.ts";
import type { LoopTurnState } from "./state.ts";
import { openLive, type LiveChunks } from "./live-wire.ts";

const conv = (epoch: number, id = "dm:1"): Conversation => ({
	id,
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
	epoch,
	createdAt: "2026-01-01T00:00:00Z",
});

const loop: LoopTurnState = {
	detector: { records: [], warned: [] },
	watchdogRing: [],
	watchdogStrikes: 0,
	completedCalls: 0,
	modelCalls: 0,
	warnings: [],
	cutKind: null,
	forcedKind: null,
};

const partialWith = (...parts: Message["parts"]): Message => ({
	id: "a1",
	role: "assistant",
	parts,
});

const failureOf = (partial: Message | null): ContextOverflowError =>
	new ContextOverflowError(
		partial,
		true,
		["probe"],
		[
			{
				id: "c1",
				entry: {
					tool: "probe",
					args: "{}",
					result: "r",
					ok: true,
				},
			},
		],
		loop,
	);

const preemptOf = (partial: Message | null): PreemptCompactError =>
	new PreemptCompactError(
		partial,
		true,
		["probe"],
		[
			{
				id: "c1",
				entry: {
					tool: "probe",
					args: "{}",
					result: "r",
					ok: true,
				},
			},
		],
		loop,
		"pressure",
		4,
	);

interface Harness {
	deps: OverflowDeps<string>;
	compacted: () => unknown;
}

function harness(
	over: {
		failure?: ContextOverflowError;
		compact?: () => Promise<unknown>;
		holdsAuthority?: boolean;
		assertAuthority?: () => void;
		aborted?: boolean;
		recallVersion?: number | null;
	} = {},
): Harness {
	const live: LiveChunks = openLive();
	let compactCalls = 0;
	const deps: OverflowDeps<string> = {
		convId: "dm:1",
		epoch: 3,
		failure: over.failure ?? failureOf(partialWith({ type: "text", text: "half an answer" })),
		conversation: conv(3),
		memory: { prior: [], current: null },
		startedAt: 1234,
		live,
		filterRetryUsed: true,
		recallVersion: "recallVersion" in over ? over.recallVersion : 7,
		sourceInputSeq: 42,
		members: ["m1"],
		compact: async () => {
			compactCalls++;
			const r = over.compact?.();
			if (r === undefined)
				return {
					kind: "compacted",
					boundarySeq: 2,
					eventsCompacted: 2,
					tokensBefore: 10,
					tailEvents: 1,
					summary: "s",
				};
			return (await r) as never;
		},
		assertAuthority: over.assertAuthority ?? (() => {}),
		holdsAuthority: () => over.holdsAuthority ?? true,
		signal: new AbortController().signal,
	};
	if (over.aborted === true) {
		const c = new AbortController();
		c.abort();
		deps.signal = c.signal;
	}
	const h: Harness = {
		deps,
		compacted: () => compactCalls,
	};
	return h;
}

describe("preemptArm", () => {
	test("fires at the trigger, stands down below it and without a projection", () => {
		const capped = (projectedInputTokens: number | null, contextWindow: number | undefined) =>
			preemptArm({ projectedInputTokens, contextWindow, uncapped: false });
		expect(capped(null, 200_000)).toBeNull();
		expect(capped(183_615, 200_000)).toBeNull();
		expect(capped(183_616, 200_000)).toBe("pressure");
		expect(capped(272_000, 1_100_000)).toBe("pressure");
		expect(capped(271_999, 1_100_000)).toBeNull();
		expect(capped(272_000, undefined)).toBe("pressure");
		expect(capped(271_999, undefined)).toBeNull();
		expect(
			preemptArm({ projectedInputTokens: 272_000, contextWindow: 1_100_000, uncapped: true }),
		).toBeNull();
	});
});

describe("failureFromStream", () => {
	test("a streamed connection-drop explanation is saved unchanged, not explained twice", () => {
		const raw = new TypeError("fetch failed");
		const streamed = transportFailureText(raw);
		expect(streamed).toBe("The model connection dropped (fetch failed). Check what finished before retrying.");
		const err = failureFromStream({ ...base, errorText: streamed ?? "", rawError: raw });
		expect(terminalFailureMessage(err, false)).toBe(streamed ?? "");
	});

	const base: StreamFailure = {
		kind: "failed",
		errorText: "boom",
		rawError: new Error("provider body"),
		holdForRecovery: false,
		partial: null,
		seenText: false,
		toolCalls: [],
		digestRing: [],
		loop,
		steerMark: 4,
		filterRetryUsed: false,
		window: null,
		model: "test/model",
		steps: 0,
	};

	test("a held failure becomes the overflow error carrying the resume payload", () => {
		const partial = partialWith({ type: "text", text: "half" });
		const err = failureFromStream({
			...base,
			holdForRecovery: true,
			partial,
			seenText: true,
			toolCalls: ["probe"],
			digestRing: [{ id: "c1", entry: { tool: "probe", args: "{}", result: "r", ok: true } }],
		});
		expect(err).toBeInstanceOf(ContextOverflowError);
		const o = err as ContextOverflowError;
		expect(o.partial).toBe(partial);
		expect(o.seenText).toBe(true);
		expect(o.toolCalls).toEqual(["probe"]);
		expect(o.digest).toHaveLength(1);
		expect(o.loop).toBe(loop);
	});

	test("an unheld failure becomes a plain error with the provider cause", () => {
		const cause = new Error("provider body");
		const err = failureFromStream({ ...base, rawError: cause });
		expect(err).not.toBeInstanceOf(ContextOverflowError);
		expect(err.message).toBe("boom");
		expect(err.cause).toBe(cause);
	});
});

describe("overflowHoldable — the one-recovery budget", () => {
	test("a recovery the rail produced has spent the budget; a fresh turn has not", () => {
		expect(overflowHoldable(undefined, true)).toBe(true);
		const recovery: TurnRecovery = {
			conversation: conv(3),
			partial: null,
			memory: { prior: [], current: null },
			seenText: false,
			toolCalls: [],
			digest: [],
			loop,
			startedAt: 1,
			live: openLive(),
			filterRetryUsed: false,
			overflowed: true,
		};
		expect(overflowHoldable(recovery, true)).toBe(false);
		expect(overflowHoldable({ ...recovery, overflowed: undefined }, true)).toBe(true);
		expect(overflowHoldable(undefined, false)).toBe(false);
	});
});

describe("terminalFailureMessage", () => {
	test("a second overflow on the resumed attempt gets the still-full wording", () => {
		const msg = terminalFailureMessage(new Error("maximum context length is 4096 tokens"), true);
		expect(msg).toContain("still full after compacting once");
		expect(msg).toContain("try a model with a bigger context window");
		expect(msg.length).toBeLessThan(200);
	});

	test("a first-attempt overflow and any other failure read their own text", () => {
		expect(terminalFailureMessage(new Error("maximum context length"), false)).toBe(
			"maximum context length",
		);
		expect(terminalFailureMessage(new Error("Authentication Failed"), true)).toBe(
			"Authentication Failed",
		);
		expect(terminalFailureMessage("plain string", false)).toBe("plain string");
		expect(
			terminalFailureMessage(
				new ProviderError("prompt is too long: 208423 tokens > 200000 maximum", {
					status: 500,
				}),
				false,
			),
		).toBe("prompt is too long: 208423 tokens > 200000 maximum");
	});

	test("known structured provider failures get safe next steps", () => {
		const secret = "sk-live-secret-value";
		const html = `<html><body>${secret}</body></html>`;
		const auth = terminalFailureMessage(
			new ProviderError(html, { status: 401, body: html }),
			false,
		);
		expect(auth).toContain("denied access");
		expect(auth).not.toContain(secret);
		expect(auth).not.toContain("html");
		const rate = terminalFailureMessage(
			new ProviderError(html, { status: 429, body: html }),
			false,
		);
		expect(rate).toContain("rate-limited");
		expect(rate).not.toContain(secret);
		const quota = terminalFailureMessage(
			new ProviderError(html, { status: 402, body: html }),
			false,
		);
		expect(quota).toContain("quota is exhausted");
		expect(quota).not.toContain(secret);
		const overload = terminalFailureMessage(
			new ProviderError(html, { status: 529, body: html }),
			false,
		);
		expect(overload).toContain("overloaded");
		expect(overload).not.toContain(secret);
		const filtered = terminalFailureMessage(
			new ProviderContentFilterError(new Error(html)),
			false,
		);
		expect(filtered).toContain("content filter");
		expect(filtered).not.toContain(secret);
		expect(terminalFailureMessage(new ProviderError("model not found", { status: 404 }), false)).toBe(
			"model not found",
		);
	});

	test("transport and continued overflow still take precedence over provider guidance", () => {
		const dropped = terminalFailureMessage(
			new Error("read ECONNRESET", { cause: new ProviderError("x", { status: 401 }) }),
			false,
		);
		expect(dropped).toContain("connection dropped");
		const stillFull = terminalFailureMessage(
			new ProviderError("maximum context length is 4096 tokens", { status: 400 }),
			true,
		);
		expect(stillFull).toContain("still full after compacting once");
	});
});

describe("recoverFromOverflow", () => {
	test("a compacted overflow resumes with the whole recovery package", async () => {
		const failure = failureOf(partialWith({ type: "text", text: "half an answer" }));
		const h = harness({ failure });
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("resume");
		if (outcome.kind !== "resume") return;
		expect(outcome.recovery.conversation).toBe(h.deps.conversation);
		expect(outcome.recovery.partial).toBe(failure.partial);
		expect(outcome.recovery.memory).toBe(h.deps.memory);
		expect(outcome.recovery.seenText).toBe(failure.seenText);
		expect(outcome.recovery.toolCalls).toBe(failure.toolCalls);
		expect(outcome.recovery.digest).toBe(failure.digest);
		expect(outcome.recovery.loop).toBe(failure.loop);
		expect(outcome.recovery.startedAt).toBe(h.deps.startedAt);
		expect(outcome.recovery.live).toBe(h.deps.live);
		expect(outcome.recovery.filterRetryUsed).toBe(h.deps.filterRetryUsed);
		expect(outcome.recovery.recallVersion).toBe(h.deps.recallVersion);
		expect(outcome.recovery.sourceInputSeq).toBe(h.deps.sourceInputSeq);
		expect(outcome.members).toBe(h.deps.members);
		expect(h.compacted()).toBe(1);
	});

	test("a disabled capture token carries through as null, never a fresh read", async () => {
		const h = harness({ recallVersion: null });
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("resume");
		if (outcome.kind !== "resume") return;
		expect(outcome.recovery.recallVersion).toBeNull();
	});

	test("a partial of step-start markers alone packages as null", async () => {
		const failure = failureOf(partialWith({ type: "step-start" }, { type: "step-start" }));
		const h = harness({ failure });
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("resume");
		if (outcome.kind !== "resume") return;
		expect(outcome.recovery.partial).toBeNull();
	});

	test("a compaction that dies fenced fences the turn", async () => {
		const h = harness({
			compact: () => Promise.reject(new Error("summarize aborted")),
			holdsAuthority: false,
		});
		expect(await recoverFromOverflow(h.deps)).toEqual({ kind: "fenced" });
	});

	test("a stop during the compaction window fences the turn", async () => {
		const h = harness({
			compact: () => Promise.reject(new Error("summarize aborted")),
			aborted: true,
		});
		expect(await recoverFromOverflow(h.deps)).toEqual({ kind: "fenced" });
	});

	test("a compaction failure under held authority ends with the give-up message", async () => {
		const h = harness({
			compact: () => Promise.reject(new Error("x".repeat(300))),
		});
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("error");
		if (outcome.kind !== "error") return;
		const prefix = "context window full and compacting failed: ";
		expect(outcome.message.startsWith(prefix)).toBe(true);
		expect(outcome.message.length).toBe(prefix.length + 120);
	});

	test("a noop compaction ends with the nothing-left message", async () => {
		const h = harness({ compact: async () => ({ kind: "noop", reason: "too few events" }) });
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("error");
		if (outcome.kind !== "error") return;
		expect(outcome.message).toContain("nothing left to compact");
		expect(outcome.message).toContain("try a model with a bigger context window");
		expect(outcome.message.length).toBeLessThan(200);
	});

	test("a fence landing between compaction and packaging fences the turn", async () => {
		const h = harness({
			assertAuthority: () => {
				throw new Error("fenced");
			},
		});
		expect(await recoverFromOverflow(h.deps)).toEqual({ kind: "fenced" });
	});

	test("a failed pre-empt fold resumes the turn unfolded — it never overflowed", async () => {
		const failure = preemptOf(partialWith({ type: "text", text: "half an answer" }));
		const h = harness({
			failure,
			compact: () => Promise.reject(new Error("summarizer down")),
		});
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("resume");
		if (outcome.kind !== "resume") return;
		expect(outcome.recovery.conversation).toBe(h.deps.conversation);
		expect(outcome.recovery.partial).toBe(failure.partial);
		expect(outcome.recovery.toolCalls).toBe(failure.toolCalls);
		expect(outcome.recovery.loop).toBe(failure.loop);
		expect(outcome.recovery.overflowed).toBe(true);
		expect(outcome.members).toBe(h.deps.members);
	});

	test("a pre-empt fold that finds nothing resumes unfolded", async () => {
		const h = harness({
			failure: preemptOf(null),
			compact: async () => ({ kind: "noop", reason: "boundary vanished — history changed" }),
		});
		const outcome = await recoverFromOverflow(h.deps);
		expect(outcome.kind).toBe("resume");
		if (outcome.kind !== "resume") return;
		expect(outcome.recovery.overflowed).toBe(true);
	});

	test("a fenced pre-empt fold still fences the turn", async () => {
		const h = harness({
			failure: preemptOf(null),
			compact: () => Promise.reject(new Error("summarizer down")),
			holdsAuthority: false,
		});
		expect(await recoverFromOverflow(h.deps)).toEqual({ kind: "fenced" });
	});

	test("a post-fold fence on the unfolded-resume path fences the turn", async () => {
		const h = harness({
			failure: preemptOf(null),
			compact: () => Promise.reject(new Error("summarizer down")),
			assertAuthority: () => {
				throw new Error("fenced");
			},
		});
		expect(await recoverFromOverflow(h.deps)).toEqual({ kind: "fenced" });
	});
});

describe("transport failure classification", () => {
	test("transport-shaped failures compose the drop line and keep the code", () => {
		expect(terminalFailureMessage(new Error("read ECONNRESET"), false)).toBe(
			"The model connection dropped (ECONNRESET). Check what finished before retrying.",
		);
		const viaFetch = new TypeError("fetch failed", {
			cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
		});
		expect(terminalFailureMessage(viaFetch, false)).toBe(
			"The model connection dropped (ECONNRESET). Check what finished before retrying.",
		);
		expect(
			terminalFailureMessage(new Error("Failed to process successful response"), false),
		).toBe(
			"The model connection dropped (Failed to process successful response). Check what finished before retrying.",
		);
		expect(
			terminalFailureMessage(
				new Error("model stream failed", { cause: new Error("socket hang up") }),
				false,
			),
		).toContain("socket");
		expect(
			terminalFailureMessage(
				Object.assign(new Error("died"), { code: "UND_ERR_SOCKET" }),
				false,
			),
		).toContain("UND_ERR_SOCKET");
		expect(
			terminalFailureMessage(Object.assign(new Error("boom"), { code: "rate_limit" }), false),
		).toBe("boom");
	});
});
