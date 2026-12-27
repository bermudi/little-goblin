// The bridge: goblin's fenced Tools → SDK MCP tool registrations.
//
// Execution topology: createSdkMcpServer handlers run IN THIS PROCESS —
// the child CLI only orchestrates model calls. The Goblin Tools the runtime
// hands the engine are already wrapped by Runtime.fenceTools (authority
// re-check, journal dispatch/result/error rows), so the bridge adds no
// fencing and no journaling of its own; it validates arguments with the
// tool's own schema, executes, and returns goblin-shaped results.

import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { log } from "../../log.ts";
import { stableStringify } from "../../loop-detect.ts";
import { inputJsonSchema, isDeclared, isHosted } from '../../tool.ts';
import type { Tools, ToolOutput } from '../../tool.ts';
import { rejectedCallLogError, toolLogArgument } from "../tool-policy.ts";
import { isObject } from "../../narrow.ts";

export const MCP_SERVER_NAME = "goblin";

const toolCallExtraSchema = z.object({
	_meta: z.object({ "claudecode/toolUseId": z.string().min(1) }),
});

function cliToolUseId(extra: unknown): string | null {
	const parsed = toolCallExtraSchema.safeParse(extra);
	return parsed.success ? parsed.data._meta["claudecode/toolUseId"] : null;
}

export interface BridgeResult {
	name: string;
	input: unknown;
	output: unknown;
	error: string | null;
}

// A reserved queue slot: pushed when the handler is dispatched, filled
// when it completes. Only done records are adoptable — parallel calls
// of one tool then pair by dispatch order, never completion order.
interface QueuedResult extends BridgeResult {
	done: boolean;
}

export interface BridgeInvokeResult {
	output: unknown;
	error: string | null;
}

export interface ToolBridge {
	/** The mcpServers value for the query options — one server, goblin's tools. */
	server(): unknown;
	/** The allowedTools form covering every bridged tool. */
	allowedTools(): string[];
	/** Result adoption: the best unconsumed completed result for this tool call. */
	adoptResult(name: string, input: unknown): BridgeResult | null;
	/** Every bridged tool name — the surface the model actually sees. */
	toolNames(): string[];
	/**
	 * Execute a bridged tool's handler directly — the same closure the MCP
	 * registration holds. Tests drive real executions through this without
	 * the child CLI; nothing in-process calls it in production.
	 */
	invoke(name: string, input: unknown, extra?: unknown): Promise<BridgeInvokeResult>;
}

// A JSON-Schema'd tool's object schema, decomposed property-by-property
// into zod (z.fromJSONSchema preserves each property's shape; optionality
// comes from the required list). Tools whose schema is not a plain
// object fall back to a permissive record — their model-facing schema
// degrades, never their validation (the handler still validates with the
// tool's own schema before executing).
function rawShapeFor(json: unknown): Record<string, z.ZodType> | null {
	if (!isObject(json)) return null;
	const schema = json;
	if (schema.type !== "object" || !isObject(schema.properties)) return null;
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const shape: Record<string, z.ZodType> = {};
	for (const [key, prop] of Object.entries(schema.properties)) {
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fromJSONSchema validates its argument at runtime; the catch turns bad shapes into null
			const field = z.fromJSONSchema(prop as Parameters<typeof z.fromJSONSchema>[0]);
			shape[key] = required.has(key) ? field : field.optional();
		} catch {
			return null;
		}
	}
	return shape;
}

function issueText(err: unknown): string {
	if (err instanceof z.ZodError) {
		return err.issues
			.slice(0, 5)
			.map((i) => `${i.path.join(".")}: ${i.message}`)
			.join("; ");
	}
	return err instanceof Error ? err.message : String(err);
}

// The model-facing result for goblin's toModelOutput contract: text
// rides as text; json serializes to text for the MCP response; content
// maps part-by-part — text stays text, an image becomes an MCP image
// block (base64 + mimeType) the CLI forwards as an Anthropic image
// block in the tool_result (issue #606; carriesMedia's tool-result
// gate is what lets the tool mount at all). Exported for tests.
export function callToolResult(output: ToolOutput): {
	content: Array<
		| { type: "text"; text: string }
		| { type: "image"; data: string; mimeType: string }
	>;
	isError?: boolean;
} {
	switch (output.type) {
		case "text":
			return { content: [{ type: "text", text: output.value }] };
		case "json":
			return { content: [{ type: "text", text: JSON.stringify(output.value) }] };
		case "content":
			return {
				content: output.value.map((part) =>
					part.type === "text"
						? { type: "text" as const, text: part.text }
						: {
								type: "image" as const,
								data: Buffer.from(part.data).toString("base64"),
								mimeType: part.mediaType,
							},
				),
			};
	}
}

// The default model-facing form of a goblin tool output when the tool
// declares no toModelOutput: the AI SDK stringifies non-text outputs
// onto the wire; the bridge does the same.
function resultText(output: unknown): string {
	if (typeof output === "string") return output;
	return JSON.stringify(output) ?? "undefined";
}

export interface ToolBridgeDeps {
	convId: string;
	tools: Tools;
	/** The turn's abort signal, forwarded to every tool execute. */
	signal?: AbortSignal | undefined;
	/**
	 * Runs after each call settles, before its result goes back to the
	 * CLI. The CLI cannot send its next model request until it has the
	 * result, so a steer pushed here always joins that request — the
	 * engine's steer fold rides this.
	 */
	afterCall?: (() => Promise<void>) | undefined;
}

export function refuseToolExecutors(tools: Tools): Tools {
	const refused: Tools = {};
	for (const [name, definition] of Object.entries(tools)) {
		refused[name] =
			"hosted" in definition
				? definition
				// oxlint-disable-next-line typescript/unbound-method -- destructured only to drop toModelOutput; the binding is never called
				: (({ toModelOutput: _dropped, ...rest }) => ({
						...rest,
						execute: async () => "refused: tools do not execute during a compaction summary",
					}))(definition);
	}
	return refused;
}

export function createToolBridge(deps: ToolBridgeDeps): ToolBridge {
	const { convId, tools, signal, afterCall } = deps;
	const results: QueuedResult[] = [];
	type McpResponse = {
		content: Array<
			| { type: "text"; text: string }
			| { type: "image"; data: string; mimeType: string }
		>;
		isError?: boolean;
	};
	type Handler = (
		input: unknown,
		extra: unknown,
	) => Promise<{ response: McpResponse; record: QueuedResult }>;
	const handlers = new Map<string, Handler>();
	const names: string[] = [];
	const bridgeId = randomUUID().slice(0, 8);
	let callSeq = 0;

	for (const [name, t] of Object.entries(tools)) {
		if (isHosted(t) || !isDeclared(t)) continue;
		const schema = t.input;
		names.push(name);
		const settle: Handler = async (input, extra) => {
			const toolUseId = cliToolUseId(extra);
			if (toolUseId === null) {
				log.warn("claude bridge: tool call carried no CLI tool_use id", {
					conversation: convId,
					tool: name,
				});
			}
			const callId = toolUseId ?? `claude-${bridgeId}-${++callSeq}`;
			// Reserve this call's queue slot before the first await so
			// array order is dispatch order, not completion order.
			const record: QueuedResult = { name, input, output: null, error: null, done: false };
			results.push(record);
			// Parsed input or a loud tool error — the model sees the
			// issues and can re-ask, like the API lane's tool errors.
			// Validate against the Goblin Zod input schema.
			let args: unknown;
			const parsed = schema.safeParse(input);
			if (!parsed.success) {
				const errorText = `invalid arguments for ${name}: ${issueText(parsed.error)}`;
				log.warn("tool call rejected", {
					conversation: convId,
					tool: name,
					arg: toolLogArgument(name, input),
					error: rejectedCallLogError(name, input, errorText),
				});
				record.error = errorText;
				record.done = true;
				return {
					response: { content: [{ type: "text", text: errorText }], isError: true },
					record,
				};
			}
			args = parsed.data;
			try {
				const output = await t.execute(args, {
					toolCallId: callId,
					...(signal !== undefined ? { abortSignal: signal } : {}),
				});
				record.output = output;
				record.done = true;
				if (t.toModelOutput === undefined) {
					return { response: { content: [{ type: "text", text: resultText(output) }] }, record };
				}
				const shaped = await t.toModelOutput({
					output,
					toolCallId: callId,
					input: args,
				});
				return { response: callToolResult(shaped), record };
			} catch (err) {
				const errorText = err instanceof Error ? err.message : String(err);
				record.error = errorText;
				record.done = true;
				return {
					response: { content: [{ type: "text", text: errorText }], isError: true },
					record,
				};
			}
		};
		handlers.set(name, async (input, extra) => {
			const settled = await settle(input, extra);
			await afterCall?.();
			return settled;
		});
	}
	const definitions: Array<ReturnType<typeof sdkTool>> = [];
	for (const [name, t] of Object.entries(tools)) {
		if (isHosted(t)) continue;
		const handler = handlers.get(name);
		if (handler === undefined) continue;
		const description = t.description;
		const shape = rawShapeFor(inputJsonSchema(t));
		definitions.push(
			sdkTool(name, description, shape ?? { args: z.unknown().optional() }, async (input, extra) => {
				const { response } = await handler(input, extra);
				return response;
			}),
		);
	}

	const server = createSdkMcpServer({
		name: MCP_SERVER_NAME,
		version: "1",
		tools: definitions,
	});

	return {
		server: () => server,
		allowedTools: () => [`mcp__${MCP_SERVER_NAME}`],
		toolNames: () => names,
		invoke: async (name, input, extra) => {
			const handler = handlers.get(name);
			if (handler === undefined) {
				return { output: null, error: `no bridged tool named ${name}` };
			}
			const { response, record } = await handler(input, extra);
			if (response.isError === true) {
				const firstText = response.content.find((c) => c.type === "text");
				return {
					output: null,
					error: record.error ?? (firstText !== undefined ? firstText.text : "tool failed"),
				};
			}
			return { output: record.output, error: null };
		},
		adoptResult: (name, input) => {
			// Only completed records are adoptable (the CLI reports a tool
			// result only after the handler returned). Prefer an exact
			// (name, input) match — canonicalized, since the stream frame's
			// raw input and the record's may differ in key order; identical
			// parallel calls fall through to the earliest-dispatched record.
			const inputJson = stableStringify(input ?? null);
			const exact = results.findIndex(
				(r) => r.done && r.name === name && stableStringify(r.input ?? null) === inputJson,
			);
			const idx =
				exact >= 0 ? exact : results.findIndex((r) => r.done && r.name === name);
			if (idx < 0) return null;
			return results.splice(idx, 1)[0] ?? null;
		},
	};
}
