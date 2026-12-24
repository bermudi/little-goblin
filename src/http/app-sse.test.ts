import { describe, expect, jest, test } from "bun:test";
import { appConversationSink, appSseWriter, eventStream } from "./app-sse.ts";

describe("app SSE writer", () => {
	test("writes a heartbeat while the stream is idle", async () => {
		jest.useFakeTimers();
		try {
			const writer = appSseWriter("app/heartbeat", 1);
			const reader = writer.body.getReader();
			jest.advanceTimersByTime(200);
			expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ping\n\n");
			writer.dispose();
		} finally {
			jest.useRealTimers();
		}
	});

	test("writes chunks and finishes a live response", async () => {
		const writer = appSseWriter("app/live", 0);
		const reader = writer.body.getReader();
		writer.write({ type: "start", messageId: "a1" });
		writer.finish({ kind: "completed" });
		const chunks: string[] = [];
		while (true) {
			const result = await reader.read();
			if (result.done) break;
			chunks.push(new TextDecoder().decode(result.value));
		}
		expect(chunks.join("")).toContain('"messageId":"a1"');
		expect(chunks.join("")).toContain("data: [DONE]");
		expect(writer.wireDied()).toBe(false);
	});

	test("leaves provider metadata out of the stream", async () => {
		const writer = appSseWriter("app/thin", 0);
		const reader = writer.body.getReader();
		const chunk = { type: "reasoning-end", id: "r1", providerMetadata: { openai: { sealed: "private-blob" } } } as const;
		writer.write(chunk);
		const sent = new TextDecoder().decode((await reader.read()).value);
		expect(sent).toBe('data: {"type":"reasoning-end","id":"r1"}\n\n');
		expect(chunk.providerMetadata.openai.sealed).toBe("private-blob");
		writer.dispose();
	});

	test("leaves provider metadata out of a streamed citation", async () => {
		const writer = appSseWriter("app/thin", 0);
		const reader = writer.body.getReader();
		const source = { type: "source", sourceType: "url", id: "s1", url: "https://example.test" } as const;
		writer.write({ type: "text-end", id: "t1", citations: [{ source: { ...source, providerMetadata: { openai: { sealed: "private-blob" } } } }] });
		const sent = new TextDecoder().decode((await reader.read()).value);
		expect(JSON.parse(sent.slice("data: ".length))).toEqual({ type: "text-end", id: "t1", citations: [{ source }] });
		writer.dispose();
	});

	test("does not duplicate an error chunk and closes a failed turn with an error finish", async () => {
		const writer = appSseWriter("app/failed", 0);
		const reader = writer.body.getReader();
		writer.write({ type: "start", messageId: "a1" });
		writer.write({ type: "error", errorText: "invalid request shape" });
		writer.finish({ kind: "error", message: "invalid request shape" });
		const body: string[] = [];
		while (true) {
			const result = await reader.read();
			if (result.done) break;
			body.push(new TextDecoder().decode(result.value));
		}
		const records = body
			.join("")
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => line.slice("data: ".length));
		expect(records.map((record) => record === "[DONE]" ? record : JSON.parse(record))).toEqual([
			{ type: "start", messageId: "a1" },
			{ type: "error", errorText: "invalid request shape" },
			{ type: "finish", finishReason: "error" },
			"[DONE]",
		]);
	});

	test("a cancelled response records the wire as dead", async () => {
		const writer = appSseWriter("app/closed", 0);
		const reader = writer.body.getReader();
		await reader.cancel();
		reader.releaseLock();
		expect(writer.wireDied()).toBe(true);
		writer.finish({ kind: "completed" });
	});
});

describe("app event stream", () => {
	const open = (req: Request) => {
		const seen = { unsubscribed: 0, closed: 0 };
		let push: (event: string) => void = () => {};
		const res = eventStream<string>(req, {
			keepaliveMs: 1_000,
			label: "test",
			open(p) {
				push = p;
				return () => {
					seen.unsubscribed++;
				};
			},
			onClose() {
				seen.closed++;
			},
		});
		return { res, seen, push: (event: string) => push(event) };
	};

	test("a client that goes away is unsubscribed once and nothing more is sent", async () => {
		const abort = new AbortController();
		const { res, seen, push } = open(new Request("http://x/", { signal: abort.signal }));
		abort.abort();
		push("late");
		expect(seen).toEqual({ unsubscribed: 1, closed: 1 });
		expect(await res.text()).toBe("");
	});

	test("a reader that cancels is unsubscribed, and a later abort does nothing", async () => {
		const abort = new AbortController();
		const { res, seen } = open(new Request("http://x/", { signal: abort.signal }));
		await res.body!.cancel();
		abort.abort();
		expect(seen).toEqual({ unsubscribed: 1, closed: 1 });
	});

	test("a request that was already gone leaves no subscriber behind", () => {
		const abort = new AbortController();
		abort.abort();
		const { seen } = open(new Request("http://x/", { signal: abort.signal }));
		expect(seen).toEqual({ unsubscribed: 1, closed: 1 });
	});

	test("the keepalive stops when the stream closes", () => {
		jest.useFakeTimers();
		try {
			const abort = new AbortController();
			open(new Request("http://x/", { signal: abort.signal }));
			expect(jest.getTimerCount()).toBe(1);
			abort.abort();
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("app turn stream endings", () => {
	test("a failed turn that already sent its finish gets no second one", async () => {
		const writer = appSseWriter("app/finished", 0);
		const text = new Response(writer.body).text();
		writer.write({ type: "finish", finishReason: "stop" });
		writer.finish({ kind: "error", message: "late failure" });
		expect((await text).match(/"type":"finish"/g)).toHaveLength(1);
	});

	test("a client that leaves tells the caller once, so it can detach", async () => {
		let detached = 0;
		const writer = appSseWriter("app/detach", 0, () => {
			detached++;
		});
		await writer.body.cancel();
		expect(detached).toBe(1);
	});

	test("the turn is not done until what follows it is done", async () => {
		const order: string[] = [];
		const release = Promise.withResolvers<void>();
		const sink = appConversationSink("app/after", undefined, async () => {
			await release.promise;
			order.push("follow-up");
		});
		const done = Promise.resolve(sink.onDone({ kind: "completed" })).then(() => order.push("done"));
		release.resolve();
		await done;
		expect(order).toEqual(["follow-up", "done"]);
	});
});

describe("what a tool result may carry to the app", () => {
	test("the provider's private data on a tool result is left out", async () => {
		const writer = appSseWriter("app/result-meta", 0);
		const text = new Response(writer.body).text();
		writer.write({
			type: "tool-output-available",
			toolCallId: "c1",
			output: "ok",
			resultProviderMetadata: { openai: { itemId: "private-item" } },
		} as never);
		writer.finish({ kind: "completed" });
		const sent = await text;
		expect(sent).toContain('"output":"ok"');
		expect(sent).not.toContain("private-item");
	});
});
