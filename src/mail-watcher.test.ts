import { makeWakeDelivery } from "./tg/wake.ts";
// Fake gws poller at one edge, the real fireMail entry point over a
// fake runtime.submit at the other — everything between is production
// code.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import type { DeliveryApi } from "./tg/delivery.ts";
import { sendMailNotice } from "./tg/mail-approval.ts";
import { appAddress, formatAddress } from "./conversation-address.ts";
import type { Message } from "./message.ts";
import { HistoryExpiredError, type MailHistory, type MailHit, type MailPoller } from "./mail.ts";
import { BoundaryError } from "./boundary-error.ts";
import { makeGwsReader, type GwsRunResult } from "./mail-gws.ts";
import { System1Error } from "./system1.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { startMailWatcher, makeMailNoticeRouter, type MailWatcher } from "./mail-watcher.ts";
import { fireMail, type SchedulerDeps } from "./scheduler.ts";
import { openPrograms, type Program, type ProgramsStore } from "./programs.ts";
import { openStore } from "./conversation.ts";
import type { Runtime } from "./runtime.ts";
import type { TurnSink } from "./turn/sink.ts";
import type { Config } from "./config-schema.ts";
import { sleep, waitUntil } from "./testkit.ts";
import { fakeGws } from "./testkit/fake-gws.ts";

let dirs: string[] = [];
let watchers: MailWatcher[] = [];
afterEach(async () => {
	for (const w of watchers) await w.stop();
	watchers = [];
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

const NOW = new Date("2026-09-26T10:00:00.000Z");
const ADDRESS = { chatId: -100, threadId: 7 };

const config: Config = {
	providers: {
		zai: { kind: "openai-compatible", baseUrl: "https://api.example.com", auth: "zai" },
	},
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
};

function hit(id: string): MailHit {
	return {
		id,
		threadId: "t",
		from: "a@x.com",
		subject: `sub-${id}`,
		date: "today",
		snippet: `snip-${id}`,
	};
}

interface Harness {
	path: string;
	programs: ProgramsStore;
	/** The shared gate the firing entry point scores events through —
	 *  assigned per test the way index.ts wires system1Gate into checkMail. */
	checkMail?: Pick<{ decide: (...args: unknown[]) => Promise<unknown> }, "decide">;
	/** The handoff record: every fireMail call, before it runs. */
	fired: Array<{ program: number; matches: string[] }>;
	submitted: Array<{ conv: string; text: string; sink: TurnSink }>;
	notices: Array<{ program: number; chatId: number; text: string }>;
	now: Date;
	polls: Array<{ filter: string; cursor: string }>;
	profiles: number;
	/** What the fake runtime does: true → submit throws, no turn lands. */
	failSubmit: boolean;
	historyImpl: (start: string) => Promise<MailHistory>;
	pollImpl: (filter: string, cursor: string) => Promise<{ hits: MailHit[]; historyId: string }>;
	reader: MailPoller | null;
	/** The real entry point over the fake runtime — the seam index.ts binds. */
	fireMail(program: Program, hits: MailHit[], checkpoint: string, now: Date): Promise<void>;
}

function harness(): Harness {
	const dir = mkdtempSync(join(tmpdir(), "goblin-mailwatch-"));
	dirs.push(dir);
	const path = join(dir, "goblin.sqlite");
	const h: Harness = {
		path,
		programs: openPrograms(path),
		fired: [],
		submitted: [],
		notices: [],
		now: NOW,
		polls: [],
		profiles: 0,
		failSubmit: false,
		historyImpl: async () => ({ records: [], historyId: "1" }),
		pollImpl: async () => ({ hits: [], historyId: "1" }),
		reader: null,
		// Replaced at the end of harness() once firingDeps exists.
		fireMail: () => {
			throw new Error("harness incomplete");
		},
	};
	h.reader = {
		history: async (start: string) => h.historyImpl(start),
		matches: async (_page, filter: string, cursor: string) => {
			h.polls.push({ filter, cursor });
			return h.pollImpl(filter, cursor);
		},
		profileHistoryId: async () => {
			h.profiles++;
			return "100";
		},
		threadFor: async () => null,
	};
	const store = openStore(join(dir, "conv.sqlite"));
	const api = {
		sendMessage: () => Promise.resolve({ message_id: 1 }),
		editMessageText: () => Promise.resolve(true),
		setMessageReaction: () => Promise.resolve(true),
		sendChatAction: () => Promise.resolve(true),
		sendVoice: () => Promise.resolve({ message_id: 1 }),
	} as unknown as DeliveryApi;
	const runtime = {
		accepting: () => true,
		markOutside: () => {},
		submit: (conv: { id: string }, message: Message, sink: TurnSink) => {
			if (h.failSubmit) throw new Error("queue closed");
			const part = message.parts[0] as { text?: string } | undefined;
			h.submitted.push({ conv: conv.id, text: part?.text ?? "", sink });
			return true;
		},
		busy: () => false,
	} satisfies Pick<Runtime, "accepting" | "markOutside" | "submit" | "busy"> as unknown as Runtime;
	const firingDeps: SchedulerDeps & { checkMail?: Harness["checkMail"] } = {
		programs: h.programs,
		store,
		runtime,
		...makeWakeDelivery({
			api,
			store,
			configRef: { current: config, ttsDown: false },
			synthesize: () => Promise.resolve([]),
		}),
		// Rolling DM wiring — a private-chat fire rolls like intake does.
		roll: { store, runtime, gapMinutes: () => config.telegram.dmGapMinutes },
		// Fires never take the app path — wired because WakeDeps requires it.
		bell: () => ({
			delivery: "headless" as const,
			onTextDelta: () => {},
			onReasoningDelta: () => {},
			onToolCall: () => {},
			onDone: () => {},
		}),
	};
	h.fireMail = (program, hits, checkpoint, now) =>
		fireMail(firingDeps, program, hits, checkpoint, now);
	// The test's gate handle rides the same object the entry point
	// reads — assigning h.checkMail lands in firingDeps.checkMail.
	Object.defineProperty(h, "checkMail", {
		get: () => firingDeps.checkMail,
		set: (v) => {
			firingDeps.checkMail = v;
		},
		configurable: true,
	});
	return h as Harness;
}

function start(h: Harness): MailWatcher {
	const w = startMailWatcher(
		{
			programs: h.programs,
			reader: () => h.reader,
			fire: async (program, hits, checkpoint, now) => {
				h.fired.push({ program: program.id, matches: hits.map((x) => x.id) });
				await h.fireMail(program, hits, checkpoint, now);
			},
			notify: (program, cause) => makeMailNoticeRouter({
				sendTelegram: async ({ chatId }, text) => {
					h.notices.push({ program: program.id, chatId, text });
				},
				postApp: () => {
					throw new Error("unexpected app notice");
				},
			})(program, cause),
			now: () => h.now,
		},
		60_000,
	);
	watchers.push(w);
	return w;
}

async function tickAfterOutageGrace(h: Harness, w: MailWatcher): Promise<void> {
	h.now = new Date(h.now.getTime() + 10 * 60_000);
	await w.tick();
}

// Close every sink the fake runtime captured — they run typing
// intervals until onDone.
function closeSinks(h: Harness): Promise<unknown> {
	return Promise.all(h.submitted.map((s) => s.sink.onDone({ kind: "completed" })));
}

function mailProgram(h: Harness, name = "bank watch", filter = "from:bank"): Program {
	return h.programs.create(
		{ name, charter: "flag bank mail", mailFilter: filter, address: ADDRESS },
		NOW,
	);
}

function gwsBoundary(
	h: Harness,
	routes: Parameters<typeof fakeGws>[0],
	alter?: (args: string[], result: GwsRunResult) => GwsRunResult,
) {
	const fake = fakeGws(routes);
	h.reader = makeGwsReader(async (args) => {
		const result = await fake.run(args);
		return alter?.(args, result) ?? result;
	});
	return fake.calls;
}

function historyStarts(calls: Array<{ args: string[] }>): string[] {
	return calls
		.filter((call) => call.args[2] === "history" && call.args[3] === "list")
		.map((call) => {
			const index = call.args.indexOf("--params");
			const params = JSON.parse(call.args[index + 1]!) as { startHistoryId: string };
			return params.startHistoryId;
		});
}

function countCalls(calls: Array<{ args: string[] }>, resource: string, method: string): number {
	return calls.filter(
		(call) => call.args[2] === resource && (method === "" || call.args[3] === method),
	).length;
}

function historyPage(entries: string[], historyId = "200"): unknown {
	return {
		history: entries.map((entry) => {
			const split = entry.indexOf(":");
			return {
				id: entry.slice(0, split),
				messagesAdded: [{ message: { id: entry.slice(split + 1) } }],
			};
		}),
		historyId,
	};
}

function nonEmptyFires(h: Harness): Array<{ program: number; matches: string[] }> {
	return h.fired.filter((fire) => fire.matches.length > 0);
}

describe("mail watcher", () => {
	test("the ticker scans on its interval and stops scanning once stopped", async () => {
		const h = harness();
		let scans = 0;
		const w = startMailWatcher(
			{
				programs: h.programs,
				reader: () => {
					scans += 1;
					return null;
				},
				fire: async () => {},
				notify: async () => {},
				now: () => NOW,
			},
			5,
		);
		watchers.push(w);
		try {
			await waitUntil(() => scans >= 3, "boot scan plus two ticks");
		} finally {
			await w.stop();
		}
		const seen = scans;
		await sleep(30);
		expect(scans).toBe(seen);
	});

	test.each(["startup", "interval"])("%s scan failures log with the ticker's label", async (phase) => {
		const h = harness();
		const atStartup = phase === "startup";
		let clockBroken = atStartup;
		const captured: string[] = [];
		setLogFile("mail-watcher-ticker-fail-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		const w = startMailWatcher(
			{
				programs: h.programs,
				reader: () => null,
				fire: async () => {},
				notify: async () => {},
				now: () => {
					if (clockBroken) throw new Error("clock broke");
					return NOW;
				},
			},
			atStartup ? undefined : 5,
		);
		watchers.push(w);
		clockBroken = true;
		try {
			await waitUntil(
				() => captured.some((line) => (JSON.parse(line) as { msg?: string }).msg === "timer callback failed"),
				"the failed scan logs with its ticker label",
				1_000,
			);
		} finally {
			await w.stop();
			setLogFile(null);
			setLogWriter(null);
		}
		const lines = captured.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines).toContainEqual(
			expect.objectContaining({
				level: "error",
				msg: "timer callback failed",
				error: "clock broke",
				timer: "mail watcher tick",
			}),
		);
	});

	test("a new filter baselines at the head — the backlog never fires", async () => {
		const h = harness();
		const p = mailProgram(h);
		const w = start(h);
		await w.tick();
		expect(h.profiles).toBe(1);
		expect(h.polls).toHaveLength(0);
		expect(h.fired).toHaveLength(0);
		expect(h.submitted).toHaveLength(0);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
	});

	test("an edit while a new filter baselines cannot inherit its stale head", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.reader!.profileHistoryId = async () => {
			h.programs.update(p.id, { mailFilter: "from:new" });
			return "120";
		};
		const w = start(h);
		await w.tick();
		expect(h.programs.get(p.id)?.mailFilter).toBe("from:new");
		expect(h.programs.get(p.id)?.mailHistoryId).toBeNull();
	});

	for (const expired of [false, true]) {
		test(`${expired ? "expired cursor" : "new filter"} baseline rejects disable/re-enable ABA across connections`, async () => {
			const h = harness();
			const p = mailProgram(h);
			if (expired) {
				h.programs.setMailHistory(p.id, "1", 0);
				h.historyImpl = async () => {
					throw new HistoryExpiredError();
				};
			}
			h.reader!.profileHistoryId = async () => {
				// The same filter and null cursor return before the Gmail await
				// resolves. A snapshot re-read cannot distinguish this row.
				const other = openPrograms(h.path);
				try {
					other.update(p.id, { enabled: false });
					other.update(p.id, { enabled: true });
				} finally {
					other.close();
				}
				return "stale-head";
			};
			const w = start(h);
			await w.tick();
			const after = h.programs.get(p.id)!;
			expect(after.enabled).toBe(true);
			expect(after.mailFilter).toBe(p.mailFilter);
			expect(after.mailHistoryId).toBeNull();
			expect(after.mailRevision).toBe(p.mailRevision + 1);
		});
	}

	test("an edit while an expired cursor re-baselines cannot inherit its stale head", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "1", 0);
		h.historyImpl = async () => {
			throw new HistoryExpiredError();
		};
		h.reader!.profileHistoryId = async () => {
			h.programs.update(p.id, { mailFilter: "from:new" });
			return "120";
		};
		const w = start(h);
		await w.tick();
		expect(h.programs.get(p.id)?.mailHistoryId).toBeNull();
	});

	test("matches fire once, batched, and the cursor advances", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => ({ hits: [hit("m1"), hit("m2")], historyId: "120" });
		const w = start(h);
		await w.tick();
		expect(h.polls).toEqual([{ filter: "from:bank", cursor: "100" }]);
		expect(h.fired).toHaveLength(1);
		expect(h.fired[0]!.program).toBe(p.id);
		expect(h.fired[0]!.matches).toEqual(["m1", "m2"]);
		expect(h.submitted).toHaveLength(1);
		expect(h.submitted[0]!.text).toContain("[program: bank watch · trigger: mail]");
		expect(h.submitted[0]!.text).toContain("id: m1");
		expect(h.submitted[0]!.text).toContain("id: m2");
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("120");
		expect(h.programs.get(p.id)!.lastRun).toBe(NOW.toISOString());
		await closeSinks(h);
	});

	test("a fired event carries the injection verdict line — outage still fires, marked unavailable", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => ({ hits: [hit("m1")], historyId: "120" });
		// The shared gate, wired the way index.ts wires system1Gate into
		// firingDeps.checkMail: a scripted clean verdict first.
		h.checkMail = {
			decide: async () => ({
				answers: { injection: 0.02, severity: 0.01 },
				inputTokens: null,
				cost: null,
			}),
		};
		const w = start(h);
		await w.tick();
		expect(h.submitted).toHaveLength(1);
		expect(h.submitted[0]!.text).toContain("[injection check: clean p=0.02 sev=0.01]");
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("120");
		await closeSinks(h);

		// A checker outage fails open: the fire still lands, annotated.
		h.submitted.length = 0;
		h.checkMail = {
			decide: async () => {
				throw new System1Error("timeout");
			},
		};
		h.pollImpl = async () => ({ hits: [hit("m2")], historyId: "130" });
		await w.tick();
		expect(h.submitted).toHaveLength(1);
		expect(h.submitted[0]!.text).toContain("id: m2");
		expect(h.submitted[0]!.text).toContain("[injection check unavailable]");
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("130");
		await closeSinks(h);
	});

	test("an empty poll advances the cursor without a turn", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => ({ hits: [], historyId: "110" });
		const w = start(h);
		await w.tick();
		expect(h.submitted).toHaveLength(0);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("110");
		expect(h.programs.get(p.id)!.lastRun).toBeNull();
	});

	test("an expired cursor re-baselines instead of failing", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "1", 0);
		h.historyImpl = async () => {
			throw new HistoryExpiredError();
		};
		const w = start(h);
		await w.tick();
		expect(h.submitted).toHaveLength(0);
		expect(h.notices).toHaveLength(0);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
	});

	test("a transient metadata poll failure does not advance the history cursor", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => {
			throw new BoundaryError("gws", "transient", "metadata request failed");
		};
		const w = start(h);
		await w.tick();
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
		expect(h.fired).toHaveLength(0);
	});

	test("an outage is told once, after 10 minutes, whatever the error, and recovery is silent", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		const fail = (code: number) => {
			h.pollImpl = async () => {
				throw new Error(`gmail: HTTP ${code}`);
			};
		};
		const tickAt = async (minutes: number) => {
			h.now = new Date(NOW.getTime() + minutes * 60_000);
			await w.tick();
		};
		fail(500);
		const w = start(h);
		await tickAt(0);
		await tickAt(5);
		expect(h.notices).toHaveLength(0);
		fail(403);
		await tickAt(10);
		expect(h.notices).toHaveLength(1);
		expect(h.notices[0]!.text).toContain('"bank watch" is failing (gmail: HTTP 403)');
		fail(500);
		await tickAt(15);
		await tickAt(60);
		expect(h.notices).toHaveLength(1);
		h.pollImpl = async () => ({ hits: [], historyId: "130" });
		await tickAt(65);
		expect(h.notices).toHaveLength(1);
		fail(500);
		await tickAt(70);
		await tickAt(75);
		expect(h.notices).toHaveLength(1);
		await tickAt(80);
		expect(h.notices).toHaveLength(2);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("130");
	});

	test("a short outage is not told", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.historyImpl = async () => { throw new Error("gmail: HTTP 500"); };
		const w = start(h);
		await w.tick();
		h.historyImpl = async () => ({ records: [], historyId: "120" });
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(0);
	});

	test("a program paused during an outage starts a new outage when it is enabled again", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.historyImpl = async () => { throw new Error("gmail: HTTP 500"); };
		h.reader!.profileHistoryId = async () => { throw new Error("gmail: HTTP 500"); };
		const w = start(h);
		await w.tick();
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(1);
		h.programs.update(p.id, { enabled: false });
		await tickAfterOutageGrace(h, w);
		h.programs.update(p.id, { enabled: true });
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(1);
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(2);
	});

	test("one failing program doesn't stop the others", async () => {
		const h = harness();
		const bad = mailProgram(h, "bad", "from:bad");
		const good = mailProgram(h, "good", "from:good");
		h.programs.setMailHistory(bad.id, "100", 0);
		h.programs.setMailHistory(good.id, "100", 0);
		h.pollImpl = async (filter) => {
			if (filter === "from:bad") throw new Error("gmail: HTTP 500");
			return { hits: [hit("m1")], historyId: "120" };
		};
		const w = start(h);
		await w.tick();
		expect(h.fired.map((f) => f.program)).toEqual([good.id]);
		expect(h.submitted).toHaveLength(1);
		await tickAfterOutageGrace(h, w);
		expect(h.notices.map((notice) => notice.program)).toEqual([bad.id]);
		await closeSinks(h);
	});

	test("unconfigured mail idles — no polls, no turns", async () => {
		const h = harness();
		h.reader = null;
		mailProgram(h);
		const w = start(h);
		await w.tick();
		expect(h.polls).toHaveLength(0);
		expect(h.submitted).toHaveLength(0);
	});

	// The idle-to-active transitions: a tick whose body has nothing to
	// await must not wedge the single-flight latch — an empty,
	// unconfigured, or all-disabled scan completes synchronously, so a
	// naive try/finally cleanup runs before the in-flight assignment
	// lands and every later tick would return the dead promise.
	test("a filter created after an empty tick still baselines and fires", async () => {
		const h = harness();
		// No programs at boot: the scan body has nothing to await.
		const w = start(h);
		await w.tick();
		const p = mailProgram(h);
		await w.tick();
		expect(h.profiles).toBe(1);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
		h.pollImpl = async () => ({ hits: [hit("m1")], historyId: "120" });
		await w.tick();
		expect(h.fired).toHaveLength(1);
		await closeSinks(h);
	});

	test("mail configured after an unconfigured tick still scans", async () => {
		const h = harness();
		const reader = h.reader!;
		h.reader = null;
		const w = start(h);
		await w.tick(); // idle: mail unconfigured at boot
		h.reader = reader;
		const p = mailProgram(h);
		await w.tick();
		expect(h.profiles).toBe(1);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
	});

	test("a re-enable after an all-disabled tick still scans", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		const w = start(h);
		await w.tick(); // active scan — a poll happens, the latch clears
		expect(h.polls).toHaveLength(1);
		h.programs.update(p.id, { enabled: false });
		await w.tick(); // empty tick: no enabled rows, nothing to await
		// A re-enable nulls the cursor — the next scan must re-baseline.
		h.programs.update(p.id, { enabled: true });
		expect(h.programs.get(p.id)!.mailHistoryId).toBeNull();
		await w.tick();
		expect(h.profiles).toBe(1);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
	});

	test("a disable mid-poll consumes the checkpoint without firing a turn", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => {
			// The toggle lands while the poll is in flight.
			h.programs.update(p.id, { enabled: false });
			return { hits: [hit("m1")], historyId: "120" };
		};
		const w = start(h);
		await w.tick();
		expect(h.submitted).toHaveLength(0);
		// The cursor still advances — mail matched while disabled is
		// skipped, not owed.
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("120");
		expect(h.programs.get(p.id)!.lastRun).toBeNull();
	});

	test("a filter edit mid-poll wins — no fire, and the re-baseline cursor survives", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => {
			// update() nulls mailHistoryId on a filter change to force a
			// re-baseline — the stale poll must not write its cursor over it.
			h.programs.update(p.id, { mailFilter: "from:bank is:important" });
			return { hits: [hit("m1")], historyId: "120" };
		};
		const w = start(h);
		await w.tick();
		expect(h.fired).toHaveLength(0);
		expect(h.submitted).toHaveLength(0);
		const after = h.programs.get(p.id)!;
		expect(after.mailFilter).toBe("from:bank is:important");
		expect(after.mailHistoryId).toBeNull();
		expect(after.lastRun).toBeNull();
	});

	test("a delete mid-poll writes nothing and fires nothing", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => {
			h.programs.remove(p.id);
			return { hits: [hit("m1")], historyId: "120" };
		};
		const w = start(h);
		await w.tick();
		expect(h.fired).toHaveLength(0);
		expect(h.submitted).toHaveLength(0);
		expect(h.programs.get(p.id)).toBeNull();
	});

	test("a fire that does not land holds the checkpoint, then retries next tick", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.pollImpl = async () => ({ hits: [hit("m1")], historyId: "120" });
		h.failSubmit = true;
		const captured: string[] = [];
		setLogFile("mail-watch-fire-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		const w = start(h);
		try {
			await w.tick();
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		// The fire path ran, but the turn didn't land: no markFired, and
		// the checkpoint stays at "100" — the matches are still ahead of
		// the cursor, not silently skipped.
		expect(h.fired).toHaveLength(1);
		expect(h.submitted).toHaveLength(0);
		expect(h.programs.get(p.id)!.lastRun).toBeNull();
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("100");
		const lines = captured.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(
			lines.some(
				(l) =>
					l.msg === "mail fire did not land — checkpoint held, matches retry next poll" &&
					l.level === "error",
			),
		).toBe(true);
		expect(lines.some((l) => l.msg === "mail fired")).toBe(false);

		// Recovery: the runtime accepts again — the next poll re-reads
		// from the held cursor and the match fires for real.
		h.failSubmit = false;
		await w.tick();
		expect(h.polls).toEqual([
			{ filter: "from:bank", cursor: "100" },
			{ filter: "from:bank", cursor: "100" },
		]);
		expect(h.submitted).toHaveLength(1);
		expect(h.programs.get(p.id)!.mailHistoryId).toBe("120");
		expect(h.programs.get(p.id)!.lastRun).toBe(NOW.toISOString());
		await closeSinks(h);
	});

	// The scan's own preamble — reader(), the filter query — sits outside
	// the per-program guard. A throw there used to reject scan() with no
	// program context and no "mail check failed" line, every tick.
	test("a throwing reader is an error line, not a bare unhandled rejection", async () => {
		const h = harness();
		mailProgram(h);
		const captured: string[] = [];
		setLogFile("mail-watch-reader-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		const w = startMailWatcher(
			{
				programs: h.programs,
				reader: () => {
					throw new Error("gws binary missing");
				},
				fire: async () => {},
				notify: async () => {},
				now: () => NOW,
			},
			60_000,
		);
		watchers.push(w);
		try {
			await w.tick();
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		const lines = captured.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(lines.some((l) => l.msg === "mail scan failed" && l.level === "error")).toBe(true);
		expect(h.polls).toHaveLength(0);
	});

	test("stop() joins the in-flight scan so a late fire never lands after shutdown", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		let release!: () => void;
		const parked = new Promise<void>((resolve) => (release = resolve));
		h.pollImpl = async () => {
			await parked;
			return { hits: [hit("m1")], historyId: "120" };
		};
		const w = start(h);
		const scan = w.tick();
		await Bun.sleep(5);
		let joined = false;
		const stopped = w.stop().then(() => {
			joined = true;
		});
		await Bun.sleep(5);
		// Still parked in the Gmail call: stop() must not have resolved.
		expect(joined).toBe(false);
		release();
		await stopped;
		await scan;
		expect(joined).toBe(true);
		// The fire that was in flight completed inside the join.
		expect(h.fired).toHaveLength(1);
		await closeSinks(h);
	});
});

describe("mail watcher at the gws boundary", () => {
	test("one tick reads Gmail's history once for every program, from the oldest cursor", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		const c = mailProgram(h, "C", "from:c");
		h.programs.setMailHistory(a.id, "150", 0);
		h.programs.setMailHistory(b.id, "100", 0);
		h.programs.setMailHistory(c.id, "120", 0);
		const calls = gwsBoundary(h, { history: () => ({ history: [], historyId: "200" }) });
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100"]);
		expect(countCalls(calls, "messages", "list")).toBe(0);
		expect(countCalls(calls, "messages", "get")).toBe(0);
		expect(countCalls(calls, "getProfile", "")).toBe(0);
		expect([a, b, c].map((p) => h.programs.get(p.id)!.mailHistoryId)).toEqual(["200", "200", "200"]);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100", "200"]);
		expect(countCalls(calls, "messages", "list")).toBe(0);
	});

	test("a held checkpoint holds only its own program", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		h.programs.setMailHistory(a.id, "100", 0);
		h.programs.setMailHistory(b.id, "108", 0);
		const calls = gwsBoundary(h, {
			history: () => historyPage(["105:x1", "110:b1", "112:b2"]),
			list: (params) =>
				params.q === "from:a" ? { messages: [] } : { messages: [{ id: "b2" }, { id: "b1" }] },
		});
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("100");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("200");
		expect(nonEmptyFires(h)).toEqual([{ program: b.id, matches: ["b1", "b2"] }]);
		expect(h.submitted).toHaveLength(1);
		expect(countCalls(calls, "messages", "list")).toBe(2);
		expect(countCalls(calls, "messages", "get")).toBe(2);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100", "100"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("100");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("200");
		expect(nonEmptyFires(h)).toEqual([{ program: b.id, matches: ["b1", "b2"] }]);
		expect(countCalls(calls, "messages", "list")).toBe(3);
		expect(countCalls(calls, "messages", "get")).toBe(2);
		await closeSinks(h);
	});

	test("an expired cursor re-baselines only the programs on it, and the read restarts from the next cursor", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		const c = mailProgram(h, "C", "from:c");
		const d = mailProgram(h, "D", "from:d");
		for (const p of [a, b]) h.programs.setMailHistory(p.id, "50", 0);
		h.programs.setMailHistory(c.id, "120", 0);
		h.programs.setMailHistory(d.id, "130", 0);
		const calls = gwsBoundary(
			h,
			{
				history: () => ({ history: [], historyId: "200" }),
				profile: () => ({ historyId: "200" }),
			},
			(args, result) => {
				if (args[2] !== "history" || args[3] !== "list") return result;
				const index = args.indexOf("--params");
				const params = JSON.parse(args[index + 1]!) as { startHistoryId: string };
				if (params.startHistoryId === "50" || params.startHistoryId === "120") {
					return { code: 1, stdout: JSON.stringify({ error: { code: 404 } }), stderr: "" };
				}
				return result;
			},
		);
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["50", "120", "130"]);
		expect(countCalls(calls, "getProfile", "")).toBe(3);
		expect([a, b, c, d].map((p) => h.programs.get(p.id)!.mailHistoryId)).toEqual([
			"200", "200", "200", "200",
		]);
		expect(h.notices).toHaveLength(0);
		expect(h.submitted).toHaveLength(0);
	});

	test("a failed read fails only the programs on its cursor", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		const c = mailProgram(h, "C", "from:c");
		h.programs.setMailHistory(a.id, "100", 0);
		h.programs.setMailHistory(b.id, "100", 0);
		h.programs.setMailHistory(c.id, "120", 0);
		const failing = new Set(["100"]);
		const calls = gwsBoundary(
			h,
			{ history: () => ({ history: [], historyId: "200" }) },
			(args, result) => {
				if (args[2] !== "history" || args[3] !== "list") return result;
				const index = args.indexOf("--params");
				const params = JSON.parse(args[index + 1]!) as { startHistoryId: string };
				return failing.has(params.startHistoryId)
					? { code: 1, stdout: JSON.stringify({ error: { code: 403 } }), stderr: "" }
					: result;
			},
		);
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100", "120"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("100");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("100");
		expect(h.programs.get(c.id)!.mailHistoryId).toBe("200");
		await tickAfterOutageGrace(h, w);
		expect(h.notices.map((notice) => notice.program).sort()).toEqual([a.id, b.id].sort());
		expect(h.notices.every((notice) => notice.text.includes("is failing"))).toBe(true);
		expect(historyStarts(calls)).toEqual(["100", "120", "100", "200"]);
		expect(h.notices).toHaveLength(2);
		failing.clear();
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100", "120", "100", "200", "100"]);
		expect([a, b, c].map((p) => h.programs.get(p.id)!.mailHistoryId)).toEqual(["200", "200", "200"]);
		expect(h.notices).toHaveLength(2);
	});

	test("a fire that does not land holds only its program's checkpoint, and it refires next tick", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		h.programs.setMailHistory(a.id, "100", 0);
		h.programs.setMailHistory(b.id, "100", 0);
		h.failSubmit = true;
		const calls = gwsBoundary(h, {
			history: () => historyPage(["105:a1", "106:b1"]),
			list: (params) => {
				if (params.q === "from:b") h.failSubmit = false;
				return params.q === "from:a" ? { messages: [{ id: "a1" }] } : { messages: [{ id: "b1" }] };
			},
		});
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("100");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("100 b1");
		expect(h.submitted).toHaveLength(1);
		expect(nonEmptyFires(h)).toEqual([
			{ program: a.id, matches: ["a1"] },
			{ program: b.id, matches: ["b1"] },
		]);
		expect(countCalls(calls, "messages", "list")).toBe(2);
		expect(countCalls(calls, "messages", "get")).toBe(2);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100", "100"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("105");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("100 b1");
		expect(h.submitted).toHaveLength(2);
		expect(nonEmptyFires(h)).toEqual([
			{ program: a.id, matches: ["a1"] },
			{ program: b.id, matches: ["b1"] },
			{ program: a.id, matches: ["a1"] },
		]);
		expect(countCalls(calls, "messages", "list")).toBe(4);
		expect(countCalls(calls, "messages", "get")).toBe(3);
		await closeSinks(h);
	});

	test("a match sharing a history record with a fired one fires later, once, across a restart", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		h.programs.setMailHistory(a.id, "100", 0);
		let indexed = [{ id: "m1" }];
		gwsBoundary(h, {
			history: (params) => BigInt(String(params.startHistoryId)) < 105n
				? { history: [{ id: "105", messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }], historyId: "200" }
				: { history: [], historyId: "200" },
			list: () => ({ messages: indexed }),
		});
		const first = start(h);
		await first.tick();
		await first.tick();
		expect(nonEmptyFires(h).map((fire) => fire.matches)).toEqual([["m1"]]);
		await first.stop();
		h.programs = openPrograms(h.path);
		indexed = [{ id: "m2" }, { id: "m1" }];
		const second = start(h);
		await second.tick();
		await second.tick();
		expect(nonEmptyFires(h).map((fire) => fire.matches)).toEqual([["m1"], ["m2"]]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("200");
		await closeSinks(h);
	});

	test("a lagging match before a fired one still fires", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		h.programs.setMailHistory(a.id, "100", 0);
		let indexed = [{ id: "m2" }];
		gwsBoundary(h, {
			history: (params) => ({
				history: [
					{ id: "105", messagesAdded: [{ message: { id: "m1" } }] },
					{ id: "106", messagesAdded: [{ message: { id: "m2" } }] },
				].filter((record) => BigInt(record.id) > BigInt(String(params.startHistoryId))),
				historyId: "200",
			}),
			list: () => ({ messages: indexed }),
		});
		const w = start(h);
		await w.tick();
		indexed = [{ id: "m2" }, { id: "m1" }];
		await w.tick();
		await w.tick();
		expect(nonEmptyFires(h).map((fire) => fire.matches)).toEqual([["m2"], ["m1"]]);
		await closeSinks(h);
	});

	test("a burst collapsed into one history record fires every match once, ten at a time", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		h.programs.setMailHistory(a.id, "100", 0);
		const ids = Array.from({ length: 23 }, (_, i) => `m${i + 1}`);
		gwsBoundary(h, {
			history: (params) => ({
				history: BigInt(String(params.startHistoryId)) < 105n
					? [{ id: "105", messagesAdded: ids.map((id) => ({ message: { id } })) }]
					: [],
				historyId: "200",
			}),
			list: () => ({ messages: ids.toReversed().map((id) => ({ id })) }),
		});
		const w = start(h);
		for (let i = 0; i < 4; i++) await w.tick();
		expect(nonEmptyFires(h).map((fire) => fire.matches)).toEqual([ids.slice(0, 10), ids.slice(10, 20), ids.slice(20)]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("200");
		await closeSinks(h);
	});

	test("an expired or edited filter drops a checkpoint that names fired mail", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		h.programs.setMailHistory(a.id, "100 m1", 0);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("100 m1");
		gwsBoundary(
			h,
			{ profile: () => ({ historyId: "300" }) },
			(args, result) => args[2] === "history"
				? { code: 1, stdout: JSON.stringify({ error: { code: 404 } }), stderr: "" }
				: result,
		);
		await start(h).tick();
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("300");
		h.programs.setMailHistory(a.id, "310 m2", a.mailRevision);
		expect(h.programs.update(a.id, { mailFilter: "from:b" }, NOW)!.mailHistoryId).toBeNull();
		h.programs.setMailHistory(a.id, "320 m3", a.mailRevision + 1);
		expect(h.programs.setMailFilter(a.id, "from:c")!.mailHistoryId).toBeNull();
	});

	test("a stored cursor that is not a history id fails only its program", async () => {
		const h = harness();
		const a = mailProgram(h, "A", "from:a");
		const b = mailProgram(h, "B", "from:b");
		h.programs.setMailHistory(a.id, "old", 0);
		h.programs.setMailHistory(b.id, "100", 0);
		const calls = gwsBoundary(h, { history: () => ({ history: [], historyId: "200" }) });
		const w = start(h);
		await w.tick();
		expect(historyStarts(calls)).toEqual(["100"]);
		expect(h.programs.get(a.id)!.mailHistoryId).toBe("old");
		expect(h.programs.get(b.id)!.mailHistoryId).toBe("200");
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(1);
		expect(h.notices[0]!.program).toBe(a.id);
		expect(h.notices[0]!.text).toContain("is not a Gmail history id");
	});
});

test("mail watcher rejects duplicate owners and never scans through a stopped handle", async () => {
	const h = harness();
	let scans = 0;
	const original = h.programs.withMailFilter;
	h.programs.withMailFilter = () => {
		scans++;
		return original();
	};
	const w = start(h);
	try {
		expect(() => start(h)).toThrow("already active");
		await w.stop();
		const stoppedAt = scans;
		await w.tick();
		expect(scans).toBe(stoppedAt);
		const next = start(h);
		try {
			await next.tick();
			expect(scans).toBeGreaterThan(stoppedAt);
			await w.stop();
			expect(() => start(h)).toThrow("already active");
		} finally {
			await next.stop();
		}
	} finally {
		await w.stop();
	}
});

describe("mail outage notices", () => {
	function outage(h: Harness, address: Parameters<ProgramsStore["create"]>[0]["address"]) {
		const program = h.programs.create({ name: "bank watch", charter: "c", mailFilter: "from:bank", address });
		h.programs.setMailHistory(program.id, "100", 0);
		h.historyImpl = async () => { throw new Error("gmail: HTTP 401"); };
		return program;
	}

	function startWith(h: Harness, doors: Parameters<typeof makeMailNoticeRouter>[0]): MailWatcher {
		const w = startMailWatcher({
			programs: h.programs,
			reader: () => h.reader,
			fire: async () => {},
			notify: makeMailNoticeRouter(doors),
			now: () => h.now,
		}, 60_000);
		watchers.push(w);
		return w;
	}

	test("an app program's outage is told in the app, never on Telegram", async () => {
		const h = harness();
		const program = outage(h, { target: formatAddress(appAddress("bank")) });
		const app: { program: number; text: string }[] = [];
		const telegram: unknown[] = [];
		const w = startWith(h, {
			sendTelegram: async (address) => { telegram.push(address); },
			postApp: (id, say) => { app.push({ program: id, text: say("THE PROGRAM") }); },
		});
		await w.tick();
		await tickAfterOutageGrace(h, w);
		await tickAfterOutageGrace(h, w);
		expect(telegram).toEqual([]);
		expect(app).toEqual([{ program: program.id, text: expect.stringContaining("THE PROGRAM is failing (gmail: HTTP 401)") }]);
	});

	test("a Telegram program whose outage meets a detached channel is told once Telegram is back", async () => {
		const h = harness();
		outage(h, ADDRESS);
		const sent: unknown[] = [];
		let api: Api | null = null;
		const w = startWith(h, {
			sendTelegram: (address, text) => sendMailNotice(api, address, text),
			postApp: () => { throw new Error("unexpected app notice"); },
		});
		await w.tick();
		await tickAfterOutageGrace(h, w);
		await w.tick();
		expect(sent).toEqual([]);
		api = {
			sendMessage: async (chatId: number, text: string, opts: unknown) => {
				sent.push({ chatId, text, opts });
				return { message_id: 1 };
			},
		} as unknown as Api;
		await w.tick();
		await w.tick();
		expect(sent).toEqual([{
			chatId: ADDRESS.chatId,
			text: expect.stringContaining('"bank watch" is failing'),
			opts: { message_thread_id: ADDRESS.threadId },
		}]);
	});

	test("a long error is one line and cut short", async () => {
		const h = harness();
		outage(h, ADDRESS);
		h.historyImpl = async () => { throw new Error(`a\nb ${"x".repeat(400)}`); };
		const w = start(h);
		await w.tick();
		await tickAfterOutageGrace(h, w);
		expect(h.notices[0]!.text).toContain(`(a b ${"x".repeat(146)})`);
	});

	test("a failure after a good first baseline is a new outage", async () => {
		const h = harness();
		mailProgram(h);
		let broken = true;
		h.reader!.profileHistoryId = async () => {
			if (broken) throw new Error("gmail: HTTP 500");
			return "100";
		};
		h.historyImpl = async () => { throw new Error("gmail: HTTP 500"); };
		const w = start(h);
		await w.tick();
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(1);
		broken = false;
		await w.tick();
		await w.tick();
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toHaveLength(2);
	});

	test("a program deleted while its mail is being read raises no outage notice", async () => {
		const h = harness();
		const p = mailProgram(h);
		h.programs.setMailHistory(p.id, "100", 0);
		h.historyImpl = async () => { throw new Error("gmail: HTTP 500"); };
		const w = start(h);
		await w.tick();
		h.historyImpl = async () => {
			h.programs.remove(p.id);
			throw new Error("gmail: HTTP 500");
		};
		await tickAfterOutageGrace(h, w);
		expect(h.notices).toEqual([]);
		expect(h.fired).toEqual([]);
	});
});
