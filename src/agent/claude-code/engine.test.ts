import { convertToModelMessages } from "ai";
// The claude engine's integration suite: driveClaude over the fake
// query (testkit/fake-claude.ts) with the real bridge and a scripted
// ToolSet, asserting the wire, journal, and outcome contracts it shares
// with driveStream — plus the engine-specific rulings (mid-turn
// steer fold, no forced cuts, loud rate-limit/auth text, overflow
// recovery hold).

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setLogFile } from "../../log.ts";
import { tmpDir } from "../../testkit.ts";
import type { PromptMessage } from "../../prompt-message.ts";
import type { Message, MessageChunk } from "../../message.ts";
import { STEER_PART } from "../steer-parts.ts";
import { openCacheObservation } from "../../cache-observation.ts";
import { z } from "zod";
import { defineTool, type Tools } from "../../tool.ts";
import type { AuthStore } from "../../auth.ts";
import type { ConfigRef } from "../../config.ts";
import type { Config } from "../../config-schema.ts";
import { type FakeStep, type FakeUsageInput, fakeClaude } from "../../testkit/fake-claude.ts";
import { TurnState } from "../../turn/state.ts";
import { isTransientTurnFailure } from "../provider-errors.ts";
import { openStepRules } from "../../turn/step-rules.ts";
import { replyFromWire } from "../../turn/unlanded-progress.ts";
import { type MemberSettlement, openLive, type WireMember } from "../../turn/live-wire.ts";
import type { StreamDeps } from "../../turn/stream.ts";
import type { TurnJournal } from "../../turn-journal.ts";
import { type ClaudeEngineConfig, driveClaude } from "./engine.ts";
import type {
	ClaudeContentBlock,
	ClaudeEvent,
	ClaudeQuery,
	ClaudeStreamEvent,
} from "./translate.ts";
import type { ClaudeStep } from "./mod.ts";
import { createToolBridge, type ToolBridge } from "./tools.ts";

// A recorder for the journal calls the engine makes — the sqlite
// journal's own semantics are covered by turn-journal tests; here we
// pin that the engine makes the calls a resume would replay.
function recordingJournal() {
	const inputs: Array<{ callId: string; name: string; args: unknown }> = [];
	const errors: Array<{ runId: string; callId: string; error: unknown }> = [];
	const checkpoints: unknown[] = [];
	const journal = {
		noteToolInput: (_runId: string, callId: string, name: string, args: unknown) => {
			inputs.push({ callId, name, args });
		},
		noteToolError: (runId: string, callId: string, error: unknown) => {
			errors.push({ runId, callId, error });
		},
	} as unknown as TurnJournal;
	// The engines checkpoint through the saveStep seam (#195), never the
	// journal directly — the recorder mirrors the seam, not the vendor.
	const saveStep = (patch: unknown): void => {
		checkpoints.push(patch);
	};
	return { journal, inputs, errors, checkpoints, saveStep };
}

const fakeAuth: AuthStore = {
	resolve: async (name) => `token-for-${name}`,
	has: () => true,
	names: () => ["claude-code"],
};

const fakeConfigRef = (providers: Config["providers"] = {}): ConfigRef => ({
	current: { providers } as Config,
	ttsDown: false,
});

interface RecMember extends WireMember {
	chunks: MessageChunk[];
}

function member(): RecMember {
	const chunks: MessageChunk[] = [];
	return {
		seq: 1,
		message: { id: "u-1", role: "user", parts: [{ type: "text", text: "do the thing" }] },
		sink: {
			delivery: "stream",
			onTextDelta() {},
			onReasoningDelta() {},
			onToolCall() {},
			onStreamChunk: (c) => chunks.push(c),
			onDone() {},
		},
		chunks,
	};
}

function headSink() {
	return {
		text: "",
		reasoning: "",
		calls: [] as Array<{ tool: string; input: unknown }>,
		onTextDelta(d: string) {
			this.text += d;
		},
		onReasoningDelta(d: string) {
			this.reasoning += d;
		},
		onToolCall(toolName: string, input: unknown) {
			this.calls.push({ tool: toolName, input });
		},
		onRetract(lost: { text: number; reasoning: number }) {
			this.text = this.text.slice(0, this.text.length - lost.text);
			this.reasoning = this.reasoning.slice(0, this.reasoning.length - lost.reasoning);
		},
	};
}

function echoTools(): Tools {
	return {
		echo: defineTool({
			description: "echo the message",
			input: z.object({ message: z.string() }),
			execute: async ({ message }) => `echo:${message}`,
		}),
		failing: defineTool({
			description: "always fails",
			input: z.object({}),
			execute: async (): Promise<string> => {
				throw new Error("boom-from-tool");
			},
		}),
	};
}

const BASE_STEP: ClaudeStep = {
	engine: "claude-code",
	label: "claude/claude-sonnet-4-5",
	modelId: "claude-sonnet-4-5",
	auth: "claude-code",
	system: "test system",
	thinking: { effort: "medium" },
	contextWindow: 200_000,
	maxTurns: 50,
};

type RigOver = Partial<Omit<StreamDeps<RecMember>, "step">> & { step?: ClaudeStep };

function rig(over: RigOver = {}) {
	const head = headSink();
	const members = [member()];
	const live = openLive();
	const settlements: Array<{ m: RecMember; done: MemberSettlement }> = [];
	const claimed: number[][] = [];
	const state = new TurnState({ convId: "c-claude", watchdog: null, request: "do the thing" });
	const rules = openStepRules({
		convId: "c-claude",
		epoch: 1,
		model: "claude/claude-sonnet-4-5",
		state,
		signal: new AbortController().signal,
		contextWindow: BASE_STEP.contextWindow,
		priorInputTokens: null,
		filterRetryUsed: false,
		maxRetries: undefined,
		transientRetryDelayMs: undefined,
		overflowRecoverable: false,
		assertAuthority: () => {},
		holdsAuthority: () => true,
	});
	const deps: Omit<StreamDeps<RecMember>, "step"> & { step: ClaudeStep } = {
		convId: "c-claude",
		epoch: 1,
		head,
		members,
		live,
		state,
		assertAuthority: () => {},
		holdsAuthority: () => true,
		step: BASE_STEP,
		messages: [{ role: "user", content: "do the thing" }],
		tools: {},
		view: {
			convId: "c-claude",
			modelRef: "claude/claude-sonnet-4-5",
			tools: {},
			modalities: new Set(["text"]),
			carries: () => true,
			skillRef: () => {
				throw new Error("no skill parts expected in this fixture");
			},
		},
		claimSteers: () => {
			claimed.push([1]);
			return [];
		},
		unrequeueSteers: () => {},
		settle: (m, done) => settlements.push({ m, done }),
		steerMarkSeed: 0,
		ownedInputSeqs: [],
		sourceInputSeq: () => null,
		partial: null,
		seenText: false,
		toolCalls: [],
		digest: [],
		overflowRecoverable: false,
		rules,
		evidence: undefined,
		runId: "run-claude-1",
		saveStep: () => {},
		turnStartMs: Date.now(),
		signal: new AbortController().signal,
		...over,
	};
	return {
		deps,
		head,
		members,
		live,
		settlements,
		claimed,
	};
}

async function run(
	steps: FakeStep[] | ((getBridge: () => ToolBridge | null) => FakeStep[]),
	over: RigOver = {},
	engine: Partial<ClaudeEngineConfig> = {},
) {
	const bridgeRef: { current: ToolBridge | null } = { current: null };
	const getBridge = (): ToolBridge | null => bridgeRef.current;
	const scripted = typeof steps === "function" ? steps(getBridge) : steps;
	const fake = fakeClaude(scripted);
	const r = rig(over);
	const rec = recordingJournal();
	const journal = rec.journal;
	const outcome = await driveClaude(
		{
			query: fake.query,
			auth: fakeAuth,
			configRef: fakeConfigRef({ claude: { kind: "claude-code", auth: "claude-code" } }),
			configDir: "/tmp",
			...engine,
			bridgeFactory: (d: { convId: string; tools: Tools }) => {
				const real = createToolBridge(d);
				bridgeRef.current = real;
				return real;
			},
		} as unknown as ClaudeEngineConfig,
		{ ...r.deps, journal, saveStep: rec.saveStep },
	);
	return { outcome, fake, bridge: bridgeRef.current, ...r, journal, rec };
}

const types = (chunks: MessageChunk[]): string[] => chunks.map((c) => c.type);

describe("driveClaude — wire and outcome parity", () => {
	test("records the cache lifetime split from streamed usage", async () => {
		for (const [label, usage, expected] of [
			["one-hour", { ephemeral1h: 12 }, 3_600_000],
			["five-minute", { ephemeral5m: 12 }, 300_000],
			["none", {}, null],
			["zero", { ephemeral1h: 0, ephemeral5m: 0 }, null],
		] as const) {
			const db = new Database(":memory:");
			const observation = openCacheObservation(db);
			await run([{ kind: "text", text: "hello", usage }], {}, { observation });
			const row = db.query<{ cache_ttl_ms: number | null }, []>(
				"SELECT cache_ttl_ms FROM model_cache_calls",
			).get();
			expect(row?.cache_ttl_ms, label).toBe(expected);
			db.close();
		}
	});

	test("a bridged MCP tool description change does not change the wire head hash", async () => {
		const db = new Database(":memory:");
		const observation = openCacheObservation(db);
		const makeTools = (description: string): Tools => ({
			bridge: defineTool({
				description,
				input: z.object({ value: z.string() }),
				execute: async ({ value }) => value,
			}),
		});
		await run([{ kind: "text", text: "one" }], { tools: makeTools("old description") }, { observation });
		await run([{ kind: "text", text: "two" }], { tools: makeTools("new description") }, { observation });
		const hashes = db
			.query<{ head_hash: string; request_hash: string }, []>(
				"SELECT head_hash, request_hash FROM model_cache_calls ORDER BY started_ms, rowid",
			)
			.all();
		expect(hashes).toHaveLength(2);
		expect(hashes[0]!.head_hash).toBe(hashes[1]!.head_hash);
		expect(hashes[0]!.request_hash).toBe(hashes[1]!.request_hash);
		db.close();
	});

	test("uses final message_delta output usage", async () => {
		const { outcome, members } = await run([
			{
				kind: "stream-text",
				text: "hello",
				usage: { outputTokens: 8 },
				deltaUsage: { outputTokens: 36 },
			},
		]);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		const finish = members[0]!.chunks.findLast((c) => c.type === "finish");
		expect(finish?.type).toBe("finish");
		if (finish?.type === "finish") {
			const metadata = finish.messageMetadata as { usage?: { output?: number } };
			expect(metadata.usage?.output).toBe(36);
		}
		expect(outcome.usage?.outputTokens).toBe(36);
	});

	test("result usage mismatch does not replace final per-call usage", async () => {
		const { outcome } = await run([
			{
				kind: "stream-text",
				text: "hello",
				usage: { outputTokens: 8 },
				deltaUsage: { outputTokens: 36 },
			},
			{ kind: "result", usage: { outputTokens: 50 } },
		]);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		expect(outcome.usage?.outputTokens).toBe(36);
	});

	test("streamed text lands in both sinks with the canonical part lifecycle", async () => {
		const { outcome, members, live } = await run([
			{ kind: "stream-text", text: "hello world", usage: { inputTokens: 10, outputTokens: 5 } },
		]);
		expect(outcome.kind).toBe("ok");
		const seq = types(members[0]!.chunks);
		expect(seq).toEqual([
			"start",
			"start-step",
			"text-start",
			"text-delta",
			"text-delta",
			"text-end",
			"finish-step",
			"data-context",
			"finish",
		]);
		// The live buffer mirrors the member sink chunk-for-chunk.
		expect(types(live.chunks)).toEqual(seq);
		const finish = members[0]!.chunks.at(-1);
		expect(finish?.type).toBe("finish");
		if (finish?.type === "finish") {
			expect(finish.messageMetadata).toMatchObject({
				model: "claude/claude-sonnet-4-5",
				finishReason: "stop",
				usage: { input: 10, output: 5, lastInput: 10 },
			});
			// The streamed delta noted the first token; the stamp rides the
			// finish metadata in the same shape the API lane writes.
			const md = finish.messageMetadata as { ttftMs?: unknown };
			expect(typeof md.ttftMs).toBe("number");
			expect(md.ttftMs as number).toBeGreaterThanOrEqual(0);
		}
	});

	test("a complete assistant message without stream frames still opens its call", async () => {
		const { outcome, members } = await run([
			{ kind: "text", text: "plain answer", usage: { inputTokens: 7 } },
		]);
		expect(outcome.kind).toBe("ok");
		expect(types(members[0]!.chunks)).toContain("start-step");
		expect(types(members[0]!.chunks)).toContain("finish");
		if (outcome.kind === "ok") {
			expect(outcome.responseMessage?.parts).toEqual([{ type: "step-start" }, { type: "text", text: "plain answer" }]);
			expect(outcome.finishReason).toBe("stop");
			expect(outcome.lastStepInputTokens).toBe(7);
		}
	});

	test("reasoning rides the wire and the reply message", async () => {
		const { outcome, head } = await run([
			{ kind: "reasoning", text: "thinking hard" },
			{ kind: "text", text: "answer" },
		]);
		expect(head.reasoning).toBe("thinking hard");
		if (outcome.kind === "ok") {
			expect(outcome.responseMessage?.parts).toEqual([
				{ type: "step-start" },
				{ type: "reasoning", text: "thinking hard" },
				{ type: "step-start" },
				{ type: "text", text: "answer" },
			]);
		}
	});

	test("two text steps join with the display-sink paragraph break", async () => {
		const { head } = await run([
			{ kind: "stream-text", text: "part one" },
			{ kind: "stream-text", text: "part two" },
		]);
		expect(head.text).toBe("part onepart two".replace("part two", "\n\npart two"));
	});

	test("usage accumulates across steps; lastInput is the final step's", async () => {
		const { outcome, members } = await run([
			{ kind: "text", text: "one", usage: { inputTokens: 10, outputTokens: 4 } },
			{ kind: "text", text: "two", usage: { inputTokens: 20, outputTokens: 6 } },
		]);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(outcome.usage).toMatchObject({ inputTokens: 30, outputTokens: 10 });
		expect(outcome.lastStepInputTokens).toBe(20);
		const ctx = members[0]!.chunks.find((c) => c.type === "data-context");
		expect(ctx).toBeDefined();
	});

	test("a turn without tool calls never claims — a late steer leads the successor turn", async () => {
		const { outcome, claimed, fake } = await run([{ kind: "text", text: "ok" }]);
		expect(claimed).toEqual([]);
		expect(fake.steers).toEqual([]);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(outcome.steerMark).toBe(0);
	});
});

describe("driveClaude — steers fold mid-turn (#582)", () => {
	function steerMember(): RecMember {
		const chunks: MessageChunk[] = [];
		return {
			seq: 7,
			message: {
				id: "u-7",
				role: "user",
				parts: [{ type: "text", text: "also mention bananas" }],
			},
		sink: {
			delivery: "stream",
			onTextDelta() {},
			onReasoningDelta() {},
			onToolCall() {},
			onStreamChunk: (c) => chunks.push(c),
			onDone() {},
		},
			chunks,
		};
	}

	// The lane hands the steer over once, at the first claim after it
	// arrived; later claims find nothing.
	function claimOnce(steer: RecMember): () => RecMember[] {
		let handed = false;
		return () => {
			if (handed) return [];
			handed = true;
			return [steer];
		};
	}

	const toolThen =
		(rest: FakeStep[], usage?: FakeUsageInput) =>
		(getBridge: () => ToolBridge | null): FakeStep[] => [
			{
				kind: "tool",
				name: "echo",
				input: { message: "hi" },
				...(usage !== undefined ? { usage } : {}),
				run: () => getBridge()!.invoke("echo", { message: "hi" }),
			},
			...rest,
		];

	test("a steer waiting when a tool settles goes to the CLI and joins the turn", async () => {
		const steer = steerMember();
		const { outcome, fake, members, rec } = await run(
			toolThen([{ kind: "ack" }, { kind: "text", text: "echoed, and bananas" }]),
			{ tools: echoTools(), claimSteers: claimOnce(steer) },
		);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		// Sent once, rendered like the transcript, with no trailer.
		expect(fake.steers).toHaveLength(1);
		const blocks = fake.steers[0]!.prompt.blocks;
		expect(blocks).toEqual([{ kind: "text", text: "[operator]\nalso mention bananas" }]);
		// The steer is a member now: it hears the rest of the reply.
		expect(members).toContain(steer);
		expect(steer.chunks.map((c) => c.type)).toContain("finish");
		const markerIndex = steer.chunks.findIndex((c) => c.type === STEER_PART);
		expect(markerIndex).toBeGreaterThanOrEqual(0);
		expect(steer.chunks[markerIndex]).toMatchObject({
			type: STEER_PART,
			id: "u-7",
			data: { messageId: "u-7" },
		});
		const markerAt = (steer.chunks[markerIndex] as { data: { at: string } }).data.at;
		expect(Number.isNaN(Date.parse(markerAt))).toBe(false);
		expect(steer.chunks.slice(markerIndex + 1).some((c) => c.type === "start-step")).toBe(true);
		expect(outcome.responseMessage?.metadata).toMatchObject({
			steers: [{ step: 1, seq: 7 }],
		});
		expect(outcome.responseMessage?.parts.some((p) => p.type === STEER_PART)).toBe(false);
		// Ownership and the mark persist with the fold, and the outcome
		// carries the mark forward.
		expect(rec.checkpoints).toContainEqual(
			expect.objectContaining({ ownedInputSeqs: [7], steerMark: 7 }),
		);
		expect(outcome.steerMark).toBe(7);
		// The window the gauge itemizes includes the steer.
		expect(JSON.stringify(outcome.window?.messages.at(-1))).toContain("also mention bananas");
	});

	test("a steer whose claim outlasts the query goes back to pending input", async () => {
		const steers = Array.from({ length: 40 }, () => steerMember());
		const returned: RecMember[] = [];
		const r = rig({
			claimSteers: () => steers.splice(0),
			unrequeueSteers: (members) => returned.push(...(members as RecMember[])),
		});
		let afterCall: (() => Promise<void>) | undefined;
		let claiming: Promise<void> | undefined;
		const claimed = [...steers];
		const fake = fakeClaude([{ kind: "text", text: "done already" }]);
		const late: ClaudeQuery = (call) =>
			(async function* () {
				for await (const event of fake.query(call)) {
					if (event.type === "result") claiming = afterCall?.();
					yield event;
				}
			})();
		await driveClaude(
			{
				query: late,
				auth: fakeAuth,
				configRef: fakeConfigRef(),
				configDir: "/tmp",
				bridgeFactory: (d) => {
					afterCall = d.afterCall as () => Promise<void>;
					return createToolBridge(d);
				},
			},
			{ ...r.deps },
		);
		await claiming;
		expect(returned).toEqual(claimed);
	});

	test("a result before the ack reads on through the CLI's follow-up turn", async () => {
		const steer = steerMember();
		const { outcome } = await run(
			toolThen([
				{
					kind: "stream-text",
					text: "echoed",
					usage: { outputTokens: 30 },
					deltaUsage: { outputTokens: 45 },
				},
				{ kind: "result" },
				{ kind: "ack" },
				{
					kind: "stream-text",
					text: "and bananas",
					usage: { outputTokens: 11 },
					deltaUsage: { outputTokens: 17 },
				},
			], { outputTokens: 0 }),
			{ tools: echoTools(), claimSteers: claimOnce(steer) },
		);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		const texts = outcome.responseMessage?.parts
			.filter((p) => p.type === "text")
			.map((p) => (p as { text: string }).text);
		expect(texts).toEqual(["echoed", "and bananas"]);
		expect(outcome.usage?.outputTokens).toBe(62);
	});

	test("a follow-up turn that closes without its own result fails", async () => {
		const { outcome } = await run(
			toolThen([
				{ kind: "text", text: "one" },
				{ kind: "result" },
				{ kind: "text", text: "two, cut" },
				{ kind: "end-without-result" },
			]),
			{ tools: echoTools(), claimSteers: claimOnce(steerMember()) },
		);
		if (outcome.kind !== "failed") throw new Error(`expected failed, got ${outcome.kind}`);
		expect(JSON.stringify(outcome.partial)).toContain("two, cut");
	});

	test("a CLI that never acks cannot hold the turn open", async () => {
		const steer = steerMember();
		const requeued: RecMember[][] = [];
		const { outcome, members, rec } = await run(
			toolThen([
				{ kind: "text", text: "one" },
				{ kind: "result" },
				{ kind: "text", text: "two" },
				{ kind: "result" },
				{ kind: "text", text: "three" },
				{ kind: "result" },
				{ kind: "text", text: "never read" },
			]),
			{
				tools: echoTools(),
				claimSteers: claimOnce(steer),
				unrequeueSteers: (s) => requeued.push(s),
			},
		);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		const texts = outcome.responseMessage?.parts
			.filter((p) => p.type === "text")
			.map((p) => (p as { text: string }).text);
		expect(texts).toEqual(["one", "two", "three"]);
		expect(requeued).toEqual([[steer]]);
		expect(members).not.toContain(steer);
		expect(rec.checkpoints).not.toContainEqual(
			expect.objectContaining({ ownedInputSeqs: expect.arrayContaining([7]) }),
		);
		expect(outcome.steerMark).toBe(0);
		expect(steer.chunks.some((c) => c.type === STEER_PART)).toBe(false);
		expect((outcome.responseMessage?.metadata as { steers?: unknown } | undefined)?.steers).toBeUndefined();
	});

	test("a steer joined at resume emits its marker after start and records step 0", async () => {
		const steer = steerMember();
		const partial: Message = {
			id: "live-partial",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "partial" },
			],
		};
		const { outcome, members } = await run(
			[{ kind: "text", text: "finished" }],
			{ tools: echoTools(), claimSteers: claimOnce(steer), partial },
		);
		if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
		const startIndex = steer.chunks.findIndex((c) => c.type === "start");
		const markerIndex = steer.chunks.findIndex((c) => c.type === STEER_PART);
		expect(startIndex).toBeGreaterThanOrEqual(0);
		expect(markerIndex).toBeGreaterThan(startIndex);
		expect(steer.chunks[markerIndex]).toMatchObject({
			type: STEER_PART,
			id: "u-7",
			data: { messageId: "u-7" },
		});
		expect(outcome.responseMessage?.metadata).toMatchObject({
			steers: [{ step: 0, seq: 7 }],
		});
		expect(
			outcome.responseMessage?.parts.filter((part) => part.type === "text").map((part) => part.text),
		).toEqual(["finished"]);
		expect(JSON.stringify(outcome.responseMessage?.parts)).not.toContain("partial");
		expect(members).toContain(steer);
	});

	test("an error result before ack returns the steer instead of admitting it", async () => {
		const steer = steerMember();
		const requeued: RecMember[][] = [];
		const { outcome, members } = await run(
			toolThen([{ kind: "error", resultText: "CLI failed" }]),
			{
				tools: echoTools(),
				claimSteers: claimOnce(steer),
				unrequeueSteers: (s) => requeued.push(s),
			},
		);
		expect(outcome.kind).toBe("failed");
		expect(requeued).toEqual([[steer]]);
		expect(members).not.toContain(steer);
	});

	test("a never-acked steer is fenced when authority is gone", async () => {
		const steer = steerMember();
		const requeued: RecMember[][] = [];
		const settlements: Array<{ m: RecMember; done: MemberSettlement }> = [];
		let authority = true;
		await expect(run(
			toolThen([
				{
					kind: "hold",
					onEnter: () => {
						authority = false;
					},
					until: Promise.resolve(),
				},
			]),
			{
				tools: echoTools(),
				claimSteers: claimOnce(steer),
				holdsAuthority: () => authority,
				assertAuthority: () => {
					if (!authority) throw new Error("fenced");
				},
				unrequeueSteers: (s) => requeued.push(s),
				settle: (m, done) => settlements.push({ m, done }),
			},
		)).rejects.toThrow("fenced");
		expect(requeued).toEqual([]);
		expect(settlements).toContainEqual({ m: steer, done: { kind: "fenced" } });
	});

	test("lost authority at the claim sends nothing and requeues the steer", async () => {
		const steer = steerMember();
		const requeued: RecMember[][] = [];
		let authority = true;
		const { outcome, fake, members } = await run(
			(getBridge) => [
				{
					kind: "tool",
					name: "echo",
					input: { message: "hi" },
					run: async () => {
						const r = await getBridge()!.invoke("echo", { message: "hi" });
						return r;
					},
				},
				{ kind: "text", text: "done" },
			],
			{
				tools: echoTools(),
				claimSteers: () => {
					authority = false;
					return claimOnce(steer)();
				},
				holdsAuthority: () => authority,
				unrequeueSteers: (s) => requeued.push(s),
			},
		);
		expect(outcome.kind).toBe("ok");
		expect(fake.steers).toEqual([]);
		expect(requeued).toEqual([[steer]]);
		expect(members).not.toContain(steer);
	});
});

describe("driveClaude — tool round-trip through the real bridge", () => {
	test("adoption emits the exact goblin output on the wire", async () => {
		const { outcome, members, head } = await run(
			(getBridge) => [
				{
					kind: "tool",
					name: "echo",
					input: { message: "hi" },
					run: () => getBridge()!.invoke("echo", { message: "hi" }),
					usage: { inputTokens: 500, outputTokens: 50 },
				},
				{ kind: "text", text: "did the echo", usage: { inputTokens: 700 } },
			],
			{ tools: echoTools() },
		);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		const input = members[0]!.chunks.find((c) => c.type === "tool-input-available");
		expect(input).toMatchObject({
			toolCallId: expect.any(String),
			toolName: "echo",
			input: { message: "hi" },
		});
		const output = members[0]!.chunks.find((c) => c.type === "tool-output-available");
		expect(output).toMatchObject({ output: "echo:hi" });
		expect(outcome.toolCalls).toEqual(["echo"]);
		expect(head.calls).toEqual([{ tool: "echo", input: { message: "hi" } }]);
		const toolPart = outcome.responseMessage?.parts.find((p) => p.type === "tool-echo");
		expect(toolPart).toMatchObject({ state: "output-available", output: "echo:hi" });
		const replay = await convertToModelMessages([outcome.responseMessage as never]);
		expect(replay.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
		expect(outcome.finishReason).toBe("stop");
	});

	test("a failing tool lands as tool-output-error with the bridge's error text", async () => {
		const { outcome, members } = await run(
			(getBridge) => [
				{
					kind: "tool",
					name: "failing",
					input: {},
					run: () => getBridge()!.invoke("failing", {}),
				},
				{ kind: "text", text: "recovered" },
			],
			{ tools: echoTools() },
		);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		const errChunk = members[0]!.chunks.find((c) => c.type === "tool-output-error");
		// The adopted bridge error, not the CLI-rendered echo content.
		expect(errChunk).toMatchObject({ errorText: "boom-from-tool" });
		const toolPart = outcome.responseMessage?.parts.find((p) => p.type === "tool-failing");
		expect(toolPart).toMatchObject({ state: "output-error" });
	});

	test("the journal records tool plans and checkpoint partials", async () => {
		const { outcome, rec } = await run(
			(getBridge) => [
				{
					kind: "tool",
					name: "echo",
					input: { message: "journaled" },
					run: () => getBridge()!.invoke("echo", { message: "journaled" }),
				},
				{ kind: "text", text: "done" },
			],
			{ tools: echoTools() },
		);
		expect(outcome.kind).toBe("ok");
		expect(rec.inputs).toHaveLength(1);
		expect(rec.inputs[0]).toMatchObject({
			name: "echo",
			args: { message: "journaled" },
		});
		expect(rec.checkpoints.length).toBeGreaterThanOrEqual(2);
		const last = rec.checkpoints.at(-1) as { partial?: PromptMessage[] };
		const partial = last.partial ?? [];
		// assistant(tool-call) → tool(result) → assistant(text), in order.
		expect(partial.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
	});

	test("a bridge-rejected call settles its planned journal row as failed", async () => {
		const { outcome, rec } = await run(
			(getBridge) => [
				{
					kind: "tool",
					name: "echo",
					input: { message: 42 },
					run: () => getBridge()!.invoke("echo", { message: 42 }),
				},
				{ kind: "text", text: "recovered" },
			],
			{ tools: echoTools() },
		);
		expect(outcome.kind).toBe("ok");
		expect(rec.inputs).toHaveLength(1);
		expect(rec.errors).toHaveLength(1);
		expect(rec.errors[0]!.runId).toBe("run-claude-1");
		expect(rec.errors[0]!.callId).toBe(rec.inputs[0]!.callId);
		expect(rec.errors[0]!.error).toMatchObject({
			name: "Error",
			message: expect.stringContaining("invalid arguments for echo"),
		});
	});
});

describe("driveClaude — failures and recovery", () => {
	test("an auth refusal keeps the provider body off the wire", async () => {
		const { outcome, members } = await run([
			{ kind: "error", resultText: "<html>private upstream body</html>", apiErrorStatus: 401 },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorText).toContain("denied access");
		expect(members[0]!.chunks).toContainEqual({ type: "error", errorText: outcome.errorText });
		expect(JSON.stringify(members[0]!.chunks)).not.toContain("private upstream body");
	});

	test("an api_retry 503 carries transient status to a bland error result", async () => {
		const { outcome } = await run([
			{ kind: "error", resultText: "upstream said no", retryStatus: 503 },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(true);
	});

	test("a result apiErrorStatus classifies transient without an api_retry frame", async () => {
		const { outcome } = await run([
			{ kind: "error", resultText: "upstream said no", apiErrorStatus: 503 },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(true);
	});

	test("a rate-limit result fails loud with distinct text and no retry", async () => {
		const { outcome, members } = await run([
			{
				kind: "error",
				resultText:
					"You've hit the Claude Code usage limit. Try again after 3:00pm (5-hour window).",
			},
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorText).toContain("Claude Code subscription limit hit");
		// Failed turns surface an error chunk on the wire.
		expect(types(members[0]!.chunks)).toContain("error");
	});

	test("an auth-flavored result explains which sign-in to check", async () => {
		const { outcome } = await run([
			{
				kind: "error",
				resultText: "Claude Code returned an error result: Not logged in · Please run /login",
			},
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorText).toContain("Claude Code auth failed");
	});

	test("an error that only mentions a token is not reported as a sign-in failure", async () => {
		for (const resultText of [
			"API Error: Claude's response exceeded the 32000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.",
			"API Error: Unexpected token '<', \"<html>\" is not valid JSON",
		]) {
			const { outcome } = await run([{ kind: "error", resultText }]);
			if (outcome.kind !== "failed") throw new Error("expected failed");
			expect(outcome.errorText).toBe(resultText);
		}
	});

	test("a rejected token still names the sign-in", async () => {
		for (const resultText of [
			"API Error: 401 Invalid bearer token",
			"API Error: the access token has expired",
		]) {
			const { outcome } = await run([{ kind: "error", resultText }]);
			if (outcome.kind !== "failed") throw new Error("expected failed");
			expect(outcome.errorText).toContain("Claude Code auth failed");
		}
	});

	test("overflow with recovery enabled holds for recovery and withholds the error chunk", async () => {
		const { outcome, members } = await run(
			[
				{ kind: "text", text: "partial work", usage: { inputTokens: 300 } },
				{
					kind: "error",
					resultText:
						"Prompt is too long: 190234 tokens > 200000 maximum. Compact the conversation.",
				},
			],
			{ overflowRecoverable: true },
		);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.holdForRecovery).toBe(true);
		expect(types(members[0]!.chunks)).not.toContain("error");
		// The window of the completed step rides the failed rail.
		expect(outcome.window).not.toBeNull();
		expect(outcome.steps).toBe(1);
	});

	test("a thrown query error fails the turn with the message", async () => {
		const { outcome } = await run([{ kind: "error", throw: new Error("child crashed hard") }]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorText).toBe("child crashed hard");
		expect(outcome.holdForRecovery).toBe(false);
	});

	test("a stop mid-stream settles the cache observation row", async () => {
		const db = new Database(":memory:");
		const observation = openCacheObservation(db);
		const controller = new AbortController();
		const gate = Promise.withResolvers<void>();
		const r = rig({ signal: controller.signal });
		const fake = fakeClaude([
			{
				kind: "stream-text",
				text: "partial",
				hold: { onEnter: () => controller.abort(), until: gate.promise },
			},
		]);
		const logPath = join(tmpDir(), "goblin.log");
		setLogFile(logPath);
		try {
			await driveClaude(
				{ query: fake.query, auth: fakeAuth, configRef: fakeConfigRef(), configDir: "/tmp", observation },
				{ ...r.deps },
			).catch(() => {});
		} finally {
			setLogFile(null);
		}
		gate.resolve();
		const rows = db.query<{ status: string }, []>("SELECT status FROM model_cache_calls").all();
		expect(rows).toHaveLength(1);
		expect(rows[0]!.status).not.toBe("started");
		const logged = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { level: string; msg: string });
		expect(logged.filter((line) => line.level === "error")).toEqual([]);
		expect(logged.filter((line) => line.msg === "model call stopped")).toHaveLength(1);
		db.close();
	});

	test("a stream that ends without a closing message settles its cache observation row", async () => {
		const db = new Database(":memory:");
		const observation = openCacheObservation(db);
		await run(
			[
				{
					kind: "raw",
					events: [{ type: "stream", event: { type: "message_start", message: { model: "fake", usage: null } } }],
				},
			],
			{},
			{ observation },
		);
		const rows = db.query<{ status: string }, []>("SELECT status FROM model_cache_calls").all();
		expect(rows).toHaveLength(1);
		expect(rows[0]!.status).not.toBe("started");
		db.close();
	});

	test("a fenced turn surfaces the authority error, not a provider failure", async () => {
		const controller = new AbortController();
		let fences = 0;
		const r = rig({
			assertAuthority: () => {
				fences += 1;
				if (fences > 1) throw new Error("fenced: epoch advanced");
			},
			signal: controller.signal,
		});
		const fake = fakeClaude([
			{ kind: "text", text: "never lands" },
			{ kind: "text", text: "also never" },
		]);
		await expect(
			driveClaude(
				{
					query: fake.query,
					auth: fakeAuth,
					configRef: fakeConfigRef(),
					configDir: "/tmp",
				},
				{ ...r.deps },
			),
		).rejects.toThrow("fenced: epoch advanced");
	});
});

describe("driveClaude — the prompt and request identity", () => {
	test("one query call carries the serialized view and isolated child env", async () => {
		const { fake } = await run([{ kind: "text", text: "ok" }]);
		expect(fake.calls.length).toBe(1);
		const call = fake.calls[0]!;
		const texts = call.prompt.blocks
			.filter((b) => b.kind === "text")
			.map((b) => (b.kind === "text" ? b.text : ""));
		expect(texts[0]).toContain("[operator]");
		expect(texts.at(-1)).toContain("You are goblin");
		expect(call.options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("token-for-claude-code");
		expect(call.options.env.CLAUDE_CONFIG_DIR).toBe("/tmp");
		expect(call.options.systemPrompt).toBe("test system");
		expect(call.options.model).toBe("claude-sonnet-4-5");
		expect(call.options.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(call.options.mcpServers).toHaveProperty("goblin");
		expect(call.options.allowedTools).toEqual(["mcp__goblin"]);
	});

	test("media blocks ride the prompt at their transcript position", async () => {
		const messages: PromptMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "look at this" },
					{
						type: "file",
						mediaType: "image/png",
						data: "aGVsbG8=",
						filename: "shot.png",
					},
				],
			},
		];
		const { fake } = await run([{ kind: "text", text: "ok" }], { messages });
		const blocks = fake.calls[0]!.prompt.blocks;
		// Media precedes its message's text (deterministic position).
		expect(blocks[0]).toEqual({
			kind: "image",
			mediaType: "image/png",
			data: "aGVsbG8=",
		});
		expect(blocks[1]).toEqual({ kind: "text", text: "[operator]\nlook at this" });
	});
});

describe("driveClaude — what a failed or unusual turn must still say", () => {
	const assistantFrame = (content: ClaudeContentBlock[], stop = "end_turn"): ClaudeEvent => ({
		type: "assistant",
		uuid: "uuid-raw",
		message: { id: "msg-raw", model: "fake", role: "assistant", content, stop_reason: stop, usage: null },
	});
	const streamEvent = (event: ClaudeStreamEvent): ClaudeEvent => ({ type: "stream", event });
	const resultEvent = (isError: boolean, result = "done"): ClaudeEvent => ({
		type: "result",
		subtype: isError ? "error_during_execution" : "success",
		isError,
		result,
		numTurns: 1,
		durationMs: 1,
		totalCostUsd: 0,
		usage: null,
		modelUsage: null,
	});

	test("reported input counts cached and newly cached prompt tokens", async () => {
		const { outcome } = await run([
			{ kind: "text", text: "hi", usage: { inputTokens: 10, cacheRead: 200, cacheWrite: 30 } },
		]);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(outcome.usage?.inputTokens).toBe(240);
	});

	test("a closing usage delta without input counts does not erase them", async () => {
		const usage = (input: number | null, output: number | null) => ({
			input_tokens: input,
			output_tokens: output,
			cache_read_input_tokens: null,
			cache_creation_input_tokens: null,
		});
		const { outcome } = await run([
			{
				kind: "raw",
				events: [
					streamEvent({ type: "message_start", message: { model: "fake", usage: usage(50, 1) } }),
					streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: usage(null, 9) }),
					{
						type: "assistant",
						message: { id: "m", model: "fake", role: "assistant", content: [{ type: "text", text: "a" }], stop_reason: "end_turn", usage: usage(50, 1) },
					},
				],
			},
		]);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(outcome.usage?.inputTokens).toBe(50);
		expect(outcome.usage?.outputTokens).toBe(9);
	});

	test("a reply cut at the output limit or refused is finished as such, not as a normal stop", async () => {
		for (const [stop, finish] of [
			["max_tokens", "length"],
			["model_context_window_exceeded", "length"],
			["refusal", "content-filter"],
			["end_turn", "stop"],
			["stop_sequence", "stop"],
			["pause_turn", "stop"],
			["compaction", "stop"],
		] as const) {
			const { outcome } = await run([{ kind: "raw", events: [assistantFrame([{ type: "text", text: "half" }], stop)] }]);
			if (outcome.kind !== "ok") throw new Error("expected ok");
			expect(outcome.finishReason, stop).toBe(finish);
		}
	});

	test("typed SDK errors name the real cause even when the text is bland", async () => {
		for (const [assistantError, words] of [
			["account_on_hold", "account is on hold"],
			["billing_error", "auth failed"],
		] as const) {
			const { outcome } = await run([{ kind: "error", assistantError, resultText: "something went wrong" }]);
			if (outcome.kind !== "failed") throw new Error("expected failed");
			expect(outcome.errorText, assistantError).toContain(words);
		}
	});

	test("a used-up subscription window says when it returns", async () => {
		const { outcome } = await run([
			{ kind: "raw", events: [{ type: "rate_limit", resetsAt: Date.now() + 3 * 3_600_000 }] },
			{ kind: "error", assistantError: "rate_limit", resultText: "You've hit your limit" },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorText).toMatch(/Try again after (Dec|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov)?[ \d,]*\d\d:\d\d, or switch models/);
	});

	test("an image echoed by the CLI never lands in the stored tool output", async () => {
		const { outcome } = await run([
			{
				kind: "raw",
				events: [
					assistantFrame([{ type: "tool_use", id: "t1", name: "Read", input: {} }], "tool_use"),
					{
						type: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "t1",
								content: [{ type: "image", source: { data: "BASE64PAYLOAD" } }, { type: "text", text: "seen" }],
							},
						],
					},
				],
			},
		]);
		if (outcome.kind !== "ok") throw new Error("expected ok");
		const stored = JSON.stringify(outcome.responseMessage);
		expect(stored).not.toContain("BASE64PAYLOAD");
		expect(stored).toContain("seen");
	});

	test("a failure the CLI reports for its own tool is shown as a failed call", async () => {
		const { members, outcome } = await run([{ kind: "tool", name: "Bash", input: {}, content: "denied", isError: true }]);
		expect(types(members[0]!.chunks)).toContain("tool-output-error");
		expect(types(members[0]!.chunks)).not.toContain("tool-output-available");
		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(JSON.stringify(outcome.responseMessage)).toContain("output-error");
	});

	test("a text block the stream never closed is closed with its message", async () => {
		const { members } = await run([
			{
				kind: "raw",
				events: [
					streamEvent({ type: "message_start", message: { model: "fake", usage: null } }),
					streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
					streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cut" } }),
					assistantFrame([{ type: "text", text: "cut" }]),
				],
			},
		]);
		expect(types(members[0]!.chunks)).toContain("text-end");
	});

	test("an overflow that cannot be recovered still reaches the chat", async () => {
		const { outcome, members } = await run([
			{ kind: "error", resultText: "Prompt is too long: 190234 tokens > 200000 maximum." },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.holdForRecovery).toBe(false);
		expect(types(members[0]!.chunks)).toContain("error");
	});

	test("a failure before any output is held back while a fallback model waits", async () => {
		const { outcome, members } = await run([{ kind: "error", throw: new Error("overloaded") }], {
			holdZeroEffectError: true,
		});
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorHeld).toBe(true);
		expect(types(members[0]!.chunks)).not.toContain("error");
		expect(outcome.window).toBeNull();
	});

	test("text already streamed is kept and counted as a model call when the query dies", async () => {
		const { outcome } = await run(
			[
				{
					kind: "raw",
					events: [
						streamEvent({ type: "message_start", message: { model: "fake", usage: null } }),
						streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
					],
				},
				{ kind: "error", throw: new Error("child crashed") },
			],
			{ holdZeroEffectError: true },
		);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(outcome.errorHeld).toBeFalsy();
	});

	test("a stream that closes without a result fails the turn and keeps the text already shown", async () => {
		const { outcome, members, head } = await run([
			{ kind: "text", text: "first step" },
			{
				kind: "raw",
				events: [
					streamEvent({ type: "message_start", message: { model: "fake", usage: null } }),
					streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
					streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half an ans" } }),
				],
			},
			{ kind: "end-without-result" },
		]);
		if (outcome.kind !== "failed") throw new Error(`expected failed, got ${outcome.kind}`);
		expect(isTransientTurnFailure(outcome.rawError)).toBe(true);
		expect(JSON.stringify(outcome.partial)).toContain("first step");
		expect(head.text).toContain("half an ans");
		expect(members[0]!.chunks).toContainEqual({ type: "error", errorText: outcome.errorText });
		expect(types(members[0]!.chunks)).not.toContain("finish");
		const reply = await replyFromWire(members[0]!.chunks);
		expect(JSON.stringify(reply?.parts)).toContain("half an ans");
	});

	test("a whole message without a result is still a failed turn", async () => {
		const { outcome } = await run([{ kind: "text", text: "looks whole" }, { kind: "end-without-result" }]);
		if (outcome.kind !== "failed") throw new Error(`expected failed, got ${outcome.kind}`);
		expect(JSON.stringify(outcome.partial)).toContain("looks whole");
	});

	test("the reply text of a completed step survives a later failure", async () => {
		const { outcome } = await run([
			{ kind: "text", text: "kept words" },
			{ kind: "error", throw: new Error("child crashed") },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(JSON.stringify(outcome.partial)).toContain("kept words");
	});

	test("a stop rejects the turn instead of recording a provider failure", async () => {
		const controller = new AbortController();
		const gate = Promise.withResolvers<void>();
		const r = rig({ signal: controller.signal });
		const fake = fakeClaude([{ kind: "stream-text", text: "x", hold: { onEnter: () => controller.abort(), until: gate.promise } }]);
		const stopped: ClaudeQuery = (call) => {
			const events = fake.query(call);
			return (async function* () {
				yield* events;
				throw new Error("aborted by signal");
			})();
		};
		await expect(
			driveClaude({ query: stopped, auth: fakeAuth, configRef: fakeConfigRef(), configDir: "/tmp" }, { ...r.deps }),
		).rejects.toThrow("aborted by signal");
		gate.resolve();
	});

	test("authority lost while the query dies surfaces as the fence, not a provider error", async () => {
		let fenced = false;
		const r = rig({
			assertAuthority: () => {
				if (fenced) throw new Error("fenced: epoch advanced");
			},
		});
		const dying: ClaudeQuery = () =>
			(async function* () {
				yield* [] as ClaudeEvent[];
				fenced = true;
				throw new Error("child crashed");
			})();
		await expect(
			driveClaude({ query: dying, auth: fakeAuth, configRef: fakeConfigRef(), configDir: "/tmp" }, { ...r.deps }),
		).rejects.toThrow("fenced: epoch advanced");
	});

	test("a retry the CLI recovered from does not colour a later unrelated failure", async () => {
		const { outcome } = await run([
			{ kind: "raw", events: [{ type: "api_retry", status: 503 }, assistantFrame([{ type: "text", text: "ok" }])] },
			{ kind: "error", resultText: "something odd" },
		]);
		if (outcome.kind !== "failed") throw new Error("expected failed");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(false);
	});

	test("an error result ends the turn even while a steer is unacknowledged", async () => {
		const never = Promise.withResolvers<void>();
		const controller = new AbortController();
		const steer = member();
		steer.seq = 9;
		let handed = false;
		const r = rig({
			signal: controller.signal,
			tools: echoTools(),
			claimSteers: () => {
				if (handed) return [];
				handed = true;
				return [steer];
			},
		});
		const bridgeRef: { current: ToolBridge | null } = { current: null };
		const fake = fakeClaude([
			{ kind: "tool", name: "echo", input: { message: "hi" }, run: () => bridgeRef.current!.invoke("echo", { message: "hi" }) },
			{ kind: "raw", events: [resultEvent(true, "broke")] },
			{ kind: "hold", until: never.promise },
		]);
		const turn = driveClaude(
			{
				query: fake.query,
				auth: fakeAuth,
				configRef: fakeConfigRef(),
				configDir: "/tmp",
				bridgeFactory: (d) => {
					bridgeRef.current = createToolBridge(d);
					return bridgeRef.current;
				},
			},
			{ ...r.deps },
		);
		const settled = await Promise.race([turn.then((o) => o.kind), Bun.sleep(2000).then(() => "hung")]);
		controller.abort();
		never.resolve();
		expect(settled).toBe("failed");
	});

	test("resume is not retried after the reply started streaming", async () => {
		const fake = fakeClaude([
			{
				kind: "raw",
				events: [
					streamEvent({ type: "message_start", message: { model: "fake", usage: null } }),
					streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
					streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "seen" } }),
				],
			},
			{ kind: "error", throw: new Error("failed to resume session") },
		]);
		const r = rig();
		await driveClaude(
			{ query: fake.query, auth: fakeAuth, configRef: fakeConfigRef(), configDir: "/tmp" },
			{
				...r.deps,
				claudeSession: {
					resume: { sessionId: "s1", headUuid: "h1" },
					fullPrompt: async () => [{ role: "user", content: "all" }],
				},
			},
		);
		expect(fake.calls).toHaveLength(1);
	});
});

describe("driveClaude — a reply the CLI asks for again after its stream broke", () => {
	const frame = (event: ClaudeStreamEvent): ClaudeEvent => ({ type: "stream", event });
	const started = frame({ type: "message_start", message: { model: "fake", usage: null } });
	const block = (index: number, type: "text" | "thinking", delta: string): ClaudeEvent[] => [
		frame({ type: "content_block_start", index, content_block: { type } }),
		frame({
			type: "content_block_delta",
			index,
			delta: type === "text" ? { type: "text_delta", text: delta } : { type: "thinking_delta", thinking: delta },
		}),
		frame({ type: "content_block_stop", index }),
	];
	const abandoned: ClaudeEvent = { type: "stream", event: { type: "message_stop" }, abandoned: true };
	const whole = (id: string, content: ClaudeContentBlock): ClaudeEvent => ({
		type: "assistant",
		uuid: `uuid-${id}`,
		message: { id, model: "fake", role: "assistant", content: [content], stop_reason: "end_turn", usage: null },
	});
	const wireParts = async (chunks: MessageChunk[], type: "text" | "reasoning"): Promise<string[]> =>
		(await replyFromWire(chunks))?.parts.flatMap((part) => (part.type === type ? [part.text] : [])) ?? [];
	const stored = (parts: ReadonlyArray<{ type: string }> | undefined): string => JSON.stringify(parts);

	test("sent without streaming: the whole reply replaces the broken one everywhere", async () => {
		const { outcome, head, members } = await run([
			{
				kind: "raw",
				events: [
					started,
					...block(0, "text", "BROKEN half"),
					abandoned,
					whole("m2", { type: "text", text: "whole answer" }),
				],
			},
		]);

		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(head.text).toBe("whole answer");
		expect(await wireParts(members[0]!.chunks, "text")).toEqual(["whole answer"]);
		expect(stored(outcome.responseMessage?.parts)).not.toContain("BROKEN");
		expect(stored(outcome.responseMessage?.parts)).toContain("whole answer");
	});

	test("blocks that finished before the break go too", async () => {
		const { outcome, head, members } = await run([
			{
				kind: "raw",
				events: [
					started,
					...block(0, "thinking", "BROKEN thought"),
					whole("m1", { type: "thinking", thinking: "BROKEN thought" }),
					...block(1, "text", "BROKEN half"),
					abandoned,
					whole("m2", { type: "thinking", thinking: "whole thought" }),
					whole("m2", { type: "text", text: "whole answer" }),
				],
			},
		]);

		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(head.text).toBe("whole answer");
		expect(head.reasoning).toBe("whole thought");
		expect(await wireParts(members[0]!.chunks, "text")).toEqual(["whole answer"]);
		expect(await wireParts(members[0]!.chunks, "reasoning")).toEqual(["whole thought"]);
		expect(stored(outcome.responseMessage?.parts)).not.toContain("BROKEN");
	});

	test("streamed again: only the second stream stays", async () => {
		const { outcome, head, members } = await run([
			{
				kind: "raw",
				events: [
					started,
					...block(0, "text", "BROKEN half"),
					abandoned,
					started,
					...block(0, "text", "whole answer"),
					whole("m2", { type: "text", text: "whole answer" }),
				],
			},
		]);

		if (outcome.kind !== "ok") throw new Error("expected ok");
		expect(head.text).toBe("whole answer");
		expect(await wireParts(members[0]!.chunks, "text")).toEqual(["whole answer"]);
		expect(stored(outcome.responseMessage?.parts)).not.toContain("BROKEN");
	});

	test("when the second request fails too, the words already shown stay", async () => {
		const { outcome, head, members } = await run([
			{ kind: "raw", events: [started, ...block(0, "text", "only words we got"), abandoned] },
			{ kind: "error", resultText: "API Error: Connection error." },
		]);

		expect(outcome.kind).toBe("failed");
		expect(head.text).toBe("only words we got");
		expect(await wireParts(members[0]!.chunks, "text")).toEqual(["only words we got"]);
	});
});

describe("driveClaude — a reply that arrives whole", () => {
	test("is on the app stream, so a later failure keeps it", async () => {
		const { head, members } = await run([
			{ kind: "text", text: "kept words" },
			{ kind: "error", throw: new Error("child crashed") },
		]);

		const reply = await replyFromWire(members[0]!.chunks);
		expect(reply?.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))).toEqual(["kept words"]);
		expect(head.text).toBe("kept words");
	});

	test("starts a new paragraph after earlier text", async () => {
		const { head } = await run([
			{ kind: "text", text: "first" },
			{ kind: "text", text: "second" },
		]);

		expect(head.text).toBe("first\n\nsecond");
	});
});

describe("driveClaude — a model that goes silent", () => {
	const never = new Promise<void>(() => {});

	test("fails with a plain message, keeps the text and stops the CLI", async () => {
		const { outcome, fake } = await run(
			[
				{ kind: "stream-text", text: "half an answer" },
				{ kind: "hold", until: never },
			],
			{ silenceMs: 50 },
		);
		if (outcome.kind !== "failed") throw new Error("the turn did not fail");
		expect(outcome.errorText).toStartWith("The model sent nothing for");
		expect(isTransientTurnFailure(outcome.rawError)).toBe(false);
		expect(JSON.stringify(outcome.partial)).toContain("half an answer");
		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.options.abortController?.signal.aborted).toBe(true);
	}, 2_000);

	test("a slow tool does not count as silence", async () => {
		const slow = defineTool({
			description: "slow",
			input: z.object({}),
			execute: async () => {
				await Bun.sleep(300);
				return "done";
			},
		});
		const { outcome } = await run(
			(bridge) => [
				{
					kind: "tool",
					name: "slow",
					input: {},
					run: (id) => bridge()!.invoke("slow", {}, { _meta: { "claudecode/toolUseId": id } }),
				},
				{ kind: "text", text: "finished" },
			],
			{ tools: { slow }, silenceMs: 100 },
		);
		expect(outcome.kind).toBe("ok");
	}, 2_000);

	test("events the engine has no use for still count as signs of life", async () => {
		const wait = () => Bun.sleep(60);
		const { outcome } = await run(
			[
				...Array.from({ length: 5 }, (): FakeStep[] => [
					{ kind: "hold", until: wait() },
					{ kind: "raw", events: [{ type: "alive" }] },
				]).flat(),
				{ kind: "text", text: "finished" },
			],
			{ silenceMs: 200 },
		);
		expect(outcome.kind).toBe("ok");
	}, 5_000);
});
