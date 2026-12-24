import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { HANDOVER_PART, HANDOVER_WORK_PART } from "./handover-message.ts";
import { paths } from "./home-layout.ts";
import { flushProgramAlerts } from "./program-alerts.ts";
import { openPrograms } from "./programs.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { fireMail, fireScheduled, fireWebhook, type SchedulerDeps } from "./scheduler.ts";
import { openSources } from "./sources.ts";
import { HeadlessSink, RecordingSink, tmpDb, useHome, waitUntil } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { defineTool } from "./tool.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { makeWakeDispatcher } from "./wake-dispatcher.ts";
import { openWakeStore } from "./wake-store.ts";
import type { MailHit } from "./mail.ts";

const reply = (text: string) => ({
	kind: "reply" as const,
	parts: [{ type: "text" as const, text }],
});

const hit = (id: string): MailHit => ({
	id,
	threadId: "t",
	from: "a@x.com",
	subject: `sub-${id}`,
	date: "today",
	snippet: `snip-${id}`,
});

interface FireRig {
	store: ReturnType<typeof openStore>;
	sources: ReturnType<typeof openSources>;
	programs: ReturnType<typeof openPrograms>;
	script: ReturnType<typeof sdkScript>;
	deps: SchedulerDeps;
	settled: string[];
	runtime: Runtime;
	bashRuns(): number;
	close(): Promise<void>;
}

function realRig(): FireRig {
	const home = useHome("goblin-fire-mark-");
	mkdirSync(paths.workspace(), { recursive: true });
	const dbPath = join(home, "state", "goblin.sqlite");
	mkdirSync(join(home, "state"), { recursive: true });
	const store = openStore(dbPath);
	const sources = openSources(store.db);
	const programs = openPrograms(dbPath);
	const script = sdkScript();
	const settled: string[] = [];
	let bashRuns = 0;
	const runtime = new Runtime({
		engines: script.engines,
		store,
		sources,
		enforceRuleOfTwo: () => true,
		buildStep: () => script.step(),
		onTurnSettled: (id) => {
			settled.push(id);
		},
	});
	runtime.mount({
		makeTools: () => ({
			bash: defineTool({
				description: "run a command",
				input: z.object({ command: z.string() }),
				execute: () => {
					bashRuns += 1;
					return { ok: true };
				},
			}),
		}),
	});
	const deps: SchedulerDeps = {
		programs,
		store,
		runtime,
		sources,
		roll: { store, runtime, gapMinutes: () => 45 },
		bell: () => new RecordingSink(),
		delivery: () => new RecordingSink(),
	};
	return {
		store,
		sources,
		programs,
		script,
		deps,
		settled,
		runtime,
		bashRuns: () => bashRuns,
		async close() {
			await runtime.shutdown();
			store.close();
		},
	};
}

describe("scheduled fires do not mark their own chat", () => {
	test("a scheduled fresh run leaves its run chat unmarked", async () => {
		const rig = realRig();
		try {
			const pinned = rig.store.resolve(appAddress("pinned"), paths.workspace());
			const program = rig.programs.create(
				{
					name: "fresh check",
					cron: "* * * * *",
					charter: "Check the league.",
					address: { target: pinned.id },
					runMode: "fresh",
				},
				new Date(Date.now() - 5 * 60_000),
			);
			rig.script.script(reply("all clear"));
			fireScheduled(rig.deps, program, new Date());
			const run = rig.programs.runs.latest(program.id);
			const convId = run?.conversationId ?? null;
			if (convId === null) throw new Error("fresh run has no chat");
			await waitUntil(() => rig.settled.includes(convId), "fresh turn settled");
			expect(rig.sources.isMarked(convId)).toBe(false);
			expect(rig.sources.originsOf(convId)).toEqual([]);
			const trigger = rig.store.history(convId).find((m) => m.role === "user");
			expect(trigger?.metadata).toEqual({ goblinOrigin: "program" });
		} finally {
			await rig.close();
		}
	});

	test("a scheduled fresh run's bash call is not refused by the outside-content fence", async () => {
		const rig = realRig();
		try {
			const pinned = rig.store.resolve(appAddress("pinned"), paths.workspace());
			const program = rig.programs.create(
				{
					name: "fresh bash",
					cron: "* * * * *",
					charter: "Run a command.",
					address: { target: pinned.id },
					runMode: "fresh",
				},
				new Date(Date.now() - 5 * 60_000),
			);
			rig.script.script(
				{
					kind: "reply",
					parts: [
						{
							type: "tool-call",
							toolName: "bash",
							input: { command: "echo hi" },
							toolCallId: "call-1",
						},
					],
				},
				reply("done"),
			);
			fireScheduled(rig.deps, program, new Date());
			const run = rig.programs.runs.latest(program.id);
			const convId = run?.conversationId ?? null;
			if (convId === null) throw new Error("fresh run has no chat");
			await waitUntil(() => rig.settled.includes(convId), "fresh turn settled");
			expect(rig.bashRuns()).toBe(1);
			expect(rig.sources.originsOf(convId)).not.toContain("schedule");
			expect(rig.sources.originsOf(convId)).not.toContain("handover");
			expect(rig.sources.originsOf(convId)).not.toContain("history:unknown");
		} finally {
			await rig.close();
		}
	});

	test("a scheduled fire into a clean pinned app chat leaves it unmarked", async () => {
		const rig = realRig();
		try {
			const pinned = rig.store.resolve(appAddress("pinned"), paths.workspace());
			const program = rig.programs.create(
				{
					name: "chat check",
					cron: "* * * * *",
					charter: "Check in chat.",
					address: { target: pinned.id },
					runMode: "chat",
				},
				new Date(Date.now() - 5 * 60_000),
			);
			rig.script.script(reply("ok"));
			fireScheduled(rig.deps, program, new Date());
			await waitUntil(() => rig.settled.includes(pinned.id), "pinned turn settled");
			expect(rig.sources.isMarked(pinned.id)).toBe(false);
			expect(rig.sources.originsOf(pinned.id)).toEqual([]);
			const trigger = rig.store.history(pinned.id).find((m) => m.role === "user");
			expect(trigger?.metadata).toEqual({ goblinOrigin: "program" });
		} finally {
			await rig.close();
		}
	});

	test("a scheduled fire into Telegram leaves the chat unmarked", async () => {
		const rig = realRig();
		try {
			const program = rig.programs.create(
				{
					name: "tg check",
					cron: "* * * * *",
					charter: "Check Telegram.",
					address: { chatId: -100, threadId: 7 },
				},
				new Date(Date.now() - 5 * 60_000),
			);
			rig.script.script(reply("ok"));
			fireScheduled(rig.deps, program, new Date());
			const convId = "topic:-100:7";
			await waitUntil(() => rig.settled.includes(convId), "telegram turn settled");
			expect(rig.sources.isMarked(convId)).toBe(false);
			expect(rig.sources.originsOf(convId)).toEqual([]);
			const trigger = rig.store.history(convId).find((m) => m.role === "user");
			expect(trigger?.metadata).toEqual({ goblinOrigin: "schedule" });
		} finally {
			await rig.close();
		}
	});

	test("webhook and mail fires still mark their chat with the trigger origin", async () => {
		const rig = realRig();
		try {
			const webhookChat = rig.store.resolve(appAddress("webhook-chat"), paths.workspace());
			const hooked = rig.programs.create(
				{
					name: "hooked",
					charter: "check hooks",
					cron: "0 9 * * *",
					hookHash: "hash-1",
					address: { target: webhookChat.id },
				},
				new Date(),
			);
			const mailChat = rig.store.resolve(appAddress("mail-chat"), paths.workspace());
			const mail = rig.programs.create(
				{
					name: "mail check",
					charter: "check mail",
					mailFilter: "from:bank",
					address: { target: mailChat.id },
				},
				new Date(),
			);
			rig.script.script(reply("ok"), reply("ok"));
			expect(fireWebhook(rig.deps, hooked, "payload", new Date())).toBe(true);
			await waitUntil(() => rig.settled.includes(webhookChat.id), "webhook turn settled");
			expect(rig.sources.isMarked(webhookChat.id)).toBe(true);
			expect(rig.sources.originsOf(webhookChat.id)).toContain("webhook");
			await fireMail(rig.deps, mail, [hit("m1")], "cp-1", new Date());
			await waitUntil(() => rig.settled.includes(mailChat.id), "mail turn settled");
			expect(rig.sources.isMarked(mailChat.id)).toBe(true);
			expect(rig.sources.originsOf(mailChat.id)).toContain("mail");
		} finally {
			await rig.close();
		}
	});
});

describe("handover parts and cards", () => {
	test("a watch wake with handover roots is marked by wake, not handover", async () => {
		useHome("goblin-watch-mark-");
		mkdirSync(paths.workspace(), { recursive: true });
		const store = openStore(tmpDb("goblin-watch-mark-"));
		const sources = openSources(store.db);
		const conv = store.resolve(appAddress("watch-chat"), paths.workspace());
		const model = sdkScript();
		model.script(reply("done"));
		const journal = openTurnJournal(store.db);
		const wakes = openWakeStore(store.db);
		const runtime = new Runtime({
			engines: model.engines,
			store,
			sources,
			turnJournal: journal,
			buildStep: () => model.step(),
		});
		const dispatcher = makeWakeDispatcher({
			store,
			wakes,
			journal,
			runtime,
			sinkFor: () => new HeadlessSink(),
		});
		runtime.mount({ makeTools: () => ({}), runOwnership: dispatcher.hooks });
		try {
			const rec = dispatcher.record({
				sourceKey: "watch-handover-roots",
				conversationId: conv.id,
				kind: "watch",
				text: "[watch #1 fired] something changed",
				facts: { observation: {}, handoverRoots: ["watch:1"] },
				origin: "watcher",
			});
			await waitUntil(() => wakes.get(rec.wakeId)?.state === "settled", "watch wake settled");
			const delivered = wakes.get(rec.wakeId);
			const trigger = store.history(conv.id).find((m) => m.id === delivered?.messageId);
			expect(trigger?.parts.some((part) => part.type === HANDOVER_WORK_PART)).toBe(true);
			expect(sources.isMarked(conv.id)).toBe(true);
			expect(sources.originsOf(conv.id)).toContain("wake");
			expect(sources.originsOf(conv.id)).not.toContain("handover");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a received handover card still marks handover", async () => {
		const rig = realRig();
		try {
			const conv = rig.store.resolve(appAddress("handover-card"), paths.workspace());
			rig.store.append(conv.id, [
				{
					id: "handover-1",
					role: "user",
					parts: [
						{
							type: HANDOVER_PART,
							data: {
								direction: "received",
								from: "other-bot",
								to: "goblin",
								request: "Check this",
								chains: ["bot:1"],
							},
						},
					],
				},
			]);
			rig.script.script(reply("ok"));
			const sink = new RecordingSink();
			rig.runtime.submit(conv, userMessage([{ type: "text", text: "follow up" }]), sink);
			await sink.done;
			expect(rig.sources.isMarked(conv.id)).toBe(true);
			expect(rig.sources.originsOf(conv.id)).toContain("handover");
		} finally {
			await rig.close();
		}
	});
});

describe("a fire waiting behind a busy turn needs its program still live", () => {
	for (const [word, revoke] of [
		["paused", (rig: FireRig, id: number) => void rig.programs.update(id, { enabled: false })],
		["deleted", (rig: FireRig, id: number) => void rig.programs.remove(id)],
	] as const) {
		for (const trigger of ["schedule", "webhook", "mail"] as const) {
			test(`a queued ${trigger} fire does not run once its program is ${word}`, async () => {
				const rig = realRig();
				try {
					const pinned = rig.store.resolve(appAddress("pinned"), paths.workspace());
					const program = rig.programs.create(
						{
							name: "league",
							cron: "* * * * *",
							charter: "Check the league.",
							address: { target: pinned.id },
							runMode: "chat",
						},
						new Date(Date.now() - 5 * 60_000),
					);
					let release: () => void = () => {};
					let entered = false;
					const gate = new Promise<void>((resolve) => {
						release = resolve;
					});
					rig.script.script({ kind: "hold", parts: [{ type: "text", text: "working" }], gate, entered: () => { entered = true; } });
					rig.script.script(reply("noted"));
					rig.script.script(reply("spare"));
					rig.runtime.submit(pinned, userMessage([{ type: "text", text: "Hello" }]), new HeadlessSink());
					await waitUntil(() => entered, "first turn is held");

					if (trigger === "schedule") fireScheduled(rig.deps, program, new Date());
					else if (trigger === "webhook") fireWebhook(rig.deps, program, "ping", new Date());
					else await fireMail(rig.deps, program, [hit("1")], "h2", new Date());
					revoke(rig, program.id);
					release();
					await waitUntil(() => !rig.runtime.busy(pinned.id), "lane drains");

					expect(rig.script.requests()).toHaveLength(1);
					const notice = rig.store.history(pinned.id).find((m) => m.role === "system");
					expect(JSON.stringify(notice?.parts)).toContain(`${word} before its turn started`);
					if (trigger === "schedule" && word === "paused") {
						expect(rig.programs.runs.latest(program.id)?.status).toBe("interrupted");
					}
					const alerts: string[] = [];
					flushProgramAlerts(rig.store.db, (text) => void alerts.push(text));
					expect(alerts).toEqual([]);

					rig.runtime.submit(pinned, userMessage([{ type: "text", text: "What happened?" }]), new HeadlessSink());
					await waitUntil(() => !rig.runtime.busy(pinned.id), "lane drains again");
					expect(rig.script.requests().at(-1)).toContain("Do not run that request");
				} finally {
					await rig.close();
				}
			});
		}
	}
});
