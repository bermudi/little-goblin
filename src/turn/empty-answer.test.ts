import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { appAddress } from "../conversation-address.ts";
import type { ToolPolicy } from "../agent/tool-policy.ts";
import { openStore } from "../conversation.ts";
import type { Conversation } from "../conversation-read.ts";
import type { Message } from "../message.ts";
import { emptyAnswerNotice } from "./empty-answer.ts";
import { Runtime, userMessage } from "../runtime.ts";
import { RecordingSink, tmpDb, waitUntil } from "../testkit.ts";
import { claudeScript } from "../testkit/turn-script-claude.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "../testkit/turn-script.ts";
import { defineTool, type Tools } from "../tool.ts";

const LINE = "The model returned nothing. Send again or switch models.";
const EMPTY: ScriptCall = { kind: "reply", parts: [{ type: "text", text: "" }] };
const HELLO: ScriptCall = { kind: "reply", parts: [{ type: "text", text: "hello" }] };

const allowed: ToolPolicy = {
	replay: "unsafe",
	output: "trusted",
	composes: false,
	scriptable: false,
	command: false,
	guestSandbox: false,
	guestChannel: true,
	rule: () => ({ read: "none", acts: false }),
};

function rig(script: ScriptedModel, tools: (store: ReturnType<typeof openStore>, id: string) => Tools = () => ({})) {
	const store = openStore(tmpDb("goblin-empty-answer-"));
	const conv = store.resolve(appAddress("empty-answer"), "/w");
	const runtime = new Runtime({
		engines: script.engines,
		store,
		policyOf: () => allowed,
		buildStep: () => script.step(),
	});
	runtime.mount({ makeTools: () => tools(store, conv.id) });
	const turn = async (message: Message = userMessage([{ type: "text", text: "hi" }])) => {
		const sink = new RecordingSink();
		runtime.submit(store.get(conv.id)!, message, sink);
		const done = await sink.done;
		await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		return { done, sink };
	};
	const notices = () =>
		store
			.historyEntries(conv.id)
			.filter((e) => e.message.role === "system")
			.flatMap((e) => e.message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
	const close = async () => {
		await runtime.shutdown();
		store.close();
	};
	return { store, conv, turn, notices, close };
}

const call = (toolName: string, input: Record<string, string> = {}): ScriptCall => ({
	kind: "reply",
	parts: [{ type: "tool-call", toolName, input, toolCallId: `${toolName}-1` }],
});

const tool = (result: unknown): Tools[string] =>
	defineTool({ description: "t", input: z.object({ action: z.string().optional() }), execute: () => result });

for (const [name, make] of [
	["ai-sdk", sdkScript],
	["claude-code", claudeScript],
] as const) {
	describe(`${name}: an empty answer`, () => {
		test("shows one line in the chat, and the next prompt does not carry it", async () => {
			const script = make();
			script.script(EMPTY, HELLO);
			const r = rig(script);
			try {
				const first = await r.turn();
				expect(first.done.kind).toBe("completed");
				expect(r.notices()).toEqual([LINE]);
				expect(first.sink.text).toContain(LINE);
				await r.turn(userMessage([{ type: "text", text: "again" }]));
				expect(script.requests().at(-1)).not.toContain("returned nothing");
				expect(r.notices()).toEqual([LINE]);
			} finally {
				await r.close();
			}
		});

		test("stays silent after a tool that spoke", async () => {
			const script = make();
			script.script(call("send_file"), EMPTY);
			const r = rig(script, () => ({ send_file: tool({ sent: "a" }) }));
			try {
				await r.turn();
				expect(r.notices()).toEqual([]);
			} finally {
				await r.close();
			}
		});

		test("stays silent after an answer with text", async () => {
			const script = make();
			script.script(HELLO);
			const r = rig(script);
			try {
				await r.turn();
				expect(r.notices()).toEqual([]);
			} finally {
				await r.close();
			}
		});
	});
}

describe("what counts as an answer", () => {
	const run = async (calls: ScriptCall[], tools: Parameters<typeof rig>[1], prepare?: (r: ReturnType<typeof rig>) => Message | void) => {
		const script = sdkScript();
		script.script(...calls);
		const r = rig(script, tools);
		try {
			const message = prepare?.(r);
			const { done } = await r.turn(message ?? undefined);
			expect(done.kind).toBe("completed");
			return r.notices();
		} finally {
			await r.close();
		}
	};

	test("reasoning alone is no answer", async () => {
		expect(await run([{ kind: "reply", parts: [{ type: "reasoning", text: "hmm" }] }], undefined)).toEqual([LINE]);
	});

	test("an ordinary tool call is no answer", async () => {
		expect(await run([call("bash"), EMPTY], () => ({ bash: tool({ ok: true }) }))).toEqual([LINE]);
	});

	test("a question card, a form, a ui block, a voice note, a file and a post answer", async () => {
		for (const [toolName, input] of [
			["ask", { action: "open" }],
			["request_secret", {}],
			["ui", {}],
			["speak", {}],
			["send_file", {}],
			["generate_image", {}],
			["post", {}],
		] as const) {
			expect(await run([call(toolName, input), EMPTY], () => ({ [toolName]: tool({ ok: true }) })), toolName).toEqual([]);
		}
	});

	test("a speaking tool that failed, and a question that was only read, do not answer", async () => {
		expect(await run([call("send_file"), EMPTY], () => ({ send_file: tool({ error: "no such file" }) }))).toEqual([LINE]);
		expect(await run([call("ask", { action: "list" }), EMPTY], () => ({ ask: tool({ asks: [] }) }))).toEqual([LINE]);
	});

	test("a mail draft or a program request that reached the operator answers, with no card in the history", async () => {
		const cases: Array<[string, Record<string, string>, unknown]> = [
			["mail", { action: "send" }, { queued: 4, status: "awaiting operator approval" }],
			["program", { action: "create" }, { proposal: { id: 2, state: "pending" }, status: "pending approval" }],
			["program", { action: "hook" }, { hook: "rotated", url_sent: true }],
		];
		for (const [toolName, input, result] of cases) {
			expect(await run([call(toolName, input), EMPTY], () => ({ [toolName]: tool(result) })), toolName).toEqual([]);
		}
	});

	test("a mail or program call that sent the operator nothing does not answer", async () => {
		const cases: Array<[string, Record<string, string>, unknown]> = [
			["mail", { action: "waiting" }, { drafts: [] }],
			["mail", { action: "send" }, { error: "posting draft #4 failed" }],
			["program", { action: "list" }, { programs: [] }],
			["program", { action: "review" }, { proposal: { id: 2, state: "approved" }, status: "already approved" }],
			["program", { action: "create" }, { proposal: { id: 2, state: "pending" }, error: "could not post the card" }],
		];
		for (const [toolName, input, result] of cases) {
			expect(await run([call(toolName, input), EMPTY], () => ({ [toolName]: tool(result) })), toolName).toEqual([LINE]);
		}
	});

	test("a card or file added to the chat during the turn answers", async () => {
		for (const part of [
			{ type: "data-attachment", data: { path: "/w/a", mediaType: "text/plain", filename: "a", size: 1 } },
			{ type: "data-approval", data: { kind: "program", id: 1 } },
			{ type: "data-handover", data: {} },
		] as Message["parts"]) {
			const notices = await run([call("file_it"), EMPTY], (store, id) => ({
				file_it: defineTool({
					description: "t",
					input: z.object({}),
					execute: () => {
						store.append(id, [{ id: `card-${part.type}`, role: "assistant", parts: [part] }]);
						return { ok: true };
					},
				}),
			}));
			expect(notices, part.type).toEqual([]);
		}
	});

	const fromProgram = (): Message => ({
		...userMessage([{ type: "text", text: "check the price" }]),
		metadata: { goblinOrigin: "program" },
	});

	test("a quiet program run stays quiet, until the operator writes in it", async () => {
		const asRun = (r: ReturnType<typeof rig>) =>
			r.store.db.run("UPDATE conversations SET program_run_id = 1 WHERE id = ?", [r.conv.id]);
		expect(
			await run([EMPTY], undefined, (r) => {
				asRun(r);
				return fromProgram();
			}),
		).toEqual([]);
		expect(
			await run([EMPTY], undefined, (r) => {
				asRun(r);
			}),
		).toEqual([LINE]);
	});

	test("a program run that reports to its chat shows the line", async () => {
		expect(await run([EMPTY], undefined, fromProgram)).toEqual([LINE]);
	});

	test("a child agent and a guest do not get the line", async () => {
		for (const sql of [
			"UPDATE conversations SET agent_type = 'researcher' WHERE id = ?",
			"UPDATE conversations SET persona = 'guest' WHERE id = ?",
		]) {
			expect(
				await run([EMPTY], undefined, (r) => {
					r.store.db.run(sql, [r.conv.id]);
				}),
				sql,
			).toEqual([]);
		}
	});
});

describe("an answer that only looks like one", () => {
	const conv = { agentType: null, persona: null, programRunId: null } as unknown as Conversation;
	const asked = { message: userMessage([{ type: "text", text: "hi" }]) };
	const reply = (parts: Message["parts"]): Message => ({ id: "r", role: "assistant", parts });
	const noticed = (input: Partial<Parameters<typeof emptyAnswerNotice>[0]>) =>
		emptyAnswerNotice({ conv, members: [asked], replies: [null], added: () => [], ...input }) !== null;

	test("blank space, an unfinished send and the operator's own file do not answer", () => {
		expect(noticed({ replies: [reply([{ type: "text", text: " \n " }])] })).toBe(true);
		expect(
			noticed({
				replies: [
					reply([{ type: "tool-send_file", toolCallId: "c1", state: "input-available", input: {} }]),
				],
			}),
		).toBe(true);
		expect(
			noticed({
				added: () => [userMessage([{ type: "file", mediaType: "image/png", url: "file:///w/a.png" }])],
			}),
		).toBe(true);
	});

	test("the chat is not read again when the reply already answers or the chat never gets the line", () => {
		const added = (): Message[] => {
			throw new Error("the chat was read again");
		};
		expect(noticed({ replies: [reply([{ type: "text", text: "hello" }])], added })).toBe(false);
		expect(noticed({ conv: { ...conv, agentType: "general" }, added })).toBe(false);
		expect(noticed({ conv: { ...conv, persona: "guest" }, added })).toBe(false);
	});

	test("a program chat is quiet only when nobody but the program spoke", () => {
		const fromRun = { message: { ...asked.message, metadata: { goblinOrigin: "program" } } };
		const inRun = { ...conv, programRunId: 1 };
		expect(noticed({ conv: inRun, members: [fromRun] })).toBe(false);
		expect(noticed({ conv: inRun, members: [fromRun, asked] })).toBe(true);
	});
});
