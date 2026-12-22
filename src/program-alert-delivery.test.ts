import { describe, expect, test } from "bun:test";
import { deliverProgramAlerts } from "./program-alert-delivery.ts";
import { openPrograms } from "./programs.ts";
import { openSources } from "./sources.ts";
import { openStore } from "./conversation.ts";
import type { Config } from "./config-schema.ts";
import { tmpDb, useHome } from "./testkit.ts";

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
	const pushed: string[] = [];
	const deliver = () => deliverProgramAlerts({
		store,
		sources,
		config: () => config,
		emitHistory: (id) => emitted.push(id),
		push: { notifyNotice: (_id, notice) => { pushed.push(notice.key); return Promise.resolve(); } },
	});
	function finishRun(reply: string, at = new Date()) {
		const id = programs.runs.start(program.id, at, at);
		programs.runs.report(id, "done", null, at);
		programs.runs.finish(id, "turn_completed", at, reply);
		return id;
	}
	const texts = (conversationId: string) =>
		store.history(conversationId).flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
	return { store, sources, programs, bot, program, emitted, pushed, deliver, finishRun, texts };
}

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
