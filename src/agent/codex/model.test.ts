// The codex edge around the stock Responses model: request headers and
// body are the backend's contract, the `codex` namespace + replayScope
// is goblin's stored replay contract, and tool results must carry
// images (#731). Faked only at the fetch edge.
//
// Every SSE body below is a hand-built FIXTURE in the Responses event
// shape the stock model parses — not a recorded backend response.

import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { generateText, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { log } from "../../log.ts";
import { defineTool } from "../../tool.ts";
import { isTransientTurnFailure, quotaExhausted } from "../provider-errors.ts";
import { fromSdkError } from "../sdk-errors.ts";
import type { FetchLike } from "./auth.ts";
import { codexModel, RESPONSES_URL, rewriteAdditionalToolsRequestBody } from "./model.ts";
import { quotaFromMetadata } from "./receipts.ts";
import { codexSessionId } from "./session.ts";
import { declarationsOf } from "../tool-declarations.ts";
import { ADDITIONAL_TOOLS_PREFIX } from "../tool-declarations.ts";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (exp: number) => `${b64({ alg: "none" })}.${b64({ exp })}.sig`;
const FUTURE = Math.floor(Date.now() / 1000) + 3600;
const ACCESS = jwt(FUTURE);

function authFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "goblin-codex-"));
	const path = join(dir, "auth.json");
	writeFileSync(path, JSON.stringify({ tokens: { access_token: ACCESS, account_id: "acct-1" } }));
	return path;
}

// ---------- fixtures ----------

type Frame = Record<string, unknown>;

const created: Frame = {
	type: "response.created",
	response: { id: "resp_1", created_at: 1, model: "gpt-6-luna" },
};

function completed(): Frame {
	return {
		type: "response.completed",
		response: {
			usage: {
				input_tokens: 5,
				input_tokens_details: { cached_tokens: 2 },
				output_tokens: 3,
				output_tokens_details: { reasoning_tokens: 1 },
			},
		},
	};
}

function reasoningItem(id: string, summary: string, cipher: string, index = 0): Frame[] {
	return [
		{ type: "response.output_item.added", output_index: index, item: { type: "reasoning", id, encrypted_content: null } },
		{ type: "response.reasoning_summary_part.added", item_id: id, output_index: index, summary_index: 0 },
		{ type: "response.reasoning_summary_text.delta", item_id: id, output_index: index, summary_index: 0, delta: summary },
		{ type: "response.reasoning_summary_part.done", item_id: id, output_index: index, summary_index: 0 },
		{ type: "response.output_item.done", output_index: index, item: { type: "reasoning", id, encrypted_content: cipher } },
	];
}

function textItem(id: string, text: string, index = 0): Frame[] {
	return [
		{ type: "response.output_item.added", output_index: index, item: { type: "message", id, phase: "final_answer" } },
		{ type: "response.output_text.delta", item_id: id, output_index: index, delta: text },
		{ type: "response.output_item.done", output_index: index, item: { type: "message", id, phase: "final_answer" } },
	];
}

function callItem(id: string, callId: string, name: string, args: string, index = 0): Frame[] {
	const item = { type: "function_call", id, call_id: callId, name, arguments: args };
	return [
		{ type: "response.output_item.added", output_index: index, item },
		{ type: "response.output_item.done", output_index: index, item: { ...item, status: "completed" } },
	];
}

const QUOTA_HEADERS = {
	"x-codex-primary-used-percent": "12.5",
	"x-codex-primary-window-minutes": "300",
	"x-codex-primary-reset-at": "1763600000",
	"x-codex-secondary-used-percent": "40",
	"x-codex-limit-name": "codex",
};

function sse(frames: Frame[], headers: Record<string, string> = {}): Response {
	const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
	return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

interface Sent {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

// Serves the queued responses in order; a non-streaming request gets
// the backend's observed 400 instead.
function fakeBackend(queue: Array<() => Response>): { fetch: FetchLike; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetchImpl: FetchLike = async (url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		sent.push({ url: String(url), headers: new Headers(init?.headers), body });
		if (body.stream !== true) {
			return new Response(JSON.stringify({ detail: "Stream must be set to true" }), { status: 400 });
		}
		const next = queue.shift();
		if (next === undefined) throw new Error("fake backend: no response queued");
		return next();
	};
	return { fetch: fetchImpl, sent };
}

async function drain(stream: ReadableStream<LanguageModelV4StreamPart>): Promise<LanguageModelV4StreamPart[]> {
	const parts: LanguageModelV4StreamPart[] = [];
	for await (const p of stream) parts.push(p);
	return parts;
}

const userPrompt = (text: string): LanguageModelV4Prompt => [
	{ role: "user", content: [{ type: "text", text }] },
];

const inputOf = (s: Sent) => s.body.input as Array<Record<string, unknown>>;

// ---------- T1 headers ----------

describe("codexModel — request headers", () => {
	test("auth, account, beta, originator, session, subagent; turn-state echoes within an instance only", async () => {
		const path = authFile();
		const backend = fakeBackend([
			() => sse([created, ...callItem("fc_1", "call_1", "echo", '{"v":"a"}'), completed()], { "x-codex-turn-state": "ts-1" }),
			() => sse([created, ...textItem("msg_1", "done"), completed()], { "x-codex-turn-state": "ts-2" }),
			() => sse([created, ...textItem("msg_2", "fresh"), completed()]),
		]);
		const model = codexModel("gpt-6-luna", path, backend.fetch, { sessionId: "sess-1", subagent: "compact" });
		await generateText({
			model,
			prompt: "hi",
			tools: { echo: tool({ inputSchema: z.object({ v: z.string() }), execute: async ({ v }) => v }) },
			stopWhen: stepCountIs(2),
			maxRetries: 0,
		});
		expect(backend.sent.length).toBe(2);
		const [first, second] = backend.sent;
		expect(first!.url).toBe(RESPONSES_URL);
		expect(first!.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
		expect(first!.headers.get("chatgpt-account-id")).toBe("acct-1");
		expect(first!.headers.get("openai-beta")).toBe("responses=experimental");
		expect(first!.headers.get("originator")).toBe("codex_cli_rs");
		expect(first!.headers.get("accept")).toBe("text/event-stream");
		expect(first!.headers.get("session-id")).toBe("sess-1");
		expect(first!.headers.get("thread-id")).toBe("sess-1");
		expect(first!.headers.get("x-openai-subagent")).toBe("compact");
		expect(first!.headers.get("x-codex-turn-state")).toBeNull();
		// First non-empty value wins for the instance's life.
		expect(second!.headers.get("x-codex-turn-state")).toBe("ts-1");

		const fresh = codexModel("gpt-6-luna", path, backend.fetch, {});
		await generateText({ model: fresh, prompt: "again", maxRetries: 0 });
		const third = backend.sent[2]!;
		expect(third.headers.get("x-codex-turn-state")).toBeNull();
		expect(third.headers.get("session-id")).toBeNull();
		expect(third.headers.get("x-openai-subagent")).toBeNull();
	});
});

// ---------- T2 body ----------

describe("codexModel — request body", () => {
	test("request bodies without a tool marker pass through as the same string", () => {
		const body = `{"input":[{"type":"input_image","image_url":"data:image/png;base64,${"a".repeat(1_000_000)}"}]}`;
		expect(rewriteAdditionalToolsRequestBody(body)).toBe(body);
	});

	test("in-input markers stay ordered; ordinary system content remains instructions", async () => {
		const declaration = {
			type: "function",
			name: "echo",
			description: "Echo a value",
			parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
			strict: false,
		};
		const backend = fakeBackend([() => sse([created, ...textItem("msg_1", "ok"), completed()])]);
		await generateText({
			model: codexModel("gpt-6-luna", authFile(), backend.fetch, {}),
			system: "stable system",
			messages: [
				{
					role: "system",
					content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([declaration])}`,
					providerOptions: { codex: { inInput: true } },
				},
				{
					role: "system",
					content: "The following tools are no longer available. Do not call them:\n- old_tool",
					providerOptions: { codex: { inInput: true } },
				},
				{ role: "user", content: "hi" },
			],
			tools: {
				echo: tool({
					description: "Echo a value",
					inputSchema: z.object({ value: z.string() }),
					providerOptions: { openai: { omitFromRequestTools: true } },
					execute: async ({ value }) => value,
				}),
			},
			allowSystemInMessages: true,
			maxRetries: 0,
		});
		const body = backend.sent[0]!.body;
		expect(body.tools).toEqual([]);
		expect(body.instructions).toBe("stable system");
		const input = inputOf(backend.sent[0]!);
		expect(input[0]).toEqual({
			type: "additional_tools",
			role: "developer",
			tools: [declaration],
		});
		expect(input[1]).toMatchObject({
			role: "developer",
			content: "The following tools are no longer available. Do not call them:\n- old_tool",
		});
		expect(input[2]).toMatchObject({ role: "user" });
	});

	test("turn two keeps the prior Codex input and appends a tool update", async () => {
		const initial = {
			type: "function",
			name: "old_probe",
			description: "old",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			strict: false,
		};
		const changed = { ...initial, description: "updated" };
		const added = { ...initial, name: "new_probe", description: "new" };
		const backend = fakeBackend([
			() => sse([created, ...textItem("msg_1", "first reply"), completed()]),
			() => sse([created, ...textItem("msg_2", "second reply"), completed()]),
		]);
		const model = codexModel("gpt-6-luna", authFile(), backend.fetch, {});
		const first = await generateText({
			model,
			messages: [
				{
					role: "system",
					content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([initial])}`,
					providerOptions: { codex: { inInput: true } },
				},
				{ role: "user", content: "first question" },
			],
			allowSystemInMessages: true,
			maxRetries: 0,
		});
		const firstInput = inputOf(backend.sent[0]!);
		const firstReply = first.response.messages;
		await generateText({
			model,
			messages: [
				{
					role: "system",
					content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([initial])}`,
					providerOptions: { codex: { inInput: true } },
				},
				{ role: "user", content: "first question" },
				...firstReply,
				{ role: "user", content: "second question" },
				{
					role: "system",
					content:
						"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.",
					providerOptions: { codex: { inInput: true } },
				},
				{
					role: "system",
					content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([changed, added])}`,
					providerOptions: { codex: { inInput: true } },
				},
			],
			allowSystemInMessages: true,
			maxRetries: 0,
		});
		const secondBody = backend.sent[1]!.body;
		const secondInput = inputOf(backend.sent[1]!);
		expect(JSON.stringify(secondInput.slice(0, firstInput.length))).toBe(JSON.stringify(firstInput));
		const tail = secondInput.slice(firstInput.length);
		expect(tail.at(-1)).toEqual({ type: "additional_tools", role: "developer", tools: [changed, added] });
		expect(tail.some((item) => item.role === "developer" && JSON.stringify(item).includes("incremental tools update"))).toBe(true);
		expect(Array.isArray(secondBody.tools) ? secondBody.tools : []).toEqual([]);
	});

	test("declarationsOf matches the exact top-level function tool body", async () => {
		const goblinTool = defineTool({
			description: "Echo a value",
			input: z.object({ value: z.string() }),
			execute: ({ value }) => value,
		});
		const backend = fakeBackend([() => sse([created, ...textItem("msg_1", "ok"), completed()])]);
		await generateText({
			model: codexModel("gpt-6-luna", authFile(), backend.fetch, {}),
			prompt: "hi",
			tools: {
				echo: tool({
					description: goblinTool.description,
					inputSchema: goblinTool.input,
					execute: async ({ value }) => value,
				}),
			},
			maxRetries: 0,
		});
		const sent = backend.sent[0]!.body.tools as Array<Record<string, unknown>>;
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(declarationsOf({ echo: goblinTool }))).toBe(JSON.stringify(sent));
	});

	test("system → instructions; store false; cipher include; cache key; effort from the codex namespace; stream", async () => {
		const backend = fakeBackend([() => sse([created, ...textItem("msg_1", "ok"), completed()])]);
		const model = codexModel("gpt-6-luna", authFile(), backend.fetch, { sessionId: "sess-9" });
		await generateText({
			model,
			system: "be terse",
			prompt: "hi",
			providerOptions: { codex: { reasoningEffort: "high" } },
			maxRetries: 0,
		});
		const body = backend.sent[0]!.body;
		expect(body.model).toBe("gpt-6-luna");
		expect(body.instructions).toBe("be terse");
		expect(JSON.stringify(body.input)).not.toContain("be terse");
		expect(body.store).toBe(false);
		expect(body.include).toContain("reasoning.encrypted_content");
		expect(body.prompt_cache_key).toBe("sess-9");
		expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(body.stream).toBe(true);
	});
});

// ---------- T3 / T4 replay ----------

describe("codexModel — reasoning replay", () => {
	test("in-scope reasoning replays its item id and cipher — in the tool loop and on the next turn", async () => {
		const path = authFile();
		const backend = fakeBackend([
			() =>
				sse([
					created,
					...reasoningItem("rs_1", "thinking", "CIPHER-1", 0),
					...callItem("fc_1", "call_1", "echo", '{"v":"a"}', 1),
					completed(),
				]),
			() => sse([created, ...textItem("msg_1", "a", 0), completed()]),
			() => sse([created, ...textItem("msg_2", "b", 0), completed()]),
		]);
		const turn1 = await generateText({
			model: codexModel("gpt-6-luna", path, backend.fetch, {}),
			prompt: "go",
			tools: { echo: tool({ inputSchema: z.object({ v: z.string() }), execute: async ({ v }) => v }) },
			stopWhen: stepCountIs(2),
			maxRetries: 0,
		});
		const step2 = inputOf(backend.sent[1]!);
		const reasoning = step2.find((i) => i.type === "reasoning");
		expect(reasoning).toMatchObject({ id: "rs_1", encrypted_content: "CIPHER-1" });
		expect(step2.indexOf(reasoning!)).toBeLessThan(step2.findIndex((i) => i.type === "function_call"));

		// Next turn, fresh instance, same model+account: stored parts replay.
		await generateText({
			model: codexModel("gpt-6-luna", path, backend.fetch, {}),
			messages: [{ role: "user", content: "go" }, ...turn1.steps.flatMap((s) => s.response.messages), { role: "user", content: "more" }],
			maxRetries: 0,
		});
		const next = inputOf(backend.sent[2]!);
		expect(next.find((i) => i.type === "reasoning")).toMatchObject({ id: "rs_1", encrypted_content: "CIPHER-1" });
	});

	test("foreign-scope or scopeless state never replays — visible content stays, a warn names the drop", async () => {
		const warn = spyOn(log, "warn");
		try {
			const backend = fakeBackend([() => sse([created, ...textItem("msg_9", "ok"), completed()])]);
			const model = codexModel("gpt-6-luna", authFile(), backend.fetch, {});
			const foreign = { codex: { itemId: "rs_x", replayScope: "someone-else", reasoningEncryptedContent: "FOREIGN" } };
			const prompt: LanguageModelV4Prompt = [
				{ role: "user", content: [{ type: "text", text: "q" }] },
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "foreign thought", providerOptions: foreign },
						{ type: "reasoning", text: "legacy thought", providerOptions: { codex: { itemId: "rs_y", reasoningEncryptedContent: "NOSCOPE" } } },
						{ type: "reasoning", text: "bare thought" },
						{ type: "text", text: "visible", providerOptions: { codex: { itemId: "msg_x", replayScope: "someone-else" } } },
						{
							type: "tool-call",
							toolCallId: "call_x",
							toolName: "echo",
							input: { v: "a" },
							providerOptions: { codex: { itemId: "fc_x", replayScope: "someone-else" } },
						},
					],
				},
				{
					role: "tool",
					content: [{ type: "tool-result", toolCallId: "call_x", toolName: "echo", output: { type: "text", value: "a" } }],
				},
			];
			const { stream } = await model.doStream({ prompt });
			await drain(stream);
			const input = inputOf(backend.sent[0]!);
			const wire = JSON.stringify(input);
			expect(input.some((i) => i.type === "reasoning")).toBe(false);
			for (const leaked of ["FOREIGN", "NOSCOPE", "rs_x", "rs_y", "msg_x", "fc_x"]) {
				expect(wire).not.toContain(leaked);
			}
			expect(wire).toContain("visible");
			expect(input.some((i) => i.type === "function_call" && i.call_id === "call_x")).toBe(true);
			const drop = warn.mock.calls.find((c) => c[0] === "codex replay state dropped");
			expect(drop).toBeDefined();
			expect(String((drop![1] as { reason: string }).reason)).toContain("out of scope");
		} finally {
			warn.mockRestore();
		}
	});
});

// ---------- T5 stream output ----------

describe("codexModel — stream output", () => {
	test("parts carry codex itemId + replayScope, never `openai`; finish carries the header quota", async () => {
		const backend = fakeBackend([
			() =>
				sse(
					[
						created,
						...reasoningItem("rs_1", "hmm", "CIPHER", 0),
						...textItem("msg_1", "hello", 1),
						...callItem("fc_1", "call_1", "echo", "{}", 2),
						completed(),
					],
					QUOTA_HEADERS,
				),
		]);
		const model = codexModel("gpt-6-luna", authFile(), backend.fetch, {});
		const { stream } = await model.doStream({ prompt: userPrompt("hi") });
		const parts = await drain(stream);
		const withMeta = parts.filter(
			(p): p is Extract<LanguageModelV4StreamPart, { providerMetadata?: unknown }> =>
				"providerMetadata" in p && p.providerMetadata !== undefined,
		);
		for (const p of withMeta) expect(p.providerMetadata).not.toHaveProperty("openai");
		const metaOf = (type: string) =>
			withMeta.find((p) => p.type === type)?.providerMetadata?.codex as Record<string, unknown> | undefined;
		const scope = metaOf("reasoning-start")?.replayScope;
		expect(typeof scope).toBe("string");
		expect(metaOf("reasoning-end")).toEqual({ itemId: "rs_1", replayScope: scope, reasoningEncryptedContent: "CIPHER" });
		expect(metaOf("text-start")).toMatchObject({ itemId: "msg_1", replayScope: scope, phase: "final_answer" });
		expect(metaOf("tool-call")).toMatchObject({ itemId: "fc_1", replayScope: scope });
		const finish = parts.find((p) => p.type === "finish");
		expect(quotaFromMetadata(finish?.type === "finish" ? finish.providerMetadata : undefined)).toEqual({
			limitName: "codex",
			primary: { usedPercent: 12.5, windowMinutes: 300, resetsAt: 1763600000 },
			secondary: { usedPercent: 40, windowMinutes: null, resetsAt: null },
		});
	});
});

// ---------- T6 generate ----------

describe("codexModel — generate", () => {
	test("generateText runs over the stream (the backend 400s non-streaming) and returns text, reasoning, usage", async () => {
		const backend = fakeBackend([
			() => sse([created, ...reasoningItem("rs_1", "pondering", "C", 0), ...textItem("msg_1", "answer", 1), completed()]),
		]);
		const result = await generateText({
			model: codexModel("gpt-6-luna", authFile(), backend.fetch, {}),
			prompt: "q",
			maxRetries: 0,
		});
		expect(backend.sent[0]!.body.stream).toBe(true);
		expect(result.text).toBe("answer");
		expect(result.reasoningText).toBe("pondering");
		expect(result.usage.inputTokens).toBe(5);
		expect(result.usage.outputTokens).toBe(3);
		expect(result.usage.inputTokenDetails.cacheReadTokens).toBe(2);
		const reasoning = result.content.find((c) => c.type === "reasoning");
		expect(reasoning?.providerMetadata?.codex).toMatchObject({ itemId: "rs_1", reasoningEncryptedContent: "C" });
	});
});

// ---------- T7 tool-result image (#731) ----------

describe("codexModel — tool-result media", () => {
	test("an image in a tool result rides function_call_output as input_image", async () => {
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const backend = fakeBackend([
			() => sse([created, ...callItem("fc_1", "call_1", "screenshot", "{}"), completed()]),
			() => sse([created, ...textItem("msg_1", "seen"), completed()]),
		]);
		await generateText({
			model: codexModel("gpt-6-luna", authFile(), backend.fetch, {}),
			prompt: "look",
			tools: {
				screenshot: tool({
					inputSchema: z.object({}),
					execute: async () => "shot",
					toModelOutput: () => ({
						type: "content",
						value: [
							{ type: "text", text: "the screen" },
							{ type: "file", mediaType: "image/png", data: { type: "data", data: png } },
						],
					}),
				}),
			},
			stopWhen: stepCountIs(2),
			maxRetries: 0,
		});
		const out = inputOf(backend.sent[1]!).find((i) => i.type === "function_call_output");
		const items = out?.output as Array<Record<string, unknown>>;
		expect(Array.isArray(items)).toBe(true);
		expect(items.some((i) => i.type === "input_text")).toBe(true);
		expect(items.some((i) => i.type === "input_image" && String(i.image_url).startsWith("data:image/png;base64,"))).toBe(true);
	});
});

// ---------- provider-error classification through the stock model ----------

describe("codexModel — failures classify as before", () => {
	test("a 429 quota body surfaces as quotaExhausted", async () => {
		// OpenAI's documented insufficient_quota envelope — the one quota
		// body provider-errors.ts names for the codex door; not observed.
		const fetchImpl: FetchLike = async () =>
			new Response(
				JSON.stringify({
					error: {
						message: "You exceeded your current quota, please check your plan and billing details.",
						type: "insufficient_quota",
						code: "insufficient_quota",
					},
				}),
				{ status: 429, headers: { "content-type": "application/json", ...QUOTA_HEADERS } },
			);
		const err = await generateText({
			model: codexModel("gpt-6-luna", authFile(), fetchImpl, {}),
			prompt: "q",
			maxRetries: 0,
		}).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).not.toBeNull();
		expect(quotaExhausted(fromSdkError(err))).not.toBeNull();
		expect(isTransientTurnFailure(fromSdkError(err))).toBe(false);
	});

	test("an in-stream response.failed overload is transient", async () => {
		const backend = fakeBackend([
			() =>
				sse([
					created,
					{
						type: "response.failed",
						sequence_number: 2,
						response: {
							error: {
								code: "server_is_overloaded",
								message: "Our servers are currently overloaded. Please try again later.",
							},
						},
					},
				]),
		]);
		const err = await generateText({
			model: codexModel("gpt-6-luna", authFile(), backend.fetch, {}),
			prompt: "q",
			maxRetries: 0,
		}).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).not.toBeNull();
		expect(isTransientTurnFailure(fromSdkError(err))).toBe(true);
		expect(quotaExhausted(fromSdkError(err))).toBeNull();
	});
});

describe("codexSessionId", () => {
	test("deterministic, UUID-shaped, conversation-scoped, never the raw id", () => {
		const a = codexSessionId("dm:1");
		expect(a).toBe(codexSessionId("dm:1"));
		expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(a).not.toBe(codexSessionId("dm:2"));
		expect(a).not.toContain("dm:1");
		expect(createHash("sha256").update("goblin-codex-session:dm:1").digest("hex")).toContain(
			a.replaceAll("-", "").slice(0, 20),
		);
	});
});

describe("codexModel — replay state belongs to one model and one account", () => {
	const answered = (path: string, modelId: string) => {
		const backend = fakeBackend([
			() => sse([created, ...reasoningItem("rs_1", "thinking", "CIPHER-OWNED", 0), ...textItem("msg_1", "a", 1), completed()]),
			() => sse([created, ...textItem("msg_2", "b"), completed()]),
		]);
		return { backend, model: codexModel(modelId, path, backend.fetch, {}) };
	};
	test("neither another account nor another model is sent the cipher", async () => {
		const path = authFile();
		const first = answered(path, "gpt-6-luna");
		const turn = await generateText({ model: first.model, prompt: "go", maxRetries: 0 });
		for (const [account, modelId] of [["acct-2", "gpt-6-luna"], ["acct-1", "gpt-6.1-terra"]] as const) {
			writeFileSync(path, JSON.stringify({ tokens: { access_token: ACCESS, account_id: account } }));
			const backend = fakeBackend([() => sse([created, ...textItem("msg_3", "c"), completed()])]);
			await generateText({
				model: codexModel(modelId, path, backend.fetch, {}),
				messages: [{ role: "user", content: "go" }, ...turn.response.messages, { role: "user", content: "more" }],
				maxRetries: 0,
			});
			expect(JSON.stringify(backend.sent[0]!.body), modelId).not.toContain("CIPHER-OWNED");
		}
	});

	test("a reply that was only unusable reasoning leaves no empty assistant item", async () => {
		const backend = fakeBackend([() => sse([created, ...textItem("msg_1", "ok"), completed()])]);
		const { stream } = await codexModel("gpt-6-luna", authFile(), backend.fetch, {}).doStream({
			prompt: [
				{ role: "user", content: [{ type: "text", text: "q" }] },
				{ role: "assistant", content: [{ type: "reasoning", text: "old thought" }] },
				{ role: "user", content: [{ type: "text", text: "again" }] },
			],
		});
		await drain(stream);
		expect(inputOf(backend.sent[0]!).map((item) => item.role)).toEqual(["user", "user"]);
	});

	test("a summary part without its own cipher replays with its sibling", async () => {
		const backend = fakeBackend([
			() => sse([created, ...reasoningItem("rs_1", "x", "C", 0), completed()]),
			() => sse([created, ...textItem("msg_2", "ok"), completed()]),
		]);
		const path = authFile();
		const first = await codexModel("gpt-6-luna", path, backend.fetch, {}).doStream({ prompt: userPrompt("hi") });
		const meta = (await drain(first.stream)).find((part) => part.type === "reasoning-end")?.providerMetadata?.codex;
		const replayScope = (meta as { replayScope: string }).replayScope;
		const second = await codexModel("gpt-6-luna", path, backend.fetch, {}).doStream({
			prompt: [
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "first summary", providerOptions: { codex: { itemId: "rs_1", replayScope } } },
						{ type: "reasoning", text: "second summary", providerOptions: { codex: { itemId: "rs_1", replayScope, reasoningEncryptedContent: "C" } } },
					],
				},
				{ role: "user", content: [{ type: "text", text: "more" }] },
			],
		});
		await drain(second.stream);
		const wire = JSON.stringify(backend.sent[1]!.body);
		expect(wire).toContain("first summary");
		expect(wire).toContain("second summary");
	});

	test("an unfinished reasoning item is stored without a null cipher", async () => {
		const backend = fakeBackend([() => sse([created, ...reasoningItem("rs_1", "hmm", "C", 0), completed()])]);
		const { stream } = await codexModel("gpt-6-luna", authFile(), backend.fetch, {}).doStream({ prompt: userPrompt("hi") });
		const start = (await drain(stream)).find((part) => part.type === "reasoning-start");
		expect(start?.providerMetadata?.codex).not.toHaveProperty("reasoningEncryptedContent");
	});
});

describe("codexModel — edges of one request", () => {
	test("the first non-empty turn state is the one echoed for the whole turn", async () => {
		const backend = fakeBackend([
			() => sse([created, ...textItem("m1", "a"), completed()], { "x-codex-turn-state": "" }),
			() => sse([created, ...textItem("m2", "b"), completed()], { "x-codex-turn-state": "ts-second" }),
			() => sse([created, ...textItem("m3", "c"), completed()], { "x-codex-turn-state": "ts-third" }),
			() => sse([created, ...textItem("m4", "d"), completed()]),
		]);
		const model = codexModel("gpt-6-luna", authFile(), backend.fetch, {});
		for (const prompt of ["1", "2", "3", "4"]) await generateText({ model, prompt, maxRetries: 0 });
		expect(backend.sent.map((s) => s.headers.get("x-codex-turn-state"))).toEqual([null, null, "ts-second", "ts-second"]);
	});

	test("several system blocks stay separated in the instructions", async () => {
		const backend = fakeBackend([() => sse([created, ...textItem("m1", "a"), completed()])]);
		const { stream } = await codexModel("gpt-6-luna", authFile(), backend.fetch, {}).doStream({
			prompt: [{ role: "system", content: "one" }, { role: "system", content: "two" }, ...userPrompt("q")],
		});
		await drain(stream);
		expect(backend.sent[0]!.body.instructions).toBe("one\n\ntwo");
	});

	test("the tools marker is only honoured in system items, and a broken one fails loud", () => {
		const user = JSON.stringify({ input: [{ role: "user", content: `${ADDITIONAL_TOOLS_PREFIX}[]` }] });
		expect(rewriteAdditionalToolsRequestBody(user)).toBe(user);
		const broken = JSON.stringify({ input: [{ role: "system", content: `${ADDITIONAL_TOOLS_PREFIX}not json` }] });
		expect(() => rewriteAdditionalToolsRequestBody(broken)).toThrow("invalid additional-tools marker");
	});

	test("generate fails on an error event and keeps cipher-only reasoning", async () => {
		const failing = fakeBackend([
			() => sse([created, ...textItem("msg_0", "half"), { type: "error", sequence_number: 9, code: "server_error", message: "backend fell over" }]),
		]);
		await expect(
			generateText({ model: codexModel("gpt-6-luna", authFile(), failing.fetch, {}), prompt: "q", maxRetries: 0 }),
		).rejects.toThrow();
		const silent = fakeBackend([
			() =>
				sse([
					created,
					{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_9", encrypted_content: null } },
					{ type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_9", encrypted_content: "ONLY-CIPHER" } },
					...textItem("msg_1", "answer", 1),
					completed(),
				]),
		]);
		const result = await generateText({ model: codexModel("gpt-6-luna", authFile(), silent.fetch, {}), prompt: "q", maxRetries: 0 });
		expect(result.content.find((c) => c.type === "reasoning")?.providerMetadata?.codex).toMatchObject({
			reasoningEncryptedContent: "ONLY-CIPHER",
		});
	});
});
