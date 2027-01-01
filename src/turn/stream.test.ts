import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	APICallError,
	type LanguageModelV4,
	type LanguageModelV4CallOptions,
	type LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import { defineTool } from "../tool.ts";
import type { Message, MessageChunk } from "../message.ts";
import { z } from "zod";
import { ATTACHMENT_PART } from "../agent/attachments.ts";
import { STEER_PART } from "../agent/steer-parts.ts";
import { isTransientTurnFailure } from "../agent/provider-errors.ts";
import { log } from "../log.ts";
import { LOOP_DETECT_WARN } from "../loop-detect.ts";
import {
	scriptedModel as scriptedEdge,
	type StreamAttempt,
	toolCallPart,
} from "../testkit/fake-model.ts";
import {
	ContextOverflowError,
	failureFromStream,
	PreemptCompactError,
	preemptArm,
} from "./overflow.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import type { ModelStep } from "./ai-sdk-step.ts";
import { TurnState } from "./state.ts";
import { openStepRules, type StepRulesInit } from "./step-rules.ts";
import {
	claimMembers,
	emitChunk,
	endLive,
	joinMember,
	type MemberSettlement,
	openLive,
	type WireMember,
} from "./live-wire.ts";
import {
	claimSteerBatch,
	driveStream,
	returnSteers,
	stubSupersededFrames,
	type StreamDeps,
} from "./stream.ts";
import { replyFromWire } from "./unlanded-progress.ts";

const fifoDirs: string[] = [];
afterEach(() => {
	for (const d of fifoDirs) rmSync(d, { recursive: true, force: true });
	fifoDirs.length = 0;
});

test("a failed attach subscriber is logged and detached without losing the shared wire", () => {
	const warning = spyOn(log, "warn").mockImplementation(() => {});
	try {
		const live = openLive();
		const failure = new Error("subscriber disconnected");
		live.subscribers.add({
			onChunk() {
				throw failure;
			},
			onEnd() {},
		});
		const received: MessageChunk[] = [];
		live.subscribers.add({ onChunk: (chunk) => received.push(chunk), onEnd() {} });
		const chunk: MessageChunk = { type: "text-start", id: "synthetic" };
		emitChunk("app/test", [], live, chunk);
		expect(live.subscribers.size).toBe(1);
		expect(live.chunks).toEqual([chunk]);
		expect(received).toEqual([chunk]);
		expect(warning).toHaveBeenCalledWith("subscriber onChunk failed — stream detached", failure, {
			conversation: "app/test",
		});
	} finally {
		warning.mockRestore();
	}
});

function scriptedModel(scripts: StreamAttempt[]) {
	const prompts: string[] = [];
	const toolChoices: string[] = [];
	const edge = scriptedEdge(scripts, { extra: textReply("ok") });
	const inner = edge.model as unknown as LanguageModelV4;
	const model = {
		...inner,
		doStream(o: LanguageModelV4CallOptions) {
			prompts.push(JSON.stringify(o.prompt));
			toolChoices.push(JSON.stringify(o.toolChoice ?? null));
			return inner.doStream(o);
		},
	} as unknown as LanguageModel;
	return { model, prompts, toolChoices };
}

function textReply(text: string): LanguageModelV4StreamPart[] {
	return [
		{ type: "stream-start", warnings: [] },
		{ type: "text-start", id: "t1" },
		{ type: "text-delta", id: "t1", delta: text },
		{ type: "text-end", id: "t1" },
		{
			type: "finish",
			finishReason: { unified: "stop", raw: undefined },
			usage: {
				inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
				outputTokens: { total: 1, text: undefined, reasoning: undefined },
			},
		},
	];
}

function toolCallStep(id: string, inputTokens: number): LanguageModelV4StreamPart[] {
	return [
		{ type: "stream-start", warnings: [] },
		{ type: "tool-call", toolCallId: id, toolName: "probe", input: "{}" },
		{
			type: "finish",
			finishReason: { unified: "tool-calls", raw: undefined },
			usage: {
				inputTokens: {
					total: inputTokens,
					noCache: undefined,
					cacheRead: undefined,
					cacheWrite: undefined,
				},
				outputTokens: { total: 1, text: undefined, reasoning: undefined },
			},
		},
	];
}

function overflowError(): APICallError {
	return new APICallError({
		message:
			"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
		url: "https://api.openai.com/v1/chat/completions",
		requestBodyValues: {},
		statusCode: 400,
	});
}

const filterWarning =
	"[System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content. Thank you for your cooperation.][20261005061517b57fc824";

let memberSeq = 100;
interface RecMember extends WireMember {
	chunks: MessageChunk[];
}

function member(text: string, streaming = true, seq = memberSeq++): RecMember {
	const chunks: MessageChunk[] = [];
	return {
		seq,
		message: { id: `u-${text}`, role: "user", parts: [{ type: "text", text }] },
		sink: streaming
			? {
					delivery: "stream" as const,
					onTextDelta() {},
					onReasoningDelta() {},
					onToolCall() {},
					onStreamChunk: (c: MessageChunk) => chunks.push(c),
					onDone() {},
				}
			: {
					delivery: "headless" as const,
					onTextDelta() {},
					onReasoningDelta() {},
					onToolCall() {},
					onDone() {},
				},
		chunks,
	};
}

function headSink() {
	return {
		text: "",
		calls: [] as Array<{ tool: string; input: unknown }>,
		onTextDelta(d: string) {
			this.text += d;
		},
		onReasoningDelta() {},
		onToolCall(toolName: string, input: unknown) {
			this.calls.push({ tool: toolName, input });
		},
	};
}

function probeTool() {
	return defineTool({
		description: "test tool",
		input: z.object({}),
		execute: async () => "probe-result-7f3a",
	});
}

function rig(
	scripts: StreamAttempt[],
	over: Partial<StreamDeps<RecMember>> = {},
	rulesOver: Partial<StepRulesInit> = {},
) {
	const { model, prompts, toolChoices } = scriptedModel(scripts);
	const live = openLive();
	const head = headSink();
	const members: RecMember[] = [];
	const queue: RecMember[] = [];
	const settlements: Array<{ m: RecMember; done: MemberSettlement }> = [];
	const unrequeued: RecMember[][] = [];
	const state = new TurnState({ convId: "c1", watchdog: null, request: "run the thing" });
	const rulesInit: StepRulesInit = {
		convId: "c1",
		epoch: 1,
		model: "fake-1",
		state,
		get signal() {
			return deps.signal;
		},
		get contextWindow() {
			return deps.step.contextWindow;
		},
		get maxRetries() {
			return deps.step.maxRetries;
		},
		get overflowRecoverable() {
			return deps.overflowRecoverable;
		},
		priorInputTokens: null,
		filterRetryUsed: false,
		transientRetryDelayMs: 0,
		assertAuthority: () => deps.assertAuthority(),
		holdsAuthority: () => deps.holdsAuthority(),
		...rulesOver,
	};
	const deps: StreamDeps<RecMember> = {
		convId: "c1",
		epoch: 1,
		head,
		members,
		live,
		state,
		assertAuthority: () => {},
		holdsAuthority: () => true,
		step: { model, system: "test" },
		messages: [{ role: "user", content: "run the thing" }],
		tools: {},
		view: {
			convId: "c1",
			modelRef: "fake-1",
			tools: {},
			modalities: new Set(["text"]),
			carries: () => true,
			skillRef: () => {
				throw new Error("no skill parts expected in this fixture");
			},
		},
		claimSteers: () => queue.splice(0, queue.length),
		unrequeueSteers: (steered) => unrequeued.push(steered),
		settle: (m, done) => settlements.push({ m, done }),
		steerMarkSeed: 0,
		ownedInputSeqs: [],
		partial: null,
		seenText: false,
		toolCalls: [],
		digest: [],
		overflowRecoverable: false,
		rules: openStepRules(rulesInit),
		evidence: undefined,
		runId: "rig-run",
		saveStep: () => {},
		turnStartMs: 0,
		signal: new AbortController().signal,
		...over,
	};
	return {
		deps,
		rulesInit,
		head,
		members,
		live,
		queue,
		settlements,
		unrequeued,
		prompts,
		toolChoices,
	};
}


describe("membership seam", () => {
	test("a streaming member claimed by the resume sees the pre-overflow wire replayed (#96)", () => {
		const live = openLive();
		const before: MessageChunk[] = [
			{ type: "start", messageId: "m1" },
			{ type: "tool-input-available", toolCallId: "c1", toolName: "probe", input: {} },
		];
		live.chunks.push(...before);
		const joiner = member("joined mid-recovery");
		const members: RecMember[] = [];
		const claimed = claimMembers("c1", () => [joiner], live, members);
		expect(claimed).toEqual([joiner]);
		expect(members).toEqual([joiner]);
		expect(joiner.chunks).toEqual(before);
	});

	test("a non-streaming member claims without replay", () => {
		const live = openLive();
		live.chunks.push({ type: "start", messageId: "m1" });
		const plain = member("quiet", false);
		const members: RecMember[] = [];
		expect(claimMembers("c1", () => [plain], live, members)).toEqual([plain]);
		expect(members).toEqual([plain]);
		expect(plain.chunks).toEqual([]);
	});

	test("a dead streaming client is detached during replay — never fatal", () => {
		const live = openLive();
		live.chunks.push(
			{ type: "start", messageId: "m1" },
			{ type: "text-delta", id: "t1", delta: "a" },
		);
		const boom = member("boom");
		if (boom.sink.delivery !== "stream") throw new Error("expected streaming sink");
		boom.sink.onStreamChunk = () => {
			throw new Error("dead client");
		};
		const members: RecMember[] = [];
		expect(() => claimMembers("c1", () => [boom], live, members)).not.toThrow();
		expect(members).toEqual([boom]);
		expect(boom.streamFailed).toBe(true);
	});

	test("joinMember: a converted steer joins the membership and sees the whole wire", () => {
		const live = openLive();
		live.chunks.push({ type: "start", messageId: "m1" });
		const head = member("head");
		const members = [head];
		const steer = member("late joiner");
		joinMember("c1", live, members, steer);
		expect(members).toEqual([head, steer]);
		expect(steer.chunks).toEqual(live.chunks);
	});

	test("endLive fires onEnd once per subscriber and retires the log", () => {
		const live = openLive();
		const ends: string[] = [];
		live.subscribers.add({
			onChunk: () => {},
			onEnd: (d) => ends.push(d.kind),
		});
		endLive(live, { kind: "completed" }, "app/t");
		endLive(live, { kind: "error", message: "late" }, "app/t");
		expect(ends).toEqual(["completed"]);
		expect(live.ended).toBe(true);
	});

	test("a throwing onEnd is detached loudly, and later subscribers still get the terminal event", () => {
		const live = openLive();
		const ends: string[] = [];
		live.subscribers.add({
			onChunk: () => {},
			onEnd: () => {
				throw new Error("wire gone");
			},
		});
		live.subscribers.add({
			onChunk: () => {},
			onEnd: (d) => ends.push(d.kind),
		});
		endLive(live, { kind: "completed" }, "app/t");
		expect(ends).toEqual(["completed"]);
		expect(live.subscribers.size).toBe(0);
	});
});


describe("driveStream — the provider retry budget (1min)", () => {
	const retryable = () =>
		new APICallError({
			message: "upstream had a hiccup",
			url: "https://api.1min.ai/openai/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 503,
			responseHeaders: { "retry-after-ms": "0" },
		});

	test("without a step budget the SDK default retries twice", async () => {
		const r = rig([retryable(), retryable(), retryable()]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		expect(r.prompts.length).toBe(3);
	});

	test("a 1min step (maxRetries 0) POSTs exactly once — every attempt bills", async () => {
		const failing = scriptedModel([retryable(), retryable(), retryable()]);
		const r = rig([], { step: { model: failing.model, system: "test", maxRetries: 0 } });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		expect(failing.prompts.length).toBe(1);
	});
});

describe("driveStream — transient transport step retries (#191)", () => {
	const reset = (): LanguageModelV4StreamPart => ({
		type: "error",
		error: new TypeError("fetch failed", {
			cause: new Error("read ECONNRESET: The socket connection was closed unexpectedly"),
		}),
	});

	test("a mid-stream socket reset retries the failed step once — the turn completes", async () => {
		const warning = spyOn(log, "warn").mockImplementation(() => {});
		try {
			const failing = scriptedModel([
				[
					{ type: "stream-start", warnings: [] },
					{ type: "text-start", id: "t1" },
					{ type: "text-delta", id: "t1", delta: "partial " },
					reset(),
				],
				textReply("recovered"),
			]);
			const r = rig([], {
				step: { model: failing.model, system: "test" },
			});
			const outcome = await driveStream(r.deps);
			expect(outcome.kind).toBe("ok");
			expect(failing.prompts).toHaveLength(2);
			expect(failing.prompts[0]).toBe(failing.prompts[1]);
			expect(r.head.text.replace(/\s+/g, "").trim()).toBe("partialrecovered");
			const retryLine = warning.mock.calls.find(([msg]) =>
				msg.includes("retrying the failed model step"),
			);
			expect(retryLine).toBeDefined();
			expect(retryLine![2]).toMatchObject({ attempt: 1, delayMs: 0, model: "fake-1" });
			expect(r.live.chunks.map((c) => c.type)).not.toContain("error");
		} finally {
			warning.mockRestore();
		}
	});

	test("a 1min-budget step (maxRetries 0) is not re-dispatched on a transient error", async () => {
		const failing = scriptedModel([[reset()], textReply("never")]);
		const r = rig([], {
			step: { model: failing.model, system: "test", maxRetries: 0 },
		});
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		expect(failing.prompts).toHaveLength(1);
	});

	test("the budget is one retry per step — a second transient error ends the stream", async () => {
		const failing = scriptedModel([[reset()], [reset()], textReply("never")]);
		const r = rig([], { step: { model: failing.model, system: "test" } });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(failing.prompts).toHaveLength(2);
		expect(outcome.errorText).toContain("fetch failed");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(true);
	});

	test("a later step gets a fresh budget — earlier tools are never replayed", async () => {
		const probe = probeTool();
		const failing = scriptedModel([toolCallStep("c1", 10), [reset()], textReply("done")]);
		const r = rig([], {
			step: { model: failing.model, system: "test" },
		});
		r.deps.tools = { probe };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(failing.prompts).toHaveLength(3);
		expect(r.head.calls).toEqual([{ tool: "probe", input: {} }]);
	});

	test("a non-transient error part is not retried", async () => {
		const failing = scriptedModel([
			[{ type: "error", error: new Error("bad request shape") }],
			textReply("never"),
		]);
		const r = rig([], { step: { model: failing.model, system: "test" } });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		expect(failing.prompts).toHaveLength(1);
	});
});

describe("driveStream — transient reader throws (#488)", () => {
	const resetThrow = () =>
		new TypeError("fetch failed", {
			cause: new Error("read ECONNRESET: The socket connection was closed unexpectedly"),
		});

	test("a mid-stream reader throw retries the failed step — the turn completes, tools run once", async () => {
		const warning = spyOn(log, "warn").mockImplementation(() => {});
		try {
			let executions = 0;
			const probe = defineTool({
				description: "test tool",
				input: z.object({}),
				execute: async () => {
					executions++;
					return "probe-result-7f3a";
				},
			});
			const failing = scriptedModel([
				toolCallStep("c1", 10),
				{
					readError: resetThrow(),
					parts: [
						{ type: "stream-start", warnings: [] },
						{ type: "text-start", id: "t1" },
						{ type: "text-delta", id: "t1", delta: "partial " },
						toolCallPart("c2", "probe"),
					],
				},
				textReply("recovered"),
			]);
			const r = rig([], {
				step: { model: failing.model, system: "test" },
			});
			r.deps.tools = { probe };
			const outcome = await driveStream(r.deps);
			expect(outcome.kind).toBe("ok");
			expect(failing.prompts).toHaveLength(3);
			expect(failing.prompts[1]).toBe(failing.prompts[2]);
			expect(failing.prompts[2]).toContain("probe-result-7f3a");
			expect(executions).toBe(1);
			expect(r.head.calls).toEqual([{ tool: "probe", input: {} }]);
			expect(r.head.text.replace(/\s+/g, "").trim()).toBe("partialrecovered");
			expect(
				warning.mock.calls.some(([msg]) =>
					msg.includes("surfacing as a stream error part"),
				),
			).toBe(true);
			expect(r.live.chunks.map((c) => c.type)).not.toContain("error");
		} finally {
			warning.mockRestore();
		}
	});

	test("a non-transient reader throw still fails the turn after one call", async () => {
		const failing = scriptedModel([
			{
				readError: new Error("bad request shape"),
				parts: [
					{ type: "stream-start", warnings: [] },
					{ type: "text-start", id: "t1" },
					{ type: "text-delta", id: "t1", delta: "partial " },
				],
			},
			textReply("never"),
		]);
		const r = rig([], { step: { model: failing.model, system: "test" } });
		await expect(driveStream(r.deps)).rejects.toThrow("bad request shape");
		expect(failing.prompts).toHaveLength(1);
	});

	test("two consecutive reader throws in one step exhaust the budget — the turn fails", async () => {
		const failing = scriptedModel([
			{
				readError: resetThrow(),
				parts: [
					{ type: "stream-start", warnings: [] },
					{ type: "text-start", id: "t1" },
					{ type: "text-delta", id: "t1", delta: "a " },
				],
			},
			{ readError: resetThrow() },
			textReply("never"),
		]);
		const r = rig([], { step: { model: failing.model, system: "test" } });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(failing.prompts).toHaveLength(2);
		expect(outcome.errorText).toContain("fetch failed");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(true);
	});
});

describe("driveStream — a model that goes silent", () => {
	const opened: LanguageModelV4StreamPart[] = [
		{ type: "stream-start", warnings: [] },
		{ type: "text-start", id: "t1" },
		{ type: "text-delta", id: "t1", delta: "half an " },
		{ type: "text-delta", id: "t1", delta: "answer" },
	];
	const open = (parts: LanguageModelV4StreamPart[]): StreamAttempt => ({
		drive: ({ enqueue }) => {
			for (const part of parts) enqueue(part);
		},
	});

	test("fails with a plain message, keeps the text, runs no action twice and does not ask again", async () => {
		let runs = 0;
		const probe = defineTool({
			description: "test tool",
			input: z.object({}),
			execute: async () => {
				runs++;
				return "done";
			},
		});
		const model = scriptedModel([
			toolCallStep("c1", 10),
			open([...opened, toolCallPart("c2", "probe")]),
			textReply("never"),
		]);
		const r = rig([], { step: { model: model.model, system: "test" }, tools: { probe }, silenceMs: 60 });
		const saved: unknown[] = [];
		r.deps.saveStep = (patch) => saved.push(patch.partial);
		const outcome = await driveStream(r.deps);
		if (outcome.kind !== "failed") throw new Error("the turn did not fail");
		expect(outcome.errorText).toStartWith("The model sent nothing for");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(false);
		expect(r.head.text).toBe("half an answer");
		expect(JSON.stringify(saved.at(-1))).toContain("half an answer");
		expect(runs).toBe(1);
		expect(model.prompts).toHaveLength(2);
	}, 2_000);

	test("a request that never opens fails too", async () => {
		const silent = {
			...(scriptedEdge([]).model as unknown as LanguageModelV4),
			doStream: () => new Promise<never>(() => {}),
		} as unknown as LanguageModel;
		const r = rig([], { step: { model: silent, system: "test" }, silenceMs: 30 });
		const outcome = await driveStream(r.deps);
		if (outcome.kind !== "failed") throw new Error("the turn did not fail");
		expect(outcome.errorText).toStartWith("The model sent nothing for");
	}, 2_000);

	test("a long wait with any event in it is not silence, and a slow tool does not count", async () => {
		const raws = Array.from({ length: 6 }, (): LanguageModelV4StreamPart => ({ type: "raw", rawValue: {} }));
		const slow = defineTool({
			description: "test tool",
			input: z.object({}),
			execute: async () => {
				await Bun.sleep(400);
				return "done";
			},
		});
		const model = scriptedModel([
			toolCallStep("c1", 10),
			{ parts: [...raws, ...textReply("the answer")], delayMs: 60 },
		]);
		const r = rig([], { step: { model: model.model, system: "test" }, tools: { probe: slow }, silenceMs: 200 });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.head.text).toBe("the answer");
	}, 5_000);
});

describe("driveStream — tool and model errors keep their source", () => {
	test("tool execution errors reach the app and log without transport relabelling", async () => {
		const warning = spyOn(log, "warn").mockImplementation(() => {});
		try {
			const message = "fetch failed — parallel: timed out; tavily: timed out";
			const probe = defineTool({
				description: "test tool",
				input: z.object({}),
				execute: async () => {
					throw new Error(message);
				},
			});
			const r = rig([toolCallStep("tool-error", 10), textReply("handled")]);
			r.deps.tools = { probe };

			const outcome = await driveStream(r.deps);

			expect(outcome.kind).toBe("ok");
			const toolError = r.live.chunks.find((chunk) => chunk.type === "tool-output-error");
			expect(toolError).toMatchObject({ type: "tool-output-error", errorText: message });
			expect(warning.mock.calls).toContainEqual([
				"tool execute failed",
				expect.objectContaining({ error: message }),
			]);
		} finally {
			warning.mockRestore();
		}
	});

	test("a call id reused after a refused call carries its own error", async () => {
		const probe = defineTool({
			description: "test tool",
			input: z.object({}),
			execute: async () => {
				throw new Error("file missing");
			},
		});
		const script = sdkScript();
		script.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "gone", input: {}, toolCallId: "c1" }] },
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "c1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "handled" }] },
		);
		const r = rig([], { step: script.step() as ModelStep });
		r.deps.tools = { probe };

		expect((await driveStream(r.deps)).kind).toBe("ok");
		const errors = r.live.chunks.flatMap((chunk) =>
			chunk.type === "tool-input-error" || chunk.type === "tool-output-error" ? [chunk.errorText] : [],
		);
		expect(errors).toEqual([
			"Model tried to call unavailable tool 'gone'. Available tools: probe.",
			"file missing",
		]);
		const last = JSON.parse(script.requests()[2]!) as { role: string; content: { output?: unknown }[] }[];
		expect(last.filter((m) => m.role === "tool").flatMap((m) => m.content.map((part) => part.output))).toEqual(
			errors.map((value) => ({ type: "error-text", value })),
		);
	});

	test("a tool that throws a value without text fails only that call", async () => {
		const probe = defineTool({
			description: "test tool",
			input: z.object({}),
			execute: async () => {
				throw Object.create(null);
			},
		});
		const script = sdkScript();
		script.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "c1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "handled" }] },
		);
		const r = rig([], { step: script.step() as ModelStep });
		r.deps.tools = { probe };

		expect((await driveStream(r.deps)).kind).toBe("ok");
		const last = JSON.parse(script.requests()[1]!) as { role: string; content: { output?: unknown }[] }[];
		expect(last.filter((m) => m.role === "tool").flatMap((m) => m.content.map((part) => part.output))).toEqual([
			{ type: "error-text", value: "unknown error" },
		]);
	});

	test("model transport errors still use the plain-language message", async () => {
		const r = rig([new TypeError("fetch failed")]);

		const outcome = await driveStream(r.deps);

		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		const message = "The model connection dropped (fetch failed). Check what finished before retrying.";
		expect(outcome.errorText).toBe(message);
		expect(r.live.chunks).toContainEqual({ type: "error", errorText: message });
	});
});

describe("driveStream", () => {
	test("adds a live context tail at half of the compaction limit, but not below half or without a window", async () => {
		const prior = rig([textReply("done")], {}, { priorInputTokens: 60_000 });
		prior.deps.step = { ...prior.deps.step, contextWindow: 1_100_000 };
		await driveStream(prior.deps);
		expect(prior.prompts[0]).toContain("[context: 60k of 272k tokens used (22%)]");

		const unknownPrior = rig([textReply("done")]);
		unknownPrior.deps.step = { ...unknownPrior.deps.step, contextWindow: 1_100_000 };
		await driveStream(unknownPrior.deps);
		expect(unknownPrior.prompts[0]).toContain("[context: 272k token limit]");

		const high = rig([toolCallStep("c1", 140_000), textReply("done")]);
		high.deps.step = { ...high.deps.step, contextWindow: 1_100_000 };
		high.deps.tools = { probe: probeTool() };
		const storedInput = structuredClone(high.deps.messages);
		const highOutcome = await driveStream(high.deps);
		expect(highOutcome.kind).toBe("ok");
		expect(high.prompts[1]).toContain("[context: 140k of 272k tokens used (51%)]");
		expect(high.deps.messages).toEqual(storedInput);

		const low = rig([toolCallStep("c1", 100_000), textReply("done")]);
		low.deps.step = { ...low.deps.step, contextWindow: 1_100_000 };
		low.deps.tools = { probe: probeTool() };
		await driveStream(low.deps);
		expect(low.prompts[1]).toContain("[context: 272k token limit]");
		expect(low.prompts[1]).not.toContain("[context: 100k of 272k tokens used (37%)]");

		const unknown = rig([toolCallStep("c1", 140_000), textReply("done")]);
		unknown.deps.tools = { probe: probeTool() };
		await driveStream(unknown.deps);
		expect(unknown.prompts[1]).not.toContain("[context:");
	});
	test("deltas reach the head, chunks fan out to every streaming member, the wire logs them", async () => {
		const r = rig([textReply("the answer")]);
		const head = member("head");
		r.members.push(head);
		const subChunks: MessageChunk[] = [];
		r.live.subscribers.add({ onChunk: (c) => subChunks.push(c), onEnd: () => {} });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(r.head.text).toBe("the answer");
		expect(head.chunks.length).toBeGreaterThan(0);
		expect(r.live.chunks).toEqual(head.chunks);
		expect(subChunks).toEqual(head.chunks);
		const text = outcome.responseMessage?.parts.find((p) => p.type === "text") as
			| { text: string }
			| undefined;
		expect(text?.text).toBe("the answer");
	});

	test("a throwing member sink is detached from the fan-out — never fatal", async () => {
		const r = rig([textReply("the answer")]);
		const healthy = member("healthy");
		const dead = member("dead");
		if (dead.sink.delivery !== "stream") throw new Error("expected streaming sink");
		dead.sink.onStreamChunk = () => {
			throw new Error("dead client");
		};
		r.members.push(healthy, dead);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(dead.streamFailed).toBe(true);
		expect(healthy.chunks.length).toBeGreaterThan(0);
	});

	test("turn metadata separates the billed sum from the final step's window", async () => {
		const probe = probeTool();
		const r = rig([
			toolCallStep("c1", 10),
			[
				{ type: "stream-start", warnings: [] },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "done" },
				{ type: "text-end", id: "t1" },
				{
					type: "finish",
					finishReason: { unified: "stop", raw: undefined },
					usage: {
						inputTokens: { total: 50, noCache: undefined, cacheRead: 40, cacheWrite: undefined },
						outputTokens: { total: 5, text: undefined, reasoning: undefined },
					},
				},
			],
		]);
		r.deps.tools = { probe };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const md = outcome.responseMessage?.metadata as {
			usage: {
				input: number | null;
				lastInput: number | null;
				cacheRead: number | null;
				lastCacheRead: number | null;
			};
			promptChars: Record<string, number> | undefined;
		};
		expect(md.usage.input).toBe(60);
		expect(md.usage.lastInput).toBe(50);
		expect(md.usage.lastCacheRead).toBe(40);
		expect(md.promptChars).toBeDefined();
		expect(md.promptChars!["history"]).toBeGreaterThan(0);
		expect(md.promptChars!["toolDefs"]).toBeGreaterThan(0);
		expect(md.promptChars!["identity"]).toBe("test".length);
	});

	test("turn metadata stamps ttft — turn start to the first content part", async () => {
		const r = rig([textReply("done")], { turnStartMs: Date.now() });
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const md = outcome.responseMessage?.metadata as { ttftMs?: number; createdAt?: string };
		expect(typeof md.ttftMs).toBe("number");
		expect(md.ttftMs!).toBeGreaterThanOrEqual(0);
		expect(md.ttftMs!).toBeLessThan(10_000);
		expect(typeof md.createdAt).toBe("string");
		expect(Date.parse(md.createdAt!)).toBeGreaterThanOrEqual(r.deps.turnStartMs);
		expect(Date.parse(md.createdAt!)).toBeLessThanOrEqual(Date.now());
	});

	test("a step that never streams content leaves ttft unstamped", async () => {
		const r = rig(
			[
				[
					{ type: "stream-start", warnings: [] },
					{
						type: "finish",
						finishReason: { unified: "stop", raw: undefined },
						usage: {
							inputTokens: {
								total: 1,
								noCache: undefined,
								cacheRead: undefined,
								cacheWrite: undefined,
							},
							outputTokens: { total: 0, text: undefined, reasoning: undefined },
						},
					},
				],
			],
			{ turnStartMs: Date.now() },
		);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const md = outcome.responseMessage?.metadata as { ttftMs?: number };
		expect(md.ttftMs).toBeUndefined();
	});

	test("a step's quota receipt rides data-context and the turn metadata", async () => {
		const quota = {
			limitName: "codex",
			primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1730000000 },
			secondary: null,
		};
		const r = rig([
			[
				{ type: "stream-start", warnings: [] },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "done" },
				{ type: "text-end", id: "t1" },
				{
					type: "finish",
					finishReason: { unified: "stop", raw: undefined },
					usage: {
						inputTokens: {
							total: 9,
							noCache: undefined,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 1, text: undefined, reasoning: undefined },
					},
					providerMetadata: { codex: { quota } },
				},
			],
		]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const ctx = r.live.chunks.filter((c) => c.type === "data-context");
		expect(ctx).toEqual([
			{
				type: "data-context",
				transient: true,
				data: { input: 9, cacheRead: null, quota },
			},
		]);
		const md = outcome.responseMessage?.metadata as { quota?: unknown };
		expect(md.quota).toEqual(quota);
	});

	test("a finish without receipts leaves quota off both surfaces", async () => {
		const r = rig([textReply("done")]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const ctx = r.live.chunks.filter((c) => c.type === "data-context");
		expect(ctx).toEqual([
			{ type: "data-context", transient: true, data: { input: 1, cacheRead: null } },
		]);
		expect("quota" in (ctx[0]! as unknown as { data: Record<string, unknown> }).data).toBe(false);
		const md = outcome.responseMessage?.metadata as Record<string, unknown>;
		expect("quota" in md).toBe(false);
	});

	test("each step pushes its window occupancy onto the wire as transient data-context", async () => {
		const probe = probeTool();
		const r = rig([
			toolCallStep("c1", 10),
			[
				{ type: "stream-start", warnings: [] },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "done" },
				{ type: "text-end", id: "t1" },
				{
					type: "finish",
					finishReason: { unified: "stop", raw: undefined },
					usage: {
						inputTokens: { total: 50, noCache: undefined, cacheRead: 40, cacheWrite: undefined },
						outputTokens: { total: 5, text: undefined, reasoning: undefined },
					},
				},
			],
		]);
		r.deps.tools = { probe };
		const watcher = member("watcher");
		r.members.push(watcher);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const ctx = r.live.chunks.filter((c) => c.type === "data-context");
		expect(ctx).toEqual([
			{ type: "data-context", transient: true, data: { input: 10, cacheRead: null } },
			{ type: "data-context", transient: true, data: { input: 50, cacheRead: 40 } },
		]);
		expect(watcher.chunks.filter((c) => c.type === "data-context")).toEqual(ctx);
		expect(outcome.responseMessage?.parts.some((p) => p.type === "data-context")).toBe(false);
	});

	test("a fenced epoch pushes no live context onto the wire", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 10), textReply("done")], {
			holdsAuthority: () => false,
		});
		r.deps.tools = { probe };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.live.chunks.some((c) => c.type === "data-context")).toBe(false);
	});

	test("a submit landing mid-turn folds into the next request, joins, and is replayed", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), textReply("folded answer")]);
		r.deps.tools = { probe };
		const steered = member("steered mid-turn", true, 7);
		r.queue.push(steered);
		expect(steered.seq).toBe(7);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(r.prompts[1]).toContain("steered mid-turn");
		expect(r.members).toContain(steered);
		expect(r.settlements).toEqual([]);
		expect(steered.chunks.some((c) => c.type === "tool-input-available")).toBe(true);
		expect(steered.chunks.some((c) => c.type === "text-delta")).toBe(true);
		expect(outcome.steerMark).toBe(7);
	});

	test("a mid-turn steer yields data-steer after the previous tool output and before the next start-step", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), textReply("folded answer")]);
		r.deps.tools = { probe };
		const steered = member("steered mid-turn", true, 7);
		r.queue.push(steered);
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 1 ? [] : r.queue.splice(0));
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		const chunks = r.live.chunks;
		const toolOutput = chunks.findIndex(
			(c) => c.type === "tool-output-available" && c.toolCallId === "c1",
		);
		const starts = chunks.flatMap((c, i) => (c.type === "start-step" ? [i] : []));
		const marker = chunks.findIndex((c) => c.type === STEER_PART);
		expect(toolOutput).toBeGreaterThanOrEqual(0);
		expect(starts).toHaveLength(2);
		expect(marker).toBeGreaterThan(toolOutput);
		expect(marker).toBeLessThan(starts[1]!);
		const part = chunks[marker];
		expect(part).toMatchObject({
			type: STEER_PART,
			id: "u-steered mid-turn",
			data: { messageId: "u-steered mid-turn" },
		});
		const at = (part as { data: { at: string } }).data.at;
		expect(Number.isNaN(Date.parse(at))).toBe(false);
		expect(outcome.responseMessage?.parts.some((p) => p.type === STEER_PART)).toBe(false);
		expect(outcome.inserts).toEqual([{ step: 1, items: [{ kind: "steer", seq: 7 }] }]);
	});

	test("two steers in one batch keep their order", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), textReply("folded answer")]);
		r.deps.tools = { probe };
		const first = member("first steer", true, 7);
		first.message = { ...first.message, id: "u-first" };
		const second = member("second steer", true, 8);
		second.message = { ...second.message, id: "u-second" };
		r.queue.push(first, second);
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 1 ? [] : r.queue.splice(0));
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		const markers = r.live.chunks.filter((c) => c.type === STEER_PART);
		expect(markers.map((c) => (c as { id?: string }).id)).toEqual(["u-first", "u-second"]);
	});

	test("a rejoining reader is replayed the data-steer chunk", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), textReply("folded answer")]);
		r.deps.tools = { probe };
		const steered = member("steered mid-turn", true, 7);
		r.queue.push(steered);
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 1 ? [] : r.queue.splice(0));
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		const markers = r.live.chunks.filter((c) => c.type === STEER_PART);
		expect(markers).toHaveLength(1);
		const late = member("late joiner");
		joinMember("c1", r.live, r.members, late);
		expect(late.chunks.filter((c) => c.type === STEER_PART)).toEqual(markers);
	});

	test("a steer admitted before a failing next step flushes before the terminal chunk", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), new Error("next step failed")]);
		r.deps.tools = { probe };
		const steered = member("steered mid-turn", true, 7);
		r.queue.push(steered);
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 1 ? [] : r.queue.splice(0));
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		const chunks = r.live.chunks;
		const marker = chunks.findIndex((c) => c.type === STEER_PART);
		const terminal = chunks.findIndex((c) => c.type === "error" || c.type === "finish");
		expect(marker).toBeGreaterThanOrEqual(0);
		expect(terminal).toBeGreaterThan(marker);
	});

	test("a steer admitted while the next model never answers emits on the wire after the previous step", async () => {
		const probe = probeTool();
		const controller = new AbortController();
		const r = rig(
			[
				toolCallStep("c1", 1),
				{
					drive: async ({ options }) => {
						if (options.abortSignal?.aborted) return;
						await new Promise<void>((resolve) => {
							options.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
						});
					},
				},
			],
			{ signal: controller.signal },
		);
		r.deps.tools = { probe };
		const steered = member("steered mid-turn", true, 7);
		r.queue.push(steered);
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 1 ? [] : r.queue.splice(0));
		const driving = driveStream(r.deps);
		for (
			let i = 0;
			i < 200 && !r.live.chunks.some((c) => c.type === STEER_PART);
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const chunks = r.live.chunks;
		const toolOutput = chunks.findIndex(
			(c) => c.type === "tool-output-available" && c.toolCallId === "c1",
		);
		const marker = chunks.findIndex((c) => c.type === STEER_PART);
		expect(toolOutput).toBeGreaterThanOrEqual(0);
		expect(marker).toBeGreaterThan(toolOutput);
		expect(chunks.slice(marker).some((c) => c.type === "start-step")).toBe(false);
		controller.abort();
		await driving.catch((err: unknown) => err);
		const reply = await replyFromWire(chunks);
		expect(reply?.parts).toContainEqual(
			expect.objectContaining({
				type: STEER_PART,
				id: "u-steered mid-turn",
				data: expect.objectContaining({ messageId: "u-steered mid-turn" }),
			}),
		);
	});

	test("a fenced claim goes back to the queue — no join, no fold", async () => {
		const r = rig([textReply("answer")], { holdsAuthority: () => false });
		const steered = member("fenced steer");
		r.queue.push(steered);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.unrequeued).toEqual([[steered]]);
		expect(r.members).toEqual([]);
		expect(r.prompts[0]).not.toContain("fenced steer");
	});

	test("a steer that cannot convert is settled with an error — it never joins the wire", async () => {
		const r = rig([textReply("answer")]);
		const poison = member("poison");
		poison.message = {
			id: "poison",
			role: "user",
			parts: [
				{ type: "text", text: "read this" },
				{ type: "file", mediaType: "image/png", filename: "x.png", url: "not a url" },
			],
		} as Message;
		r.queue.push(poison);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.settlements.length).toBe(1);
		const settled = r.settlements[0]!.done;
		expect(settled.kind).toBe("error");
		if (settled.kind !== "error") return;
		expect(settled.message).toContain("could not be prepared");
		expect(r.members).toEqual([]);
		expect(poison.chunks).toEqual([]);
		expect(r.prompts[0]).not.toContain("read this");
	});

	test("steering ownership names the converted event's seq — a duplicate id never owns a failed conversion", async () => {
		const checkpoints: Array<{ ownedInputSeqs?: number[]; steerMark?: number }> = [];
		const consumed: number[][] = [];
		const r = rig([textReply("answer")], {
			onOwnedInputs: (seqs) => consumed.push([...seqs]),
			saveStep: (patch) => checkpoints.push(patch),
		});
		const ok = member("converts", true, 2);
		ok.message = { ...ok.message, id: "dup" };
		const poison = member("poison", true, 3);
		poison.message = {
			id: "dup",
			role: "user",
			parts: [
				{ type: "text", text: "read this" },
				{ type: "file", mediaType: "image/png", filename: "x.png", url: "not a url" },
			],
		} as Message;
		r.queue.push(ok, poison);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(r.settlements.length).toBe(1);
		expect(r.settlements[0]!.m).toBe(poison);
		expect(r.settlements[0]!.done.kind).toBe("error");
		const ownership = checkpoints.find((c) => c.ownedInputSeqs !== undefined);
		expect(ownership?.ownedInputSeqs).toEqual([2]);
		expect(consumed).toEqual([[2]]);
		expect(ownership?.steerMark).toBe(2);
		expect(outcome.steerMark).toBe(2);
	});

	test("a fence landing mid-conversion settles the successful steer — no join, no fold (#115)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-st-fifo-"));
		fifoDirs.push(dir);
		const fifo = join(dir, "photo.png");
		execSync(`mkfifo '${fifo}'`);
		let holds = true;
		const r = rig([textReply("answer")], {
			holdsAuthority: () => holds,
			view: {
				convId: "c1",
				modelRef: "fake-1",
				tools: {},
				modalities: new Set(["text", "image"]),
				carries: () => true,
				skillRef: () => {
					throw new Error("no skill parts expected in this fixture");
				},
			},
		});
		const steer = member("photo steer");
		steer.message = {
			id: "photo-steer",
			role: "user",
			parts: [
				{
					type: ATTACHMENT_PART,
					data: { path: fifo, mediaType: "image/png", filename: "photo.png", size: 7 },
				},
			],
		} as Message;
		r.queue.push(steer);
		const driving = driveStream(r.deps);
		await new Promise((res) => setTimeout(res, 20));
		holds = false;
		await writeFile(fifo, "pngdata");
		const outcome = await driving;
		expect(outcome.kind).toBe("ok");
		expect(r.settlements).toEqual([{ m: steer, done: { kind: "fenced" } }]);
		expect(r.unrequeued).toEqual([]);
		expect(r.members).toEqual([]);
		expect(steer.chunks).toEqual([]);
		expect(r.prompts[0]).not.toContain("photo.png");
	});

	test("an overflow on a recoverable attempt holds the failure off the wire for the resume", async () => {
		const r = rig([overflowError()], { overflowRecoverable: true });
		const head = member("head");
		r.members.push(head);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.holdForRecovery).toBe(true);
		expect(outcome.errorText).toBeTruthy();
		expect(outcome.loop.detector).toBeDefined();
		expect(r.live.chunks.some((c) => c.type === "error")).toBe(false);
		expect(head.chunks).toEqual(r.live.chunks);
	});

	const realArms = (info: { projectedInputTokens: number | null; stepNumber: number }) =>
		preemptArm({
			projectedInputTokens: info.projectedInputTokens,
			contextWindow: 1000,
			uncapped: false,
		});

	test("a pre-empt arm at the step boundary stops the next call and holds the rail for the fold-resume", async () => {
		const r = rig([toolCallStep("c1", 900), textReply("never reached")]);
		r.deps.overflowRecoverable = true;
		r.deps.tools = { probe: probeTool() };
		r.deps.step = { ...r.deps.step, contextWindow: 1000 };
		r.rulesInit.preemptCheck = realArms;
		const head = member("head");
		r.members.push(head);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.holdForRecovery).toBe(true);
		expect(outcome.preempt).toEqual({ arm: "pressure", step: 1 });
		expect(r.prompts).toHaveLength(1);
		expect(r.live.chunks.some((c) => c.type === "error")).toBe(false);
		expect(head.chunks).toEqual(r.live.chunks);
		const err = failureFromStream(outcome);
		expect(err).toBeInstanceOf(PreemptCompactError);
		expect(err).toBeInstanceOf(ContextOverflowError);
		if (!(err instanceof PreemptCompactError)) return;
		expect(err.arm).toBe("pressure");
		expect(err.stepNumber).toBe(1);
	});

	test("without the recovery budget the pre-empt check is never consulted", async () => {
		let consulted = 0;
		const r = rig([toolCallStep("c1", 900), textReply("done")]);
		r.deps.tools = { probe: probeTool() };
		r.deps.step = { ...r.deps.step, contextWindow: 1000 };
		r.rulesInit.preemptCheck = (info) => {
			consulted++;
			return realArms(info);
		};
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.prompts).toHaveLength(2);
		expect(consulted).toBe(0);
	});

	test("an unrecoverable failure reaches the wire and reports its text", async () => {
		const r = rig([overflowError()]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.holdForRecovery).toBe(false);
		expect(outcome.errorText).toContain("maximum context length");
		expect(r.live.chunks.some((c) => c.type === "error")).toBe(true);
	});

	test("a content-filtered attempt retries the identical request once and hides the error", async () => {
		const blocked: LanguageModelV4StreamPart = { type: "error", error: new Error(filterWarning) };
		const r = rig([[blocked], textReply("recovered")]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.prompts).toHaveLength(2);
		expect(r.prompts[0]).toBe(r.prompts[1]);
		expect(r.live.chunks.some((c) => c.type === "error")).toBe(false);
	});

	test("a second filter exhausts the budget — the outcome reports the retry was spent", async () => {
		const blocked: LanguageModelV4StreamPart = { type: "error", error: new Error(filterWarning) };
		const r = rig([[blocked], [blocked]]);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.filterRetryUsed).toBe(true);
		expect(outcome.errorText).toContain("blocked this request again");
	});

	test("a decided cut issues the tools-off landing: nudge tail, toolChoice none, exactly one step", async () => {
		const r = rig([toolCallStep("c1", 900), textReply("wrapped up")]);
		r.deps.step = { ...r.deps.step, contextWindow: 1000 };
		r.deps.tools = { probe: probeTool() };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.prompts).toHaveLength(2);
		expect(r.prompts[1]).toContain("context window is nearly full");
		expect(r.toolChoices[1]).toContain("none");
	});

	test("a model that calls a tool on the tools-off landing fails the turn loudly", async () => {
		const r = rig([toolCallStep("c1", 900), toolCallStep("c2", 900)]);
		r.deps.step = { ...r.deps.step, contextWindow: 1000 };
		r.deps.tools = { probe: probeTool() };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.errorText).toContain("tool choice was none");
		expect(r.prompts).toHaveLength(2);
	});

	test("a fence mid-stream rejects the drive — the authority check is per chunk", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const parked = {
			specificationVersion: "v4",
			provider: "fake",
			modelId: "parked",
			supportedUrls: {},
			doGenerate() {
				throw new Error("unimplemented");
			},
			doStream() {
				let cancelled = false;
				return {
					stream: new ReadableStream<LanguageModelV4StreamPart>({
						async start(controller) {
							controller.enqueue({ type: "stream-start", warnings: [] });
							controller.enqueue({ type: "text-start", id: "t1" });
							controller.enqueue({ type: "text-delta", id: "t1", delta: "partial" });
							await gate;
							if (cancelled) return;
							controller.enqueue({ type: "text-end", id: "t1" });
							controller.enqueue({
								type: "finish",
								finishReason: { unified: "stop", raw: undefined },
								usage: {
									inputTokens: {
										total: 1,
										noCache: undefined,
										cacheRead: undefined,
										cacheWrite: undefined,
									},
									outputTokens: { total: 1, text: undefined, reasoning: undefined },
								},
							});
							controller.close();
						},
						cancel() {
							cancelled = true;
						},
					}),
				};
			},
		} as unknown as LanguageModel;
		let holds = true;
		const r = rig([], {
			assertAuthority: () => {
				if (!holds) throw new Error("epoch advanced");
			},
			holdsAuthority: () => holds,
		});
		r.deps.step = { model: parked, system: "test" };
		const driving = driveStream(r.deps);
		await new Promise((res) => setTimeout(res, 20));
		holds = false;
		release();
		await expect(driving).rejects.toThrow("epoch advanced");
	});

	test("a rejected tool call still feeds the repeat detector — warning at threshold", async () => {
		const input = JSON.stringify({ q: "same" });
		const oneRejection = (n: number): LanguageModelV4StreamPart[] => [
			{ type: "stream-start", warnings: [] },
			{
				type: "tool-call",
				toolCallId: `rej-${n}`,
				toolName: "probe",
				input,
				invalid: true,
				error: new Error("invalid input"),
				dynamic: false,
			} as unknown as LanguageModelV4StreamPart,
			{
				type: "finish",
				finishReason: { unified: "tool-calls", raw: undefined },
				usage: {
					inputTokens: {
						total: 1,
						noCache: undefined,
						cacheRead: undefined,
						cacheWrite: undefined,
					},
					outputTokens: { total: 1, text: undefined, reasoning: undefined },
				},
			},
		];
		const scripts = [
			...Array.from({ length: LOOP_DETECT_WARN }, (_, i) => oneRejection(i)),
			textReply("gave up asking"),
		];
		const badProbe = defineTool({
			description: "test tool",
			input: z.object({ want: z.string() }),
			execute: async () => "unreachable — schema rejects first",
		});
		const warnSpy = spyOn(log, "warn").mockImplementation(() => {});
		try {
			const r = rig(scripts);
			r.deps.tools = { probe: badProbe };
			const outcome = await driveStream(r.deps);
			expect(outcome.kind).toBe("ok");
			const detectorWarns = warnSpy.mock.calls.filter((c) => c[0] === "loop detector");
			expect(detectorWarns).toHaveLength(1);
			expect(detectorWarns[0]![1]).toMatchObject({ tool: "probe", count: LOOP_DETECT_WARN });
			expect(r.prompts.at(-1)).toContain("Loop check:");
		} finally {
			warnSpy.mockRestore();
		}
	});

	test("the digest ring captures bounded evidence while the stream lives", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 1), textReply("done")], {
			evidence: { calls: 2, argChars: 40, outChars: 60 },
		});
		r.deps.tools = { probe };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(outcome.toolCalls).toEqual(["probe"]);
		expect(outcome.digestRing.length).toBe(1);
		expect(outcome.digestRing[0]!.entry.tool).toBe("probe");
		expect(outcome.digestRing[0]!.entry.result).toContain("probe-result-7f3a");
		expect(outcome.digestRing[0]!.entry.ok).toBe(true);
	});

	test("a script output's call record expands into script.<tool> digest entries and tool calls", async () => {
		const script = defineTool({
			description: "test tool",
			input: z.object({ code: z.string() }),
			execute: async () => ({
				text: "Script completed in 0.1s · 2 tool calls\ndigest",
				calls: [
					{ tool: "bash", args: '{"command":"ls"}', ok: true, result: "file1" },
					{ tool: "fetch", args: '{"url":"https://x"}', ok: false, result: "dead" },
				],
			}),
		});
		const scriptStep: LanguageModelV4StreamPart[] = [
			{ type: "stream-start", warnings: [] },
			{ type: "tool-call", toolCallId: "c1", toolName: "script", input: '{"code":"x"}' },
			{
				type: "finish",
				finishReason: { unified: "tool-calls", raw: undefined },
				usage: {
					inputTokens: {
						total: 1,
						noCache: undefined,
						cacheRead: undefined,
						cacheWrite: undefined,
					},
					outputTokens: { total: 1, text: undefined, reasoning: undefined },
				},
			},
		];
		const r = rig([scriptStep, textReply("done")], {
			evidence: { calls: 8, argChars: 40, outChars: 60 },
		});
		r.deps.tools = { script };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(outcome.toolCalls).toEqual(["script", "script.bash", "script.fetch"]);
		const tools = outcome.digestRing.map((d) => d.entry.tool);
		expect(tools).toEqual(["script", "script.bash", "script.fetch"]);
		const bash = outcome.digestRing[1]!.entry;
		expect(bash.ok).toBe(true);
		expect(bash.args).toContain("command");
		const fetch = outcome.digestRing[2]!.entry;
		expect(fetch.ok).toBe(false);
		expect(fetch.result).toContain("dead");
	});

	test("the outcome carries the final step's outbound prompt as the window record", async () => {
		const probe = probeTool();
		const r = rig([toolCallStep("c1", 10), textReply("done")], {
			tools: { probe: probe },
		});
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(outcome.steps).toBe(2);
		expect(typeof outcome.model).toBe("string");
		const w = outcome.window;
		expect(w).not.toBeNull();
		expect(w!.v).toBe(1);
		expect(w!.system).toBe("test");
		expect(w!.tools.map((t) => t.name)).toEqual(["probe"]);
		expect(w!.messages.map((m) => (m as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"tool",
		]);
		expect(w!.segments.history).toBeGreaterThan(0);
		expect(w!.segments.toolResults).toBeGreaterThan(0);
	});

	test("the window record shows the frozen declarations sent, not the live tool list", async () => {
		const frozenToolsJson = JSON.stringify([
			{
				name: "probe",
				type: "function",
				description: "probe version one with a longer frozen description",
				inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
			},
		]);
		const liveProbe = defineTool({
			description: "v2",
			input: z.object({ other: z.string() }),
			execute: async () => "ok",
		});
		const r = rig([textReply("done")], { tools: { probe: liveProbe } });
		r.deps.step = { ...r.deps.step, frozenToolsJson };
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		if (outcome.kind !== "ok") return;
		expect(outcome.window).not.toBeNull();
		expect(outcome.window!.tools).toEqual([
			{
				name: "probe",
				description: "probe version one with a longer frozen description",
				parameters: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
			},
		]);
		const frozenChars = "probe".length + "probe version one with a longer frozen description".length + JSON.stringify({ type: "object", properties: { q: { type: "string" } }, additionalProperties: false }).length + 16;
		expect(outcome.window!.segments.toolDefs).toBe(frozenChars);
	});

	test("a failed run still carries its last completed step's window; a stepless failure carries none", async () => {
		const r = rig([toolCallStep("c1", 10), new Error("provider died")], {
			tools: { probe: probeTool() },
		});
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("failed");
		if (outcome.kind === "ok") return;
		expect(outcome.steps).toBe(1);
		expect(outcome.window).not.toBeNull();
		expect(outcome.window!.messages).toHaveLength(1);
		expect((outcome.window!.messages[0] as { role: string }).role).toBe("user");

		const stepless = rig([new Error("cold dead")]);
		const deadOutcome = await driveStream(stepless.deps);
		expect(deadOutcome.kind).toBe("failed");
		if (deadOutcome.kind === "ok") return;
		expect(deadOutcome.steps).toBe(0);
		expect(deadOutcome.window).toBeNull();
	});
});

describe("wire-tail checkpoint", () => {
	const delta = (text: string): LanguageModelV4StreamPart => ({
		type: "text-delta",
		id: "t1",
		delta: text,
	});
	const usage = {
		inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
		outputTokens: { total: 1, text: undefined, reasoning: undefined },
	};
	const script = (deltas: string[]): LanguageModelV4StreamPart[] => [
		{ type: "stream-start", warnings: [] },
		{ type: "text-start", id: "t1" },
		...deltas.map(delta),
		{ type: "text-end", id: "t1" },
		{
			type: "finish",
			finishReason: { unified: "stop", raw: undefined },
			usage,
		},
	];
	const tailTexts = (patch: { partial?: unknown }): string[] => {
		if (!Array.isArray(patch.partial)) return [];
		return patch.partial
			.filter((m): m is { content: { type: string; text: string }[] } =>
				Array.isArray((m as { content?: unknown }).content),
			)
			.flatMap((m) => m.content)
			.filter((p) => p.type === "text")
			.map((p) => p.text);
	};

	test("a mid-step text stream checkpoints its tail at most once a second", async () => {
		const checkpoints: { partial?: unknown; loopState?: unknown }[] = [];
		const r = rig([script(["hel", "lo ", "world"])], {
			saveStep: (p) => checkpoints.push(p),
		});
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		const tails = checkpoints.filter(
			(c) => c.partial !== undefined && c.loopState === undefined,
		);
		expect(tails).toHaveLength(1);
		expect(tailTexts(tails[0]!)).toEqual(["hel"]);
	});

	test("deltas past the one-second window checkpoint again with the grown tail", async () => {
		const realNow = Date.now;
		let t = realNow();
		Date.now = () => (t += 1_001);
		try {
			const checkpoints: { partial?: unknown; loopState?: unknown }[] = [];
			const r = rig([script(["hel", "lo ", "world"])], {
				saveStep: (p) => checkpoints.push(p),
			});
			const outcome = await driveStream(r.deps);
			expect(outcome.kind).toBe("ok");
			const tails = checkpoints.filter(
				(c) => c.partial !== undefined && c.loopState === undefined,
			);
			expect(tails.map(tailTexts)).toEqual([["hel"], ["hello "], ["hello world"]]);
		} finally {
			Date.now = realNow;
		}
	});
});

describe("stubSupersededFrames — issue #606 within-turn frame stubbing", () => {
	const frameResult = (id: string) => ({
		role: "tool" as const,
		content: [
			{
				type: "tool-result" as const,
				toolCallId: id,
				toolName: "screenshot",
				output: {
					type: "content" as const,
					value: [
						{ type: "text" as const, text: `frame ${id}` },
						{
							type: "file" as const,
							mediaType: "image/png",
							data: { type: "data" as const, data: new Uint8Array(1000) },
						},
					],
				},
			},
		],
	});

	test("with two frames, the older becomes a text stub; the newest keeps its image", () => {
		const messages = [
			{ role: "user" as const, content: "drive" },
			frameResult("c1"),
			frameResult("c2"),
		];
		const out = stubSupersededFrames(messages);
		expect(out).not.toBe(messages);
		const c1 = out[1] as { content: Array<{ output?: { type?: string; value?: unknown } }> };
		const c2 = out[2] as { content: Array<{ output?: { type?: string; value?: unknown } }> };
		expect(c1.content[0]!.output!.type).toBe("text");
		expect(String(c1.content[0]!.output!.value)).toContain("frame c1");
		expect(String(c1.content[0]!.output!.value)).toContain("superseded");
		expect(c2.content[0]!.output!.type).toBe("content");
	});

	test("a single frame, text-only results, and string content stay untouched", () => {
		const one = [frameResult("c1")];
		expect(stubSupersededFrames(one)).toBe(one);
		const textOnly = [
			{
				role: "tool" as const,
				content: [
					{
						type: "tool-result" as const,
						toolCallId: "c1",
						toolName: "inspect",
						output: { type: "text" as const, value: "state" },
					},
				],
			},
			{
				role: "tool" as const,
				content: "plain string result",
			},
		] as never[];
		expect(stubSupersededFrames(textOnly as never)).toBe(textOnly);
	});
});

describe("steers that arrive as the turn changes", () => {
	test("steers handed back after a stop are settled, so no sender is left waiting", () => {
		const r = rig([]);
		const late = member("late", true, 7);
		returnSteers({ ...r.deps, holdsAuthority: () => false }, { members: [late], messages: [] }, "never acked");
		expect(r.settlements).toEqual([{ m: late, done: { kind: "fenced" } }]);
		expect(r.unrequeued).toEqual([]);
	});

	test("a steer whose conversion fails after a stop reads as stopped, not as a broken message", async () => {
		const r = rig([]);
		const broken = member("broken", true, 8);
		broken.message.parts.push({ type: "file", mediaType: "image/png", filename: "x.png", url: "not a url" });
		let checks = 0;
		const batch = await claimSteerBatch({
			...r.deps,
			claimSteers: () => [broken],
			holdsAuthority: () => ++checks === 1,
		});
		expect(batch?.members).toEqual([]);
		expect(r.settlements).toEqual([{ m: broken, done: { kind: "fenced" } }]);
	});

	test("a steer at the forced last step does not switch the tools back on", async () => {
		const r = rig([toolCallStep("c1", 900), textReply("wrapped up")]);
		r.deps.step = { ...r.deps.step, contextWindow: 1000 };
		r.deps.tools = { probe: probeTool() };
		const late = member("one more thing");
		let claims = 0;
		r.deps.claimSteers = () => (++claims === 2 ? [late] : []);
		const outcome = await driveStream(r.deps);
		expect(outcome.kind).toBe("ok");
		expect(r.prompts[1]).toContain("one more thing");
		expect(r.toolChoices[1]).toContain("none");
	});
});
