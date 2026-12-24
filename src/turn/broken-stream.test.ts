import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ConversationStore, openStore } from "../conversation.ts";
import type { Message } from "../message.ts";
import { Runtime, userMessage, type TurnStep } from "../runtime.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "../testkit/turn-script.ts";
import { policyForTestTools, RecordingSink, tmpDb, useHome, waitUntil } from "../testkit.ts";
import { defineTool, type Tools } from "../tool.ts";
import { openTurnJournal } from "../turn-journal.ts";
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

	test("the retry of a filtered answer replaces the filtered text", async () => {
		const r = rig();
		r.model.script(
			{ kind: "reply", parts: [{ type: "text", text: "FILTERED half" }], finish: "content-filter" },
			say("whole answer"),
		);
		const sink = await send(r, "go");

		expect(partsOf(lastReply(r), "text")).toEqual(["whole answer"]);
		expect(partsOf(await replyFromWire(sink.chunks), "text")).toEqual(["whole answer"]);
		expect(sink.text).toBe("whole answer");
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
