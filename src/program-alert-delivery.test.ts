import { describe, expect, test } from "bun:test";
import { LITTLE_GOBLIN_BOT_ID } from "./bots.ts";
import { appAddress } from "./conversation-address.ts";
import { deliverProgramAlerts, postProgramNotice } from "./program-alert-delivery.ts";
import { openPrograms } from "./programs.ts";
import { openSources } from "./sources.ts";
import { openStore } from "./conversation.ts";
import type { Config } from "./config-schema.ts";
import { openAppPush } from "./app-push.ts";
import { tmpDb, useHome, waitUntil } from "./testkit.ts";

const config = {
	providers: {},
	model: "zai/m",
	tts: false,
	favorites: [],
	modelFallbacks: [],
	thinking: "medium",
	operators: [1],
	allowedUsers: [1],
	telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
} as Config;

function rig() {
	useHome("goblin-alert-delivery-");
	const path = tmpDb();
	const programs = openPrograms(path);
	const store = openStore(path);
	const sources = openSources(store.db);
	const bot = store.bots.create(
		{ id: "33333333-3333-4333-8333-333333333333", name: "Gardener", instructions: "", folder: "/tmp", model: null, thinking: null, createdAt: new Date() },
		{ model: "zai/m", thinking: "medium" },
	);
	const program = programs.create(
		{ name: "watering", cron: "* * * * *", charter: "c", address: { target: bot.mainConversationId }, runMode: "chat" },
		new Date(Date.now() - 5 * 60_000),
	);
	const emitted: string[] = [];
	const pushed: { conversationId: string; key: string }[] = [];
	const deliver = (publicUrl?: string) => deliverProgramAlerts({
		store,
		sources,
		config: () => ({ ...config, ...(publicUrl === undefined ? {} : { publicUrl }) }),
		emitHistory: (id) => emitted.push(id),
		push: {
			oweNotice: (id, notice) => void pushed.push({ conversationId: id, key: notice.key }),
			sendOwedNotices: () => Promise.resolve(),
		},
	});
	function finishRun(reply: string, at = new Date()) {
		const id = programs.runs.start(program.id, at, at);
		programs.runs.report(id, "done", null, at);
		programs.runs.finish(id, "turn_completed", at, reply);
		return id;
	}
	const sideChat = (id: string) => {
		const chat = store.resolve(appAddress(id), "/w");
		store.bots.attachSideChat(chat.id, LITTLE_GOBLIN_BOT_ID);
		return chat;
	};
	const createProgram = (
		target: string,
		name = "watering",
		runMode: "chat" | "fresh" = "fresh",
	) =>
		programs.create(
			{ name, cron: "* * * * *", charter: "c", address: { target }, runMode },
			new Date(Date.now() - 5 * 60_000),
		);
	function freshRun(
		programId: number,
		opts: {
			at?: Date;
			message?: string;
			outcome?: "done" | "no_change" | "blocked" | "needs_operator";
			reason?: string | null;
			status?: "turn_completed" | "turn_failed" | "interrupted";
		} = {},
	) {
		const at = opts.at ?? new Date();
		const id = programs.runs.start(programId, at, at);
		const runChat = store.resolve(appAddress(`run-${id}`), "/w");
		const target = programs.get(programId)?.target;
		const membership = target === undefined ? null : store.bots.membership(target);
		if (membership !== null) store.bots.attachSideChat(runChat.id, membership.botId);
		programs.runs.attachConversation(id, runChat.id);
		if (opts.outcome !== undefined) {
			const reason =
				opts.reason === undefined ? (opts.outcome === "no_change" ? null : "checked") : opts.reason;
			programs.runs.report(id, opts.outcome, reason, at, opts.message ?? null);
		}
		programs.runs.finish(id, opts.status ?? "turn_completed", at);
		return { id, runChat };
	}
	const texts = (conversationId: string) =>
		store.history(conversationId).flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
	return {
		store,
		sources,
		programs,
		bot,
		program,
		emitted,
		pushed,
		deliver,
		finishRun,
		sideChat,
		createProgram,
		freshRun,
		texts,
	};
}

test("an alert whose push the process did not live to send rings at the next start", async () => {
	const r = rig();
	const sent: string[] = [];
	const start = () => openAppPush(r.store.db, {
		auth: { has: () => true, resolve: () => Promise.resolve(JSON.stringify({ publicKey: "public", privateKey: "private" })) },
		store: r.store,
		subject: () => "mailto:goblin@example.test",
		send: async (_subscription, payload) => {
			sent.push(payload);
			return { statusCode: 201, body: "", headers: {} };
		},
	});
	const deliver = (push: ReturnType<typeof start>) =>
		deliverProgramAlerts({ store: r.store, sources: r.sources, config: () => config, emitHistory: () => {}, push });
	const first = start();
	await first.register({ endpoint: "https://push.example.test/device", keys: { p256dh: "p", auth: "a" } }, null);
	const chat = r.sideChat("own");
	const { id } = r.freshRun(r.createProgram(chat.id).id, { status: "turn_failed" });
	first.stop();
	deliver(first);
	expect(r.texts(chat.id)).toHaveLength(1);
	expect(sent).toEqual([]);

	const next = start();
	deliver(next);
	await waitUntil(() => sent.length === 1, "the push went out");
	deliver(next);
	await next.sendOwedNotices();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain(`program-run:${id}`);
	expect(r.texts(chat.id)).toHaveLength(1);
	next.stop();
});

describe("a notice about a program, posted outside any run", () => {
	const post = (r: ReturnType<typeof rig>, programId: number) =>
		postProgramNotice(
			{ store: r.store, config: () => config, emitHistory: (id) => r.emitted.push(id) },
			programId,
			(label) => `check for ${label} fails`,
		);

	test("it lands in the program's own chat and names the program", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const chat = r.sideChat("own");
		const program = r.createProgram(chat.id, "bank watch");
		post(r, program.id);
		expect(r.texts(chat.id)).toEqual([`check for program "bank watch" (#${program.id}) fails`]);
		expect(r.texts(roll.id)).toEqual([]);
		expect(r.emitted).toEqual([chat.id]);
	});

	test("a program made in an older roll posts in the newest one", () => {
		const r = rig();
		const first = r.store.rollApp(config);
		const program = r.createProgram(first.id, "bank watch");
		const second = r.store.rollApp(config);
		post(r, program.id);
		expect(r.texts(first.id)).toEqual([]);
		expect(r.texts(second.id)).toHaveLength(1);
	});

	test("a custom bot's, archived or deleted chat sends it to the Rolling chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const archived = r.sideChat("archived");
		const inArchived = r.createProgram(archived.id, "bank watch");
		r.store.setMeta(archived.id, { archived: true });
		const inDeleted = r.createProgram(r.sideChat("live").id, "bills");
		r.store.db.run("UPDATE programs SET target = 'app/gone' WHERE id = ?", [inDeleted.id]);
		for (const id of [r.program.id, inArchived.id, inDeleted.id]) post(r, id);
		expect(r.texts(roll.id)).toEqual([
			`check for Gardener's program "watering" (#${r.program.id}) fails`,
			`check for program "bank watch" (#${inArchived.id}) fails`,
			`check for program #${inDeleted.id} fails`,
		]);
	});

	test("a program in a chat kept off the record is not named, and a deleted one says nothing", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.setMeta(r.program.target, { memoryExcluded: true });
		post(r, r.program.id);
		r.programs.remove(r.program.id);
		post(r, r.program.id);
		expect(r.texts(roll.id)).toEqual([`check for program #${r.program.id} fails`]);
	});
});

describe("bot report delivery", () => {
	test("the report lands in the newest Rolling chat, even if it rolled after the run", () => {
		const r = rig();
		const first = r.store.rollApp(config);
		r.finishRun("Watered.");
		const second = r.store.rollApp(config);
		r.deliver();
		expect(r.texts(first.id)).toEqual([]);
		expect(r.texts(second.id)).toEqual([expect.stringContaining("**Gardener · watering:**\n\nWatered.")]);
		expect(r.emitted).toEqual([second.id]);
		expect(r.pushed).toEqual([]);
	});

	test("only a report notice carries the flag the app draws as a report", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.finishRun("Watered.");
		const failed = r.programs.runs.start(r.program.id, new Date(Date.now() + 120_000), new Date());
		r.programs.runs.finish(failed, "turn_failed", new Date());
		r.deliver();
		const flags = r.store.history(roll.id).map((m) => ({
			report: (m.metadata as { botReport?: boolean } | undefined)?.botReport === true,
			text: m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
		}));
		expect(flags).toEqual([
			{ report: true, text: expect.stringContaining("**Gardener · watering:**\n\nWatered.") },
			{ report: false, text: expect.stringContaining("failed during execution") },
		]);
	});

	test("a run that read outside content marks the Rolling chat from its notice onward", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.append(roll.id, [{ id: "earlier", role: "user", parts: [{ type: "text", text: "hi" }] }]);
		r.finishRun("Clean.");
		r.deliver();
		expect(r.sources.isMarked(roll.id)).toBe(false);
		r.sources.markConversation(r.bot.mainConversationId, ["web:example.com"]);
		r.finishRun("Dirty.", new Date(Date.now() + 60_000));
		r.deliver();
		expect(r.sources.isMarked(roll.id)).toBe(true);
		expect(r.sources.originsOf(roll.id)).toEqual(["bot-report", "web:example.com"]);
		const entries = r.store.db
			.query<{ seq: number }, [string]>("SELECT MAX(seq) AS seq FROM events WHERE conversation_id = ?")
			.get(roll.id)!;
		expect(r.sources.historyTrusted(roll.id, entries.seq)).toBe(false);
		expect(r.sources.historyTrusted(roll.id, 1)).toBe(true);
	});

	test("a report that shows nothing leaves the Rolling chat unmarked", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.sources.markConversation(r.bot.mainConversationId, ["web:example.com"]);
		r.store.setMeta(r.bot.mainConversationId, { memoryExcluded: true });
		r.finishRun("Hidden.");
		r.deliver();
		expect(r.sources.isMarked(roll.id)).toBe(false);
		expect(r.texts(roll.id)).toEqual([]);
	});
});

describe("program alert destination", () => {
	test("a fresh run's message lands in the program's own side chat", () => {
		const r = rig();
		const side = r.sideChat("side");
		const roll = r.store.rollApp(config);
		const program = r.createProgram(side.id);
		const { id } = r.freshRun(program.id, { outcome: "done", message: "Watered the plants" });
		r.deliver();
		expect(r.texts(side.id)).toEqual([expect.stringContaining("**watering:** Watered the plants")]);
		expect(r.texts(roll.id)).toEqual([]);
		expect(r.emitted).toEqual([side.id]);
		expect(r.pushed).toEqual([{ conversationId: side.id, key: `program-run:${id}` }]);
	});

	test("a needs-operator notice records its chat and message, and deleting the chat clears them", () => {
		const r = rig();
		const side = r.sideChat("side");
		const program = r.createProgram(side.id);
		const { id } = r.freshRun(program.id, { outcome: "needs_operator", message: "Please approve the watering" });
		r.deliver();
		const notice = r.programs.runs.get(id)?.notice;
		expect(notice).not.toBeNull();
		expect(notice?.conversationId).toBe(side.id);
		const message = r.store.history(side.id).find((entry) =>
			entry.parts.some((part) => part.type === "text" && part.text.includes("Please approve the watering")),
		);
		expect(message).toBeDefined();
		expect(notice?.messageId).toBe(message?.id);
		r.store.deleteConversation(side.id);
		expect(r.programs.runs.get(id)?.notice).toBeNull();
		expect(r.programs.runs.get(id)).not.toBeNull();
	});

	test("a fresh run's blocked and failed notices land in the program's own side chat", () => {
		const r = rig();
		const side = r.sideChat("side");
		const roll = r.store.rollApp(config);
		const program = r.createProgram(side.id);
		const at = new Date();
		r.freshRun(program.id, { at, outcome: "blocked", reason: "No access" });
		r.freshRun(program.id, { at: new Date(at.getTime() + 60_000), status: "turn_failed" });
		r.deliver();
		const texts = r.texts(side.id);
		expect(texts).toHaveLength(2);
		expect(texts[0]).toContain("reported a blocker");
		expect(texts[1]).toContain("failed during execution");
		expect(r.texts(roll.id)).toEqual([]);
		expect(r.emitted).toEqual([side.id]);
	});

	test("a deleted or archived side chat falls back to the Rolling chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const deleted = r.sideChat("deleted-side");
		const deletedProgram = r.createProgram(deleted.id, "gone");
		r.freshRun(deletedProgram.id, { outcome: "done", message: "For the deleted chat" });
		r.store.deleteConversation(deleted.id);
		r.deliver();
		expect(r.texts(roll.id)).toEqual([
			expect.stringContaining("Program gone moved here because its chat was deleted."),
			expect.stringContaining("For the deleted chat"),
		]);
		expect(r.emitted).toEqual([roll.id]);

		const archived = r.sideChat("archived-side");
		const archivedProgram = r.createProgram(archived.id, "archived");
		r.freshRun(archivedProgram.id, { outcome: "done", message: "For the archived chat" });
		r.store.setMeta(archived.id, { archived: true });
		r.emitted.length = 0;
		r.deliver();
		expect(r.texts(roll.id)).toHaveLength(3);
		expect(r.texts(archived.id)).toEqual([]);
		expect(r.emitted).toEqual([roll.id]);
	});

	test("a program pinned to an old roll posts in the newest roll", () => {
		const r = rig();
		const old = r.store.rollApp(config);
		const newest = r.store.rollApp(config);
		const program = r.createProgram(old.id, "rolling", "chat");
		const at = new Date();
		const id = r.programs.runs.start(program.id, at, at);
		r.programs.runs.finish(id, "turn_failed", at);
		r.deliver();
		expect(r.texts(old.id)).toEqual([]);
		expect(r.texts(newest.id)).toEqual([expect.stringContaining("failed during execution")]);
		expect(r.emitted).toEqual([newest.id]);
	});

	test("a custom bot's fresh run keeps its notices in the Rolling chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const program = r.createProgram(r.bot.mainConversationId, "bot fresh", "fresh");
		r.freshRun(program.id, { outcome: "done", message: "Bot news" });
		r.freshRun(program.id, { at: new Date(Date.now() + 60_000), status: "turn_failed" });
		r.deliver();
		const texts = r.texts(roll.id);
		expect(texts).toHaveLength(2);
		expect(texts[0]).toContain("Bot news");
		expect(texts[1]).toContain("failed during execution");
		expect(r.texts(r.bot.mainConversationId)).toEqual([]);
	});

	test("a private bot's program says only that it has news, with a link to the run", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.setMeta(r.bot.mainConversationId, { memoryExcluded: true });
		const program = r.createProgram(r.bot.mainConversationId, "secret job");
		const { id } = r.freshRun(program.id, { outcome: "done", message: "Zanzibar is ready" });
		r.deliver("https://g.example");
		expect(r.texts(roll.id)).toEqual([
			`Program #${program.id} has news.\n\n[Open the run's chat](https://g.example/app/c/run-${id})`,
		]);
		expect(r.store.searchHistory("zanzibar", 10)).toEqual([]);
		expect(r.pushed).toEqual([{ conversationId: roll.id, key: `program-run:${id}` }]);
	});

	test.each(["blocked", "needs_operator"] as const)("a private bot's %s run keeps its message out too", (outcome) => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.setMeta(r.bot.mainConversationId, { memoryExcluded: true });
		const program = r.createProgram(r.bot.mainConversationId);
		r.freshRun(program.id, { outcome, message: "Zanzibar is ready" });
		r.deliver();
		expect(r.texts(roll.id)).toHaveLength(1);
		expect(r.texts(roll.id)[0]).toContain(`Program #${program.id} `);
		expect(r.texts(roll.id)[0]).not.toContain("Zanzibar");
	});

	test("a run chat turned private by itself keeps its message out of the main chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const program = r.createProgram(r.bot.mainConversationId);
		const { runChat } = r.freshRun(program.id, { outcome: "done", message: "Zanzibar is ready" });
		r.store.setMeta(runChat.id, { memoryExcluded: true });
		r.deliver();
		expect(r.texts(roll.id)[0]).toContain("has news.");
		expect(r.texts(roll.id)[0]).not.toContain("Zanzibar");
	});

	test("a private run chat deleted before its notice keeps its message out of the main chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const program = r.createProgram(r.bot.mainConversationId);
		const { runChat } = r.freshRun(program.id, { outcome: "done", message: "Zanzibar is ready" });
		r.store.setMeta(runChat.id, { memoryExcluded: true });
		r.store.deleteConversation(runChat.id);
		r.deliver();
		expect(r.texts(roll.id)).toHaveLength(1);
		expect(r.texts(roll.id)[0]).toContain("has news.");
		expect(r.texts(roll.id)[0]).not.toContain("Zanzibar");
	});

	test("a private side chat still gets its own program's message", () => {
		const r = rig();
		const side = r.sideChat("side");
		const roll = r.store.rollApp(config);
		r.store.setMeta(side.id, { memoryExcluded: true });
		const program = r.createProgram(side.id);
		const { runChat } = r.freshRun(program.id, { outcome: "done", message: "Zanzibar is ready" });
		r.store.setMeta(runChat.id, { memoryExcluded: true });
		r.deliver();
		expect(r.texts(side.id)[0]).toContain("Zanzibar is ready");
		expect(r.texts(roll.id)).toEqual([]);
		expect(r.store.searchHistory("zanzibar", 10)).toEqual([]);
	});

	test("two side-chat programs delivered together emit and ring each chat", () => {
		const r = rig();
		const first = r.sideChat("first-side");
		const second = r.sideChat("second-side");
		const firstProgram = r.createProgram(first.id, "first");
		const secondProgram = r.createProgram(second.id, "second");
		const firstRun = r.freshRun(firstProgram.id, { outcome: "done", message: "First news" });
		const secondRun = r.freshRun(secondProgram.id, { outcome: "done", message: "Second news" });
		r.deliver();
		expect(r.texts(first.id)).toEqual([expect.stringContaining("First news")]);
		expect(r.texts(second.id)).toEqual([expect.stringContaining("Second news")]);
		expect(r.emitted).toEqual([first.id, second.id]);
		expect(r.pushed).toEqual([
			{ conversationId: first.id, key: `program-run:${firstRun.id}` },
			{ conversationId: second.id, key: `program-run:${secondRun.id}` },
		]);
	});

	test("a side-chat notice does not start a Rolling chat", () => {
		const r = rig();
		const side = r.sideChat("side");
		const program = r.createProgram(side.id);
		r.freshRun(program.id, { outcome: "done", message: "Only in side" });
		r.deliver();
		expect(r.texts(side.id)).toEqual([expect.stringContaining("Only in side")]);
		expect(r.store.currentAppRoll()).toBeNull();
		expect(r.store.appRollChain(5)).toEqual([]);
		expect(r.emitted).toEqual([side.id]);
	});

	test("a Telegram program's failure goes to the Rolling chat", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const program = r.programs.create(
			{
				name: "telegram",
				cron: "* * * * *",
				charter: "c",
				address: { chatId: -100, threadId: 7 },
				runMode: "chat",
			},
			new Date(Date.now() - 5 * 60_000),
		);
		const at = new Date();
		const id = r.programs.runs.start(program.id, at, at);
		r.programs.runs.finish(id, "turn_failed", at);
		r.deliver();
		expect(r.texts(roll.id)).toEqual([expect.stringContaining("failed during execution")]);
		expect(r.emitted).toEqual([roll.id]);
	});
});

describe("notices that must not be lost, doubled or say too much", () => {
	function telegramProgram(r: ReturnType<typeof rig>, name = "telegram") {
		return r.programs.create(
			{ name, cron: "* * * * *", charter: "c", address: { chatId: 1, threadId: null } },
			new Date(Date.now() - 5 * 60_000),
		);
	}
	function failedRun(r: ReturnType<typeof rig>, programId: number) {
		const at = new Date();
		const id = r.programs.runs.start(programId, at, at);
		r.programs.runs.finish(id, "turn_failed", at);
		return id;
	}

	test("a Telegram program's notice goes to the app, not into the Telegram history nobody sees there", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const telegram = r.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		failedRun(r, telegramProgram(r).id);
		r.deliver();
		expect(r.texts(roll.id)).toEqual([expect.stringContaining("failed during execution")]);
		expect(r.texts(telegram.id)).toEqual([]);
	});

	test("an off-the-record Telegram chat keeps the program's name out after its history rolls", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const rolled = r.store.rollDm(1, "/w");
		expect(rolled.id).toBe("dm:1:1");
		r.store.setMeta(rolled.id, { memoryExcluded: true });
		failedRun(r, telegramProgram(r, "secret errand").id);
		r.deliver();
		expect(r.texts(roll.id)).toHaveLength(1);
		expect(r.texts(roll.id)[0]).not.toContain("secret errand");
	});

	test("a run cut by a restart raises one notice", () => {
		const r = rig();
		const side = r.sideChat("side");
		const program = r.createProgram(side.id);
		const at = new Date();
		const id = r.programs.runs.start(program.id, at, at);
		r.programs.runs.finish(id, "submitted", at);
		expect(r.programs.runs.interruptPending(new Date())).toBe(1);
		r.deliver();
		r.deliver();
		expect(r.texts(side.id)).toEqual([expect.stringContaining("was interrupted")]);
	});

	test("a request for help from a run carries its reason", () => {
		const r = rig();
		const side = r.sideChat("side");
		const program = r.createProgram(side.id);
		const { runChat } = r.freshRun(program.id, { outcome: "needs_operator", reason: "the site asks for a code" });
		r.store.db.run("UPDATE conversations SET sources_tracked = 1 WHERE id = ?", [runChat.id]);
		r.deliver();
		expect(r.texts(side.id)).toEqual([expect.stringContaining("needs your help: the site asks for a code")]);
	});

	test("a notice that cannot be read is told once, not on every scan", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		const id = failedRun(r, r.program.id);
		r.store.db.run("UPDATE program_run_alerts SET scheduled_for = 'junk' WHERE run_id = ?", [id]);
		r.deliver();
		r.deliver();
		expect(r.texts(roll.id)).toEqual([expect.stringContaining("unreadable result")]);
	});

	test("direction and control characters in a program name do not reach the notice", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		failedRun(r, telegramProgram(r, "pay\u202Erent\u0007now").id);
		r.deliver();
		expect(r.texts(roll.id)[0]).toContain('"pay rent now"');
	});

	test("a report that opens a long code fence with inner backticks is closed with the same fence", () => {
		const r = rig();
		const roll = r.store.rollApp(config);
		r.finishRun("````\n```\ncode");
		r.finishRun("```inline``` words", new Date(Date.now() + 60_000));
		r.deliver();
		expect(r.texts(roll.id)[0]).toEndWith("````\n```\ncode\n````");
		expect(r.texts(roll.id)[1]).toEndWith("```inline``` words");
	});
});
