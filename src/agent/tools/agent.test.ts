// The agent tool's model-facing surface: input validation, the child
// tool-exclusion policy, spawn paths (queued note, foreground wait,
// abort), and withAgent's mount. The engine itself is exercised in
// agent-children.test.ts against a real Runtime — here it is stubbed
// at its own boundary.

import { z } from "zod";
import { describe, expect, test } from "bun:test";
import type { AgentChild, AgentChildren, SpawnInput, Settlement } from "../../agent-children.ts";
import { GENERAL_AGENT_TYPE } from "../../agent-types.ts";
import type { Conversation } from "../../conversation-read.ts";
import { agentInputSchema, agentTool, childToolAllowlist, withAgent } from "./agent.ts";
import { isHosted } from "../../tool.ts";
import { openStore } from "../../conversation.ts";
import { openSources } from "../../sources.ts";
import { fenceTools } from "../../turn/tool-fence.ts";
import { defineTool } from "../../tool.ts";
import { tmpDb } from "../../testkit.ts";

// A child-shaped engine stub: the one method under test behaves, the
// rest throw if the tool reaches for them unexpectedly.
function stubEngine(over: Partial<AgentChildren> = {}): AgentChildren {
	const notExpected = (name: string) => () => {
		throw new Error(`unexpected engine call: ${name}`);
	};
	return {
		spawn: over.spawn ?? notExpected("spawn"),
		spawnPublic: over.spawnPublic ?? notExpected("spawnPublic"),
		list: over.list ?? notExpected("list"),
		get: over.get ?? notExpected("get"),
		read: over.read ?? notExpected("read"),
		send: over.send ?? notExpected("send"),
		stop: over.stop ?? notExpected("stop"),
		awaitSettlement: over.awaitSettlement ?? notExpected("awaitSettlement"),
		allowlistFor: over.allowlistFor ?? notExpected("allowlistFor"),
		askOperator: over.askOperator ?? notExpected("askOperator"),
		desktopFor: over.desktopFor ?? (() => null),
		pump: over.pump ?? notExpected("pump"),
		recoverAtBoot: over.recoverAtBoot ?? notExpected("recoverAtBoot"),
	};
}

const parent = {
	id: "dm:1",
	model: "a/b",
	thinking: null,
	agentType: null,
} as unknown as Conversation;

const child = (status: AgentChild["status"], over: Partial<AgentChild> = {}): AgentChild => ({
	conversationId: "app/agent-x",
	parentConversationId: "dm:1",
	type: "general",
	status,
	task: "the task",
	tools: ["read_file"],
	settlements: 0,
	createdAt: new Date().toISOString(),
	startedAt: null,
	settledAt: null,
	desktop: null,
	...over,
});

const executeUnknown = (tool: ReturnType<typeof agentTool>, input: unknown) =>
	(tool as unknown as {
		execute: (raw: unknown, options: { toolCallId: string }) => Promise<unknown>;
	}).execute(input, { toolCallId: "test" });

// A stand-in tool for the mount test's base set.
const stubBaseTool = {
	description: "stub",
	input: agentInputSchema,
	execute: async () => ({}),
} as const;

describe("child tool allowlist", () => {
	test("exclusions go, the type allowlist intersects", () => {
		const parentTools = [
			"read_file",
			"bash",
			"speak",
			"send_file",
			"ui",
			"ask",
			"mail",
			"artifact",
			"memory_search",
			"memory_reflect",
			"note",
			"program",
			"desktop",
			"delegate",
		];
		expect(childToolAllowlist(parentTools)).toEqual(["read_file", "bash"]);
		expect(childToolAllowlist(parentTools, ["bash"])).toEqual(["bash"]);
	});

	test("public_lookup is never inherited or type-admitted", () => {
		const parentTools = ["read_file", "public_lookup", "fetch", "search"];
		expect(childToolAllowlist(parentTools)).toEqual(["read_file", "fetch", "search"]);
		expect(childToolAllowlist(parentTools, ["public_lookup", "fetch"])).toEqual(["fetch"]);
	});

	test("intrinsic tools admit only the names the type lists", () => {
		// A parent turn never mounts the computer tools — the type's
		// allowlist names them and intrinsicTools is what admits them.
		const parentTools = ["read_file", "bash"];
		const typeTools = ["inspect", "act", "launch", "ask_operator"];
		expect(childToolAllowlist(parentTools, typeTools, typeTools)).toEqual(typeTools);
		// A name the child mount does not provide stays out.
		expect(childToolAllowlist(parentTools, typeTools, ["inspect"])).toEqual(["inspect"]);
		// Without intrinsicTools the same type allowlist loses them all.
		expect(childToolAllowlist(parentTools, typeTools)).toEqual([]);
	});
});

describe("agent tool", () => {
	const types = new Map([[GENERAL_AGENT_TYPE.name, GENERAL_AGENT_TYPE]]);
	const deps = (
		engine: AgentChildren,
		parentTools = ["read_file", "bash", "speak"],
	) => ({
		engine,
		types,
		conversation: parent,
		parentTools,
		intrinsicTools: [] as string[],
	});

	test("spawn defaults to general, captures the filtered tools, and notes the queue", async () => {
		const captured: SpawnInput[] = [];
		const engine = stubEngine({
			spawn: async (input) => {
				captured.push(input);
				return { child: child("queued"), queued: true };
			},
		});
		const result = await agentTool(deps(engine)).execute(
			{ action: "spawn", task: "read the logs" },
			{ toolCallId: "t1" },
		);
		expect(captured[0]?.type.name).toBe("general");
		expect(captured[0]?.task).toBe("read the logs");
		expect(captured[0]?.tools).toEqual(["read_file", "bash"]);
		expect(result).toMatchObject({ id: "app/agent-x", status: "queued", queued: true });
	});

	test("listing agent task text marks the chat before a later action", async () => {
		const store = openStore(tmpDb("goblin-agent-list-"));
		try {
			const conversation = store.resolve({ kind: "dm", chatId: 81 }, "/w");
			const sources = openSources(store.db);
			const listed = child("done", { task: "unknown child-authored instructions" });
			const engine = stubEngine({ list: () => [listed] });
			let writes = 0;
			const tools = fenceTools({
				tools: {
					agent: agentTool({ ...deps(engine), conversation }),
					write_file: defineTool({
						description: "write",
						input: z.object({}),
						execute: () => {
							writes++;
							return { ok: true };
						},
					}),
				},
				convId: conversation.id,
				epoch: conversation.epoch,
				journal: undefined,
				checkAuthority: () => {},
				sources,
			});
			const call = (name: string, input: unknown) => {
				const tool = tools[name];
				if (tool === undefined || !("execute" in tool)) throw new Error(`${name} is not executable`);
				return tool.execute(input, { toolCallId: name } as never);
			};
			expect(await call("agent", { action: "list" })).toMatchObject({
				children: [{ task: "unknown child-authored instructions" }],
			});
			expect(sources.isMarked(conversation.id)).toBe(true);
			expect(await call("write_file", {})).toMatchObject({
				error: expect.stringContaining("needs the operator's approval"),
			});
			expect(writes).toBe(0);
		} finally {
			store.close();
		}
	});

	test("a long task is not cut through an emoji in the child list", async () => {
		const engine = stubEngine({ list: () => [child("done", { task: `${"x".repeat(199)}🎉 and the rest` })] });
		const result = await executeUnknown(agentTool(deps(engine)), { action: "list" });
		expect(result).toMatchObject({ children: [{ task: `${"x".repeat(199)}…` }] });
	});

	test.each([
		["a type whose tools are all missing here", { ...GENERAL_AGENT_TYPE, name: "narrow", tools: ["nothing_mounted"] }, "leave the child no tools"],
		["a computer child without a desktop", { ...GENERAL_AGENT_TYPE, name: "computer" }, "needs a desktop name"],
	])("spawn refuses %s before any child exists", async (_name, type, message) => {
		const tool = agentTool({ ...deps(stubEngine()), types: new Map([[type.name, type]]) });
		const result = await executeUnknown(tool, { action: "spawn", type: type.name, task: "look" });
		expect(result).toMatchObject({ error: expect.stringContaining(message) });
	});

	test("a spawn that failed to claim its desktop says why", async () => {
		const engine = stubEngine({
			spawn: async () => ({ child: child("failed"), queued: false, spawnError: "desktop d1 is held" }),
		});
		const result = await executeUnknown(agentTool(deps(engine)), { action: "spawn", task: "look", background: false });
		expect(result).toMatchObject({ id: "app/agent-x", status: "failed", error: "desktop d1 is held" });
	});

	test("a spawn stopped before its child started says so and waits for nothing", async () => {
		const engine = stubEngine({ spawn: async () => ({ child: child("stopped"), queued: false }) });
		for (const background of [true, false]) {
			expect(await executeUnknown(agentTool(deps(engine)), { action: "spawn", task: "look", background }))
				.toMatchObject({ status: "stopped", note: expect.stringContaining("did not run") });
		}
	});

	test("stopping the turn stops the child it is waiting on, and only while it waits", async () => {
		const settled = Promise.withResolvers<Settlement>();
		const waiting = Promise.withResolvers<boolean>();
		const stopped: string[] = [];
		const engine = stubEngine({
			spawn: async () => ({ child: child("running"), queued: false }),
			awaitSettlement: () => {
				waiting.resolve(true);
				return settled.promise;
			},
			stop: (id) => {
				stopped.push(id);
				settled.resolve({ child: child("stopped") } as Settlement);
				return { child: child("stopped") };
			},
		});
		const stop = new AbortController();
		const call = (signal: AbortSignal) =>
			agentTool(deps(engine)).execute(
				{ action: "spawn", task: "look", background: false },
				{ toolCallId: "t1", abortSignal: signal },
			);
		const running = call(stop.signal);
		await waiting.promise;
		stop.abort();
		expect(await running).toMatchObject({ status: "stopped" });
		expect(stopped).toEqual(["app/agent-x"]);

		const later = new AbortController();
		await call(later.signal);
		later.abort();
		expect(stopped).toEqual(["app/agent-x"]);
	});

	test("spawn with an unknown type names the known ones", async () => {
		const result = await agentTool(deps(stubEngine())).execute(
			{ action: "spawn", type: "nope", task: "x" },
			{ toolCallId: "t1" },
		);
		expect(result).toMatchObject({ error: expect.stringContaining("known: general") });
	});

	test("spawn refuses a desktop for a type that cannot drive one, before any claim", async () => {
		// stubEngine's spawn throws if reached: the refusal claims nothing.
		const result = await agentTool(deps(stubEngine())).execute(
			{ action: "spawn", task: "x", desktop: "desk1" },
			{ toolCallId: "t1" },
		);
		expect(result).toMatchObject({ error: expect.stringContaining("cannot take a desktop") });
	});

	test("spawn background:false waits for the settlement and leaves the result to the notice", async () => {
		const settlement: Settlement = { child: child("done"), result: "THE REPLY" };
		const engine = stubEngine({
			spawn: async () => ({ child: child("running"), queued: false }),
			awaitSettlement: () => Promise.resolve(settlement),
		});
		const result = await agentTool(deps(engine)).execute(
			{ action: "spawn", task: "x", background: false },
			{ toolCallId: "t1" },
		);
		expect(result).toMatchObject({ id: "app/agent-x", status: "done" });
		expect(JSON.stringify(result)).not.toContain("THE REPLY");
	});

	test("spawn background:false on an aborted turn stops the child it made", async () => {
		const stopped: string[] = [];
		const engine = stubEngine({
			spawn: async () => ({ child: child("running"), queued: false }),
			stop: (id) => {
				stopped.push(id);
				return { child: child("stopped") };
			},
		});
		const controller = new AbortController();
		controller.abort();
		const result = await agentTool(deps(engine)).execute(
			{ action: "spawn", task: "x", background: false },
			{ toolCallId: "t1", abortSignal: controller.signal },
		);
		expect(stopped).toEqual(["app/agent-x"]);
		expect(result).toMatchObject({ error: expect.stringContaining("stopped") });
	});

	test("read, send, and stop pass through the engine answers", async () => {
		const engine = stubEngine({
			read: (id) => {
				expect(id).toBe("app/agent-x");
				return {
					child: child("running"),
					messages: [{ role: "user", text: "the task" }],
				};
			},
			send: () => ({ child: child("running") }),
			stop: () => ({ error: "no agent child y" }),
		});
		const read = await agentTool(deps(engine)).execute(
			{ action: "read", id: "app/agent-x" },
			{ toolCallId: "t1" },
		);
		expect(read).toMatchObject({ status: "running", messages: [{ role: "user" }] });
		const send = await agentTool(deps(engine)).execute(
			{ action: "send", id: "app/agent-x", text: "go" },
			{ toolCallId: "t2" },
		);
		expect(send).toMatchObject({ id: "app/agent-x", status: "running" });
		const stop = await agentTool(deps(engine)).execute(
			{ action: "stop", id: "app/agent-x" },
			{ toolCallId: "t3" },
		);
		expect(stop).toMatchObject({ error: "no agent child y" });
	});

	test("the input schema rejects verb/field mismatches", () => {
		expect(agentInputSchema.safeParse({ action: "read" }).success).toBe(false);
		expect(agentInputSchema.safeParse({ action: "send", id: "x" }).success).toBe(false);
		expect(agentInputSchema.safeParse({ action: "spawn" }).success).toBe(false);
		expect(agentInputSchema.safeParse({ action: "spawn", task: "t" }).success).toBe(true);
		expect(agentInputSchema.safeParse({ action: "list" }).success).toBe(true);
	});

	test("spawn has no responsibility link", () => {
		const tool = agentTool(deps(stubEngine()));
		const props = Object.keys(
			(z.toJSONSchema(tool.input as z.ZodType) as { properties: object }).properties,
		);
		expect(props).not.toContain("responsibility");
		expect(tool.description).not.toContain("responsibility");
	});

	test("withAgent mounts the tool and its description lists the types", async () => {
		const tools = withAgent(
			{ read_file: stubBaseTool, bash: stubBaseTool },
			{ engine: stubEngine(), types, conversation: parent, intrinsicTools: [] },
		);
		const tool = tools.agent;
		if (tool === undefined || isHosted(tool)) throw new Error("agent tool not mounted");
		expect(tool.description).toContain("- general:");
	});
});
