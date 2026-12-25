// pinEvent tests: the vendor-adapter projection from SDKMessage to the
// pinned ClaudeEvent union — consumed frames pass through with their
// semantics intact, subagent sidechains and chatter frames drop.

import { describe, expect, spyOn, test } from "bun:test";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { foldedUuids, liveQuery, pinEvent } from "./mod.ts";
import { steerChannel } from "./steers.ts";
import type { ClaudeQueryCall } from "./translate.ts";

describe("pinEvent", () => {
	test("an init system frame projects its identity fields", () => {
		const msg = {
			type: "system",
			subtype: "init",
			session_id: "s-1",
			model: "claude-sonnet-4-5",
			claude_code_version: "2.1.311",
			tools: ["bash"],
			mcp_servers: [{ name: "goblin", status: "connected" }],
		} as unknown as SDKMessage;
		expect(pinEvent(msg)).toMatchObject({
			type: "init",
			sessionId: "s-1",
			model: "claude-sonnet-4-5",
			cliVersion: "2.1.311",
		});
	});

	test("non-init system frames drop", () => {
		const msg = { type: "system", subtype: "status", session_id: "s" } as unknown as SDKMessage;
		expect(pinEvent(msg)).toBeNull();
	});

	test("the stop of a stream the CLI gave up on is marked", () => {
		const frame = {
			type: "stream_event",
			event: { type: "message_stop" },
			parent_tool_use_id: null,
			session_id: "s",
			uuid: "u",
		};
		expect(pinEvent(frame as unknown as SDKMessage)).toEqual({ type: "stream", event: { type: "message_stop" } });
		expect(
			pinEvent({
				...frame,
				abandoned_blocks: { api_message_id: "m", from_block_index: 0 },
			} as unknown as SDKMessage),
		).toEqual({ type: "stream", event: { type: "message_stop" }, abandoned: true });
	});

	test("frames with parent_tool_use_id are subagent sidechains and drop", () => {
		const base = { session_id: "s", uuid: "u" };
		expect(
			pinEvent({
				...base,
				type: "assistant",
				parent_tool_use_id: "p",
				message: {},
			} as unknown as SDKMessage),
		).toBeNull();
		expect(
			pinEvent({
				...base,
				type: "user",
				parent_tool_use_id: "p",
				message: { role: "user", content: "x" },
			} as unknown as SDKMessage),
		).toBeNull();
		expect(
			pinEvent({
				...base,
				type: "stream_event",
				parent_tool_use_id: "p",
				event: { type: "message_stop" },
			} as unknown as SDKMessage),
		).toBeNull();
	});

	test("a stream frame passes its event through", () => {
		const msg = {
			type: "stream_event",
			parent_tool_use_id: null,
			event: { type: "message_stop" },
		} as unknown as SDKMessage;
		expect(pinEvent(msg)).toEqual({ type: "stream", event: { type: "message_stop" } });
	});

	test("an assistant frame keeps its message and typed error", () => {
		const message = {
			id: "msg_1",
			model: "claude-sonnet-4-5",
			role: "assistant" as const,
			content: [{ type: "text", text: "hi" }],
			stop_reason: "end_turn",
			usage: {
				input_tokens: 1,
				output_tokens: 2,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			},
		};
		const ok = pinEvent({
			type: "assistant",
			parent_tool_use_id: null,
			message,
			session_id: "s",
			uuid: "u",
		} as unknown as SDKMessage);
		expect(ok).toEqual({ type: "assistant", message, uuid: "u" });
		const errored = pinEvent({
			type: "assistant",
			parent_tool_use_id: null,
			message,
			error: "rate_limit",
			session_id: "s",
			uuid: "u",
		} as unknown as SDKMessage);
		expect(errored).toMatchObject({ type: "assistant", error: "rate_limit" });
	});

	test("a user frame projects string content and tool_result blocks only", () => {
		const stringContent = pinEvent({
			type: "user",
			parent_tool_use_id: null,
			message: { role: "user", content: "plain" },
			session_id: "s",
			uuid: "u",
		} as unknown as SDKMessage);
		expect(stringContent).toMatchObject({ type: "user", content: "plain" });
		const mixed = pinEvent({
			type: "user",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [
					{ type: "text", text: "noise" },
					{ type: "tool_result", tool_use_id: "t1", content: "out", is_error: false },
					{ type: "image", source: { type: "base64" } },
				],
			},
			tool_use_result: { shaped: true },
			session_id: "s",
			uuid: "u",
		} as unknown as SDKMessage);
		expect(mixed).toEqual({
			type: "user",
			content: [{ type: "tool_result", tool_use_id: "t1", content: "out", is_error: false }],
			toolUseResult: { shaped: true },
			uuid: "u",
		});
	});

	test("a compact_boundary system frame keeps trigger, tokens and chain uuid (#418)", () => {
		const pinned = pinEvent({
			type: "system",
			subtype: "compact_boundary",
			session_id: "s",
			uuid: "boundary-uuid",
			compact_metadata: {
				trigger: "auto",
				pre_tokens: 180_000,
				post_tokens: 12_000,
			},
		} as unknown as SDKMessage);
		expect(pinned).toEqual({
			type: "compact_boundary",
			trigger: "auto",
			preTokens: 180_000,
			postTokens: 12_000,
			uuid: "boundary-uuid",
		});
	});

	test("a success result maps snake_case to the pinned camelCase", () => {
		const msg = {
			type: "result",
			subtype: "success",
			duration_ms: 1200,
			duration_api_ms: 900,
			is_error: false,
			num_turns: 3,
			result: "done",
			total_cost_usd: 0.42,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			},
			modelUsage: {},
			permission_denials: [],
			session_id: "s",
		} as unknown as SDKMessage;
		expect(pinEvent(msg)).toEqual({
			type: "result",
			subtype: "success",
			isError: false,
			result: "done",
			numTurns: 3,
			durationMs: 1200,
			totalCostUsd: 0.42,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_read_input_tokens: null,
				cache_creation_input_tokens: null,
			},
			modelUsage: {},
		});
	});

	test("an error result without a result field renders subtype+errors", () => {
		const msg = {
			type: "result",
			subtype: "error_max_turns",
			duration_ms: 1,
			duration_api_ms: 1,
			is_error: true,
			num_turns: 50,
			total_cost_usd: 0,
			usage: { input_tokens: 0, output_tokens: 0 },
			modelUsage: {},
			errors: ["reached max turns"],
			session_id: "s",
		} as unknown as SDKMessage;
		const pinned = pinEvent(msg);
		expect(pinned).toMatchObject({
			type: "result",
			isError: true,
			result: "error_max_turns: reached max turns",
		});
	});

	test("a success-subtype result preserves the API status for provider sorting", () => {
		const msg = {
			type: "result",
			subtype: "success",
			duration_ms: 1,
			duration_api_ms: 1,
			is_error: true,
			num_turns: 1,
			total_cost_usd: 0,
			usage: { input_tokens: 0, output_tokens: 0 },
			modelUsage: {},
			result: "upstream said no",
			api_error_status: 503,
		} as unknown as SDKMessage;
		expect(pinEvent(msg)).toMatchObject({ type: "result", apiErrorStatus: 503 });
	});

	test("an api_retry system frame preserves its HTTP status", () => {
		const msg = {
			type: "system",
			subtype: "api_retry",
			error_status: 503,
			attempt: 1,
			max_retries: 3,
			retry_delay_ms: 100,
			error: "server_error",
			uuid: "retry-1",
		} as unknown as SDKMessage;
		expect(pinEvent(msg)).toEqual({ type: "api_retry", status: 503 });
	});

	test("a rate limit frame carries the reset time only while requests are refused", () => {
		const frame = (status: string) =>
			({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1_800_000_000 } }) as unknown as SDKMessage;
		expect(pinEvent(frame("rejected"))).toEqual({ type: "rate_limit", resetsAt: 1_800_000_000_000 });
		expect(pinEvent(frame("allowed_warning"))).toEqual({ type: "rate_limit", resetsAt: null });
	});

	test("unconsumed frame types drop to null", () => {
		for (const msg of [
			{ type: "task_notification" },
			{ type: "hook_progress" },
			{ type: "rate_limit_event" },
		]) {
			expect(pinEvent(msg as unknown as SDKMessage)).toBeNull();
		}
	});
});

describe("foldedUuids", () => {
	test("reads the CLI's ack list off any frame", () => {
		const msg = { type: "result", user_message_uuids: ["a", "b"] } as unknown as SDKMessage;
		expect(foldedUuids(msg)).toEqual(["a", "b"]);
	});
	test("a frame without acks is null", () => {
		expect(foldedUuids({ type: "result" } as unknown as SDKMessage)).toBeNull();
		expect(foldedUuids({ type: "result", user_message_uuids: [] } as unknown as SDKMessage)).toBeNull();
	});
});

function launched(call: ClaudeQueryCall, frames: unknown[] = []) {
	const spy = spyOn(sdk, "query").mockImplementation(() => {
		const stream = (async function* () {
			yield* frames;
		})();
		return stream as unknown as ReturnType<typeof sdk.query>;
	});
	try {
		const events = liveQuery(call);
		const params = spy.mock.calls[0]?.[0];
		if (params === undefined) throw new Error("the CLI was never started");
		return {
			events,
			options: params.options,
			input: params.prompt as AsyncIterable<SDKUserMessage>,
		};
	} finally {
		spy.mockRestore();
	}
}

const queryCall = (extra: Partial<ClaudeQueryCall> = {}): ClaudeQueryCall => ({
	prompt: { blocks: [{ kind: "text", text: "hi" }] },
	options: {
		model: "claude-sonnet-4-5",
		systemPrompt: "s",
		thinking: { type: "disabled" },
		mcpServers: {},
		allowedTools: [],
		cwd: "/tmp",
		env: {},
		abortController: new AbortController(),
	},
	...extra,
});

describe("liveQuery", () => {
	test("the CLI starts with none of its own tools, settings or session files", () => {
		const { options } = launched(queryCall());
		expect(options).toMatchObject({
			tools: [],
			settingSources: [],
			persistSession: false,
			verbatimPrompts: true,
		});
	});

	test("an attachment keeps its file name and a steer joins the next model call", async () => {
		const steers = steerChannel();
		const { input } = launched(
			queryCall({
				prompt: {
					blocks: [
						{ kind: "document", mediaType: "application/pdf", data: "cGRm", filename: "tax.pdf" },
					],
				},
				steers,
			}),
		);
		const uuid = "3f8b7c1e-0000-4000-8000-000000000001";
		steers.push({ uuid, prompt: { blocks: [{ kind: "text", text: "also this" }] } });
		steers.close();
		const sent = await Array.fromAsync(input);
		expect(sent[0]?.message.content).toMatchObject([{ type: "document", filename: "tax.pdf" }]);
		expect(sent[1]).toMatchObject({
			priority: "next",
			uuid,
			message: { content: [{ type: "text", text: "also this" }] },
		});
		expect(sent).toHaveLength(2);
	});

	test("the CLI's steer receipt is passed on ahead of its frame", async () => {
		const { events } = launched(queryCall(), [
			{ type: "system", subtype: "api_retry", error_status: 529, user_message_uuids: ["u1"] },
		]);
		expect(await Array.fromAsync(events)).toEqual([
			{ type: "folded", uuids: ["u1"] },
			{ type: "api_retry", status: 529 },
		]);
	});
});
