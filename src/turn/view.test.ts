import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync as mkd, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertToModelMessages } from "ai";
import type { PromptMessage } from "../prompt-message.ts";
import type { Message } from "../message.ts";
import { attachmentPart } from "../agent/attachments.ts";
import { promptText, serializePrompt } from "../agent/claude-code/prompt.ts";
import { openStore } from "../conversation.ts";
import { summaryMessage } from "../conversation-events.ts";
import { compactionSummaryId } from "../tags.ts";
import { tmpDb } from "../testkit.ts";
import storedHistory from "./fixtures/history-before-prompt-order.json";
import { DISPLAY_ONLY } from "./prompt-order.ts";
import { reminderNotice } from "../reminders.ts";
import {
	ADDITIONAL_TOOLS_PREFIX,
	INCREMENTAL_TOOLS_NOTICE,
	TOOLS_PART,
	type ToolChange,
	type ToolDeclaration,
} from "../agent/tool-declarations.ts";
import { INSERTS_PART } from "../agent/turn-inserts.ts";
import { setLogFile } from "../log.ts";
import { HANDOVER_PART, HANDOVER_STOP_PART, HANDOVER_OPERATOR_PART } from "../handover-message.ts";
import type { RecallContext } from "../memory/mod.ts";
import {
	buildModelView,
	convertSteeredMessage,
	incompleteToolCallIds,
	type ViewContext,
} from "./view.ts";

const user = (id: string, text: string): Message => ({
	id,
	role: "user",
	parts: [{ type: "text", text }],
});
const asst = (id: string, text: string): Message => ({
	id,
	role: "assistant",
	parts: [{ type: "text", text }],
});
const declaration = (name: string, description = name): ToolDeclaration => ({
	type: "function",
	name,
	description,
	parameters: { type: "object" },
	strict: false,
});
const toolStamp = (change: ToolChange): Message["parts"][number] =>
	({ type: TOOLS_PART, data: change }) as Message["parts"][number];
const entries = (msgs: Message[]) => msgs.map((m, i) => ({ seq: i + 1, message: m }));
const recall = (anchorSeq: number, content: string): RecallContext => ({
	anchorSeq,
	content,
	sourceIds: [`e${anchorSeq}`],
});
const texts = (view: PromptMessage[]): string[] =>
	view.flatMap((m) =>
		typeof m.content === "string"
			? [m.content]
			: m.content.map((p) => (p as { text: string }).text),
	);

const ctx: ViewContext = {
	convId: "dm:1",
	modelRef: "test/model-1",
	tools: {},
	modalities: undefined,
	carries: () => false,
	skillRef: () => {
		throw new Error("no skill parts expected in this fixture");
	},
};

const build = async (
	entriesList: { seq: number; message: Message }[],
	prior: RecallContext[] = [],
	current: RecallContext | null = null,
	partial: Message | null = null,
	summarySeq: number | null = null,
	context: Partial<ViewContext> = {},
	toolHistory?: { seq: number; message: Message }[],
): Promise<PromptMessage[]> =>
	buildModelView({ ...ctx, ...context }, {
		entries: entriesList,
		...(toolHistory !== undefined ? { toolHistory } : {}),
		prior,
		current,
		partial,
		summarySeq,
		assertAuthority: () => {},
	});

describe("the model view", () => {
	test("mixed recall with a missing document id marks as unknown", async () => {
		const marked: string[][] = [];
		const lookedUp: string[] = [];
		await build([], [{
			anchorSeq: 1,
			content: "trusted and unknown facts",
			sourceIds: ["trusted-document", ""],
		}], null, null, null, {
			onSourceKey: (_kind, key) => lookedUp.push(key),
			markUntrustedInput: (origins) => marked.push(origins),
		});
		expect(lookedUp).toEqual(["trusted-document"]);
		expect(marked).toContainEqual(["memory:unknown"]);
	});

	test("an arriving handover appends instead of merging with the previous user input", async () => {
		const first = user("operator", "A request from the operator");
		const tagged = { ...first, parts: [...first.parts, { type: HANDOVER_OPERATOR_PART, data: "root" } as const] };
		const receipt: Message = {
			id: "received", role: "user",
			parts: [
				{ type: HANDOVER_PART, data: { direction: "received", from: "One", to: "Two", request: "Draft", chains: ["root"] } },
				{ type: "text", text: "A request from a bot, not the operator" },
			],
		};
		const sent: Message = { id: "sent", role: "system", parts: [{ type: HANDOVER_PART, data: {} }] };
		const paused: Message = {
			id: "paused", role: "system",
			parts: [{ type: HANDOVER_STOP_PART, data: { askId: 1, question: "What's next?" } }],
		};
		const prefix = await build(entries([first]));
		expect(await build(entries([tagged]))).toEqual(prefix);
		const view = await build(entries([tagged, sent, paused, receipt, user("next", "Next input")]));
		expect(view.slice(0, prefix.length)).toEqual(prefix);
		expect(view).toHaveLength(prefix.length + 2);
		expect(texts(view.slice(prefix.length))).toEqual(["A request from a bot, not the operator", "Next input"]);
	});

	test("metadata.steers leaves the next turn's prompt byte-identical and out of it", async () => {
		const reply = (metadata: unknown): Message =>
			({
				id: "a-steers",
				role: "assistant",
				metadata,
				parts: [
					{ type: "step-start" },
					{ type: "text", text: "one" },
					{ type: "step-start" },
					{ type: "text", text: "two" },
				],
			}) as Message;
		const plain = await build(entries([
			user("u1", "start"),
			reply({ model: "claude/claude-sonnet-4-5" }),
			user("u3", "next"),
		]));
		const steered = await build(entries([
			user("u1", "start"),
			reply({ model: "claude/claude-sonnet-4-5", steers: [{ step: 1, seq: 1 }] }),
			user("u3", "next"),
		]));
		expect(promptText(serializePrompt(steered))).toBe(promptText(serializePrompt(plain)));
		expect(JSON.stringify(steered)).toBe(JSON.stringify(plain));
		expect(promptText(serializePrompt(steered))).not.toContain("data-steer");
		expect(promptText(serializePrompt(steered))).not.toContain("steers");
	});

	test("splitting a two-step assistant reply preserves conversion and drops its data-only head", async () => {
		const reply = {
			id: "a-split",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "first step" },
				{ type: "step-start" },
				{ type: "text", text: "second step" },
			],
		} as unknown as Message;
		const expected = await convertToModelMessages([reply], {
			tools: {},
			ignoreIncompleteToolCalls: true,
		});
		expect(await build(entries([reply]))).toEqual(expected);

		const changedReply = {
			...reply,
			parts: [
				{
					type: TOOLS_PART,
					data: { added: [declaration("new-tool")], removed: [] },
				},
				{
					type: INSERTS_PART,
					data: {
						inserts: [{
							step: 1,
							items: [{ kind: "text", text: "[context: 20k token limit]" }],
						}],
					},
				},
				...reply.parts,
			],
		} as unknown as Message;
		const changed = await build(
			entries([user("u1", "start"), changedReply]),
			[],
			null,
			null,
			null,
			{ toolsInInput: true },
		);
		expect(changed.filter(
			(message) =>
				message.role === "system" &&
				typeof message.content === "string" &&
				message.content.includes(INCREMENTAL_TOOLS_NOTICE),
		)).toHaveLength(0);
		expect(changed.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(texts(changed)).toContain("[context: 20k token limit]");
		expect(texts(changed).filter((text) => text.startsWith(ADDITIONAL_TOOLS_PREFIX))).toHaveLength(1);
	});

	test("a split reply applies its stored incremental tool change once", async () => {
		const initialChange = { added: [declaration("old-tool")], removed: [] };
		const nextChange = { added: [declaration("new-tool")], removed: [] };
		const reply = {
			id: "a2",
			role: "assistant",
			parts: [
				{ type: TOOLS_PART, data: nextChange },
				{
					type: INSERTS_PART,
					data: {
						inserts: [{
							step: 1,
							items: [{ kind: "text", text: "[context: 10k token limit]" }],
						}],
					},
				},
				{ type: "step-start" },
				{ type: "text", text: "first" },
				{ type: "step-start" },
				{ type: "text", text: "second" },
			],
		} as unknown as Message;
		const view = await build(
			entries([
				user("u1", "start"),
				{ id: "a1", role: "assistant", parts: [toolStamp(initialChange), { type: "text", text: "old reply" }] } as Message,
				user("u2", "next"),
				reply,
			]),
			[],
			null,
			null,
			null,
			{ toolsInInput: true },
		);
		expect(view.filter(
			(message) =>
				message.role === "system" &&
				typeof message.content === "string" &&
				message.content === INCREMENTAL_TOOLS_NOTICE,
		)).toHaveLength(1);
	});

	test("replays recorded mid-turn inserts at their step boundary without merging", async () => {
		const reply = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "text", text: "before" },
				{ type: "step-start" },
				{ type: "text", text: "between" },
				{ type: "step-start" },
				{ type: "text", text: "after" },
				{
					type: INSERTS_PART,
					data: {
						inserts: [{
							step: 1,
							items: [
								{ kind: "text", text: "[context: 100k token limit]" },
								{ kind: "steer", seq: 3 },
							],
						}],
					},
				},
			],
		} as unknown as Message;
		const view = await build([
			{ seq: 1, message: user("u1", "start") },
			{ seq: 2, message: reply },
			{ seq: 3, message: user("u2", "steer") },
		]);
		expect(view.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"user",
			"user",
			"assistant",
		]);
		expect(texts(view)).toEqual([
			"start",
			"before",
			"between",
			"[context: 100k token limit]",
			"steer",
			"after",
		]);
	});

	test("recall blocks interleave before their anchored user and fuse with it", async () => {
		const view = await build(
			entries([user("u1", "i like quiet"), asst("a1", "noted"), user("u2", "and dark mode")]),
			[recall(1, "prefers quiet")],
			recall(3, "prefers dark"),
		);
		expect(view.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(texts(view)).toEqual([
			"prefers quiet",
			"i like quiet",
			"noted",
			"prefers dark",
			"and dark mode",
		]);
	});

	test("no recall, no reordering — the view is history's own sequence", async () => {
		const view = await build(
			entries([user("u1", "2+2?"), asst("a1", "answer"), user("u2", "2+5?")]),
		);
		expect(view.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(texts(view)).toEqual(["2+2?", "answer", "2+5?"]);
	});

	test("a goblin-origin stamp changes no model-facing byte", async () => {
		const stamped: Message = {
			id: "u1",
			role: "user",
			metadata: { goblinOrigin: "watch" },
			parts: [{ type: "text", text: "[watch #7 fired] Mail arrived in inbox: hi" }],
		};
		const plain: Message = {
			id: "u1",
			role: "user",
			parts: [{ type: "text", text: "[watch #7 fired] Mail arrived in inbox: hi" }],
		};
		const withStamp = await build(entries([stamped, asst("a1", "seen") ]));
		const withoutStamp = await build(entries([plain, asst("a1", "seen") ]));
		expect(JSON.stringify(withStamp)).toBe(JSON.stringify(withoutStamp));
		expect(withStamp).toEqual(withoutStamp);
		expect(texts(withStamp)).toContain("[watch #7 fired] Mail arrived in inbox: hi");
	});

	test("old history without insert records keeps its exact model prompt", async () => {
		expect(await build(entries([
			user("u1", "old question"),
			asst("a1", "old answer"),
			user("u2", "next"),
		]))).toEqual([
			{ role: "user", content: [{ type: "text", text: "old question" }] },
			{ role: "assistant", content: [{ type: "text", text: "old answer" }] },
			{ role: "user", content: [{ type: "text", text: "next" }] },
		]);
	});

	test("a resume's partial rides last, as the in-progress assistant message", async () => {
		const partial = asst("p", "half an answ");
		const view = await build(
			entries([user("u1", "question"), asst("a1", "old answer")]),
			[],
			null,
			partial,
		);
		expect(view.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
		expect(texts(view)).toEqual(["question", "old answer", "half an answ"]);
	});

	test("a compaction summary heads the view and never inherits the boundary's block", async () => {
		const summary = summaryMessage(
			{
				boundarySeq: 2,
				summary: "earlier days",
				summaryEligible: true,
				split: null,
				tokensBefore: 0,
				model: "m",
				createdAt: "",
				tailEvents: null,
			},
			"dm:1",
		);
		const boundary = [
			{ seq: 2, message: summary },
			{ seq: 3, message: user("u3", "fresh question") },
		];
		const view = await build(boundary, [recall(2, "stale evidence")], null, null, 2);
		expect(view.map((m) => m.role)).toEqual(["user"]);
		const marker = (summary.parts[0] as { text: string }).text;
		expect(marker).toContain("conversation dm:1");
		expect(marker).toContain("before seq 2");
		expect(texts(view)).toEqual([marker, "fresh question"]);
	});

	test("turn N+1's view is turn N's view with content appended", async () => {
		const turn1 = entries([user("u1", "i like quiet")]);
		const view1 = await build(turn1, [], recall(1, "prefers quiet"));
		const turn2 = entries([
			user("u1", "i like quiet"),
			asst("a1", "noted"),
			user("u2", "and dark mode"),
		]);
		const view2 = await build(turn2, [recall(1, "prefers quiet")], recall(3, "prefers dark"));
		expect(JSON.stringify(view2.slice(0, view1.length))).toBe(JSON.stringify(view1));
	});

	test("Codex adoption declares the full current tool set at the head", async () => {
		const current = declaration("agent", "current agent tools");
		const view = await build(
			entries([user("u1", "question")]),
			[],
			null,
			null,
			null,
			{ toolsInInput: true, pendingToolChange: { added: [current], removed: [] } },
		);
		expect(view[0]).toMatchObject({
			role: "system",
			content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([current])}`,
			providerOptions: { codex: { inInput: true } },
		});
		expect(view.map((message) => message.role)).toEqual(["system", "user"]);
	});

	test("Codex change notices and additions stay before their stored event", async () => {
		const oldTool = declaration("old");
		const newTool = declaration("new");
		const laterTool = declaration("later");
		const view = await build(
			entries([
				user("u1", "first"),
				{ ...asst("a1", "answer"), parts: [toolStamp({ added: [oldTool], removed: [] }), { type: "text", text: "answer" }] },
				user("u2", "second"),
				{ ...asst("a2", "answer two"), parts: [toolStamp({ added: [newTool], removed: ["old"] }), { type: "text", text: "answer two" }] },
				user("u3", "third"),
				{ ...asst("a3", "answer three"), parts: [toolStamp({ added: [laterTool], removed: [] }), { type: "text", text: "answer three" }] },
			]),
			[],
			null,
			null,
			null,
			{ toolsInInput: true },
		);
		const systems = view.filter((message) => message.role === "system");
		expect(systems.map((message) => message.content)).toEqual([
			`${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([oldTool])}`,
			"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.",
			`${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([newTool])}`,
			"The following tools are no longer available. Do not call them:\n- old",
			"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.\nStill unavailable: old.",
			`${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([laterTool])}`,
		]);
		expect(systems.every((message) => message.providerOptions?.codex?.inInput === true)).toBe(true);
		expect(view.some((message) => JSON.stringify(message).includes(TOOLS_PART))).toBe(false);
	});

	test("the Codex head fold includes declarations stored before a compaction summary", async () => {
		const before = declaration("before");
		const after = declaration("after");
		const summary = summaryMessage(
			{
				boundarySeq: 2,
				summary: "folded history",
				summaryEligible: true,
				split: null,
				tokensBefore: 10,
				model: "m",
				createdAt: "",
				tailEvents: null,
			},
			"dm:1",
		);
		const fullHistory = [
			{ seq: 1, message: { ...asst("old", "old reply"), parts: [toolStamp({ added: [before], removed: [] }), { type: "text" as const, text: "old reply" }] } },
			{ seq: 2, message: summary },
			{ seq: 3, message: user("u3", "fresh question") },
			{ seq: 4, message: { ...asst("new", "new reply"), parts: [toolStamp({ added: [after], removed: [] }), { type: "text" as const, text: "new reply" }] } },
		];
		const modelWindow = [fullHistory[1]!, fullHistory[2]!, fullHistory[3]!];
		const view = await build(
			modelWindow,
			[],
			null,
			null,
			2,
			{ toolsInInput: true },
			fullHistory,
		);
		const systems = view.filter((message) => message.role === "system").map((message) => message.content);
		expect(systems).toEqual([
			`${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([before])}`,
			"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.",
			`${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([after])}`,
		]);
	});

	test("a Codex tool edit after a compaction appends and keeps the compacted head", async () => {
		const before = declaration("before");
		const edited = declaration("before", "edited description");
		const summary = summaryMessage(
			{
				boundarySeq: 2,
				summary: "folded history",
				summaryEligible: true,
				split: null,
				tokensBefore: 10,
				model: "m",
				createdAt: "",
				tailEvents: null,
			},
			"dm:1",
		);
		const fullHistory = [
			{ seq: 1, message: { ...asst("old", "old reply"), parts: [toolStamp({ added: [before], removed: [] }), { type: "text" as const, text: "old reply" }] } },
			{ seq: 2, message: summary },
			{ seq: 3, message: user("u3", "fresh question") },
			{ seq: 4, message: asst("a3", "unchanged reply") },
		];
		const unchanged = await build(fullHistory.slice(1), [], null, null, 2, { toolsInInput: true }, fullHistory);
		const withNext = [...fullHistory, { seq: 5, message: user("u4", "next question") }];
		const changed = await build(
			withNext.slice(1),
			[],
			null,
			null,
			2,
			{ toolsInInput: true, pendingToolChange: { added: [edited], removed: [] } },
			withNext,
		);
		expect(JSON.stringify(changed.slice(0, unchanged.length))).toBe(JSON.stringify(unchanged));
		expect(changed.at(-1)).toMatchObject({
			role: "system",
			content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify([edited])}`,
		});
	});

	test("a history system event renders as a bracketed user note in position", async () => {
		const event = "proposed skill: talk-first — announced in this topic";
		const history = entries([
			asst("a0", "earlier answer"),
			{ id: "sys1", role: "system", parts: [{ type: "text", text: event }] },
			user("u2", "what did you save?"),
		]);
		const view = await build(history);
		expect(view.map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(texts(view)).toEqual([
			"earlier answer",
			`[system event: ${event}]`,
			"what did you save?",
		]);
	});

	test("a posted reminder reaches the model as a labelled system event, never as the operator's own message", async () => {
		const history = entries([
			user("u1", "remind me every weekday at 8 to take my pills"),
			asst("a1", "Done. I will remind you each weekday at 8."),
			{ id: "r1", role: "system", parts: [{ type: "text", text: reminderNotice("Take your pills", new Date("2026-12-22T07:00:00Z"), new Date("2026-12-22T07:00:05Z")) }] },
			user("u2", "snooze it 20 min"),
		]);
		const view = await build(history);
		expect(texts(view)).toEqual([
			"remind me every weekday at 8 to take my pills",
			"Done. I will remind you each weekday at 8.",
			"[system event: Reminder: Take your pills]",
			"snooze it 20 min",
		]);
		const reminder = texts(view)[2]!;
		expect(reminder.startsWith("[system event: ")).toBe(true);
		expect(history.find((entry) => entry.message.id === "r1")?.message.role).toBe("system");
	});

	test("a record of a reply cut before any work stays out of the model view", async () => {
		const asked = user("u1", "summarise the report");
		const next = user("u2", "are you there?");
		const cut: Message = {
			id: "c1",
			role: "system",
			parts: [],
			metadata: { unlanded: { kind: "interrupted", runId: "r1" } },
		};
		expect(await build(entries([asked, cut, next]))).toEqual(await build(entries([asked, next])));
	});

	test("an unconvertible message degrades alone — burst-mates keep their text", async () => {
		const poison = {
			id: "poison",
			role: "user",
			parts: [
				{ type: "text", text: "read this" },
				{ type: "file", mediaType: "image/png", filename: "x.png", url: "not a url" },
			],
		} as unknown as Message;
		const view = await build(entries([poison, user("u2", "still there?")]));
		const joined = texts(view).join("\n");
		expect(joined).toContain("could not be prepared for the model (user role)");
		expect(joined).toContain("still there?");
	});

	test("a stored data-note part reaches the model as the fenced text — malformed degrades in place", async () => {
		const attached = {
			id: "n1",
			role: "user",
			parts: [
				{ type: "text", text: "use this" },
				{
					type: "data-note",
					data: { id: "note-1", title: "ref", rev: 3, body: "the note body", projectId: null },
				},
			],
		} as unknown as Message;
		const notedSources: unknown[] = [];
		const view = await build(entries([attached]), [], null, null, null, {
			onSource: (...args) => notedSources.push(args),
		});
		expect(notedSources).toEqual([
			["note", "note-1", '{"id":"note-1","title":"ref","rev":3,"body":"the note body"}'],
		]);
		const joined = texts(view).join("\n");
		expect(joined).toContain("use this");
		expect(joined).toContain('Attached note "ref" (id note-1, rev 3 as of this message):');
		expect(joined).toContain('<note id="note-1" rev="3" title="ref">');
		expect(joined).toContain("the note body");

		const malformed = {
			id: "n2",
			role: "user",
			parts: [{ type: "data-note", data: { wrong: true } }],
		} as unknown as Message;
		const degraded = await build(entries([malformed]));
		expect(texts(degraded).join("\n")).toContain("attached note could not be rendered");
	});

	test("the injected authority re-check runs once and its fence propagates", async () => {
		const sentinel = new Error("fenced");
		let calls = 0;
		await expect(
			buildModelView(ctx, {
				entries: entries([user("u1", "hi")]),
				prior: [],
				current: null,
				partial: null,
				summarySeq: null,
				assertAuthority: () => {
					calls++;
					throw sentinel;
				},
			}),
		).rejects.toBe(sentinel);
		expect(calls).toBe(1);
	});
});

describe("reasoning origin (#417)", () => {
	let logDir: string | null = null;
	afterEach(() => {
		setLogFile(null);
		if (logDir !== null) rmSync(logDir, { recursive: true, force: true });
		logDir = null;
	});
	const dropMsg = "foreign reasoning dropped from the model view";
	const capture = (): string => {
		logDir = mkdtempSync(join(tmpdir(), "goblin-viewlog-"));
		const target = join(logDir, "goblin.log");
		setLogFile(target);
		return target;
	};
	const lines = (target: string): Record<string, unknown>[] =>
		readFileSync(target, "utf8")
			.split("\n")
			.filter((l) => l !== "")
			.map((l) => JSON.parse(l) as Record<string, unknown>);

	const asstReasoning = (id: string, model: string | undefined, text: string): Message => ({
		id,
		role: "assistant",
		...(model !== undefined ? { metadata: { model } } : {}),
		parts: [
			{
				type: "reasoning",
				text,
				providerMetadata: {
					codex: { itemId: "rs_1", replayScope: "s1", reasoningEncryptedContent: "C1" },
				},
			},
			{ type: "text", text: "the answer" },
		],
	});

	test("reasoning from the serving model replays with provider options intact", async () => {
		const view = await build(entries([asstReasoning("a1", "test/model-1", "chain of thought")]));
		const wire = JSON.stringify(view);
		expect(wire).toContain("chain of thought");
		expect(wire).toContain("reasoningEncryptedContent");
		const assistant = view.find((m) => m.role === "assistant");
		if (assistant === undefined) throw new Error("no assistant message in view");
		const content = assistant.content as Array<{
			type: string;
			text?: string;
			providerOptions?: unknown;
		}>;
		const reasoning = content.find((p) => p.type === "reasoning");
		expect(reasoning?.text).toBe("chain of thought");
		expect(reasoning?.providerOptions).toEqual({
			codex: { itemId: "rs_1", replayScope: "s1", reasoningEncryptedContent: "C1" },
		});
	});

	test("foreign reasoning drops; sibling text and tool parts stay", async () => {
		const target = capture();
		const foreign = {
			id: "a1",
			role: "assistant",
			metadata: { model: "other/model-2" },
			parts: [
				{ type: "reasoning", text: "foreign thinking" },
				{ type: "text", text: "still here" },
				{
					type: "tool-bash",
					toolCallId: "t1",
					state: "output-available",
					input: { command: "pwd" },
					output: "/workspace",
				},
			],
		} as unknown as Message;
		const view = await build(entries([foreign]));
		const wire = JSON.stringify(view);
		expect(wire).not.toContain("foreign thinking");
		expect(wire).not.toContain('"type":"reasoning"');
		expect(wire).toContain("still here");
		expect(wire).toContain("tool-call");
		expect(wire).toContain("tool-result");
		expect(wire).toContain("/workspace");
		const entry = lines(target).find((l) => l.msg === dropMsg);
		expect(entry).toMatchObject({
			level: "info",
			conversation: "dm:1",
			target: "test/model-1",
			messages: 1,
			parts: 1,
		});
	});

	test("unstamped assistant reasoning drops — origin cannot be proven", async () => {
		const view = await build(entries([asstReasoning("a1", undefined, "unstamped thinking")]));
		const wire = JSON.stringify(view);
		expect(wire).not.toContain("unstamped thinking");
		expect(wire).not.toContain('"type":"reasoning"');
		expect(texts(view)).toContain("the answer");
	});

	test("the recovery partial keeps its reasoning — a continuation never switches models", async () => {
		const partial = asstReasoning("p", undefined, "partial thinking");
		const view = await build(entries([user("u1", "q")]), [], null, partial);
		expect(JSON.stringify(view)).toContain("partial thinking");
	});

	test("a mid-step partial excludes inserts at its step-start count", async () => {
		const partial = {
			id: "p-inserts",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "first partial step" },
				{ type: "step-start" },
				{ type: "text", text: "second partial step" },
				{
					type: INSERTS_PART,
					data: {
						inserts: [
							{ step: 1, items: [{ kind: "text", text: "insert before cut" }] },
							{ step: 2, items: [{ kind: "text", text: "insert at cut" }] },
						],
					},
				},
			],
		} as unknown as Message;
		const view = await build(entries([user("u1", "question")]), [], null, partial);
		expect(texts(view)).toContain("insert before cut");
		expect(texts(view)).not.toContain("insert at cut");
	});

	test("a split foreign-model partial keeps reasoning in both slices", async () => {
		const partial = {
			id: "p-foreign-inserts",
			role: "assistant",
			metadata: { model: "other/model-2" },
			parts: [
				{ type: "step-start" },
				{ type: "reasoning", text: "first partial reasoning" },
				{ type: "text", text: "first partial answer" },
				{ type: "step-start" },
				{ type: "reasoning", text: "second partial reasoning" },
				{ type: "text", text: "second partial answer" },
				{
					type: INSERTS_PART,
					data: {
						inserts: [{ step: 1, items: [{ kind: "text", text: "[context: partial insert]" }] }],
					},
				},
			],
		} as unknown as Message;
		const view = await build(entries([user("u1", "question")]), [], null, partial);
		expect(view.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(texts(view)).toEqual([
			"question",
			"first partial reasoning",
			"first partial answer",
			"[context: partial insert]",
			"second partial reasoning",
			"second partial answer",
		]);
	});

	test("a history message sharing the partial's id is still filtered", async () => {
		const history = asstReasoning("p", "other/model-2", "foreign thinking");
		const partial = asstReasoning("p", undefined, "partial thinking");
		const view = await build(entries([user("u1", "q"), history]), [], null, partial);
		const wire = JSON.stringify(view);
		expect(wire).not.toContain("foreign thinking");
		expect(wire).toContain("partial thinking");
	});

	test("a foreign reasoning-file part drops like reasoning", async () => {
		const foreign = {
			id: "a1",
			role: "assistant",
			metadata: { model: "other/model-2" },
			parts: [
				{
					type: "reasoning-file",
					mediaType: "image/png",
					url: "https://example.com/secret-diagram.png",
				},
				{ type: "text", text: "kept text" },
			],
		} as Message;
		const view = await build(entries([foreign]));
		const wire = JSON.stringify(view);
		expect(wire).not.toContain("secret-diagram.png");
		expect(wire).toContain("kept text");
	});
});

describe("the steer variant", () => {
	test("one submit converts through the same gates — a gate-failed attachment degrades to its reference", async () => {
		const message = user("s1", "what is this");
		message.parts.unshift(
			attachmentPart({
				path: "/w/attachments/a.png",
				mediaType: "image/png",
				filename: "a.png",
				size: 9,
			}),
		);
		const view = await convertSteeredMessage(ctx, message);
		expect(view).toHaveLength(1);
		expect(texts(view)).toEqual([
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
			"what is this",
		]);
	});

	test("a steered data-note maps through the same text fence", async () => {
		const message = {
			id: "s1",
			role: "user",
			parts: [
				{
					type: "data-note",
					data: { id: "note-9", title: "t", rev: 1, body: "steered note", projectId: "p1" },
				},
			],
		} as unknown as Message;
		const view = await convertSteeredMessage(ctx, message);
		const joined = texts(view).join("\n");
		expect(joined).toContain('Attached note "t" (id note-9, rev 1');
		expect(joined).toContain("steered note");
	});

	test("an unconvertible submit throws — the poison-pill verdict is the caller's", async () => {
		const poison = {
			id: "poison",
			role: "user",
			parts: [
				{ type: "text", text: "read this" },
				{ type: "file", mediaType: "image/png", filename: "x.png", url: "not a url" },
			],
		} as unknown as Message;
		await expect(convertSteeredMessage(ctx, poison)).rejects.toThrow("Invalid URL");
	});
});

describe("inline chips in the model view", () => {
	let home: string | null = null;
	afterEach(() => {
		if (home !== null) rmSync(home, { recursive: true, force: true });
		home = null;
		delete process.env.GOBLIN_HOME;
	});
	const skillCtx: ViewContext = {
		convId: "dm:1",
		modelRef: "test/model-1",
		tools: {},
		modalities: undefined,
		carries: () => false,
		skillRef: (ref) =>
			"name" in ref
				? { name: ref.name, body: `SKILL BODY ${ref.name}` }
				: { name: "fetch", body: "TEMP BODY" },
	};
	const inlineMsg = {
		id: "u1",
		role: "user",
		parts: [
			{ type: "text", text: "look at " },
			{
				type: "data-attachment",
				data: {
					path: "/w/attachments/a.png",
					mediaType: "image/png",
					filename: "a.png",
					size: 9,
					inline: true,
				},
			},
			{ type: "text", text: " and " },
			{
				type: "data-attachment",
				data: {
					path: "/w/attachments/report.pdf",
					mediaType: "application/pdf",
					filename: "report.pdf",
					size: 99,
					inline: true,
				},
			},
			{ type: "text", text: " and " },
			{
				type: "data-note",
				data: {
					id: "note-1",
					title: "Budget",
					rev: 3,
					body: "the note body",
					projectId: null,
					inline: true,
				},
			},
			{ type: "text", text: " plus " },
			{ type: "data-skill", data: { name: "deploy", inline: true } },
			{ type: "text", text: " and " },
			{ type: "data-skill", data: { name: "deploy", inline: true } },
			{ type: "text", text: " please" },
		],
	} as unknown as Message;

	test("a flagged message folds to a text part, then the mentioned items in first-mention order (S2)", async () => {
		const view = await buildModelView(skillCtx, {
			entries: entries([inlineMsg]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"look at [image 1: a.png] and [file 1: report.pdf] and [note: Budget (id note-1)] plus [skill: deploy] and [skill: deploy] please",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
			"[file 1: report.pdf]",
			"[attachment: /w/attachments/report.pdf — application/pdf, 99 bytes. Read it with bash.]",
			'Attached note "Budget" (id note-1, rev 3 as of this message):\n<note id="note-1" rev="3" title="Budget">\nthe note body\n</note>',
			"[skill: deploy]",
		]);
	});

	test("the Claude prompt adapter renders the same order (S2)", async () => {
		const view = await buildModelView(skillCtx, {
			entries: entries([inlineMsg]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		const prompt = promptText(serializePrompt(view));
		expect(prompt).toContain(
			"look at [image 1: a.png] and [file 1: report.pdf] and [note: Budget (id note-1)] plus [skill: deploy] and [skill: deploy] please",
		);
		const firstImage = prompt.indexOf("[image 1: a.png]");
		const fileLabel = prompt.indexOf("[file 1: report.pdf]");
		const noteFence = prompt.indexOf("Attached note");
		const skillMarker = prompt.lastIndexOf("[skill: deploy]");
		expect([firstImage, fileLabel, noteFence, skillMarker].every((i) => i >= 0)).toBe(true);
		expect(firstImage).toBeLessThan(fileLabel);
		expect(fileLabel).toBeLessThan(noteFence);
		expect(noteFence).toBeLessThan(skillMarker);
	});

	test("an unflagged [text, image, note, skill] message renders exactly as before (S2)", async () => {
		const unflagged = {
			id: "u1",
			role: "user",
			parts: [
				{ type: "text", text: "see this" },
				attachmentPart({
					path: "/w/attachments/a.png",
					mediaType: "image/png",
					filename: "a.png",
					size: 9,
				}),
				{
					type: "data-note",
					data: { id: "note-1", title: "Budget", rev: 3, body: "the note body", projectId: null },
				},
				{ type: "data-skill", data: { name: "deploy" } },
			],
		} as unknown as Message;
		const view = await buildModelView(skillCtx, {
			entries: entries([unflagged]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"see this",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
			'Attached note "Budget" (id note-1, rev 3 as of this message):\n<note id="note-1" rev="3" title="Budget">\nthe note body\n</note>',
			"[skill: deploy]",
		]);
	});

	test("a repeated mention reuses its number and one attachment part rides per item (S2)", async () => {
		const repeated = {
			id: "u2",
			role: "user",
			parts: [
				{ type: "text", text: "a " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{ type: "text", text: " twice " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{ type: "text", text: "ok" },
			],
		} as unknown as Message;
		const view = await buildModelView(skillCtx, {
			entries: entries([repeated]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"a [image 1: a.png] twice [image 1: a.png]ok",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
		]);
	});

	test("two inline images keep first-mention numbering and materialized order (S2)", async () => {
		const twoImages = {
			id: "u-image-order",
			role: "user",
			parts: [
				{ type: "text", text: "compare " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 3,
						inline: true,
					},
				},
				{ type: "text", text: " with " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/b.jpg",
						mediaType: "image/jpeg",
						filename: "b.jpg",
						size: 4,
						inline: true,
					},
				},
			],
		} as unknown as Message;
		const view = await buildModelView(skillCtx, {
			entries: entries([twoImages]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"compare [image 1: a.png] with [image 2: b.jpg]",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 3 bytes. Read it with bash.]",
			"[image 2: b.jpg]",
			"[attachment: /w/attachments/b.jpg — image/jpeg, 4 bytes. Read it with bash.]",
		]);
	});

	test("a flagged message with only chips renders one fused text (S2)", async () => {
		const chipsOnly = {
			id: "u3",
			role: "user",
			parts: [
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{
					type: "data-note",
					data: {
						id: "note-1",
						title: "Budget",
						rev: 3,
						body: "the note body",
						projectId: null,
						inline: true,
					},
				},
			],
		} as unknown as Message;
		const view = await buildModelView(skillCtx, {
			entries: entries([chipsOnly]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"[image 1: a.png][note: Budget (id note-1)]",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
			'Attached note "Budget" (id note-1, rev 3 as of this message):\n<note id="note-1" rev="3" title="Budget">\nthe note body\n</note>',
		]);
	});

	test("a skill mentioned twice injects one body through the steer variant (S3)", async () => {
		const message = {
			id: "s9",
			role: "user",
			parts: [
				{ type: "text", text: "run " },
				{ type: "data-skill", data: { name: "deploy", inline: true } },
				{ type: "text", text: " then " },
				{ type: "data-skill", data: { name: "deploy", inline: true } },
				{ type: "text", text: " again" },
			],
		} as unknown as Message;
		const view = await convertSteeredMessage(skillCtx, message);
		const joined = texts(view).join("\n");
		expect(joined).toContain("run [skill: deploy] then [skill: deploy] again");
		expect(joined.split("SKILL BODY deploy").length - 1).toBe(1);
	});

	test("a steered flagged message mentions inline with the same labels (S3)", async () => {
		const message = {
			id: "s8",
			role: "user",
			parts: [
				{ type: "text", text: "check " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{ type: "text", text: " now" },
			],
		} as unknown as Message;
		const view = await convertSteeredMessage(skillCtx, message);
		expect(texts(view)).toEqual([
			"check [image 1: a.png] now",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
		]);
	});

	test("a loose unflagged image after inline chips rides last (S2)", async () => {
		const mixed = {
			id: "u4",
			role: "user",
			parts: [
				{ type: "text", text: "this " },
				{
					type: "data-attachment",
					data: {
						path: "/w/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{ type: "text", text: " plus a loose one" },
				attachmentPart({
					path: "/w/attachments/b.png",
					mediaType: "image/png",
					filename: "b.png",
					size: 8,
				}),
			],
		} as unknown as Message;
		const view = await buildModelView(skillCtx, {
			entries: entries([mixed]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual([
			"this [image 1: a.png] plus a loose one",
			"[image 1: a.png]",
			"[attachment: /w/attachments/a.png — image/png, 9 bytes. Read it with bash.]",
			"[attachment: /w/attachments/b.png — image/png, 8 bytes. Read it with bash.]",
		]);
	});

	test("an inline image reaches the Claude prompt as an image block (#1095)", async () => {
		const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
		home = mkdtempSync(join(tmpdir(), "goblin-view-attach-"));
		const path = join(home, "a.png");
		writeFileSync(path, bytes);
		const message: Message = {
			id: "u1095",
			role: "user",
			parts: [
				{ type: "text", text: "look" },
				attachmentPart({
					path,
					mediaType: "image/png",
					filename: "a.png",
					size: bytes.byteLength,
					inline: true,
				}),
			],
		};
		const view = await buildModelView(
			{ ...skillCtx, modalities: new Set(["text", "image"]), carries: () => true },
			{
				entries: entries([message]),
				prior: [],
				current: null,
				partial: null,
				summarySeq: null,
				assertAuthority: () => {},
			},
		);
		const prompt = serializePrompt(view);
		const images = prompt.blocks.filter((b) => b.kind === "image");
		expect(images).toEqual([
			{ kind: "image", mediaType: "image/png", data: Buffer.from(bytes).toString("base64") },
		]);
		expect(promptText(prompt)).not.toContain("[attachment: a.png]");
	});

	test("serializePrompt never cuts an emoji in half when it clips a tool result", () => {
		const prompt = promptText(serializePrompt([{
			role: "tool",
			content: [{ type: "tool-result", toolCallId: "t", toolName: "bash", output: { type: "text", value: `${"a".repeat(3_975)}\u{1F600}${"b".repeat(100)}` } }],
		}]));
		expect(prompt).toContain("characters truncated");
		expect(prompt.isWellFormed()).toBe(true);
	});

	test("serializePrompt decodes tagged file data and never fetches remote urls (#1095)", () => {
		const tagged: PromptMessage = {
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{
					type: "file",
					mediaType: "image/png",
					filename: "a.png",
					data: { type: "data", data: new Uint8Array([1, 2, 3]) },
				},
			],
		};
		const taggedPrompt = serializePrompt([tagged]);
		expect(taggedPrompt.blocks.filter((b) => b.kind === "image")).toEqual([
			{ kind: "image", mediaType: "image/png", data: "AQID" },
		]);
		const remote: PromptMessage = {
			role: "user",
			content: [
				{
					type: "file",
					mediaType: "image/png",
					filename: "a.png",
					data: { type: "url", url: new URL("https://example.com/a.png") },
				},
			],
		};
		const remotePrompt = serializePrompt([remote]);
		expect(remotePrompt.blocks.filter((b) => b.kind === "image")).toEqual([]);
		expect(promptText(remotePrompt)).toContain("[attachment: a.png]");
	});
});

describe("unfinished tool calls", () => {
	let logDir: string | null = null;
	afterEach(() => {
		setLogFile(null);
		if (logDir !== null) rmSync(logDir, { recursive: true, force: true });
		logDir = null;
	});
	const capture = (): string => {
		logDir = mkdtempSync(join(tmpdir(), "goblin-viewlog-"));
		const target = join(logDir, "goblin.log");
		setLogFile(target);
		return target;
	};
	const lines = (target: string): Record<string, unknown>[] =>
		readFileSync(target, "utf8")
			.split("\n")
			.filter((l) => l !== "")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	const historyDropMsg = "unfinished tool call in durable history — dropped from the model view";
	const partialDropMsg =
		"recovery partial ends on an unfinished tool call — dropped from the model view";

	test("a durable history call without its result is dropped and logged as a warning", async () => {
		const target = capture();
		const view = await build(
			entries([
				user("u1", "run pwd"),
				{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "text", text: "checking" },
						{
							type: "tool-bash",
							toolCallId: "t1",
							state: "input-available",
							input: { command: "pwd" },
						},
					],
				} as unknown as Message,
				user("u2", "hello?"),
			]),
		);
		expect(JSON.stringify(view)).not.toContain("tool-bash");
		expect(texts(view)).toContain("checking");
		const entry = lines(target).find((l) => l.msg === historyDropMsg);
		expect(entry).toMatchObject({ level: "warn", message: "a1", toolCalls: ["t1"] });
	});

	test("the recovery partial's dangling call drops at info — a crash mid-call is legitimate", async () => {
		const target = capture();
		const partial = {
			id: "p",
			role: "assistant",
			parts: [
				{ type: "text", text: "half an answ" },
				{
					type: "tool-bash",
					toolCallId: "t9",
					state: "input-streaming",
					input: { command: "pwd" },
				},
			],
		} as unknown as Message;
		const view = await build(
			entries([user("u1", "q"), asst("a1", "old answer")]),
			[],
			null,
			partial,
		);
		expect(JSON.stringify(view)).not.toContain("tool-bash");
		expect(texts(view)).toContain("half an answ");
		const entry = lines(target).find((l) => l.msg === partialDropMsg);
		expect(entry).toMatchObject({ level: "info", message: "p", toolCalls: ["t9"] });
		expect(lines(target).some((l) => l.level === "warn")).toBe(false);
	});

	test("a completed call+result pair converts whole and logs nothing", async () => {
		const target = capture();
		const view = await build(
			entries([
				user("u1", "run pwd"),
				{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "text", text: "checking" },
						{
							type: "tool-bash",
							toolCallId: "t1",
							state: "output-available",
							input: { command: "pwd" },
							output: "/workspace",
						},
					],
				} as unknown as Message,
			]),
		);
		const wire = JSON.stringify(view);
		expect(wire).toContain("tool-call");
		expect(wire).toContain("tool-result");
		expect(wire).toContain("/workspace");
		const dropLines = lines(target).filter(
			(l) => l.msg === historyDropMsg || l.msg === partialDropMsg,
		);
		expect(dropLines).toHaveLength(0);
	});

	test("the drop predicate matches the SDK filter — states it drops", async () => {
		const dropped: { state: string; preliminary?: boolean }[] = [
			{ state: "input-streaming" },
			{ state: "input-available" },
			{ state: "output-available", preliminary: true },
		];
		for (const s of dropped) {
			const m = {
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "tool-bash",
						toolCallId: "t1",
						state: s.state,
						preliminary: s.preliminary,
						input: { command: "pwd" },
						output: "/workspace",
					},
				],
			} as unknown as Message;
			expect(incompleteToolCallIds(m), s.state).toEqual(["t1"]);
			const wire = JSON.stringify(
				await convertToModelMessages([m], { tools: {}, ignoreIncompleteToolCalls: true }),
			);
			expect(wire.includes('"tool-call"'), s.state).toBe(false);
		}
	});

	test("the drop predicate matches the SDK filter — states it keeps", async () => {
		const kept: { state: string }[] = [{ state: "output-available" }, { state: "output-error" }];
		for (const s of kept) {
			const m = {
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "tool-bash",
						toolCallId: "t1",
						state: s.state,
						input: { command: "pwd" },
						output: "/workspace",
					},
				],
			} as unknown as Message;
			expect(incompleteToolCallIds(m), s.state).toEqual([]);
			const wire = JSON.stringify(
				await convertToModelMessages([m], { tools: {}, ignoreIncompleteToolCalls: true }),
			);
			expect(wire.includes('"tool-call"'), s.state).toBe(true);
		}
	});
});

describe("arrival stamp", () => {
	const stamped = (id: string, text: string, at: string): Message =>
		({
			id,
			role: "user",
			parts: [
				{ type: "text", text },
				{ type: "data-context", data: { at, surface: "telegram" } },
			],
		}) as Message;

	test("renders after the words, in history and when steered, byte-identically", async () => {
		const m = stamped("u1", "hi", "2026-11-06 14:32 -06:00");
		const view = await buildModelView(ctx, {
			entries: entries([m]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual(["hi", "[2026-11-06 14:32 -06:00 · telegram]"]);
		expect(await convertSteeredMessage(ctx, m)).toEqual(view);
	});

	test("failed calls saved before #1281 keep their old bytes", async () => {
		const dropped = "The model connection dropped (network). Check what finished before retrying.";
		const saved = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "tool-probe", toolCallId: "c1", state: "output-error", input: { q: "x" }, errorText: "fetch failed: file missing" },
				{ type: "step-start" },
				{ type: "dynamic-tool", toolName: "probe", toolCallId: "c2", state: "output-error", input: { q: ["network"] }, errorText: dropped },
				{ type: "step-start" },
				{ type: "tool-probe", toolCallId: "c3", state: "output-error", input: '{"q":"network', errorText: dropped },
				{ type: "step-start" },
				{ type: "text", text: "done", state: "done" },
			],
		} as unknown as Message;
		const exchange = (toolCallId: string, input: unknown, value: string) => [
			{ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "probe", input }] },
			{ role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "probe", output: { type: "error-text", value } }] },
		];
		const view = await build(entries([user("u1", "start"), saved]));
		expect(JSON.stringify(view.slice(1))).toBe(
			JSON.stringify([
				...exchange("c1", { q: "x" }, "fetch failed: file missing"),
				...exchange("c2", { q: ["network"] }, dropped),
				...exchange("c3", '{"q":"network', dropped),
				{ role: "assistant", content: [{ type: "text", text: "done" }] },
			]),
		);
	});

	test("an unstamped old row stays unstamped", async () => {
		const view = await buildModelView(ctx, {
			entries: entries([user("u1", "old")]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			assertAuthority: () => {},
		});
		expect(texts(view)).toEqual(["old"]);
	});
});

describe("content the operator did not type", () => {
	test.each([
		["a handover card", { type: HANDOVER_PART, data: {} }],
		["a file", { type: "file", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" }],
		["a call to a tool this chat does not have", { type: "tool-gone", toolCallId: "c1", state: "output-available", input: {}, output: "x" }],
		["a dynamic call to a tool this chat does not have", { type: "dynamic-tool", toolName: "gone", toolCallId: "c2", state: "output-available", input: {}, output: "x" }],
		["a note that cannot be read", { type: "data-note", data: { id: "n1" } }],
	])("%s marks the chat untrusted before the model reads it", async (_name, part) => {
		const message = { id: "m1", role: "user", parts: [part] } as unknown as Message;
		const marked: string[][] = [];
		await build(entries([message]), [], null, null, null, { markUntrustedInput: (o) => marked.push(o) });
		expect(marked).toHaveLength(1);
		marked.length = 0;
		await convertSteeredMessage({ ...ctx, markUntrustedInput: (o) => marked.push(o) }, message);
		expect(marked).toHaveLength(1);
	});

	test("is passed through the role-marker guard wherever it enters the prompt", async () => {
		const guard = (text: string) => `<guarded>${text}</guarded>`;
		const history = entries([
			{ id: "s1", role: "system", parts: [{ type: "text", text: "system words" }] },
			{ id: "w1", role: "user", metadata: { goblinOrigin: "wake" }, parts: [{ type: "text", text: "wake words" }] },
			{
				id: "n1",
				role: "user",
				parts: [{ type: "data-note", data: { id: "note", title: "t", rev: 1, body: "note words", projectId: null } }],
			},
			{ id: "p1", role: "user", parts: [{ type: "data-chat-note-notices", data: { text: "pin words", noteIds: ["note"] } }] },
			{ id: "k1", role: "user", parts: [{ type: "data-skill", data: { name: "brew" } }] },
			{ id: "d1", role: "user", parts: [{ type: "data-ask-dismissals", data: { text: "dismissal words", askIds: [1], otherChat: false } }] },
		] as unknown as Message[]);
		const view = await buildModelView(
			{ ...ctx, quoteForeign: guard, skillRef: () => ({ name: "brew", body: "skill words" }) },
			{ entries: history, prior: [], current: null, partial: null, summarySeq: null, ownedSeqs: [5], assertAuthority: () => {} },
		);
		const prompt = texts(view).join("\n");
		for (const words of ["system words", "wake words", "note words", "pin words", "dismissal words", "skill words"]) {
			const at = prompt.indexOf(words);
			expect(prompt.lastIndexOf("<guarded>", at)).toBeGreaterThan(prompt.lastIndexOf("</guarded>", at));
		}
	});

	test("a compaction summary reports where it came from", async () => {
		const seen: string[] = [];
		const summary = summaryMessage(
			{
				boundarySeq: 1,
				summary: "earlier talk",
				summaryEligible: true,
				split: null,
				tokensBefore: 0,
				model: "m",
				createdAt: "",
				tailEvents: null,
			},
			"c1",
		);
		await build(entries([summary]), [], null, null, 1, {
			summarySource: { id: summary.id, key: "summary-1", bytes: "earlier talk" },
			onSource: (_kind, key) => seen.push(key),
		});
		expect(seen).toEqual(["summary-1"]);
	});

	test("an empty memory recall does not mark the chat untrusted", async () => {
		const marked: string[][] = [];
		await build(entries([user("u1", "hi")]), [{ anchorSeq: 1, content: "  \n", sourceIds: [] }], null, null, null, {
			markUntrustedInput: (o) => marked.push(o),
		});
		expect(marked).toEqual([]);
	});

	test("an ask dismissal notice renders as text, and only a malformed or foreign one marks the chat untrusted", async () => {
		const text = '[The operator closed your question "When?" with "No answer needed". It no longer waits for an answer.]';
		const good = { type: "data-ask-dismissals", data: { text, askIds: [1], otherChat: false } };
		const foreign = { type: "data-ask-dismissals", data: { text, askIds: [1], otherChat: true } };
		const malformed = { type: "data-ask-dismissals", data: { text } };
		const cases: [unknown, string[][]][] = [
			[good, []],
			[foreign, [["ask-dismissal"]]],
			[malformed, [["ask-dismissal"]]],
		];
		for (const [part, expected] of cases) {
			const marked: string[][] = [];
			const view = await build(
				entries([{ id: "m1", role: "user", parts: [part] } as unknown as Message]),
				[], null, null, null,
				{ markUntrustedInput: (o) => marked.push(o) },
			);
			expect(marked).toEqual(expected);
			if (expected.length === 0) expect(texts(view)).toEqual([text]);
		}
	});
});

describe("parts only one provider understands", () => {
	const searched: Message = {
		id: "a1",
		role: "assistant",
		parts: [
			{ type: "tool-web_search", toolCallId: "ws1", state: "output-available", input: {}, output: {}, providerExecuted: true },
		],
	} as unknown as Message;

	test("a provider's own search calls leave the view, with no empty reply left behind", async () => {
		const view = await build(entries([user("u1", "look it up"), searched, user("u2", "thanks")]));
		expect(view.filter((m) => m.role === "assistant" || m.role === "tool")).toEqual([]);
		const kept = await build(entries([user("u1", "look it up"), searched]), [], null, null, null, {
			keepProviderExecuted: true,
		});
		expect(JSON.stringify(kept)).toContain("ws1");
	});
});

describe("the order of rows around a reply", () => {
	const notice = (id: string, text: string): Message => ({ id, role: "system", parts: [{ type: "text", text }] });
	const ordered = (id: string, seen: number[], missed: number[]): Message => ({
		id,
		role: "assistant",
		metadata: { promptOrder: { seen, missed } },
		parts: [{ type: "text", text: id }],
	});

	test("history stored before replies recorded their order keeps its exact prompt", async () => {
		const { events, prompt } = storedHistory as unknown as {
			events: { seq: number; anchorSeq: number | null; message: Message }[];
			prompt: PromptMessage[];
		};
		const store = openStore(tmpDb("goblin-view-order-"));
		try {
			const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			for (const { seq, anchorSeq, message } of events) {
				const data = JSON.stringify({ v: 1, message });
				expect(store.append(conv.id, [message], anchorSeq === null ? {} : { anchorSeq })).toEqual([seq]);
				store.db.run("UPDATE events SET data = ? WHERE conversation_id = ? AND seq = ?", [
					data, conv.id, seq,
				]);
			}
			const before = JSON.stringify(prompt);
			expect(JSON.stringify(await build(store.modelEntries(conv.id)))).toBe(before);
			const next = store.append(conv.id, [user("later", "a later question")])[0]!;
			const joined = store.append(conv.id, [notice("n", "missed"), user("joined", "joined")])[1]!;
			store.append(conv.id, [ordered("later reply", [], [joined - 1])], { anchorSeq: joined });
			const after = await build(store.modelEntries(conv.id));
			expect(next).toBe(events.length + 1);
			expect(JSON.stringify(after.slice(0, prompt.length - 1))).toBe(JSON.stringify(prompt.slice(0, -1)));
			const merged = after[prompt.length - 1]!.content;
			expect(JSON.stringify((merged as unknown[]).slice(0, 1))).toBe(JSON.stringify(prompt.at(-1)!.content));
			expect(texts(after).slice(-2)).toEqual(["later reply", "[system event: missed]"]);
		} finally {
			store.close();
		}
	});

	test("a row two replies did not see comes after both", async () => {
		const view = await build([
			{ seq: 1, message: user("u1", "one") },
			{ seq: 2, message: notice("n", "waited") },
			{ seq: 3, message: user("u3", "joined") },
			{ seq: 4, message: ordered("first reply", [], [2]) },
			{ seq: 5, message: user("u5", "two") },
			{ seq: 6, message: ordered("second reply", [], [2]) },
		]);
		expect(texts(view)).toEqual(["one", "joined", "first reply", "two", "second reply", "[system event: waited]"]);
	});

	test("a fold that cuts inside a reply still holds the row that reply did not see", async () => {
		const view = await build(
			[
				{ seq: 1, message: user("u1", "one") },
				{ seq: 2, message: notice("n", "waited") },
				{ seq: 3, message: user("u3", "joined") },
			],
			[],
			null,
			ordered("first half", [], [2]),
		);
		expect(texts(view)).toEqual(["one", "joined", "first half", "[system event: waited]"]);
	});

	test("a summary stays first when it stands for a row the reply did not see", async () => {
		const view = await build([
			{ seq: 2, message: { ...user("s", "the summary"), id: compactionSummaryId(2) } },
			{ seq: 3, message: user("u3", "joined") },
			{ seq: 4, message: ordered("reply", [], [2]) },
		], [], null, null, 2);
		expect(texts(view)).toEqual(["the summary", "joined", "reply"]);
	});

	test("a display-only file still marks the chat, though the model reads nothing of it", async () => {
		const marked: string[][] = [];
		const file = {
			id: "media",
			role: "assistant",
			metadata: DISPLAY_ONLY,
			parts: [
				{ type: "data-attachment", data: { path: "/a/cat.png", mediaType: "image/png", filename: "cat.png", size: 1 } },
				{ type: "text", text: "a red cat" },
			],
		} as unknown as Message;
		const view = await build(entries([user("u1", "draw"), file]), [], null, null, null, {
			markUntrustedInput: (origins) => marked.push(origins),
		});
		expect(texts(view)).toEqual(["draw"]);
		expect(marked).toEqual([["attachment"]]);
	});
});

describe("Codex tool changes", () => {
	test("a pending change sits before a resumed partial, where the landed reply keeps it", async () => {
		const change: ToolChange = { added: [declaration("y")], removed: [] };
		const landedFirst: Message = {
			id: "a1", role: "assistant",
			parts: [toolStamp({ added: [declaration("x")], removed: [] }), { type: "text", text: "a1" }],
		};
		const partial: Message = {
			id: "a2", role: "assistant",
			parts: [
				{ type: INSERTS_PART, data: { inserts: [{ step: 0, items: [{ kind: "text", text: "note" }] }] } } as Message["parts"][number],
				{ type: "step-start" }, { type: "text", text: "step one" },
				{ type: "step-start" }, { type: "text", text: "step two" },
			],
		};
		const history = () => structuredClone([user("u1", "a"), landedFirst, user("u2", "b")]);
		const codex = { ...ctx, toolsInInput: true };
		const view = { prior: [], current: null, summarySeq: null, assertAuthority: () => {} };
		const pending = { ...codex, pendingToolChange: change };
		const resumed = await buildModelView(pending, {
			...view, entries: entries(history()), partial, partialResumes: true, partialInsertLimit: Number.POSITIVE_INFINITY,
		});
		const landed = await buildModelView(codex, {
			...view, entries: entries([...history(), { ...partial, parts: [toolStamp(change), ...partial.parts] }]), partial: null,
		});
		expect(JSON.stringify(resumed)).toBe(JSON.stringify(landed));
		const cutHistory = await buildModelView(pending, { ...view, entries: entries(history()), partial });
		expect(JSON.stringify(cutHistory.at(-1))).toContain(ADDITIONAL_TOOLS_PREFIX);
	});

	test("a tool that came back, or was redefined, is not reported as gone", async () => {
		const stamped = (id: string, change: ToolChange): Message => ({
			id,
			role: "assistant",
			parts: [toolStamp(change), { type: "text", text: id }],
		});
		const view = await build(
			entries([
				user("u1", "a"),
				stamped("a1", { added: [declaration("x"), declaration("y")], removed: [] }),
				user("u2", "b"),
				stamped("a2", { added: [], removed: ["x"] }),
				user("u3", "c"),
				stamped("a3", { added: [declaration("x", "back")], removed: [] }),
				user("u4", "d"),
				stamped("a4", { added: [declaration("y", "new y")], removed: ["y"] }),
			]),
			[],
			null,
			null,
			null,
			{ toolsInInput: true },
		);
		const notes = view.filter((m) => m.role === "system").map((m) => m.content as string);
		const after = notes.slice(notes.findIndex((note) => note.includes('"back"')) - 1);
		expect(after.length).toBeGreaterThan(2);
		expect(after.filter((note) => !note.startsWith(ADDITIONAL_TOOLS_PREFIX))).toEqual([
			INCREMENTAL_TOOLS_NOTICE,
			INCREMENTAL_TOOLS_NOTICE,
		]);
	});
});
