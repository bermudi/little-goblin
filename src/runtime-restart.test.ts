import { expect, test } from "bun:test";
import { z } from "zod";
import { openActionRequests } from "./action-requests.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { setLogFile } from "./log.ts";
import { memoryConfigSchema } from "./config-schema.ts";
import { HindsightClient } from "./memory/hindsight.ts";
import { messageText } from "./memory/mod.ts";
import { Runtime, type RuntimeDeps, userMessage } from "./runtime.ts";
import { openSources } from "./sources.ts";
import { deferred, HeadlessSink, RecordingSink, sleep, tmpDb, useHome, waitUntil } from "./testkit.ts";
import { foldSummary } from "./testkit/fake-summary.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import type { ScriptedModel } from "./testkit/turn-script.ts";
import { defineTool, type Tools } from "./tool.ts";
import { appendInterruptedProgress } from "./turn/unlanded-progress.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { makeWakeDispatcher } from "./wake-dispatcher.ts";
import { openWakeStore } from "./wake-store.ts";

setLogFile(null);

const engines = [
	["ai-sdk", sdkScript],
	["claude-code", claudeScript],
] as const;
const matrix = engines.flatMap(([engine, make]) =>
	(["shutdown", "kill"] as const).map((ending) => [engine, ending, make] as const),
);

function boot(
	path: string,
	model: ScriptedModel,
	opts: { memory?: HindsightClient; tools?: Tools; compaction?: NonNullable<RuntimeDeps["compaction"]> } = {},
) {
	const store = openStore(path);
	const conv = store.resolve(appAddress("restart"), "/w");
	const sources = openSources(store.db);
	const journal = openTurnJournal(store.db, {
		onInterrupted: (run, calls) => appendInterruptedProgress(store, run, calls),
	});
	const requests = openActionRequests(store.db, () => new Date());
	requests.recover();
	const wakes = openWakeStore(store.db);
	const runtime = new Runtime({
		store,
		sources,
		engines: model.engines,
		turnJournal: journal,
		actionRequests: requests,
		buildStep: () => model.step(),
		...(opts.compaction === undefined ? {} : { compaction: opts.compaction }),
		...(opts.memory === undefined
			? {}
			: {
					memory: {
						client: opts.memory,
						config: memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:1", bankId: "g", recallTimeoutMs: 10_000 }),
						contexts: store.memoryContexts,
						noteRecall: () => {},
					},
				}),
	});
	const dispatcher = makeWakeDispatcher({ store, wakes, journal, runtime, sinkFor: () => new HeadlessSink() });
	runtime.mount({ makeTools: () => opts.tools ?? {}, runOwnership: dispatcher.hooks });
	return { store, conv, sources, journal, requests, wakes, runtime, dispatcher };
}

type Process = ReturnType<typeof boot>;

const say = (p: Process, text: string) => {
	const sink = new RecordingSink();
	p.runtime.submit(p.conv, userMessage([{ type: "text", text }]), sink);
	return sink;
};

const recordWake = (p: Process, text: string) =>
	p.dispatcher.record({
		sourceKey: text,
		conversationId: p.conv.id,
		kind: "watch",
		text,
		facts: {},
		origin: "watch",
	}).wakeId;

const said = (p: Process, role: "user" | "assistant") =>
	p.store.history(p.conv.id).filter((m) => m.role === role).map(messageText);

const recovered = (p: Process, wakeId: number) => ({
	epoch: p.store.epochOf(p.conv.id),
	wake: p.wakes.get(wakeId)?.state,
	runs: p.store.db
		.query<{ status: string }, [string]>("SELECT status FROM turn_runs WHERE conversation_id = ? ORDER BY rowid")
		.all(p.conv.id)
		.map((row) => row.status),
	user: said(p, "user"),
	assistant: said(p, "assistant"),
});

function heldTurn(model: ScriptedModel) {
	const entered = deferred<void>();
	const gate = deferred<void>();
	model.script({
		kind: "hold",
		parts: [{ type: "text", text: "late words" }],
		gate: gate.promise,
		entered: () => entered.resolve(),
	});
	return { entered: entered.promise, release: () => gate.resolve() };
}

const answering = (make: () => ScriptedModel, text: string) => {
	const model = make();
	model.script({ kind: "reply", parts: [{ type: "text", text }] });
	return model;
};

async function end(p: Process, ending: "shutdown" | "kill", release: () => void): Promise<void> {
	if (ending === "kill") return;
	const down = p.runtime.shutdown();
	release();
	await down;
}

async function bury(p: Process, release: () => void): Promise<void> {
	const down = p.runtime.shutdown();
	release();
	await down;
	p.store.close();
}

test.each(matrix)("%s: a wake waiting behind a busy chat runs once after a %s", async (_engine, ending, make) => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const model = make();
	const held = heldTurn(model);
	const before = boot(path, model);
	say(before, "hold this turn");
	await held.entered;
	const wakeId = recordWake(before, "the watch fired");
	expect(before.wakes.get(wakeId)).toMatchObject({ state: "claimed", runId: null });
	await end(before, ending, held.release);

	const after = boot(path, answering(make, "wake handled"));
	after.dispatcher.pump();
	await waitUntil(() => after.wakes.get(wakeId)?.state !== "claimed", "wake closed");
	expect(recovered(after, wakeId)).toEqual({
		epoch: 0,
		wake: "settled",
		runs: ["interrupted", "completed"],
		user: ["hold this turn", "the watch fired"],
		assistant: ["wake handled"],
	});
	await bury(after, () => {});
	await bury(before, held.release);
});

test.each(matrix)("%s: a wake cut during its own memory recall runs once after a %s", async (_engine, ending, make) => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const asked = deferred<void>();
	const answer = deferred<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async () => {
			asked.resolve();
			await answer.promise;
			return Response.json({ results: [] });
		},
	});
	const model = answering(make, "must not run");
	const before = boot(path, model, {
		memory: new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" }),
	});
	const wakeId = recordWake(before, "Compare the harbour ferry timetable changes");
	await asked.promise;
	expect(before.wakes.get(wakeId)).toMatchObject({ state: "claimed", runId: null });
	await end(before, ending, () => answer.resolve());

	const after = boot(path, answering(make, "wake handled"));
	after.dispatcher.pump();
	await waitUntil(() => after.wakes.get(wakeId)?.state !== "claimed", "wake closed");
	expect(recovered(after, wakeId)).toEqual({
		epoch: 0,
		wake: "settled",
		runs: ["completed"],
		user: ["Compare the harbour ferry timetable changes"],
		assistant: ["wake handled"],
	});
	await bury(after, () => {});
	await bury(before, () => answer.resolve());
	expect(model.calls()).toBe(0);
	await server.stop(true);
});

test.each(engines)("%s: a Stop before the restart still fails the waiting wake", async (_engine, make) => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const model = make();
	const held = heldTurn(model);
	const before = boot(path, model);
	say(before, "hold this turn");
	await held.entered;
	const wakeId = recordWake(before, "the watch fired");
	before.runtime.stop(before.conv.id);
	await end(before, "shutdown", held.release);

	const next = answering(make, "must not run");
	const after = boot(path, next);
	after.dispatcher.pump();
	expect(after.wakes.get(wakeId)?.state).toBe("failed");
	expect(next.calls()).toBe(0);
	await bury(after, () => {});
	before.store.close();
});

function noteTools(runs: string[]): Tools {
	return {
		post: defineTool({
			description: "post",
			input: z.object({ text: z.string() }),
			execute: ({ text }) => {
				runs.push(text);
				return { ok: true };
			},
		}),
	};
}

const fileRequest = (p: Process, tool: string, args: unknown, target: unknown = null) =>
	p.requests.file({
		conversationId: p.conv.id,
		runId: "filing-run",
		toolCallId: "filing-call",
		epoch: p.store.epochOf(p.conv.id)!,
		tool,
		args,
		target,
		origins: ["web:example.test"],
	});

test.each([
	["shutdown", "done", ["hello"]],
	["kill", "done", ["hello"]],
	["stop", "expired", []],
] as const)("an approval waiting in a busy chat after a %s ends %s when tapped", async (ending, outcome, expected) => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const model = sdkScript();
	const held = heldTurn(model);
	const before = boot(path, model);
	const request = fileRequest(before, "post", { text: "hello" });
	say(before, "another message");
	await held.entered;
	if (ending === "stop") before.runtime.stop(before.conv.id);
	await end(before, ending === "stop" ? "shutdown" : ending, held.release);

	const runs: string[] = [];
	const after = boot(path, sdkScript(), { tools: noteTools(runs) });
	expect(after.requests.get(request.id)?.state).toBe("pending");
	expect(await after.runtime.runActionRequest(request.id, "app")).toBe(outcome);
	expect(runs).toEqual([...expected]);
	await bury(after, () => {});
	await bury(before, held.release);
});

test("an approval tapped while the process shuts down runs nothing and stays pending", async () => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const runs: string[] = [];
	const model = sdkScript();
	const held = heldTurn(model);
	const before = boot(path, model, { tools: noteTools(runs) });
	const request = fileRequest(before, "post", { text: "hello" });
	say(before, "another message");
	await held.entered;
	const down = before.runtime.shutdown();
	expect(await before.runtime.runActionRequest(request.id, "app")).toBe("restarting");
	held.release();
	await down;
	expect(runs).toEqual([]);
	expect(before.requests.get(request.id)?.state).toBe("pending");
	before.store.close();
});

test("an approval still checking its file when the process shuts down runs nothing and returns to pending", async () => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const reading = deferred<void>();
	const read = deferred<void>();
	let runs = 0;
	const target = { kind: "artifact", sha256: "same" };
	const before = boot(path, sdkScript(), {
		tools: {
			artifact: {
				...defineTool({
					description: "artifact",
					input: z.object({ title: z.string() }),
					execute: () => ({ ok: true }),
				}),
				approvalSnapshot: async () => {
					reading.resolve();
					await read.promise;
					return { target, snapshot: "bytes" };
				},
				executeApprovedSnapshot: async () => {
					runs++;
					return { ok: true };
				},
			},
		},
	});
	const request = fileRequest(before, "artifact", { title: "Report" }, target);
	const tapped = before.runtime.runActionRequest(request.id, "app");
	await reading.promise;
	const down = before.runtime.shutdown();
	read.resolve();
	expect(await tapped).toBe("restarting");
	await down;
	expect(runs).toBe(0);
	before.store.close();
	const after = boot(path, sdkScript());
	expect(after.requests.get(request.id)?.state).toBe("pending");
	await bury(after, () => {});
});

test("a turn still reading a file when the process shuts down files no approval", async () => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const reading = deferred<void>();
	const read = deferred<void>();
	const model = sdkScript();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "artifact", input: { title: "Report" }, toolCallId: "a" }] },
		{ kind: "reply", parts: [{ type: "text", text: "late words" }] },
	);
	const before = boot(path, model, {
		tools: {
			artifact: {
				...defineTool({
					description: "artifact",
					input: z.object({ title: z.string() }),
					execute: () => ({ ok: true }),
				}),
				approvalSnapshot: async () => {
					reading.resolve();
					await read.promise;
					return { target: { kind: "artifact", sha256: "same" }, snapshot: "bytes" };
				},
			},
		},
	});
	before.sources.markConversation(before.conv.id, ["web:example.test"]);
	say(before, "publish it");
	await reading.promise;
	const down = before.runtime.shutdown();
	read.resolve();
	await down;
	await sleep(20);
	expect(before.requests.pending()).toEqual([]);
	expect(said(before, "assistant")).toEqual([]);
	before.store.close();
});

test.each(engines)("%s: nothing the model says or calls after shutdown lands", async (_engine, make) => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const runs: string[] = [];
	const model = make();
	const entered = deferred<void>();
	const gate = deferred<void>();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "post", input: { text: "early" }, toolCallId: "early" }] },
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "post", input: { text: "late" }, toolCallId: "late" }] },
		{ kind: "reply", parts: [{ type: "text", text: "late words" }] },
	);
	const before = boot(path, model, {
		tools: {
			post: defineTool({
				description: "post",
				input: z.object({ text: z.string() }),
				execute: async ({ text }) => {
					runs.push(text);
					entered.resolve();
					await gate.promise;
					return { ok: true };
				},
			}),
		},
	});
	const sink = say(before, "go");
	await entered.promise;
	const history = before.store.historyEntries(before.conv.id);
	const down = before.runtime.shutdown();
	gate.resolve();
	await down;
	expect(await sink.done).toEqual({ kind: "fenced", shutdown: true });
	expect(before.store.historyEntries(before.conv.id)).toEqual(history);
	expect(runs).toEqual(["early"]);
	expect(before.store.epochOf(before.conv.id)).toBe(0);
	expect(before.journal.interrupted()).toEqual([]);
	before.store.close();
});

test("a summary that finishes after shutdown is not written", async () => {
	useHome("goblin-restart-");
	const path = tmpDb("goblin-restart-");
	const asked = deferred<void>();
	const answer = deferred<void>();
	const before = boot(path, sdkScript(), {
		compaction: {
			modelRef: () => "m",
			contextWindow: () => 1000,
			summarize: async (_conv, _system, prompt) => {
				asked.resolve();
				await answer.promise;
				return foldSummary("the folded era", prompt);
			},
		},
	});
	for (let i = 0; i < 3; i++) {
		before.store.append(before.conv.id, [
			userMessage([{ type: "text", text: `question ${i} ${"x".repeat(2_000)}` }]),
			{ id: `seed-${i}`, role: "assistant", parts: [{ type: "text", text: `answer ${i} ${"y".repeat(2_000)}` }] },
		]);
	}
	const folding = before.runtime.compact(before.conv).then(() => "folded", () => "refused");
	await asked.promise;
	const down = before.runtime.shutdown();
	answer.resolve();
	await down;
	expect(await folding).toBe("refused");
	expect(before.store.getCompaction(before.conv.id)).toBeNull();
	before.store.close();
});
