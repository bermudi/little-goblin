import { afterEach, expect, test } from "bun:test";
import { openCacheObservation } from "../cache-observation.ts";
import type { Config } from "../config-schema.ts";
import { openStore } from "../conversation.ts";
import { openNotes } from "../notes.ts";
import { openSources } from "../sources.ts";
import { tmpDb, useHome } from "../testkit.ts";
import { noteTool } from "./tools/note.ts";
import { makeStepBuilder } from "./step.ts";
import { resolveModel } from "./providers.ts";
import { toToolSet } from "../turn/ai-sdk-tools.ts";

const previousFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = previousFetch;
});

test.each([
	{ mode: "prefix", marked: true, expected: false },
	{ mode: "text", marked: true, expected: false },
	{ mode: "prefix", marked: false, expected: true },
	{ mode: "text", marked: false, expected: true },
] as const)("compaction $mode flush respects note action authority (marked=$marked)", async ({
	mode,
	marked,
	expected,
}) => {
	const home = useHome("goblin-compaction-flush-");
	const store = openStore(tmpDb("goblin-compaction-flush-"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, home);
	const notes = openNotes(store);
	const sources = openSources(store.db);
	if (marked) sources.markConversation(conv.id, ["tool:fetch"]);
	const requestBodies: Record<string, unknown>[] = [];
	let requestCount = 0;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (!String(input).startsWith("https://flush.test/v1/chat/completions")) {
			throw new Error(`unexpected fetch: ${String(input)}`);
		}
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		requestBodies.push(body);
		requestCount++;
		if (requestCount === 1) {
			return Response.json({
				id: "flush-test",
				object: "chat.completion",
				created: 1,
				model: "flush-model",
				choices: [{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: null,
						tool_calls: [{
							id: "note-create",
							type: "function",
							function: {
								name: "note",
								arguments: JSON.stringify({
									action: "create",
									title: "flush fact",
									body: "durable detail",
									what: "saved a durable fact",
									reason: "compaction flush",
								}),
							},
						}],
					},
				}],
				usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
			});
		}
		return Response.json({
			id: "flush-test",
			object: "chat.completion",
			created: 1,
			model: "flush-model",
			choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		});
	}) as typeof fetch;
	const cfg = {
		providers: {
			flush: {
				kind: "openai-compatible",
				baseUrl: "https://flush.test/v1",
				auth: "test",
			},
		},
		model: "flush/model",
		tts: false,
		favorites: [],
		modelFallbacks: [],
		thinking: "medium",
		operators: [1],
		allowedUsers: [1],
		telegram: { enabled: false, dmGapMinutes: 45, richReplies: false, showReasoning: false },
		http: { port: 8787 },
		logLevel: "info",
	} as Config;
	const auth = { resolve: async () => "test-key", has: () => true, names: () => ["test"] };
	const builder = makeStepBuilder({
		configRef: { current: cfg, ttsDown: false },
		auth,
		store,
		notes,
		sources,
		observation: openCacheObservation(store.db),
	});
	try {
		let noteCalls: number;
		if (mode === "text") {
			const flush = builder.compaction!.flush!(conv, "flush/model", () => {});
			if (flush === null) throw new Error("text flush was not built");
			noteCalls = (await flush("remember the durable detail", new AbortController().signal))
				.noteCalls;
		} else {
			noteCalls = await (async () => {
						const model = await resolveModel(cfg, auth, "flush/model", {
							conversationId: conv.id,
						});
						const flush = builder.compaction!.prefixFlush!({
							conv,
							modelRef: "flush/model",
							step: {
								modelRef: "flush/model",
								model,
								system: "test prompt",
								inputModalities: undefined,
								carries: () => true,
								keepProviderExecuted: false,
							},
							tools: toToolSet({
								note: noteTool({ notes, conversation: conv.id, sources }),
							}),
							sources,
							foldCeiling: () => null,
							assertAuthority: () => {},
						});
						if (flush == null) throw new Error("prefix flush was not built");
						return flush(null, false, new AbortController().signal);
					})();
		}
		expect(noteCalls).toBe(1);
		const created = notes.list().filter((note) => note.title === "flush fact");
		expect(created.length > 0).toBe(expected);
		if (expected) {
			expect(sources.lookupKey("note", created[0]!.id).trust).toBe("trusted");
		}
		expect(requestBodies.length).toBeGreaterThan(0);
	} finally {
		store.close();
	}
});
