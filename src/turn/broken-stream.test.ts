import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import { z } from "zod";
import { codexModel } from "../agent/codex/model.ts";
import { type ConversationStore, openStore } from "../conversation.ts";
import type { Message } from "../message.ts";
import { Runtime, userMessage, type TurnStep } from "../runtime.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "../testkit/turn-script.ts";
import { policyForTestTools, RecordingSink, tmpDb, useHome, waitUntil } from "../testkit.ts";
import { defineTool, type Tools } from "../tool.ts";
import { openTurnJournal } from "../turn-journal.ts";
import { aiSdkEngine } from "./ai-sdk-engine.ts";
import { replyFromWire } from "./unlanded-progress.ts";

const RESET = "read ECONNRESET";

const tools: Tools = {
	echo: defineTool({
		description: "echo the message",
		input: z.object({ message: z.string() }),
		execute: async ({ message }) => `echo:${message}`,
	}),
};

const retrying = (step: TurnStep): TurnStep =>
	step.engine === "ai-sdk" ? { ...step, maxRetries: 2, transientRetryDelayMs: 0 } : step;

function rig(model: ScriptedModel = sdkScript()) {
	useHome("goblin-broken-stream-");
	const store: ConversationStore = openStore(tmpDb("goblin-broken-stream-"));
	const journal = openTurnJournal(store.db);
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	const runtime = new Runtime({
		engines: model.engines,
		store,
		buildStep: () => retrying(model.step()),
		turnJournal: journal,
		policyOf: policyForTestTools(["echo"]),
	});
	runtime.mount({ makeTools: () => tools });
	return { model, store, conv, runtime };
}

class ScreenSink extends RecordingSink {
	reasoning = "";
	override onReasoningDelta(delta = "") {
		this.reasoning += delta;
	}
	onRetract(lost: { text: number; reasoning: number }) {
		this.text = this.text.slice(0, this.text.length - lost.text);
		this.reasoning = this.reasoning.slice(0, this.reasoning.length - lost.reasoning);
	}
}

async function send(r: ReturnType<typeof rig>, text: string): Promise<ScreenSink> {
	const sink = new ScreenSink();
	r.runtime.submit(r.conv, userMessage([{ type: "text", text }]), sink);
	await sink.done;
	await waitUntil(() => !r.runtime.busy(r.conv.id), "lane drains");
	return sink;
}

const partsOf = (message: Message | undefined | null, type: "text" | "reasoning"): string[] =>
	message?.parts.flatMap((part) => (part.type === type ? [part.text] : [])) ?? [];

const lastReply = (r: ReturnType<typeof rig>): Message | undefined =>
	r.store.history(r.conv.id).findLast((m) => m.role === "assistant");

const fail = (parts: Extract<ScriptCall, { kind: "fail" }>["parts"]): ScriptCall => ({
	kind: "fail",
	parts,
	error: { message: RESET },
});
const say = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });

describe("a model stream that breaks and is retried", () => {
	test("the retried text replaces the broken text in history, on the wire and on screen", async () => {
		const r = rig();
		r.model.script(fail([{ type: "text", text: "BROKEN half" }]), say("whole answer"), say("next"));
		const sink = await send(r, "go");

		expect(partsOf(lastReply(r), "text")).toEqual(["whole answer"]);
		expect(partsOf(await replyFromWire(sink.chunks), "text")).toEqual(["whole answer"]);
		expect(sink.text).toBe("whole answer");

		await send(r, "again");
		expect(r.model.requests().at(-1)).not.toContain("BROKEN");
	});

	test("retried reasoning replaces the broken reasoning", async () => {
		const r = rig();
		r.model.script(
			fail([{ type: "reasoning", text: "BROKEN thought" }]),
			{ kind: "reply", parts: [{ type: "reasoning", text: "whole thought" }, { type: "text", text: "done" }] },
		);
		const sink = await send(r, "go");

		expect(partsOf(lastReply(r), "reasoning")).toEqual(["whole thought"]);
		expect(partsOf(await replyFromWire(sink.chunks), "reasoning")).toEqual(["whole thought"]);
		expect(sink.reasoning).toBe("whole thought");
	});

	test("a retry in a later step keeps the earlier step's text and tool result", async () => {
		const r = rig();
		r.model.script(
			{
				kind: "reply",
				parts: [
					{ type: "text", text: "step one" },
					{ type: "tool-call", toolName: "echo", input: { message: "hi" }, toolCallId: "c1" },
				],
			},
			fail([{ type: "text", text: "BROKEN two" }]),
			say("step two"),
		);
		const sink = await send(r, "go");

		const reply = lastReply(r);
		expect(partsOf(reply, "text")).toEqual(["step one", "step two"]);
		expect(reply?.parts.some((p) => p.type === "tool-echo")).toBe(true);
		const wire = await replyFromWire(sink.chunks);
		expect(partsOf(wire, "text")).toEqual(["step one", "step two"]);
		expect(wire?.parts.some((p) => p.type === "tool-echo")).toBe(true);
		expect(sink.text).toBe("step one\n\nstep two");
	});

	test("a retry that fails before any output keeps the text the operator already saw", async () => {
		const r = rig();
		r.model.script(fail([{ type: "text", text: "only words we got" }]), fail([]));
		const sink = await send(r, "go");

		expect(sink.text).toBe("only words we got");
		expect(partsOf(await replyFromWire(sink.chunks), "text")).toEqual(["only words we got"]);
		expect(JSON.stringify(r.store.history(r.conv.id))).toContain("only words we got");
	});

	test("a second broken attempt leaves only its own text", async () => {
		const r = rig();
		r.model.script(
			fail([{ type: "text", text: "FIRST try" }]),
			fail([{ type: "text", text: "second try" }]),
			say("next"),
		);
		const sink = await send(r, "go");

		expect(sink.text).toBe("second try");
		expect(partsOf(await replyFromWire(sink.chunks), "text")).toEqual(["second try"]);
		const stored = JSON.stringify(r.store.history(r.conv.id));
		expect(stored).toContain("second try");
		expect(stored).not.toContain("FIRST try");

		await send(r, "again");
		expect(r.model.requests().at(-1)).not.toContain("FIRST try");
	});
});

type Frame = Record<string, unknown>;

const created: Frame = { type: "response.created", response: { id: "r", created_at: 1, model: "gpt-6-luna" } };
const completed: Frame = {
	type: "response.completed",
	response: { usage: { input_tokens: 5, output_tokens: 3 } },
};
const answer = (text: string, done: boolean): Frame[] => [
	created,
	{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m", phase: "final_answer" } },
	{ type: "response.output_text.delta", item_id: "m", output_index: 0, delta: text },
	...(done
		? [{ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m", phase: "final_answer" } }, completed]
		: []),
];

function codexAt(fetchImpl: () => Promise<Response>) {
	const home = useHome("goblin-codex-short-");
	const authFile = join(home, "auth.json");
	const access = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
		JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
	).toString("base64url")}.sig`;
	writeFileSync(authFile, JSON.stringify({ tokens: { access_token: access, account_id: "a" } }));
	return codexModel("gpt-6-luna", authFile, fetchImpl);
}

const eventStream = (frames: Frame[]): Response =>
	new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

function codexRig(...bodies: Frame[][]) {
	let posts = 0;
	const model = codexAt(async () => eventStream(bodies[posts++] ?? []));
	return runRig(model, () => posts);
}

function runRig(model: ReturnType<typeof codexAt>, posts: () => number) {
	const store = openStore(tmpDb("goblin-codex-short-"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	const runtime = new Runtime({
		engines: [aiSdkEngine],
		store,
		buildStep: (): TurnStep => ({
			engine: "ai-sdk",
			model,
			system: "test",
			label: "codex/gpt-6-luna",
			maxRetries: 2,
			transientRetryDelayMs: 0,
		}),
		turnJournal: openTurnJournal(store.db),
		policyOf: policyForTestTools([]),
	});
	runtime.mount({ makeTools: () => ({}) });
	const run = async () => {
		const sink = new ScreenSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "go" }]), sink);
		const done = await sink.done;
		await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		return { done, sink };
	};
	return { store, conv, run, posts };
}

describe("a codex stream that ends before the answer does", () => {
	test("is asked again, and only the whole answer stays", async () => {
		const r = codexRig(answer("half an ans", false), answer("the whole answer", true));
		const { done, sink } = await r.run();

		expect(done).toEqual({ kind: "completed" });
		expect(r.posts()).toBe(2);
		expect(sink.text).toBe("the whole answer");
		expect(partsOf(r.store.history(r.conv.id).at(-1), "text")).toEqual(["the whole answer"]);
	});

	test("twice in a row is an error, not a finished answer", async () => {
		const r = codexRig(answer("half one", false), answer("half two", false));
		const { done, sink } = await r.run();

		expect(done).toMatchObject({ kind: "error", transient: true });
		expect(sink.text).toBe("half two");
		expect(r.store.history(r.conv.id).map((m) => m.role)).toEqual(["user", "system"]);
		expect(JSON.stringify(r.store.history(r.conv.id))).toContain("half two");
	});
});

describe("a codex stream that carries a frame it cannot read", () => {
	test("says so in words, without the frame", async () => {
		const broken = () => new Response(
			[...answer("half an ans", false).map((f) => JSON.stringify(f)), '{"type":"response.output_text.delta","secretish":'].map((d) => `data: ${d}\n\n`).join(""),
			{ headers: { "content-type": "text/event-stream" } },
		);
		let posts = 0;
		const model = codexAt(async () => {
			posts++;
			return broken();
		});
		const r = runRig(model, () => posts);
		const { done } = await r.run();

		expect(done).toMatchObject({ kind: "error" });
		const said = done.kind === "error" ? done.message : "";
		expect(said).toBe("The provider sent a reply that could not be read. Send again.");
		expect(JSON.stringify(r.store.history(r.conv.id))).not.toContain("secretish");
	});
});

describe("a summary or title call whose stream ends early", () => {
	test("fails instead of keeping the half it got", async () => {
		const model = codexAt(async () => eventStream(answer("half a summ", false)));
		await expect(generateText({ model, prompt: "summarise", maxRetries: 0 })).rejects.toThrow("Premature close");
	});
});

const goesSilent = (frames: Frame[]): Response => {
	let sent = false;
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (sent) {
					await Bun.sleep(20);
					controller.error(new DOMException("The operation timed out.", "TimeoutError"));
					return;
				}
				sent = true;
				controller.enqueue(new TextEncoder().encode(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")));
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

describe("a model stream that goes silent until the request times out", () => {
	test("is asked again, like a dropped connection", async () => {
		let posts = 0;
		const model = codexAt(async () =>
			posts++ === 0 ? goesSilent(answer("half an ans", false)) : eventStream(answer("the whole answer", true)),
		);
		const r = runRig(model, () => posts);
		const { done, sink } = await r.run();

		expect(done).toEqual({ kind: "completed" });
		expect(r.posts()).toBe(2);
		expect(sink.text).toBe("the whole answer");
		expect(partsOf(r.store.history(r.conv.id).at(-1), "text")).toEqual(["the whole answer"]);
	});
});

describe("an openai-compatible stream that closes before its finish reason", () => {
	const chunk = (delta: Record<string, unknown>, finish: string | null = null): Frame => ({
		id: "c",
		created: 1,
		model: "m",
		choices: [{ index: 0, delta, finish_reason: finish }],
	});

	test("is asked again, like a dropped connection", async () => {
		useHome("goblin-compatible-short-");
		const bodies = [
			[chunk({ role: "assistant", content: "half an ans" })],
			[chunk({ role: "assistant", content: "the whole answer" }), chunk({}, "stop")],
		];
		let posts = 0;
		const provider = createOpenAICompatible({
			name: "relay",
			baseURL: "http://relay.invalid/v1",
			apiKey: "unused",
			fetch: Object.assign(async () => eventStream(bodies[posts++] ?? []), { preconnect: () => {} }),
		});
		const r = runRig(provider("m"), () => posts);
		const { done, sink } = await r.run();

		expect(done).toEqual({ kind: "completed" });
		expect(r.posts()).toBe(2);
		expect(sink.text).toBe("the whole answer");
	});
});
