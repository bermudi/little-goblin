import { foldSummary } from "./testkit/fake-summary.ts";
import { describe, expect, test } from "bun:test";
import { defineTool, type Tools } from "./tool.ts";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import { Runtime, type RuntimeDeps, userMessage } from "./runtime.ts";
import { aiSdkEngine } from "./turn/ai-sdk-engine.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "./testkit/turn-script.ts";
import { policyForTestTools, RecordingSink, tmpDb, waitUntil } from "./testkit.ts";
import { openTurnJournal, type TurnJournal } from "./turn-journal.ts";
import { lastUserSeq } from "./test-helpers/last-user-seq.ts";

const quotaWall = (): ScriptCall => ({ kind: "fail", parts: [], error: { message: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-28 08:50:34", status: 429 } });
const overloaded = (): ScriptCall => ({ kind: "fail", parts: [], error: { message: "server_is_overloaded", status: 503 } });
const reply = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });
function lanes(scripts: Record<string, ScriptCall[]>) {
	const models: Record<string, ScriptedModel> = {};
	for (const [ref, calls] of Object.entries(scripts)) {
		const model = sdkScript({ label: ref });
		model.script(...calls);
		models[ref] = model;
	}
	return models;
}

function rig(opts: {
	model: string;
	fallbacks: string[];
	models: Record<string, ScriptedModel>;
	tools?: Tools;
	wrapJournal?: (journal: TurnJournal) => TurnJournal;
	wrapStore?: (store: ReturnType<typeof openStore>) => ReturnType<typeof openStore>;
	compaction?: RuntimeDeps["compaction"];
}) {
	const realStore = openStore(tmpDb("goblin-fallback-"));
	const store = opts.wrapStore?.(realStore) ?? realStore;
	const realJournal = openTurnJournal(store.db);
	const journal = opts.wrapJournal?.(realJournal) ?? realJournal;
	const conv = store.resolve({ kind: "app", appId: "app-fallback", chatId: 0, threadId: 0 }, "/w", {
		model: opts.model,
		thinking: "medium",
	});
	const built: string[] = [];
	const buildStep: RuntimeDeps["buildStep"] = (c) => {
		built.push(c.model ?? "(null)");
		const m = opts.models[c.model ?? ""];
		if (m === undefined) throw new Error(`no provider for ${c.model}`);
		return m.step();
	};
	const runtime = new Runtime({
		engines: [aiSdkEngine],
		store,
		buildStep,
		turnJournal: journal,
		modelFallbacks: () => opts.fallbacks,
		policyOf: policyForTestTools(Object.keys(opts.tools ?? {})),
		...(opts.compaction !== undefined ? { compaction: opts.compaction } : {}),
	});
	runtime.mount({ makeTools: () => opts.tools ?? {} });
	const turn = async (text: string) => {
		const sink = new RecordingSink();
		runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text }]), sink);
		const done = await sink.done;
		await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		return { sink, done };
	};
	const lastRun = () => {
		const row = store.db
			.query<{ run_id: string }, []>("SELECT run_id FROM turn_runs ORDER BY rowid DESC LIMIT 1")
			.get();
		return journal.get(row!.run_id)!;
	};
	return { store, conv, runtime, journal, built, turn, lastRun };
}

describe("model fallback list", () => {
	test("a zero-effect quota wall advances to the next model; the reply names who served", async () => {
		const models = lanes({
			"zai/glm-5.3": [quotaWall()],
			"codex/gpt-6.1-terra": [reply("from codex")],
		});
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			const { sink, done } = await r.turn("hello");
			expect(done).toEqual({
				kind: "completed",
				fallback: {
					servedBy: "codex/gpt-6.1-terra",
					misses: [{ ref: "zai/glm-5.3", reason: "quota exhausted" }],
				},
			});
			expect(sink.text).toBe("from codex");
			expect(r.built).toEqual(["zai/glm-5.3", "codex/gpt-6.1-terra"]);
			expect(sink.chunkTypes).not.toContain("error");
			const finish = sink.chunks.find((c) => c.type === "finish") as {
				messageMetadata?: { model?: string; fallback?: unknown };
			};
			expect(finish.messageMetadata?.model).toBe("codex/gpt-6.1-terra");
			expect(finish.messageMetadata?.fallback).toEqual({
				from: [{ ref: "zai/glm-5.3", reason: "quota exhausted" }],
			});
			expect(r.lastRun().convSnapshot).toMatchObject({
				model: "codex/gpt-6.1-terra",
				configuredModel: "zai/glm-5.3",
			});
			expect(r.store.get(r.conv.id)!.model).toBe("zai/glm-5.3");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("the next turn starts at the conversation's own model again — no hold", async () => {
		const models = lanes({
			"zai/glm-5.3": [quotaWall(), reply("zai is back")],
			"codex/gpt-6.1-terra": [reply("from codex")],
		});
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			await r.turn("one");
			const two = await r.turn("two");
			expect(two.done).toEqual({ kind: "completed" });
			expect(two.sink.text).toBe("zai is back");
			expect(r.built).toEqual(["zai/glm-5.3", "codex/gpt-6.1-terra", "zai/glm-5.3"]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a failure after a tool ran never falls back — never mid-loop", async () => {
		const ran: string[] = [];
		const tools: Tools = {
			note: defineTool({
				description: "note",
				input: z.object({}),
				execute: async () => {
					ran.push("note");
					return "noted";
				},
			}),
		};
		const models = lanes({
			"zai/glm-5.3": [{ kind: "reply", parts: [{ type: "tool-call", toolName: "note", input: {} }] }, overloaded()],
			"codex/gpt-6.1-terra": [reply("must not serve")],
		});
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models, tools });
		try {
			const { done, sink } = await r.turn("go");
			expect(done.kind).toBe("error");
			expect(ran).toEqual(["note"]);
			expect(r.built).toEqual(["zai/glm-5.3"]);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
			expect(sink.chunkTypes).toContain("error");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("every candidate failing ends with one error listing each miss; quota is not transient", async () => {
		const models = lanes({ "zai/glm-5.3": [quotaWall()], "codex/gpt-6.1-terra": [overloaded()] });
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			const { done, sink } = await r.turn("hello");
			expect(done).toMatchObject({
				kind: "error",
				message:
					"every model failed — zai/glm-5.3: quota exhausted; codex/gpt-6.1-terra: The provider is overloaded or temporarily unavailable. Wait a moment and send again.",
				modelCalls: 0,
				transient: false,
			});
			const errors = sink.chunks.filter((c) => c.type === "error");
			expect(errors).toHaveLength(1);
			expect((errors[0] as { errorText: string }).errorText).toContain("every model failed");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a twice content-filtered request never advances — the filter rule ends the turn", async () => {
		const models = lanes({
			"zai/glm-5.3": [
				{ kind: "reply", parts: [], finish: "content-filter" },
				{ kind: "reply", parts: [], finish: "content-filter" },
			],
			"codex/gpt-6.1-terra": [reply("must not serve")],
		});
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			const { done, sink } = await r.turn("hello");
			expect(done).toMatchObject({
				kind: "error",
				message:
					"The provider's content filter blocked this request again. Rephrase the message or switch models.",
				modelCalls: 0,
			});
			expect(models["zai/glm-5.3"]!.calls()).toBe(2);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
			expect(r.built).toEqual(["zai/glm-5.3"]);
			expect(sink.chunks.filter((c) => c.type === "error")).toHaveLength(1);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a setup failure (unresolvable lane) advances too", async () => {
		const models = lanes({ "codex/gpt-6.1-terra": [reply("from codex")] });
		const r = rig({ model: "gone/model", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({
				kind: "completed",
				fallback: { servedBy: "codex/gpt-6.1-terra" },
			});
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an empty list still ends the turn with safe quota guidance", async () => {
		const models = lanes({ "zai/glm-5.3": [quotaWall()] });
		const r = rig({ model: "zai/glm-5.3", fallbacks: [], models });
		try {
			const { done, sink } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error", transient: false, modelCalls: 0 });
			expect((done as { message: string }).message).toContain("quota is exhausted");
			expect(sink.chunkTypes).toContain("error");
			expect(r.lastRun().convSnapshot).toEqual({
				model: "zai/glm-5.3",
				thinking: expect.anything(),
			});
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
	test("a journal that cannot open the run row ends the turn as a journal fault — no advance", async () => {
		const models = lanes({
			"zai/glm-5.3": [reply("must not serve")],
			"codex/gpt-6.1-terra": [reply("must not serve either")],
		});
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models,
			wrapJournal: (j) => ({
				...j,
				beginRun: () => {
					throw new Error("database is locked");
				},
			}),
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error" });
			const message = (done as { message: string }).message;
			expect(message).toContain("database is locked");
			expect(message).not.toContain("every model failed");
			expect(r.built).toEqual([]);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a journal read failing at the fallback gate ends the turn as a journal fault — no advance", async () => {
		const models = lanes({
			"zai/glm-5.3": [quotaWall()],
			"codex/gpt-6.1-terra": [reply("must not serve")],
		});
		let reads = 0;
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models,
			wrapJournal: (j) => ({
				...j,
				callsFor: (runId) => {
					reads++;
					if (reads > 1) throw new Error("disk I/O error");
					return j.callsFor(runId);
				},
			}),
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error" });
			const message = (done as { message: string }).message;
			expect(message).toContain("disk I/O error");
			expect(message).not.toContain("every model failed");
			expect(r.built).toEqual(["zai/glm-5.3"]);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a last-turn-tools save failure ends the turn as a persistence fault — no advance to the fallback model", async () => {
		const models = lanes({
			"zai/glm-5.3": [reply("must not serve")],
			"codex/gpt-6.1-terra": [reply("must not serve either")],
		});
		let saves = 0;
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models,
			tools: {
				probe: defineTool({ description: "probe", input: z.object({}), execute: async () => "probe-result" }),
			},
			wrapStore: (s) => ({
				...s,
				saveLastTurnTools: (id, epoch, json) => {
					saves++;
					if (saves === 1) throw new Error("local write failed");
					s.saveLastTurnTools(id, epoch, json);
				},
			}),
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error" });
			const message = (done as { message: string }).message;
			expect(message).toContain("local write failed");
			expect(message).not.toContain("every model failed");
			expect(saves).toBe(1);
			expect(r.built).not.toContain("codex/gpt-6.1-terra");
			expect(models["zai/glm-5.3"]!.calls()).toBe(0);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
			expect(r.lastRun()).toMatchObject({ status: "error", delivery: "failed" });
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a legacy tools adoption save failure ends the turn as a persistence fault — no advance to the fallback model", async () => {
		const models = lanes({
			"zai/glm-5.3": [reply("must not serve")],
			"codex/gpt-6.1-terra": [reply("must not serve either")],
		});
		let adoptions = 0;
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models,
			tools: {
				probe: defineTool({ description: "probe", input: z.object({}), execute: async () => "probe-result" }),
			},
			wrapStore: (s) => ({
				...s,
				setPromptSnapshotTools: (id, json) => {
					adoptions++;
					if (adoptions === 1) throw new Error("legacy adoption write failed");
					s.setPromptSnapshotTools(id, json);
				},
			}),
		});
		try {
			r.store.savePromptSnapshot(r.conv.id, "legacy prompt", ["seed"]);
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error" });
			const message = (done as { message: string }).message;
			expect(message).toContain("legacy adoption write failed");
			expect(message).not.toContain("every model failed");
			expect(adoptions).toBe(1);
			expect(r.built).not.toContain("codex/gpt-6.1-terra");
			expect(models["zai/glm-5.3"]!.calls()).toBe(0);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a normal turn still persists its last-turn tools", async () => {
		const models = lanes({ "zai/glm-5.3": [reply("served")] });
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: [],
			models,
			tools: {
				probe: defineTool({ description: "probe", input: z.object({}), execute: async () => "probe-result" }),
			},
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toEqual({ kind: "completed" });
			const stored = r.store.lastTurnTools(r.conv.id);
			expect(stored).not.toBeNull();
			expect(stored!.tools).toEqual([expect.objectContaining({ name: "probe" })]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a context overflow never advances, even with compaction unwired", async () => {
		const models = lanes({
			"zai/glm-5.3": [{
				kind: "fail",
				parts: [],
				error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", status: 400 },
			}],
			"codex/gpt-6.1-terra": [reply("must not serve")],
		});
		const r = rig({ model: "zai/glm-5.3", fallbacks: ["codex/gpt-6.1-terra"], models });
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error", modelCalls: 0 });
			expect((done as { message: string }).message).not.toContain("every model failed");
			expect(r.built).toEqual(["zai/glm-5.3"]);
			expect(models["codex/gpt-6.1-terra"]!.calls()).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a manual fold summarizes on the conversation's model; a failed call writes nothing and never walks the fallback list", async () => {
		const asked: string[] = [];
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models: lanes({}),
			compaction: {
				modelRef: (c) => c.model!,
				contextWindow: () => 1000,
				summarize: async (_conv, _system, _prompt, _signal, modelRef) => {
					asked.push(modelRef);
					throw new Error("Weekly/Monthly Limit Exhausted");
				},
			},
		});
		try {
			seedExchanges(r.store, r.conv.id, 3);
			await expect(r.runtime.compact(r.store.get(r.conv.id)!)).rejects.toThrow("Limit Exhausted");
			expect(asked).toEqual(["zai/glm-5.3"]);
			expect(r.store.listCompactions(r.conv.id)).toHaveLength(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a manual fold is one call even when the span exceeds half the window", async () => {
		const prompts: string[] = [];
		const r = rig({
			model: "zai/glm-5.3",
			fallbacks: ["codex/gpt-6.1-terra"],
			models: lanes({}),
			compaction: {
				modelRef: (c) => c.model!,
				contextWindow: () => 1000,
				summarize: async (_conv, _system, prompt, _signal, modelRef) => {
					prompts.push(prompt);
					return foldSummary(`folded by ${modelRef}`, prompt);
				},
			},
		});
		try {
			seedExchanges(r.store, r.conv.id, 3);
			const outcome = await r.runtime.compact(r.store.get(r.conv.id)!);
			expect(outcome).toMatchObject({ kind: "compacted" });
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("q0");
			expect(prompts[0]).toContain("r1");
			expect(r.store.listCompactions(r.conv.id).at(-1)).toMatchObject({ model: "zai/glm-5.3" });
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
});

function seedExchanges(store: ReturnType<typeof openStore>, convId: string, n: number) {
	const big = "x".repeat(2000);
	for (let i = 0; i < n; i++) {
		store.append(convId, [userMessage([{ type: "text", text: `${big} q${i}` }])]);
		store.append(
			convId,
			[{ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: `${big} r${i}` }] }],
			{ anchorSeq: lastUserSeq(store, convId) },
		);
	}
}

describe("compaction during a fallback-served turn", () => {
	const OWN = "zai/glm-5.3";
	const FB = "codex/gpt-6.1-terra";
	const overflow = (): ScriptCall => ({
		kind: "fail",
		parts: [],
		error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", status: 400 },
	});
	const replyAt = (text: string, input: number): ScriptCall => ({
		kind: "reply",
		parts: [{ type: "text", text }],
		usage: { input, output: 1 },
	});
	const probeTools = (): Tools => ({
		probe: defineTool({ description: "probe", input: z.object({}), execute: async () => "probe-result" }),
	});

	function servedRig(opts: {
		models: Record<string, ScriptedModel>;
		summaryFails: boolean;
		tools?: Tools;
		windows?: Record<string, number>;
	}) {
		const asked: string[] = [];
		const store = openStore(tmpDb("goblin-fallback-fold-"));
		const conv = store.resolve({ kind: "app", appId: "app-fallback-fold", chatId: 0, threadId: 0 }, "/w", {
			model: OWN,
			thinking: "medium",
		});
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: (c) => {
				const m = opts.models[c.model ?? ""];
				if (m === undefined) throw new Error(`no provider for ${c.model}`);
				return { ...m.step(), contextWindow: 8_000 };
			},
			turnJournal: openTurnJournal(store.db),
			modelFallbacks: () => [FB],
			compaction: {
				modelRef: (c) => c.model!,
				contextWindow: (c) => opts.windows?.[c.model ?? ""] ?? 8_000,
				summarize: async (_conv, _system, prompt, _signal, modelRef) => {
					asked.push(modelRef);
					if (opts.summaryFails) throw new Error("Weekly/Monthly Limit Exhausted");
					return foldSummary(`folded by ${modelRef}`, prompt);
				},
			},
		});
		runtime.mount({ makeTools: () => opts.tools ?? {} });
		const big = "x".repeat(4_000);
		for (let i = 0; i < 6; i++) {
			store.append(conv.id, [userMessage([{ type: "text", text: `${big} q${i}` }])]);
			store.append(
				conv.id,
				[{ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: `${big} r${i}` }] }],
				{ anchorSeq: lastUserSeq(store, conv.id) },
			);
		}
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			return { sink, done };
		};
		const close = async () => {
			await runtime.shutdown();
			store.close();
		};
		return { store, conv, asked, turn, close };
	}

	test("an overflow fold on the fallback is one call on the fallback and stores it", async () => {
		const r = servedRig({
			models: lanes({ [OWN]: [quotaWall()], [FB]: [overflow(), reply("after fold")] }),
			summaryFails: false,
		});
		try {
			const { sink } = await r.turn("hello");
			expect(sink.text).toBe("after fold");
			expect(r.asked).toEqual([FB]);
			expect(r.store.listCompactions(r.conv.id).at(-1)).toMatchObject({ model: FB });
		} finally {
			await r.close();
		}
	});

	test("an overflow fold on the fallback sizes the kept history from the fallback's window alone", async () => {
		const keptTail = async (windows: Record<string, number>) => {
			const r = servedRig({
				models: lanes({ [OWN]: [quotaWall()], [FB]: [overflow(), reply("after fold")] }),
				summaryFails: false,
				windows,
			});
			try {
				const { sink } = await r.turn("hello");
				expect(sink.text).toBe("after fold");
				return r.store.listCompactions(r.conv.id).at(-1)?.tailEvents;
			} finally {
				await r.close();
			}
		};
		const small = await keptTail({ [OWN]: 8_000, [FB]: 8_000 });
		expect(small).toBeGreaterThan(0);
		expect(await keptTail({ [OWN]: 400_000, [FB]: 8_000 })).toBe(small);
		expect(await keptTail({ [OWN]: 8_000, [FB]: 400_000 })).toBeGreaterThan(small!);
	});

	test("an overflow fold whose summary fails ends the turn with the error and asks no other model", async () => {
		const r = servedRig({
			models: lanes({ [OWN]: [quotaWall()], [FB]: [overflow(), reply("must not serve")] }),
			summaryFails: true,
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "error" });
			expect((done as { message: string }).message).toContain("compacting failed: The provider quota is exhausted");
			expect(r.asked).toEqual([FB]);
			expect(r.store.listCompactions(r.conv.id)).toHaveLength(0);
		} finally {
			await r.close();
		}
	});

	test("a threshold fold after a fallback-served reply is one call on the fallback", async () => {
		const r = servedRig({
			models: lanes({ [OWN]: [quotaWall()], [FB]: [replyAt("served", 7_900)] }),
			summaryFails: false,
		});
		try {
			const { done } = await r.turn("hello");
			expect(done).toMatchObject({ kind: "completed" });
			await waitUntil(() => r.store.listCompactions(r.conv.id).length > 0, "threshold fold lands");
			expect(r.asked).toEqual([FB]);
			expect(r.store.listCompactions(r.conv.id).at(-1)).toMatchObject({ model: FB });
		} finally {
			await r.close();
		}
	});

	test("a pre-empt fold on the fallback asks only the fallback and resumes unfolded when it fails", async () => {
		const r = servedRig({
			models: lanes({
				[OWN]: [quotaWall()],
				[FB]: [
					{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {} }], usage: { input: 7_900, output: 1 } },
					reply("final"),
				],
			}),
			summaryFails: true,
			tools: probeTools(),
		});
		try {
			const { sink } = await r.turn("run probe");
			expect(sink.text).toBe("final");
			expect(r.asked.length).toBeGreaterThan(0);
			expect(new Set(r.asked)).toEqual(new Set([FB]));
			expect(r.store.listCompactions(r.conv.id)).toHaveLength(0);
		} finally {
			await r.close();
		}
	});
});

describe("the edges of the fallback list", () => {
	test("each of three models is tried once, then the turn ends naming all three", async () => {
		const models = lanes({
			"a/one": [overloaded()],
			"b/two": [overloaded()],
			"c/three": [overloaded()],
		});
		const r = rig({ model: "a/one", fallbacks: ["b/two", "c/three"], models });
		try {
			const { done } = await r.turn("hello");
			expect(r.built).toEqual(["a/one", "b/two", "c/three"]);
			expect(done.kind).toBe("error");
			const message = (done as { message: string }).message;
			for (const ref of ["a/one", "b/two", "c/three"]) expect(message).toContain(ref);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a reply that had started is never handed to another model", async () => {
		const models = lanes({
			"a/one": [
				{
					kind: "fail",
					parts: [{ type: "text", text: "half an answer" }],
					error: { message: "server_is_overloaded", status: 503 },
				},
				{ kind: "fail", parts: [], error: { message: "server_is_overloaded", status: 503 } },
			],
			"b/two": [reply("must not serve")],
		});
		const r = rig({ model: "a/one", fallbacks: ["b/two"], models });
		try {
			const { done } = await r.turn("hello");
			expect(done.kind).toBe("error");
			expect(r.built).toEqual(["a/one"]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
});
