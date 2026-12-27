// These fixtures pin AI SDK v4 tool-input and finish/error stream-part framing.
import { describe, expect, test } from "bun:test";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { filterErrorStream, streamSurfaceErrors } from "./filter-stream.ts";
import { ProviderContentFilterError, ProviderError } from "./provider-errors.ts";

const toolParts: LanguageModelV4StreamPart[] = [
	{ type: "tool-input-start", id: "call", toolName: "probe" },
	{ type: "tool-input-delta", id: "call", delta: "{" },
	{ type: "tool-input-delta", id: "call", delta: "}" },
	{ type: "tool-input-end", id: "call" },
	{ type: "tool-call", toolCallId: "call", toolName: "probe", input: "{}" },
];

function finish(reason: "tool-calls" | "content-filter"): LanguageModelV4StreamPart {
	return {
		type: "finish",
		finishReason: { unified: reason, raw: undefined },
		usage: {
			inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
			outputTokens: { total: 1, text: undefined, reasoning: undefined },
		},
	};
}

interface StreamSource {
	start(controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>): void;
	pull?(controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>): void;
	cancel?(): void;
}

async function wrappedStream(source: StreamSource, refusal?: Error) {
	const model: LanguageModelV4 = {
		specificationVersion: "v4",
		provider: "test",
		modelId: "tool-stream",
		supportedUrls: {},
		doGenerate() {
			throw new Error("unused");
		},
		async doStream() {
			if (refusal !== undefined) throw refusal;
			return { stream: new ReadableStream<LanguageModelV4StreamPart>(source) };
		},
	};
	const wrapped = filterErrorStream(model, "test");
	if (typeof wrapped === "string" || wrapped.specificationVersion !== "v4") {
		throw new Error("expected wrapped v4 model");
	}
	return (await wrapped.doStream({ prompt: [] })).stream;
}

async function drain(stream: ReadableStream<LanguageModelV4StreamPart>): Promise<LanguageModelV4StreamPart[]> {
	const output: LanguageModelV4StreamPart[] = [];
	for await (const part of stream) output.push(part);
	return output;
}

function dropping(before: LanguageModelV4StreamPart[], failure: unknown): StreamSource {
	const queue = [...before];
	return {
		start() {},
		pull(controller) {
			const next = queue.shift();
			if (next === undefined) controller.error(failure);
			else controller.enqueue(next);
		},
	};
}

async function collect(parts: LanguageModelV4StreamPart[]): Promise<LanguageModelV4StreamPart[]> {
	const stream = await wrappedStream({
		start(controller) {
			controller.enqueue({ type: "stream-start", warnings: [] });
			for (const part of parts) controller.enqueue(part);
			controller.close();
		},
	});
	const reader = stream.getReader();
	const output: LanguageModelV4StreamPart[] = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return output;
			output.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}

describe("provider filter stream", () => {
	test("a complete chunked tool call drains instead of deadlocking on buffered parts", async () => {
		const end = finish("tool-calls");
		const output = await collect([...toolParts, end]);
		expect(output).toEqual([{ type: "stream-start", warnings: [] }, ...toolParts, end]);
	}, 1_000);

	test("each buffered call is sent whole, in the order the calls started", async () => {
		const start = (id: string): LanguageModelV4StreamPart => ({ type: "tool-input-start", id, toolName: "probe" });
		const end = (id: string): LanguageModelV4StreamPart => ({ type: "tool-input-end", id });
		const call = (id: string): LanguageModelV4StreamPart => ({
			type: "tool-call",
			toolCallId: id,
			toolName: "probe",
			input: "{}",
		});
		const text: LanguageModelV4StreamPart = { type: "text-start", id: "t" };
		const done = finish("tool-calls");
		const output = await collect([start("a"), start("b"), end("b"), call("b"), text, end("a"), call("a"), call("c"), done]);
		expect(output.slice(1)).toEqual([
			start("a"), end("a"), call("a"), start("b"), end("b"), call("b"), text, call("c"), done,
		]);
	});

	for (const [name, failure] of [
		["error chunk", { type: "error", error: new ProviderContentFilterError() }],
		["filter finish", finish("content-filter")],
	] satisfies [string, LanguageModelV4StreamPart][]) {
		test(`${name} after chunked tool input discards the entire buffered call`, async () => {
			const output = await collect([...toolParts, failure]);
			expect(output.map((part) => part.type)).toEqual(["stream-start", "error"]);
		}, 1_000);
	}

	test("cancelling while a buffered tool waits for its finish cancels the provider", async () => {
		let cancelled = false;
		const stream = await wrappedStream({
			start(controller) {
				controller.enqueue({ type: "stream-start", warnings: [] });
				for (const part of toolParts) controller.enqueue(part);
				// Intentionally remain open: cancellation must settle the pending read.
			},
			cancel() {
				cancelled = true;
			},
		});
		const reader = stream.getReader();
		expect((await reader.read()).value?.type).toBe("stream-start");
		const pending = reader.read();
		await reader.cancel();
		expect(await pending).toEqual({ done: true, value: undefined });
		expect(cancelled).toBe(true);
		reader.releaseLock();
	}, 1_000);

	const loneParts: LanguageModelV4StreamPart[] = [
		...toolParts,
		{ type: "tool-result", toolCallId: "call", toolName: "probe", result: "done" },
		{ type: "tool-approval-request", approvalId: "a", toolCallId: "call" },
	];
	for (const part of loneParts) {
		test(`a ${part.type} part is held back until the reply finishes cleanly`, async () => {
			expect((await collect([part, finish("content-filter")])).map((p) => p.type)).toEqual(["stream-start", "error"]);
		}, 1_000);
	}

	test("text after a held tool call keeps its place, and a stream that just ends loses nothing", async () => {
		const parts: LanguageModelV4StreamPart[] = [toolParts[4]!, { type: "text-delta", id: "t", delta: "after" }];
		expect(await collect(parts)).toEqual([{ type: "stream-start", warnings: [] }, ...parts]);
	}, 1_000);

	test("a filtered reply stops the provider", async () => {
		let cancelled = false;
		const stream = await wrappedStream({
			start(controller) { controller.enqueue(finish("content-filter")); },
			cancel() { cancelled = true; },
		});
		await drain(stream);
		expect(cancelled).toBe(true);
	}, 1_000);

	test("a refusal before the stream opens arrives as a stream error, any other failure is thrown", async () => {
		const filtered = new ProviderContentFilterError();
		const parts = await drain(await wrappedStream({ start() {} }, filtered));
		expect(parts).toEqual([{ type: "error", error: filtered }]);
		const broken = new APICallError({ message: "bad key", url: "https://x.test", requestBodyValues: {}, statusCode: 401 });
		await expect(wrappedStream({ start() {} }, broken)).rejects.toBe(broken);
	}, 1_000);

	test("a dropped connection mid-reply becomes a retryable stream error", async () => {
		const drop = new ProviderError("upstream overloaded", { status: 503 });
		const parts = await drain(await wrappedStream(dropping([toolParts[4]!], drop)));
		expect(parts).toEqual([{ type: "error", error: drop }]);
		expect(streamSurfaceErrors.has(drop)).toBe(true);
	}, 1_000);

	test("a failure that a retry cannot fix fails the stream", async () => {
		const fatal = new ProviderError("invalid api key", { status: 401 });
		await expect(drain(await wrappedStream(dropping([], fatal)))).rejects.toBe(fatal);
		expect(streamSurfaceErrors.has(fatal)).toBe(false);
	}, 1_000);

	test("an error the provider sends inside the stream may be retried", async () => {
		const failure = { message: "overloaded" };
		await collect([{ type: "error", error: failure }]);
		expect(streamSurfaceErrors.has(failure)).toBe(true);
	}, 1_000);
});
