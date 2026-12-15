import { describe, expect, test } from "bun:test";
import type { ActionRequest } from "../../action-requests.ts";
import type { Conversation } from "../../conversation-read.ts";
import { publicLookupRefusalHint, publicLookupTool, type PublicLookupDeps } from "./public-lookup.ts";

const conv = {
	id: "app/chat-1",
	persona: "personal",
	agentType: null,
	parentId: null,
} as unknown as Conversation;

type Fake = Pick<ActionRequest, "conversationId" | "tool" | "state" | "epoch" | "args" | "key">;

const KEY = "11111111-1111-4111-8111-111111111111";
const APPROVAL = { requestId: 41, key: KEY, conversationId: conv.id, epoch: 3 };

function rig(over: Partial<PublicLookupDeps> = {}, requestOver: Partial<Fake> = {}) {
	const brief = "Attention Is All You Need arXiv";
	const request: Fake = {
		conversationId: conv.id,
		tool: "public_lookup",
		state: "running",
		epoch: 3,
		key: KEY,
		args: { brief },
		...requestOver,
	};
	const spawnCalls: unknown[][] = [];
	const deps: PublicLookupDeps = {
		spawnPublic: async (...args: unknown[]) => {
			spawnCalls.push(args);
			return { child: { conversationId: "app/agent-public" }, queued: false };
		},
		actionRequest: () => request,
		epochOf: () => 3,
		...over,
	};
	return { brief, request, spawnCalls, deps };
}

type Executable = {
	execute?: (i: unknown, c: { toolCallId: string }) => Promise<unknown>;
	executeApproved?: (
		i: unknown,
		a: { requestId: number; key: string; conversationId: string; epoch: number },
		c: { toolCallId: string },
	) => Promise<unknown>;
};

function parts(tool: ReturnType<typeof publicLookupTool>) {
	return tool as unknown as Executable;
}

describe("public_lookup execute never spawns", () => {
	test("an approval-shaped toolCallId does not spawn, and invalid args give the parse reason", async () => {
		const r = rig();
		const tool = parts(publicLookupTool(r.deps, conv));
		expect(await tool.execute!({ brief: r.brief }, { toolCallId: "action-request:41" })).toEqual({
			error: "public_lookup runs only after the operator approves it in the app",
		});
		expect(await tool.execute!({ brief: r.brief }, { toolCallId: "model-call" })).toEqual({
			error: "public_lookup runs only after the operator approves it in the app",
		});
		expect(await tool.execute!({ brief: "bad\u202e" }, { toolCallId: "model-call" })).toMatchObject({
			error: expect.stringContaining("U+202E"),
		});
		expect(await tool.execute!({ brief: r.brief, extra: 1 }, { toolCallId: "model-call" })).toMatchObject({
			error: expect.stringContaining("Unrecognized"),
		});
		expect(r.spawnCalls).toEqual([]);
	});
});

describe("public_lookup executeApproved", () => {
	test("spawns exactly once with only the conversation and brief", async () => {
		const r = rig();
		const tool = parts(publicLookupTool(r.deps, conv));
		const out = await tool.executeApproved!({ brief: r.brief }, APPROVAL, { toolCallId: "action-request:41" });
		expect(out).toEqual({
			started: "app/agent-public",
			queued: false,
			note: "Public lookup started. Its findings will arrive in this chat.",
		});
		expect(r.spawnCalls).toHaveLength(1);
		expect(r.spawnCalls[0]).toHaveLength(2);
		expect(r.spawnCalls[0]![0]).toBe(conv);
		expect(r.spawnCalls[0]![1]).toBe(r.brief);
	});

	test("wrong key, state, chat, tool or brief never spawn", async () => {
		const cases: { name: string; deps?: Partial<PublicLookupDeps>; requestOver?: Partial<Fake>; approval?: Partial<typeof APPROVAL>; brief?: string }[] = [
			{ name: "wrong key", approval: { key: "22222222-2222-4222-8222-222222222222" } },
			{ name: "pending", requestOver: { state: "pending" } },
			{ name: "approved not running", requestOver: { state: "approved" } },
			{ name: "done", requestOver: { state: "done" } },
			{ name: "other conversation", requestOver: { conversationId: "app/other" } },
			{ name: "other tool", requestOver: { tool: "write_file" } },
			{ name: "other brief", brief: "Attention Is All You Need arXiX" },
			{ name: "row brief differs", requestOver: { args: { brief: "Another paper arXiv" } } },
			{ name: "missing row", deps: { actionRequest: () => null } },
			{ name: "approval names another chat", approval: { conversationId: "app/other" } },
		];
		for (const item of cases) {
			const r = rig(item.deps, item.requestOver);
			const tool = parts(publicLookupTool(r.deps, conv));
			const out = await tool.executeApproved!(
				{ brief: item.brief ?? r.brief },
				{ ...APPROVAL, ...item.approval },
				{ toolCallId: "action-request:41" },
			);
			expect(out, item.name).toEqual({
				error: "public_lookup runs only after the operator approves it in the app",
			});
			expect(r.spawnCalls, item.name).toEqual([]);
		}
	});

	test("an epoch moved since approval refuses without spawning", async () => {
		const r = rig({ epochOf: () => 4 });
		const tool = parts(publicLookupTool(r.deps, conv));
		expect(
			await tool.executeApproved!({ brief: r.brief }, APPROVAL, { toolCallId: "action-request:41" }),
		).toEqual({ error: "the chat changed since approval; nothing ran" });
		expect(r.spawnCalls).toEqual([]);
	});

	test("a spawn error is returned as an error", async () => {
		const r = rig({
			spawnPublic: async () => ({
				child: { conversationId: "app/agent-public" },
				queued: false,
				spawnError: "no slot",
			}),
		});
		const tool = parts(publicLookupTool(r.deps, conv));
		expect(
			await tool.executeApproved!({ brief: r.brief }, APPROVAL, { toolCallId: "action-request:41" }),
		).toEqual({ error: "no slot" });
	});

	test("non-app, guest, child and side chats refuse at approved execution", async () => {
		for (const bad of [
			{ ...conv, id: "dm:1" },
			{ ...conv, persona: "guest" },
			{ ...conv, agentType: "general" },
			{ ...conv, parentId: conv.id },
		] as Conversation[]) {
			const r = rig({}, { conversationId: bad.id });
			const tool = parts(publicLookupTool(r.deps, bad));
			const out = await tool.executeApproved!(
				{ brief: r.brief },
				{ ...APPROVAL, conversationId: bad.id },
				{ toolCallId: "action-request:41" },
			);
			expect(out).toMatchObject({ error: expect.stringContaining("app chat") });
			expect(r.spawnCalls).toEqual([]);
		}
	});

	test("the description is the exact operator-facing prompt", () => {
		const r = rig();
		const tool = publicLookupTool(r.deps, conv) as unknown as { description: string };
		expect(tool.description).toBe(
			"Ask the operator to approve a public web lookup. Write a short brief with only the public facts the lookup needs, for example a paper's title and authors or a repository name read from a screenshot. Never put private details, people's private data, file paths or other chat content in it. The operator sees and approves this exact text in the app; nothing is sent before that. After approval a separate helper that sees only the brief can run several public searches and page reads, and its sourced findings come back to this chat as outside evidence. Use it when fetch, search or the agent tool are refused for a web lookup. One request per turn; stop after calling it.",
		);
	});
});

describe("publicLookupRefusalHint", () => {
	const appConv = { id: "app/chat-1", persona: "personal", agentType: null, parentId: null } as Conversation;

	test("only fetch, search and agent spawn get hints", () => {
		expect(publicLookupRefusalHint({ tool: "fetch", input: {}, state: "mounted", conv: appConv })).toBe(
			"For public sources, call public_lookup with a short brief of public facts only; the operator approves that exact text in the app before anything is sent.",
		);
		expect(publicLookupRefusalHint({ tool: "search", input: {}, state: "mounted", conv: appConv })).toContain("public_lookup");
		expect(publicLookupRefusalHint({ tool: "agent", input: { action: "spawn" }, state: "mounted", conv: appConv })).toContain("public_lookup");
		expect(publicLookupRefusalHint({ tool: "agent", input: { action: "list" }, state: "mounted", conv: appConv })).toBeNull();
		expect(publicLookupRefusalHint({ tool: "bash", input: {}, state: "mounted", conv: appConv })).toBeNull();
		expect(publicLookupRefusalHint({ tool: "write_file", input: {}, state: "mounted", conv: appConv })).toBeNull();
	});

	test("withheld, unavailable, agent-child and elsewhere texts name the real reason", () => {
		expect(publicLookupRefusalHint({ tool: "fetch", input: {}, state: "withheld", conv: appConv })).toBe(
			"This chat started before public_lookup existed. Ask the operator to start a New conversation and repeat the request there to use it.",
		);
		expect(publicLookupRefusalHint({ tool: "fetch", input: {}, state: "unavailable", conv: appConv })).toBe(
			"public_lookup is not available on this Goblin, so no public lookup can be done here. Tell the operator.",
		);
		expect(
			publicLookupRefusalHint({
				tool: "fetch",
				input: {},
				state: "unavailable",
				conv: { ...appConv, agentType: "general" },
			}),
		).toBe("Report that a public web lookup is needed; Goblin can ask the operator to approve one.");
		expect(
			publicLookupRefusalHint({
				tool: "fetch",
				input: {},
				state: "unavailable",
				conv: { ...appConv, id: "dm:1" },
			}),
		).toBe("Public lookups are available only in the app.");
	});
});
