import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { expect, test } from "bun:test";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { RecordingSink, tmpDb, waitUntil } from "./testkit.ts";
import { defineTool } from "./tool.ts";
import { aiSdkEngine } from "./turn/ai-sdk-engine.ts";

type Delta = Record<string, unknown>;

const callDelta = (index: number, args: string): Delta => ({
	tool_calls: [
		{ index, id: `call-${index}`, type: "function", function: { name: `probe_${index}`, arguments: args } },
	],
});

function sse(deltas: Delta[], finish: "tool_calls" | "stop"): Response {
	const chunk = (delta: Delta, finish_reason: string | null) =>
		`data: ${JSON.stringify({
			id: "gen-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "fake/m",
			choices: [{ index: 0, delta, finish_reason }],
		})}\n\n`;
	return new Response(
		`${deltas.map((delta) => chunk(delta, null)).join("")}${chunk({}, finish)}data: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

const bodySchema = z.object({ messages: z.array(z.unknown()) });

const more = (index: number, args: string): Delta => ({
	tool_calls: [{ index, function: { arguments: args } }],
});

for (const [name, deltas] of [
	["the first call's arguments stay cut", [callDelta(0, "{"), more(0, '"a":'), callDelta(1, "{}")]],
	["the second call completes first", [callDelta(0, "{"), more(0, " "), callDelta(1, "{}"), more(0, "}")]],
] satisfies [string, Delta[]][]) {
	test(`parallel calls are sent in one order when ${name}`, async () => {
		const requests: unknown[][] = [];
		const replies = [
			() => sse(deltas, "tool_calls"),
			() => sse([{ content: "done" }], "stop"),
			() => sse([{ content: "next" }], "stop"),
		];
		const model = createOpenRouter({
			apiKey: "test-key",
			fetch: (async (_url: unknown, init?: RequestInit) => {
				if (typeof init?.body !== "string") throw new Error("request has no JSON body");
				requests.push(bodySchema.parse(JSON.parse(init.body)).messages);
				const reply = replies.shift();
				if (reply === undefined) throw new Error("unexpected model call");
				return reply();
			}) as typeof fetch,
		}).chat("fake/m");
		const store = openStore(tmpDb("goblin-call-order-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({ engine: "ai-sdk", model, system: "test" }),
		});
		const probe = defineTool({ description: "probe", input: z.object({}), execute: () => "ok" });
		runtime.mount({ makeTools: () => ({ probe_0: probe, probe_1: probe }) });
		const turn = async (text: string) => {
			const sink = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text }]), sink);
			expect(await sink.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		};
		try {
			await turn("one");
			await turn("two");
			const last = requests[1]!;
			expect(JSON.stringify(last)).toContain("call-0");
			expect(JSON.stringify(requests[2]!.slice(0, last.length), null, 1)).toBe(JSON.stringify(last, null, 1));
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});
}
