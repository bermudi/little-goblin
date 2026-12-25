// Bridge unit tests: validation, toModelOutput shaping, FIFO adoption,
// and the degraded schema fallback — driven through invoke() (the same
// closures the MCP registration holds), no child CLI.

import { describe, expect, spyOn, test } from "bun:test";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { defineTool, type Tools } from "../../tool.ts";
import { callToolResult, createToolBridge, refuseToolExecutors } from "./tools.ts";
import { Database } from "bun:sqlite";
import { openSources } from "../../sources.ts";
import { fenceTools } from "../../turn/tool-fence.ts";

function tools(): Tools {
	return {
		echo: defineTool({
			description: "echo",
			input: z.object({ message: z.string(), times: z.number().optional() }),
			execute: async ({ message, times }) => `echo:${message}:${times ?? 1}`,
		}),
		ui: defineTool({
			description: "wire-schema tool",
			input: z.object({ kind: z.string(), opts: z.record(z.string(), z.unknown()).optional() }),
			jsonSchema: {
				type: "object",
				properties: {
					kind: { type: "string" },
					opts: { type: "object", additionalProperties: true },
				},
				required: ["kind"],
			},
			execute: async (input) => `ui:${input.kind}`,
		}),
		shaper: defineTool({
			description: "shapes its model output",
			input: z.object({}),
			execute: async () => ({ payload: "raw" }),
			toModelOutput: () => ({ type: "json", value: { shaped: true } }),
		}),
		loose: defineTool({
			description: "non-object schema",
			input: z.unknown(),
			jsonSchema: { type: "string" },
			execute: async (input) => `loose:${String(input)}`,
		}),
	};
}

describe("createToolBridge", () => {
	test("an action on a marked chat is refused before its executor runs", async () => {
		const db = new Database(":memory:");
		db.run(`
			CREATE TABLE conversations (
				id TEXT PRIMARY KEY,
				outside_mark_seq INTEGER,
				outside_mark_origins TEXT,
				sources_tracked INTEGER NOT NULL DEFAULT 1
			)
		`);
		db.run("CREATE TABLE events (conversation_id TEXT, seq INTEGER)");
		db.run("INSERT INTO conversations(id) VALUES ('c')");
		const sources = openSources(db);
		sources.markConversation("c", ["outside"]);
		let executed = false;
		try {
			const fenced = fenceTools({
				tools: {
					write_file: defineTool({
						description: "write",
						input: z.object({ path: z.string() }),
						execute: () => {
							executed = true;
							return { ok: true };
						},
					}),
				},
				convId: "c",
				epoch: 1,
				journal: undefined,
				checkAuthority: () => {},
				sources,
			});
			const bridge = createToolBridge({ convId: "c", tools: fenced });
			const result = await bridge.invoke("write_file", { path: "/tmp/nope" });
			expect(JSON.stringify(result.output)).toContain("needs the operator's approval");
			expect(executed).toBe(false);
		} finally {
			db.close();
		}
	});

	test("the model surface is exactly goblin's ToolSet names", () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		expect(b.toolNames()).toEqual(["echo", "ui", "shaper", "loose"]);
		expect(b.allowedTools()).toEqual(["mcp__goblin"]);
	});

	test("a tool reached only as a goblin command stays off the model surface", async () => {
		const all = tools();
		const echo = all.echo;
		if (echo === undefined || "hosted" in echo) throw new Error("echo fixture missing");
		const b = createToolBridge({ convId: "c", tools: { ...all, echo: { ...echo, declared: false } } });
		expect(b.toolNames()).toEqual(["ui", "shaper", "loose"]);
		expect((await b.invoke("echo", { message: "hi" })).error).toContain("no bridged tool named echo");
	});

	test("invoke parses zod args and returns the exact execution output", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		const r = await b.invoke("echo", { message: "hi", times: 2 });
		expect(r).toEqual({ output: "echo:hi:2", error: null });
	});

	test("invalid arguments become a loud error result, never an execution", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		const r = await b.invoke("echo", { message: 42 });
		expect(r.output).toBeNull();
		expect(r.error).toContain("invalid arguments for echo");
		expect(r.error).toContain("message");
	});

	test("jsonSchema tools parse through their derived shape", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		const r = await b.invoke("ui", { kind: "note" });
		expect(r).toEqual({ output: "ui:note", error: null });
	});

	test("toModelOutput shapes the model-facing text without touching adoption", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		const r = await b.invoke("shaper", {});
		// Adoption carries the tool's real output, not the shaped form.
		expect(r).toEqual({ output: { payload: "raw" }, error: null });
	});

	test("a non-object schema degrades to a permissive arg wrapper", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		const r = await b.invoke("loose", { args: "anything" });
		expect(r.output).toBe("loose:[object Object]");
	});

	test("parallel same-name calls adopt by their own input, not completion order", async () => {
		const gates: Array<() => void> = [];
		const gated: Tools = {
			gated: defineTool({
				description: "gated",
				input: z.object({ alpha: z.string(), beta: z.number() }),
				execute: async ({ alpha }) => {
					await new Promise<void>((resolve) => gates.push(resolve));
					return `out:${alpha}`;
				},
			}),
		};
		const b = createToolBridge({ convId: "c", tools: gated });
		// Raw key order differs from the schema's (beta before alpha).
		const p1 = b.invoke("gated", { beta: 1, alpha: "one" });
		const p2 = b.invoke("gated", { beta: 2, alpha: "two" });
		while (gates.length < 2) await new Promise((r) => setTimeout(r, 0));
		// Call 2 completes first.
		gates[1]?.();
		const r2 = await p2;
		gates[0]?.();
		const r1 = await p1;
		expect(r1).toEqual({ output: "out:one", error: null });
		expect(r2).toEqual({ output: "out:two", error: null });
		// Adopt with the stream frame's non-schema key order — only a
		// canonical match pairs each frame with its own call's output.
		expect(b.adoptResult("gated", { beta: 1, alpha: "one" })?.output).toBe("out:one");
		expect(b.adoptResult("gated", { beta: 2, alpha: "two" })?.output).toBe("out:two");
	});

	test("identical parallel inputs adopt in dispatch order", async () => {
		const gates: Array<() => void> = [];
		let seq = 0;
		const gated: Tools = {
			gated: defineTool({
				description: "gated",
				input: z.object({ tag: z.string() }),
				execute: async () => {
					const mine = ++seq;
					await new Promise<void>((resolve) => gates.push(resolve));
					return `out:${mine}`;
				},
			}),
		};
		const b = createToolBridge({ convId: "c", tools: gated });
		const p1 = b.invoke("gated", { tag: "same" });
		const p2 = b.invoke("gated", { tag: "same" });
		while (gates.length < 2) await new Promise((r) => setTimeout(r, 0));
		// Reverse completion order; dispatch order still rules adoption.
		gates[1]?.();
		await p2;
		gates[0]?.();
		await p1;
		expect(b.adoptResult("gated", { tag: "same" })?.output).toBe("out:1");
		expect(b.adoptResult("gated", { tag: "same" })?.output).toBe("out:2");
	});

	test("adoptResult prefers the exact (name, input) match, FIFO otherwise", async () => {
		const b = createToolBridge({ convId: "c", tools: tools() });
		await b.invoke("echo", { message: "first" });
		await b.invoke("echo", { message: "second" });
		const exact = b.adoptResult("echo", { message: "second" });
		expect(exact?.output).toBe("echo:second:1");
		const fifo = b.adoptResult("echo", null);
		expect(fifo?.output).toBe("echo:first:1");
		expect(b.adoptResult("echo", null)).toBeNull();
	});

	test("an execution error adopts with its error text", async () => {
		const failing: Tools = {
			failing: defineTool({
				description: "f",
				input: z.object({}),
				execute: async (): Promise<string> => {
					throw new Error("boom");
				},
			}),
		};
		const b = createToolBridge({ convId: "c", tools: failing });
		const r = await b.invoke("failing", {});
		expect(r).toEqual({ output: null, error: "boom" });
	});

	test("parallel calls each execute under the CLI tool_use id from their own _meta", async () => {
		const gates: Array<() => void> = [];
		const seen: Array<{ tag: string; executeId: string; modelOutputId: string }> = [];
		const idTools: Tools = {
			tagged: defineTool({
				description: "tagged",
				input: z.object({ tag: z.string() }),
				execute: async ({ tag }, { toolCallId }) => {
					await new Promise<void>((resolve) => gates.push(resolve));
					return { tag, executeId: toolCallId };
				},
				toModelOutput: ({ output, toolCallId }) => {
					const { tag, executeId } = output as { tag: string; executeId: string };
					seen.push({ tag, executeId, modelOutputId: toolCallId });
					return { type: "text", value: tag };
				},
			}),
		};
		const b = createToolBridge({ convId: "c", tools: idTools });
		const p1 = b.invoke("tagged", { tag: "x" }, { _meta: { "claudecode/toolUseId": "toolu_x" } });
		const p2 = b.invoke("tagged", { tag: "y" }, { _meta: { "claudecode/toolUseId": "toolu_y" } });
		while (gates.length < 2) await new Promise((r) => setTimeout(r, 0));
		gates[1]?.();
		await p2;
		gates[0]?.();
		await p1;
		expect(seen).toEqual([
			{ tag: "y", executeId: "toolu_y", modelOutputId: "toolu_y" },
			{ tag: "x", executeId: "toolu_x", modelOutputId: "toolu_x" },
		]);
	});

	test("a call with no CLI tool_use id still executes under a bridge-minted id", async () => {
		let executeId = "";
		const b = createToolBridge({
			convId: "c",
			tools: {
				plain: defineTool({
					description: "plain",
					input: z.object({}),
					execute: async (_, { toolCallId }) => {
						executeId = toolCallId;
						return "ok";
					},
				}),
			},
		});
		expect(await b.invoke("plain", {}, { _meta: { progressToken: 2 } })).toEqual({
			output: "ok",
			error: null,
		});
		expect(executeId).toMatch(/^claude-[0-9a-f]{8}-1$/);
	});

	test("unknown tools fail loud, never throw", async () => {
		const b = createToolBridge({ convId: "c", tools: {} });
		const r = await b.invoke("ghost", {});
		expect(r.error).toContain("no bridged tool named ghost");
	});
});

describe("callToolResult", () => {
	test("content outputs emit an MCP image block beside the text", () => {
		const png = new Uint8Array([137, 80, 78, 71]);
		const out = callToolResult({
			type: "content",
			value: [
				{ type: "text", text: "frame caption" },
				{ type: "image", mediaType: "image/png", data: png },
			],
		});
		expect(out.content).toHaveLength(2);
		expect(out.content[0]).toEqual({ type: "text", text: "frame caption" });
		const image = out.content[1] as { type: string; data: string; mimeType: string };
		expect(image.type).toBe("image");
		expect(image.mimeType).toBe("image/png");
		expect(Buffer.from(image.data, "base64")).toEqual(Buffer.from(png));
	});
});

function registered(surface: Tools) {
	const spy = spyOn(sdk, "tool");
	try {
		createToolBridge({ convId: "c", tools: surface });
		return new Map(
			spy.mock.calls.map(([name, , shape, handler]) => [name, { shape, handler }] as const),
		);
	} finally {
		spy.mockRestore();
	}
}

describe("what the CLI is told and handed back", () => {
	test("an optional argument stays optional in the declared tool", () => {
		const declared = registered(tools()).get("ui")?.shape;
		expect(declared).toBeDefined();
		expect(z.object(declared as z.ZodRawShape).safeParse({ kind: "k" }).success).toBe(true);
		expect(z.object(declared as z.ZodRawShape).safeParse({}).success).toBe(false);
	});

	test("structured results reach the model as JSON, not as [object Object]", async () => {
		const surface = registered({
			...tools(),
			record: defineTool({
				description: "returns a record",
				input: z.object({}),
				execute: async () => ({ id: 7 }),
			}),
		});
		const answer = async (name: string) =>
			(await surface.get(name)?.handler({}, {}))?.content;
		expect(await answer("record")).toEqual([{ type: "text", text: '{"id":7}' }]);
		expect(await answer("shaper")).toEqual([{ type: "text", text: '{"shaped":true}' }]);
	});

	test("stopping the turn reaches the running tool", async () => {
		const controller = new AbortController();
		let seen: AbortSignal | undefined;
		const b = createToolBridge({
			convId: "c",
			signal: controller.signal,
			tools: {
				wait: defineTool({
					description: "w",
					input: z.object({}),
					execute: async (_input, options) => {
						seen = options.abortSignal;
						return "ok";
					},
				}),
			},
		});
		await b.invoke("wait", {});
		expect(seen).toBe(controller.signal);
	});

	test("a failed call is matched to its result, a running one is not", async () => {
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const b = createToolBridge({
			convId: "c",
			tools: {
				slow: defineTool({
					description: "s",
					input: z.object({}),
					execute: async (): Promise<string> => {
						await gate;
						throw new Error("boom");
					},
				}),
			},
		});
		const call = b.invoke("slow", {});
		expect(b.adoptResult("slow", {})).toBeNull();
		release();
		await call;
		expect(b.adoptResult("slow", {})?.error).toBe("boom");
	});

	test("a compaction summary can see the tools but not run them", async () => {
		let ran = 0;
		const b = createToolBridge({
			convId: "c",
			tools: refuseToolExecutors({
				send: defineTool({
					description: "s",
					input: z.object({}),
					execute: async () => {
						ran += 1;
						return "sent";
					},
				}),
			}),
		});
		expect(b.toolNames()).toEqual(["send"]);
		expect((await b.invoke("send", {})).output).toContain("refused");
		expect(ran).toBe(0);
	});
});
