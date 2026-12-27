import { describe, expect, test } from "bun:test";
import { defineTool, type Tools } from "./tool.ts";
import { z } from "zod";
import { openClaudeSessions } from "./claude-sessions.ts";
import { type ClaudeEngineConfig, driveClaude } from "./agent/claude-code/engine.ts";
import type { ClaudeEngine, ClaudeStep } from "./agent/claude-code/mod.ts";
import { createToolBridge, type ToolBridge } from "./agent/claude-code/tools.ts";
import type { AuthStore } from "./auth.ts";
import type { ConfigRef } from "./config.ts";
import type { Config } from "./config-schema.ts";
import { openStore } from "./conversation.ts";
import { noticeMessage } from "./app-approvals.ts";
import { foldSummary } from "./testkit/fake-summary.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { isClaudeStep } from "./agent/claude-code/mod.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { fakeClaude } from "./testkit/fake-claude.ts";
import { policyForTestTools, RecordingSink, tmpDb, tmpDir, useHome, waitUntil } from "./testkit.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { lastUserSeq } from "./test-helpers/last-user-seq.ts";

const fakeAuth: AuthStore = {
	resolve: async (name) => `token-for-${name}`,
	has: () => true,
	names: () => ["claude-code"],
};

const CLAUDE_REF = "claude/claude-sonnet-4-5";
const CLAUDE_REF_B = "claude/claude-opus-4-1";

function promptTextOf(call: { prompt: { blocks: Array<{ kind: string; text?: string }> } }): string {
	return call.prompt.blocks.map((b) => (b.kind === "text" ? (b.text ?? "") : "")).join("\n");
}

function claudeStepFor(label: string): ClaudeStep {
	const modelId = label.split("/")[1]!;
	return {
		engine: "claude-code",
		label,
		modelId,
		auth: "claude-code",
		system: "test",
		thinking: {},
	};
}

describe("claude native sessions (#418)", () => {
	test("first turn persists a fresh session; second resumes at its head with a delta", async () => {
		useHome("goblin-claude-session-");
		const store = openStore(tmpDb("goblin-claude-session-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");

		const fake = fakeClaude();
		const bridgeRef: { current: ToolBridge | null } = { current: null };
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-session-cc-"),
			bridgeFactory: (d) => {
				const real = createToolBridge(d);
				bridgeRef.current = real;
				return real;
			},
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};

		const runtime = new Runtime({
			store,
			engines: [claudeEngine],
			buildStep: () => claudeStepFor(CLAUDE_REF),
			turnJournal: journal,
			claudeSessions: sessions,
		});
		runtime.mount({ makeTools: () => ({}) });
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			return { sink, done };
		};

		try {
			fake.script([{ kind: "text", text: "CLAUDE-ONE" }]);
			const one = await turn("first ask");
			expect(one.done).toEqual({ kind: "completed" });
			expect(fake.calls).toHaveLength(1);
			const first = fake.calls[0]!;
			expect(first.options.persistSession).toBe(true);
			expect(typeof first.options.sessionId).toBe("string");
			expect(first.options.resume).toBeUndefined();
			expect(promptTextOf(first)).toContain("first ask");

			const rec1 = sessions.get(conv.id, CLAUDE_REF);
			expect(rec1).not.toBeNull();
			expect(rec1!.sessionId).toBe(first.options.sessionId!);
			expect(rec1!.headUuid).toBe(fake.assistantUuids.at(-1)!);
			expect(rec1!.replySeq).not.toBeNull();

			fake.script([{ kind: "text", text: "CLAUDE-TWO" }]);
			const two = await turn("second ask");
			expect(two.done).toEqual({ kind: "completed" });
			expect(fake.calls).toHaveLength(2);
			const second = fake.calls[1]!;
			expect(second.options.resume).toBe(rec1!.sessionId);
			expect(second.options.resumeSessionAt).toBe(rec1!.headUuid);
			expect(second.options.persistSession).toBe(true);
			const secondPrompt = promptTextOf(second);
			expect(secondPrompt).toContain("second ask");
			expect(secondPrompt).not.toContain("first ask");
			expect(secondPrompt).not.toContain("CLAUDE-ONE");

			const rec2 = sessions.get(conv.id, CLAUDE_REF);
			expect(rec2!.sessionId).toBe(rec1!.sessionId);
			expect(rec2!.headUuid).toBe(fake.assistantUuids.at(-1)!);
			expect(rec2!.headUuid).not.toBe(rec1!.headUuid);
			expect(rec2!.seenSeq).toBeGreaterThan(rec1!.seenSeq);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a steer folded mid-turn joins it and stays in the session — the next delta never resends it (#582)", async () => {
		useHome("goblin-claude-steer-");
		const store = openStore(tmpDb("goblin-claude-steer-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");

		const fake = fakeClaude();
		const bridgeRef: { current: ToolBridge | null } = { current: null };
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-steer-cc-"),
			bridgeFactory: (d) => {
				const real = createToolBridge(d);
				bridgeRef.current = real;
				return real;
			},
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tools: Tools = {
			wait: defineTool({
				description: "waits until released",
				input: z.object({}),
				execute: async () => {
					entered.resolve();
					await release.promise;
					return "waited";
				},
			}),
		};
		const runtime = new Runtime({
			store,
			engines: [claudeEngine],
			buildStep: () => claudeStepFor(CLAUDE_REF),
			turnJournal: journal,
			claudeSessions: sessions,
			policyOf: policyForTestTools(Object.keys(tools)),
		});
		runtime.mount({ makeTools: () => tools });

		try {
			fake.script([
				{ kind: "tool", name: "wait", input: {}, run: () => bridgeRef.current!.invoke("wait", {}) },
				{ kind: "ack" },
				{ kind: "stream-text", text: "CLAUDE-ONE" },
			]);
			const head = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "first ask" }]), head);
			await entered.promise;
			const steer = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "mid-turn steer" }]), steer);
			const steerSeq = lastUserSeq(store, conv.id)!;
			release.resolve();
			expect(await head.done).toEqual({ kind: "completed" });
			expect(await steer.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");

			expect(fake.calls).toHaveLength(1);
			expect(fake.steers).toHaveLength(1);
			expect(promptTextOf(fake.steers[0]!)).toContain("mid-turn steer");
			const steerText = steer.chunks
				.map((c) => (c.type === "text-delta" ? c.delta : ""))
				.join("");
			expect(steerText).toBe("CLAUDE-ONE");
			const rec1 = sessions.get(conv.id, CLAUDE_REF);
			expect(rec1!.seenSeq).toBe(steerSeq);

			fake.script([{ kind: "text", text: "CLAUDE-TWO" }]);
			const next = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "second ask" }]), next);
			expect(await next.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			const second = fake.calls[1]!;
			expect(second.options.resume).toBe(rec1!.sessionId);
			expect(promptTextOf(second)).toContain("second ask");
			expect(promptTextOf(second)).not.toContain("mid-turn steer");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("an unacked steer returns to pending input and leads the successor turn (#777)", async () => {
		useHome("goblin-claude-unacked-");
		const store = openStore(tmpDb("goblin-claude-unacked-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const fake = fakeClaude();
		const bridgeRef: { current: ToolBridge | null } = { current: null };
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-unacked-cc-"),
			bridgeFactory: (d) => {
				const real = createToolBridge(d);
				bridgeRef.current = real;
				return real;
			},
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const entered2 = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const tools: Tools = {
			wait: defineTool({
				description: "waits until released",
				input: z.object({}),
				execute: async () => {
					entered.resolve();
					await release.promise;
					return "waited";
				},
			}),
		};
		const runtime = new Runtime({
			store,
			engines: [claudeEngine],
			buildStep: () => claudeStepFor(CLAUDE_REF),
			turnJournal: journal,
			claudeSessions: sessions,
			policyOf: policyForTestTools(Object.keys(tools)),
		});
		runtime.mount({ makeTools: () => tools });
		try {
			fake.scriptSequence([
				[
					{ kind: "tool", name: "wait", input: {}, run: () => bridgeRef.current!.invoke("wait", {}) },
					{ kind: "stream-text", text: "CLAUDE-ONE" },
				],
				[
					{ kind: "hold", until: gate.promise, onEnter: () => entered2.resolve() },
					{ kind: "text", text: "CLAUDE-TWO" },
				],
			]);
			const head = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "first ask" }]), head);
			await entered.promise;
			const steer = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "mid-turn steer" }]), steer);
			const steerSeq = lastUserSeq(store, conv.id)!;
			release.resolve();
			expect(await head.done).toEqual({ kind: "completed" });
			await entered2.promise;
			const second = fake.calls[1]!;
			const rec = sessions.get(conv.id, CLAUDE_REF)!;
			expect(second.options.resume).toBe(rec.sessionId);
			expect(rec.seenSeq).toBeLessThan(steerSeq);
			expect(promptTextOf(second)).toContain("mid-turn steer");
			expect(fake.steers).toHaveLength(1);
			gate.resolve();
			expect(await steer.done).toEqual({ kind: "completed" });
			expect(steer.text).toBe("CLAUDE-TWO");
			expect(fake.calls).toHaveLength(2);
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("an AI-SDK turn between two claude turns lands in the delta; the session's own reply does not", async () => {
		useHome("goblin-claude-session-x-");
		const store = openStore(tmpDb("goblin-claude-session-x-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");

		const sdk = sdkScript();
		sdk.script({ kind: "reply", parts: [{ type: "text", text: "SDK-MIDDLE" }] });
		const fake = fakeClaude();
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-session-x-cc-"),
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};

		let lane: "claude" | "sdk" = "claude";
		const runtime = new Runtime({
			store,
			engines: [claudeEngine, ...sdk.engines],
			buildStep: () =>
				lane === "claude"
					? claudeStepFor(CLAUDE_REF)
					: sdk.step(),
			turnJournal: journal,
			claudeSessions: sessions,
		});
		runtime.mount({ makeTools: () => ({}) });
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			return { sink, done };
		};

		try {
			fake.script([{ kind: "text", text: "CLAUDE-FIRST" }]);
			expect((await turn("claude ask one")).done).toEqual({ kind: "completed" });

			lane = "sdk";
			expect((await turn("sdk ask")).done).toEqual({ kind: "completed" });

			lane = "claude";
			fake.script([{ kind: "text", text: "CLAUDE-SECOND" }]);
			expect((await turn("claude ask two")).done).toEqual({ kind: "completed" });

			expect(fake.calls).toHaveLength(2);
			const third = fake.calls[1]!;
			const prompt = promptTextOf(third);
			expect(prompt).toContain("SDK-MIDDLE");
			expect(prompt).toContain("claude ask two");
			expect(prompt).not.toContain("CLAUDE-FIRST");
			expect(prompt).not.toContain("claude ask one");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a failed turn leaves the record at the last finish; the next turn resumes the old head", async () => {
		useHome("goblin-claude-session-f-");
		const store = openStore(tmpDb("goblin-claude-session-f-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");

		const fake = fakeClaude();
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-session-f-cc-"),
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};
		const runtime = new Runtime({
			store,
			engines: [claudeEngine],
			buildStep: () => claudeStepFor(CLAUDE_REF),
			turnJournal: journal,
			claudeSessions: sessions,
		});
		runtime.mount({ makeTools: () => ({}) });
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			return { sink, done };
		};

		try {
			fake.script([{ kind: "text", text: "CLAUDE-ONE" }]);
			expect((await turn("first ask")).done).toEqual({ kind: "completed" });
			const rec1 = sessions.get(conv.id, CLAUDE_REF)!;

			fake.script([{ kind: "error", resultText: "provider exploded" }]);
			const failed = await turn("doomed ask");
			expect(failed.done.kind).not.toBe("completed");
			const recAfterFail = sessions.get(conv.id, CLAUDE_REF)!;
			expect(recAfterFail).toEqual(rec1);

			fake.script([{ kind: "text", text: "CLAUDE-RECOVERED" }]);
			const three = await turn("retry ask");
			expect(three.done).toEqual({ kind: "completed" });
			expect(fake.calls).toHaveLength(3);
			const retry = fake.calls[2]!;
			expect(retry.options.resume).toBe(rec1.sessionId);
			expect(retry.options.resumeSessionAt).toBe(rec1.headUuid);
			const prompt = promptTextOf(retry);
			expect(prompt).toContain("doomed ask");
			expect(prompt).toContain("retry ask");
			expect(prompt).not.toContain("CLAUDE-ONE");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a notice held out of a resumed turn still reaches the next turn", async () => {
		useHome("goblin-claude-session-h-");
		const store = openStore(tmpDb("goblin-claude-session-h-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const script = claudeScript();
		script.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {} }] },
			{ kind: "fail", parts: [], error: { message: "Prompt is too long: 190234 tokens > 200000 maximum." } },
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
			{ kind: "reply", parts: [{ type: "text", text: "next" }] },
		);
		const submit = (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			return sink;
		};
		let joined: RecordingSink | undefined;
		const runtime = new Runtime({
			store,
			engines: script.engines,
			buildStep: () => script.step(),
			policyOf: policyForTestTools(["probe"]),
			claudeSessions: openClaudeSessions(store.db),
			compaction: {
				modelRef: () => "m",
				contextWindow: () => 8_000,
				summarize: async (_conv, _system, prompt) => foldSummary("the folded era", prompt),
			},
		});
		runtime.mount({
			makeTools: () => ({ probe: defineTool({ description: "probe", input: z.object({}), execute: () => {
				store.append(conv.id, [noticeMessage("Reminder: water the plants")]);
				joined = submit("joined during the tool");
				return "ok";
			} }) }),
		});
		try {
			for (let i = 0; i < 6; i++) {
				const [seq] = store.append(conv.id, [userMessage([{ type: "text", text: `q${i} ${"z".repeat(4_000)}` }])]);
				store.append(conv.id, [{ id: `old-${i}`, role: "assistant", parts: [{ type: "text", text: `r${i} ${"z".repeat(4_000)}` }] }], { anchorSeq: seq! });
			}
			expect(await submit("start").done).toEqual({ kind: "completed" });
			expect(await joined!.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			const resumed = script.requests().at(-1)!;
			expect(resumed).toContain("joined during the tool");
			expect(resumed).not.toContain("water the plants");
			expect(await submit("continue").done).toEqual({ kind: "completed" });
			expect(script.requests().at(-1)!).toContain("water the plants");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a message sent while a turn resumes follows the work already done and is not sent twice", async () => {
		useHome("goblin-claude-session-i-");
		const store = openStore(tmpDb("goblin-claude-session-i-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const script = claudeScript();
		script.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {} }] },
			{ kind: "fail", parts: [], error: { message: "Prompt is too long: 190234 tokens > 200000 maximum." } },
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
			{ kind: "reply", parts: [{ type: "text", text: "next" }] },
		);
		const submit = (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			return sink;
		};
		let joined: RecordingSink | undefined;
		const runtime = new Runtime({
			store,
			engines: script.engines,
			buildStep: () => script.step(),
			policyOf: policyForTestTools(["probe"]),
			claudeSessions: openClaudeSessions(store.db),
			compaction: {
				modelRef: () => "m",
				contextWindow: () => 8_000,
				summarize: async (_conv, _system, prompt) => {
					if (joined === undefined) {
						joined = submit("joined on resume");
					}
					return foldSummary("the folded era", prompt);
				},
			},
		});
		runtime.mount({
			makeTools: () => ({ probe: defineTool({ description: "probe", input: z.object({}), execute: () => "ok" }) }),
		});
		try {
			for (let i = 0; i < 6; i++) {
				const [seq] = store.append(conv.id, [userMessage([{ type: "text", text: `q${i} ${"z".repeat(4_000)}` }])]);
				store.append(conv.id, [{ id: `old-${i}`, role: "assistant", parts: [{ type: "text", text: `r${i} ${"z".repeat(4_000)}` }] }], { anchorSeq: seq! });
			}
			expect(await submit("start").done).toEqual({ kind: "completed" });
			expect(await joined!.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			const resumed = script.requests().at(-1)!;
			expect(resumed).toContain("[tool result]");
			expect(resumed.split("joined on resume")).toHaveLength(2);
			expect(resumed.indexOf("joined on resume")).toBeGreaterThan(resumed.lastIndexOf("[tool result]"));
			expect(await submit("continue").done).toEqual({ kind: "completed" });
			expect(script.requests().at(-1)!).not.toContain("joined on resume");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("two claude model refs keep separate session records", async () => {
		useHome("goblin-claude-session-g-");
		const store = openStore(tmpDb("goblin-claude-session-g-"));
		const journal = openTurnJournal(store.db);
		const sessions = openClaudeSessions(store.db);
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");

		const fake = fakeClaude();
		const engineConfig: ClaudeEngineConfig = {
			query: fake.query,
			auth: fakeAuth,
			configRef: {
				current: {
					providers: { claude: { kind: "claude-code", auth: "claude-code" } },
				} as unknown as Config,
				ttsDown: false,
			} satisfies ConfigRef,
			configDir: tmpDir("goblin-claude-session-g-cc-"),
		};
		const claudeEngine: ClaudeEngine = {
			id: "claude-code",
			rules: {
				toolLaunchGate: false,
				preemptFold: false,
				contentFilterReask: false,
				transientRetry: false,
				contextFill: false,
			},
			accepts: isClaudeStep,
			run: (deps) => driveClaude(engineConfig, deps),
			compact: async () => "unused",
			nativeCompact: async () => null,
		};

		let ref = CLAUDE_REF;
		const runtime = new Runtime({
			store,
			engines: [claudeEngine],
			buildStep: () => claudeStepFor(ref),
			turnJournal: journal,
			claudeSessions: sessions,
		});
		runtime.mount({ makeTools: () => ({}) });
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			return { sink, done };
		};

		try {
			fake.script([{ kind: "text", text: "SONNET-ONE" }]);
			expect((await turn("sonnet ask")).done).toEqual({ kind: "completed" });

			ref = CLAUDE_REF_B;
			fake.script([{ kind: "text", text: "OPUS-ONE" }]);
			expect((await turn("opus ask")).done).toEqual({ kind: "completed" });

			const recA = sessions.get(conv.id, CLAUDE_REF)!;
			const recB = sessions.get(conv.id, CLAUDE_REF_B)!;
			expect(recA).not.toBeNull();
			expect(recB).not.toBeNull();
			expect(recA.sessionId).not.toBe(recB.sessionId);

			expect(fake.calls).toHaveLength(2);
			expect(fake.calls[1]!.options.resume).toBeUndefined();
			expect(promptTextOf(fake.calls[1]!)).toContain("SONNET-ONE");
			expect(promptTextOf(fake.calls[1]!)).toContain("sonnet ask");

			ref = CLAUDE_REF;
			fake.script([{ kind: "text", text: "SONNET-TWO" }]);
			expect((await turn("sonnet ask two")).done).toEqual({ kind: "completed" });
			const third = fake.calls[2]!;
			expect(third.options.resume).toBe(recA.sessionId);
			expect(third.options.resumeSessionAt).toBe(recA.headUuid);
			const prompt = promptTextOf(third);
			expect(prompt).toContain("OPUS-ONE");
			expect(prompt).toContain("opus ask");
			expect(prompt).toContain("sonnet ask two");
			expect(prompt).not.toContain("SONNET-ONE");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a withdrawn fire does not make the next turn repeat a message that joined after it", async () => {
		useHome("goblin-claude-session-h-");
		const store = openStore(tmpDb("goblin-claude-session-h-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const script = claudeScript();
		script.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {} }] },
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
			{ kind: "reply", parts: [{ type: "text", text: "next answer" }] },
		);
		const runtime = new Runtime({
			store,
			engines: script.engines,
			buildStep: () => script.step(),
			policyOf: policyForTestTools(["probe"]),
			claudeSessions: openClaudeSessions(store.db),
		});
		const submit = (text: string, sink = new RecordingSink()) => {
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			return sink;
		};
		let reason: string | null = null;
		const fire = Object.assign(new RecordingSink(), { withdrawn: () => reason });
		let typed: RecordingSink | undefined;
		runtime.mount({
			makeTools: () => ({
				probe: defineTool({
					description: "probe",
					input: z.object({}),
					execute: () => {
						submit("paused program event", fire);
						typed = submit("typed by the operator");
						reason = "Not run: the program was paused.";
						return "ok";
					},
				}),
			}),
		});
		try {
			expect(await submit("head").done).toEqual({ kind: "completed" });
			expect(await typed!.done).toEqual({ kind: "completed" });
			expect(await fire.done).toEqual({ kind: "fenced", withdrawn: true });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			expect(await submit("next question").done).toEqual({ kind: "completed" });
			const next = script.requests().at(-1)!;
			expect(next).toContain("next question");
			expect(next).toContain("Not run: the program was paused.");
			expect(next).not.toContain("typed by the operator");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});
});
