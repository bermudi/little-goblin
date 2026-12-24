import { expect, test } from "bun:test";
import { z } from "zod";
import type { ClaudeEngine } from "./agent/claude-code/mod.ts";
import { openStore } from "./conversation.ts";
import type { ConversationEvent } from "./runtime-lanes.ts";
import { Runtime, type RuntimeDeps, userMessage } from "./runtime.ts";
import { openSources } from "./sources.ts";
import { foldSummary } from "./testkit/fake-summary.ts";
import { RecordingSink, tmpDb, useHome, waitUntil } from "./testkit.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { defineTool, type Tools } from "./tool.ts";

type Store = ReturnType<typeof openStore>;

function seed(store: Store, convId: string): void {
	for (let i = 0; i < 3; i++) {
		store.append(convId, [userMessage([{ type: "text", text: `older question ${i} ${"x".repeat(2_000)}` }])]);
		store.append(convId, [
			{ id: `seed-${i}`, role: "assistant", parts: [{ type: "text", text: `older answer ${i} ${"y".repeat(2_000)}` }] },
		]);
	}
}

function open() {
	useHome("goblin-runtime-compaction-");
	const store = openStore(tmpDb("goblin-runtime-compaction-"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	return { store, conv };
}

const seam: NonNullable<RuntimeDeps["compaction"]> = {
	modelRef: () => "m",
	contextWindow: () => 1000,
	summarize: async (_conv, _system, prompt) => foldSummary("the folded era", prompt),
};

async function say(runtime: Runtime, conv: ReturnType<typeof open>["conv"], store: Store, text: string) {
	const sink = new RecordingSink();
	runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
	const done = await sink.done;
	await waitUntil(() => !runtime.busy(store.get(conv.id)!.id), "lane drains");
	return done;
}

test.each([
	["unchanged", 1],
	["changed", 0],
] as const)("a Claude fold forks the session only when the tools are %s since the last turn", async (tools, forks) => {
	const { store, conv } = open();
	const script = claudeScript();
	const forked: string[][] = [];
	const engine = script.engines[0]! as ClaudeEngine;
	let description = "look something up";
	const makeTools = (): Tools => ({
		probe: defineTool({ description, input: z.object({}), execute: () => "ok" }),
	});
	let textFolds = 0;
	const forking: ClaudeEngine = {
		...engine,
		forkSummarize: async (input) => {
			forked.push(Object.keys(input.tools));
			return foldSummary("forked summary", input.prompt);
		},
	};
	const runtime = new Runtime({
		store,
		engines: [forking],
		buildStep: () => script.step(),
		compaction: {
			...seam,
			claudePrefixStep: () => {
				const step = script.step();
				return "modelId" in step ? step : null;
			},
			summarize: async (_conv, _system, prompt) => {
				textFolds++;
				return foldSummary("text summary", prompt);
			},
		},
	});
	runtime.mount({ makeTools });
	try {
		script.script({ kind: "reply", parts: [{ type: "text", text: "answer" }] });
		seed(store, conv.id);
		await say(runtime, conv, store, "a question");
		if (tools === "changed") description = "look something else up";
		expect((await runtime.compact(store.get(conv.id)!)).kind).toBe("compacted");
		expect(forked).toEqual(forks === 1 ? [["probe"]] : []);
		expect(textFolds).toBe(forks === 1 ? 0 : 1);
	} finally {
		await runtime.shutdown();
		store.close();
	}
});

test.each([
	["untrusted", ["web:example.test"]],
	["trusted", []],
] as const)("a summary stays %s, like the chat it was made from", async (trust, origins) => {
	const { store, conv } = open();
	const script = sdkScript();
	const sources = openSources(store.db);
	const runtime = new Runtime({ store, sources, engines: script.engines, buildStep: () => script.step(), compaction: seam });
	runtime.mount({ makeTools: () => ({}) });
	try {
		seed(store, conv.id);
		if (origins.length > 0) runtime.markOutside(conv.id, [...origins]);
		expect((await runtime.compact(conv)).kind).toBe("compacted");
		const fold = store.getCompaction(conv.id)!;
		expect(sources.lookup("prompt", `compaction:${conv.id}:${fold.boundarySeq}`, fold.summary)).toEqual({
			trust,
			origins: [...origins],
		});
	} finally {
		await runtime.shutdown();
		store.close();
	}
});

test("an overflow that folds and resumes announces one turn to the app", async () => {
	const { store, conv } = open();
	const script = sdkScript();
	const runtime = new Runtime({
		store,
		engines: script.engines,
		buildStep: () => ({ ...script.step(), contextWindow: 1000 }),
		compaction: seam,
	});
	runtime.mount({ makeTools: () => ({}) });
	const events: ConversationEvent["type"][] = [];
	runtime.subscribeConversation(conv.id, (event) => events.push(event.type));
	try {
		seed(store, conv.id);
		script.script(
			{
				kind: "fail",
				parts: [],
				error: { status: 400, message: "This model's maximum context length is 1000 tokens. However, your messages resulted in 1300 tokens." },
			},
			{ kind: "reply", parts: [{ type: "text", text: "the answer" }] },
		);
		expect(await say(runtime, conv, store, "live question")).toEqual({ kind: "completed" });
		expect(script.requests()).toHaveLength(2);
		expect(events.filter((type) => type === "turn-start")).toHaveLength(1);
		expect(events.filter((type) => type === "turn-end")).toHaveLength(1);
	} finally {
		await runtime.shutdown();
		store.close();
	}
});

test("a queued message withdrawn before its turn tells the open app to reload", async () => {
	const { store, conv } = open();
	const script = sdkScript();
	const runtime = new Runtime({ store, engines: script.engines, buildStep: () => script.step() });
	runtime.mount({ makeTools: () => ({}) });
	const events: ConversationEvent["type"][] = [];
	runtime.subscribeConversation(conv.id, (event) => events.push(event.type));
	try {
		const sink = Object.assign(new RecordingSink(), {
			withdrawn: () => "The program was paused, so this run did not start.",
		});
		runtime.submit(conv, userMessage([{ type: "text", text: "scheduled work" }]), sink);
		expect(await sink.done).toEqual({ kind: "fenced", withdrawn: true });
		await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		expect(events).toContain("history");
		expect(JSON.stringify(store.history(conv.id))).toContain("this run did not start");
	} finally {
		await runtime.shutdown();
		store.close();
	}
});

test("a reply to a message sent while memory was off stays out of memory across an overflow", async () => {
	const { store, conv } = open();
	const script = sdkScript();
	const runtime = new Runtime({
		store,
		engines: script.engines,
		buildStep: () => script.step(),
		compaction: {
			...seam,
			summarize: async (_conv, _system, prompt) => {
				store.setMeta(conv.id, { memoryExcluded: false });
				return foldSummary("the folded era", prompt);
			},
		},
	});
	runtime.mount({ makeTools: () => ({}) });
	seed(store, conv.id);
	store.setMeta(conv.id, { memoryExcluded: true });
	script.script(
		{
			kind: "fail",
			parts: [],
			error: { status: 400, message: "This model's maximum context length is 1000 tokens. However, your messages resulted in 1300 tokens." },
		},
		{ kind: "reply", parts: [{ type: "text", text: "the answer" }] },
	);
	expect((await say(runtime, store.get(conv.id)!, store, "keep this to yourself")).kind).toBe("completed");
	expect(store.get(conv.id)!.memoryExcluded).toBe(false);
	const reply = store.historyDetail(conv.id).at(-1)!;
	expect(reply.message.role).toBe("assistant");
	expect(store.memoryEligibility(conv.id).eligibleSeqs.has(reply.seq)).toBe(false);
	await runtime.shutdown();
	store.close();
});
