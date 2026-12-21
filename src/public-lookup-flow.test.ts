import { describe, expect, test } from "bun:test";
import type { AuthStore } from "./auth.ts";
import { openActionRequests } from "./action-requests.ts";
import { startAgentChildren } from "./agent-children.ts";
import { makeTurnTools } from "./agent/turn-tools.ts";
import { makePublicWebTools } from "./agent/tools/public-web.ts";
import type { Config } from "./config-schema.ts";
import { openStore } from "./conversation.ts";
import type { GitHub } from "./github.ts";
import { openSources } from "./sources.ts";
import { Runtime, userMessage } from "./runtime.ts";
import type { Sandboxes } from "./sandboxes.ts";
import type { ProgramsStore } from "./programs.ts";
import type { NoteStore } from "./notes.ts";
import type { T3 } from "./t3.ts";
import { RecordingSink, tmpDb, useHome } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "./testkit/turn-script.ts";
import type { TurnSink } from "./turn/sink.ts";
import type { Watches } from "./watches.ts";
import type { Reminders } from "./reminders.ts";
import type { DevelopmentInput } from "./wake-store.ts";
import type { ProgramApproval } from "./program-approval.ts";

const BRIEF = "Attention Is All You Need (Vaswani et al., 2017): find the arXiv page and official code";
const PAPER_URL = "https://example.com/paper";
const SENTINEL = "PRIVATE_SENTINEL_9F3";

const toolCall = (toolCallId: string, toolName: string, input: { [key: string]: string | number }): ScriptCall => ({
	kind: "reply",
	parts: [{ type: "tool-call", toolCallId, toolName, input }],
});
const textReply = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });

function createFlowRig() {
	useHome("goblin-public-flow-");
	const store = openStore(tmpDb("goblin-public-flow-"));
	const parent = store.resolve({ kind: "app", appId: "main", chatId: 0, threadId: 0 }, "/w", {
		model: "fake/parent",
		thinking: "low",
	});
	const sources = openSources(store.db);
	const actionRequests = openActionRequests(store.db, () => new Date());
	const searchCalls: { query: string; count: number }[] = [];
	const fetchHops: string[] = [];
	const config = {
		providers: { fake: { kind: "openai-compatible", baseUrl: "https://provider.invalid", auth: "fake" } },
		model: "fake/parent",
		search: [{ kind: "brave", auth: "brave" }],
		fetch: [{ kind: "local" }],
	} as unknown as Config;
	const configRef = { current: config, ttsDown: false };
	const auth = { resolve: async () => undefined, has: () => false, names: () => [] } as unknown as AuthStore;
	const queue: ScriptCall[][] = [];
	const model: ScriptedModel = sdkScript();
	const runtime = new Runtime({
		store,
		sources,
		actionRequests,
		engines: model.engines,
		buildStep: () => {
			const next = queue.shift();
			if (next === undefined) throw new Error("test rig: no scripted model left");
			model.script(...next);
			return model.step();
		},
	});
	const recorded: DevelopmentInput[] = [];
	const quiet: TurnSink = {
		delivery: "headless",
		onTextDelta() {},
		onReasoningDelta() {},
		onToolCall() {},
		onDone() {},
	};
	const engine = startAgentChildren({
		store,
		runtime,
		record: (input) => {
			recorded.push(input);
			return { eventId: recorded.length, wakeId: 0, created: true };
		},
		bell: () => quiet,
		maxRunning: () => 3,
		now: () => new Date("2026-11-16T00:00:00.000Z"),
	});
	const t3 = {
		startThread: () => Promise.reject(new Error("not used here")),
		sendThread: () => Promise.reject(new Error("not used here")),
		showThread: () => Promise.reject(new Error("not used here")),
		listThreads: async () => [],
	} as unknown as T3;
	const makeTools = makeTurnTools({
		now: () => new Date("2026-11-16T00:00:00.000Z"),
		configRef,
		auth,
		store,
		sources,
		notes: {} as unknown as NoteStore,
		programs: {} as unknown as ProgramsStore,
		memory: null,
		transcribe: async () => null,
		delegateDeps: () => undefined,
		t3,
		watches: {} as unknown as Watches,
		reminders: {} as unknown as Reminders,
		posts: { add: () => { throw new Error("unused"); } },
		asks: { open: () => ({ error: "unused" }), listOpen: () => [], close: () => "missing" },
		github: {} as unknown as GitHub,
		mail: ({}) as never,
		programApproval: ({}) as Pick<ProgramApproval, "requestApproval">,
		visionDepsFor: () => undefined,
		sandboxes: {} as unknown as Sandboxes,
		desktops: null,
		agents: engine,
		publicLookup: {
			spawnPublic: (parentConv, brief) => engine.spawnPublic(parentConv, brief),
			actionRequest: (id) => actionRequests.get(id),
			epochOf: (id) => store.epochOf(id),
		},
		publicWebTools: () =>
			makePublicWebTools({
				configRef,
				auth,
				search: async (query, count) => {
					searchCalls.push({ query, count });
					return [{ title: "Attention Paper", url: PAPER_URL, snippet: "The Vaswani paper page." }];
				},
				egress: {
					resolve: async () => [{ address: "93.184.216.34", family: 4 }],
					request: async (hop) => {
						fetchHops.push(`${hop.host}${hop.path}`);
						return {
							status: 200,
							headers: { "content-type": "text/html" },
							body: Buffer.from(
								`<html><head><title>Attention Paper</title></head><body><article><p>${"The official code repository is linked from this paper page. ".repeat(12)}</p></article></body></html>`,
							),
						};
					},
				},
			}),
		filterGuests: (_conv, tools) => tools,
	});
	runtime.mount({ makeTools });
	return { store, parent, sources, actionRequests, runtime, engine, queue, model, recorded, searchCalls, fetchHops };
}

async function submitParent(r: ReturnType<typeof createFlowRig>): Promise<void> {
	r.sources.markConversation(r.parent.id, ["attachment"]);
	r.queue.push([
		toolCall("lookup-call", "public_lookup", { brief: BRIEF }),
		textReply("Waiting for approval."),
	]);
	const sink = new RecordingSink();
	r.runtime.submit(r.parent, userMessage([{ type: "text", text: `Screenshot attached. ${SENTINEL} look up the paper shown.` }]), sink);
	await sink.done;
}

describe("public lookup user flow", () => {
	test("approval spawns one brief-only child whose cited answer returns marked to the parent", async () => {
		const r = createFlowRig();
		try {
			await submitParent(r);
			const pending = r.actionRequests.pending();
			expect(pending).toHaveLength(1);
			expect(pending[0]).toMatchObject({ tool: "public_lookup", args: { brief: BRIEF } });
			expect(pending[0]!.key).not.toBeNull();
			expect(r.searchCalls).toEqual([]);
			expect(r.fetchHops).toEqual([]);
			expect(r.engine.list(r.parent.id)).toEqual([]);
			expect(r.recorded).toEqual([]);

			r.queue.push([
				toolCall("child-search", "search", { query: "Vaswani arXiv", count: 2 }),
				toolCall("child-fetch", "fetch", { url: PAPER_URL }),
				textReply(`The paper is ${PAPER_URL}; its page links the official code. Source: ${PAPER_URL}`),
			]);
			const request = pending[0]!;
			expect(await r.runtime.runActionRequest(request.id, "app", request.key!)).toBe("done");
			const children = r.engine.list(r.parent.id);
			expect(children).toHaveLength(1);
			const childId = children[0]!.conversationId;
			const settlement = await r.engine.awaitSettlement(childId);
			expect(settlement.child.status).toBe("done");
			expect(settlement.result).toContain(PAPER_URL);
			expect(r.searchCalls).toEqual([{ query: "Vaswani arXiv", count: 2 }]);
			expect(r.fetchHops).toEqual(["example.com/paper"]);
			expect(JSON.stringify(r.searchCalls)).not.toContain(SENTINEL);
			expect(JSON.stringify(r.fetchHops)).not.toContain(SENTINEL);

			const childHistory = r.store.history(childId);
			const childUserTexts = childHistory
				.filter((m) => m.role === "user")
				.map((m) => m.parts.flatMap((p) => (p.type === "text" ? [String(p.text)] : [])).join(""));
			expect(childUserTexts).toEqual([BRIEF]);
			const childRequests = r.model.requests().slice(2).join("\n");
			expect(childRequests).toContain(BRIEF);
			expect(childRequests).not.toContain(SENTINEL);

			expect(r.sources.accessOf(childId)).toMatchObject({ kind: "public", active: false });
			expect(r.sources.isMarked(r.parent.id)).toBe(true);
			expect(r.sources.originsOf(r.parent.id)).toContain(`public-child:${childId}`);
			expect(r.recorded).toHaveLength(1);
			expect(r.recorded[0]!.text).toContain(PAPER_URL);

			expect(await r.runtime.runActionRequest(request.id, "app", request.key!)).toBe("settled");
			expect(r.engine.list(r.parent.id)).toHaveLength(1);
			expect(r.searchCalls).toHaveLength(1);
			expect(r.fetchHops).toHaveLength(1);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("declining the filed brief never spawns or searches", async () => {
		const r = createFlowRig();
		try {
			await submitParent(r);
			const pending = r.actionRequests.pending();
			expect(pending).toHaveLength(1);
			const request = pending[0]!;
			expect(r.actionRequests.decline(request.id, "app", request.key!)?.state).toBe("declined");
			expect(await r.runtime.runActionRequest(request.id, "app", request.key!)).toBe("settled");
			expect(r.engine.list(r.parent.id)).toEqual([]);
			expect(r.searchCalls).toEqual([]);
			expect(r.fetchHops).toEqual([]);
			expect(r.recorded).toEqual([]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
});
