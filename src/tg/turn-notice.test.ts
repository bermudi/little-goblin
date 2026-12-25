import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api } from "grammy";
import type { Message } from "../message.ts";
import { openStore, type ConversationStore } from "../conversation.ts";
import { appAddress } from "../conversation-address.ts";
import { setLogFile } from "../log.ts";
import { programFireTag } from "../tags.ts";
import { deferred, sleep, tmpDb, tmpDir, waitUntil } from "../testkit.ts";
import { openTurnJournal, type TurnJournal } from "../turn-journal.ts";
import {
	redeliverLandedReplies,
	sendInterruptedTurnNotices,
	sendStrandedInputNotices,
} from "./turn-notice.ts";

setLogFile(null);

const OPERATORS = [111, 222];
const STARTED = "2026-10-11T00:00:00.000Z";

// The outbox views the old at-open snapshots served: pending interrupted
// notices stand in for interruptedAtOpen, the stranded map for
// strandedAtOpen.
const pendingInterrupted = (j: TurnJournal) => j.pendingBootNotices().interrupted;
const pendingStranded = (j: TurnJournal) =>
	new Map(j.pendingBootNotices().stranded.map((n) => [n.conversationId, n.count] as const));

type Seed = {
	runId: string;
	convId: string;
	calls?: ("planned" | "dispatched" | "completed")[];
	owned?: number[];
	// Present (even null) = noteReplyLanded ran before the crash — the
	// reply seq, or null to hand-craft a pre-column landed row.
	landed?: number | null;
};

function crashBed(setup: (store: ConversationStore) => { seeds: Seed[] }): {
	store: ConversationStore;
	journal: TurnJournal;
	dbPath: string;
} {
	const dbPath = tmpDb("goblin-tn-");
	const first = openStore(dbPath);
	const { seeds } = setup(first);
	const journal = openTurnJournal(first.db);
	for (const s of seeds) {
		journal.beginRun({
			runId: s.runId,
			conversationId: s.convId,
			epoch: 1,
			anchorSeq: null,
			steerMark: null,
			convSnapshot: {},
			toolNames: ["probe"],
			startedAt: STARTED,
			...(s.owned === undefined ? {} : { ownedInputSeqs: s.owned }),
		});
		(s.calls ?? []).forEach((state, i) => {
			const callId = `call-${i}`;
			journal.noteToolInput(s.runId, callId, "probe", { i });
			if (state === "planned") return;
			journal.noteToolDispatch(s.runId, callId, "probe", { i });
			if (state === "completed") journal.noteToolResult(s.runId, callId, { ok: true });
		});
		if (s.landed !== undefined) journal.noteReplyLanded(s.runId, s.landed);
	}
	first.close();
	const store = openStore(dbPath);
	return { store, journal: openTurnJournal(store.db), dbPath };
}

type Send = { chat: number; text: string; settle: ReturnType<typeof deferred<unknown>> };

function fakeApi(opts?: { throwOnChat?: number; autoResolve?: boolean }) {
	const sends: Send[] = [];
	const api = {
		sendMessage: (chat: number, text: string) => {
			const settle = deferred<unknown>();
			sends.push({ chat, text, settle });
			if (opts?.throwOnChat === chat) throw new Error("sync send failure");
			if (opts?.autoResolve === true) settle.resolve({ ok: true });
			return settle.promise;
		},
	} as unknown as Api;
	return { api, sends };
}

type Line = {
	msg: string;
	run: string;
	conversation: string;
	chat: number;
	started: string;
	error: unknown;
};

function logLines(path: string): Line[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Line);
}

const sent = (lines: Line[]) => lines.filter((l) => l.msg === "interrupted turn notice sent");
const failed = (lines: Line[]) =>
	lines.filter((l) => l.msg === "interrupted turn notice send failed");

describe("interrupted turn notices", () => {
	test("each at-open run notifies every operator once; text carries title and counts", async () => {
		const dir = tmpDir("goblin-tn-log-");
		const logPath = join(dir, "goblin.log");
		setLogFile(logPath);
		try {
			const { store, journal } = crashBed((store) => {
				const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
				store.setMeta(dm.id, { title: "ops room" });
				const app = store.resolve(appAddress("ops-app"), "/w");
				return {
					seeds: [
						{ runId: "aaaabbbb-dm", convId: dm.id, calls: ["dispatched", "completed", "planned"] },
						{ runId: "ccccdddd-app", convId: app.id },
					],
				};
			});
			expect(pendingInterrupted(journal).map((n) => n.run.runId).sort()).toEqual([
				"aaaabbbb-dm",
				"ccccdddd-app",
			]);

			const { api, sends } = fakeApi();
			let bootContinued = false;
			const ret = sendInterruptedTurnNotices(
				api,
				pendingInterrupted(journal),
				OPERATORS,
				(id) => store.get(id)?.title ?? undefined,
				journal,
			);
			bootContinued = true;

			expect(ret).toBeUndefined();
			expect(bootContinued).toBe(true);
			expect(sends).toHaveLength(4);
			for (const chat of OPERATORS) {
				expect(sends.filter((s) => s.chat === chat)).toHaveLength(2);
			}

			const dmSend = sends.find((s) => s.text.includes("interrupted turn aaaabbbb"))!;
			expect(dmSend.text).toContain("ops room, started 2026-10-11T00:00:00.000Z");
			expect(dmSend.text).toContain(
				"1 completed, 1 dispatched (ambiguous), 0 resolved, 1 planned tool call(s).",
			);
			expect(dmSend.text).toContain(
				"The process stopped mid-turn and the turn was not replayed — send a message in that conversation to continue; tool effects may already have happened, check before retrying.",
			);

			const appSend = sends.find((s) => s.text.includes("interrupted turn ccccdddd"))!;
			expect(appSend.text).toContain("app/ops-app, started 2026-10-11T00:00:00.000Z");
			expect(appSend.text).toContain(
				"0 completed, 0 dispatched (ambiguous), 0 resolved, 0 planned tool call(s).",
			);
			expect(appSend.text).toContain(
				"The process stopped mid-turn and the turn was not replayed — send a message in that conversation to continue; tool effects may already have happened, check before retrying.",
			);

			expect(sent(logLines(logPath))).toHaveLength(0);
			expect(failed(logLines(logPath))).toHaveLength(0);

			sends[0]!.settle.resolve({ ok: true });
			await waitUntil(
				() => sent(logLines(logPath)).length === 1,
				"first settled send logged while the rest pend",
			);
			const first = sent(logLines(logPath))[0]!;
			expect(first.chat).toBe(sends[0]!.chat);
			expect(sends[0]!.text).toContain(`interrupted turn ${first.run.slice(0, 8)}`);
			expect(failed(logLines(logPath))).toHaveLength(0);

			sends[1]!.settle.reject(new Error("api down"));
			sends[2]!.settle.resolve({ ok: true });
			sends[3]!.settle.resolve({ ok: true });
			await waitUntil(
				() => sent(logLines(logPath)).length + failed(logLines(logPath)).length === 4,
				"all four notice sends logged",
			);

			const lines = logLines(logPath);
			expect(sent(lines)).toHaveLength(3);
			expect(failed(lines)).toHaveLength(1);
			const ok = sent(lines);
			for (const line of ok) {
				expect(OPERATORS).toContain(line.chat);
				expect(["aaaabbbb-dm", "ccccdddd-app"]).toContain(line.run);
				expect(line.conversation).toBe(line.run === "aaaabbbb-dm" ? "dm:1" : "app/ops-app");
				expect(line.started).toBe(STARTED);
			}
			const bad = failed(lines)[0]!;
			expect(bad.chat).toBe(sends[1]!.chat);
			expect(bad.run).toBe(sends[1]!.text.includes("aaaabbbb") ? "aaaabbbb-dm" : "ccccdddd-app");
			expect(bad.conversation).toBe(sends[1]!.text.includes("aaaabbbb") ? "dm:1" : "app/ops-app");
			expect(String(bad.error)).toContain("api down");
			expect(sent(lines).some((l) => l.run === bad.run && l.chat === bad.chat)).toBe(false);

			// Each run reached at least one operator — both notices claim,
			// even though one recipient of the first run failed.
			await waitUntil(() => pendingInterrupted(journal).length === 0, "both notices claimed");
			store.close();
		} finally {
			setLogFile(null);
		}
	});

	test("an undelivered notice survives its boot — only a landed send consumes it (#579)", async () => {
		const { store, journal, dbPath } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			return { seeds: [{ runId: "eeeeffff-old", convId: dm.id }] };
		});
		const { api, sends } = fakeApi();

		// Boot 1 dies before the Telegram attach: the notice was never
		// even attempted. The next open still owes it.
		store.close();
		const second = openStore(dbPath);
		const journal2 = openTurnJournal(second.db);
		expect(pendingInterrupted(journal2).map((n) => n.run.runId)).toEqual(["eeeeffff-old"]);
		expect(journal2.interrupted().map((r) => r.runId)).toEqual(["eeeeffff-old"]);

		// Boot 2 attaches but every send fails — the row stays owed.
		sendInterruptedTurnNotices(api, pendingInterrupted(journal2), OPERATORS, () => undefined, journal2);
		expect(sends).toHaveLength(2);
		for (const s of sends) s.settle.reject(new Error("api down"));
		await Promise.allSettled(sends.map((s) => s.settle.promise));
		expect(pendingInterrupted(journal2).map((n) => n.run.runId)).toEqual(["eeeeffff-old"]);
		second.close();

		// Boot 3 attaches and the send lands — the debt clears, and no
		// later open resurrects it.
		const third = openStore(dbPath);
		const journal3 = openTurnJournal(third.db);
		const sends3 = fakeApi();
		sendInterruptedTurnNotices(
			sends3.api,
			pendingInterrupted(journal3),
			OPERATORS,
			() => undefined,
			journal3,
		);
		expect(sends3.sends).toHaveLength(2);
		sends3.sends[0]!.settle.resolve({ ok: true });
		sends3.sends[1]!.settle.resolve({ ok: true });
		await waitUntil(() => pendingInterrupted(journal3).length === 0, "notice claimed on landing");

		// A fresh crash adds its own notice; the delivered one stays gone.
		journal3.beginRun({
			runId: "99990000-new",
			conversationId: "dm:1",
			epoch: 1,
			anchorSeq: null,
			steerMark: null,
			convSnapshot: {},
			toolNames: ["probe"],
			startedAt: STARTED,
		});
		third.close();
		const fourth = openStore(dbPath);
		const journal4 = openTurnJournal(fourth.db);
		expect(pendingInterrupted(journal4).map((n) => n.run.runId)).toEqual(["99990000-new"]);
		expect(
			journal4
				.interrupted()
				.map((r) => r.runId)
				.sort(),
		).toEqual(["99990000-new", "eeeeffff-old"]);
		fourth.close();
	});

	test("a notice whose run left 'interrupted' before delivery is claimed without sending", () => {
		const { store, journal } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			return { seeds: [{ runId: "settled-run", convId: dm.id }] };
		});
		// The durable outbox can outlive its advice: the run reached a
		// terminal state through some later path before the send landed.
		store.db.run("UPDATE turn_runs SET status = 'abandoned' WHERE run_id = 'settled-run'");
		const { api, sends } = fakeApi();
		sendInterruptedTurnNotices(api, pendingInterrupted(journal), OPERATORS, () => undefined, journal);
		expect(sends).toHaveLength(0);
		expect(pendingInterrupted(journal)).toHaveLength(0);
		store.close();
	});

	test("a turn the operator stopped before the crash owes no interruption warning", () => {
		const { store, journal } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			return { seeds: [{ runId: "stopped-run", convId: dm.id }] };
		});
		store.db.run("UPDATE turn_runs SET stopped = 1 WHERE run_id = 'stopped-run'");
		const { api, sends } = fakeApi();
		sendInterruptedTurnNotices(api, pendingInterrupted(journal), OPERATORS, () => undefined, journal);
		expect(sends).toHaveLength(0);
		expect(pendingInterrupted(journal)).toHaveLength(0);
		store.close();
	});

	test("all sends failing logs one failure per recipient and no success", async () => {
		const dir = tmpDir("goblin-tn-log-");
		const logPath = join(dir, "goblin.log");
		setLogFile(logPath);
		try {
			const { store, journal } = crashBed((store) => {
				const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
				return { seeds: [{ runId: "deadbeef-run", convId: dm.id }] };
			});
			const { api, sends } = fakeApi();
			sendInterruptedTurnNotices(api, pendingInterrupted(journal), OPERATORS, () => undefined, journal);
			expect(sends).toHaveLength(2);
			for (const s of sends) s.settle.reject(new Error("all down"));
			await waitUntil(() => failed(logLines(logPath)).length === 2, "both failed sends logged");

			const lines = logLines(logPath);
			expect(sent(lines)).toHaveLength(0);
			expect(
				failed(lines)
					.map((l) => l.chat)
					.sort(),
			).toEqual([...OPERATORS].sort());
			for (const l of failed(lines)) {
				expect(l.run).toBe("deadbeef-run");
				expect(l.conversation).toBe("dm:1");
				expect(String(l.error)).toContain("all down");
			}
			// No send landed — the notice stays owed for the next boot.
			expect(pendingInterrupted(journal).map((n) => n.run.runId)).toEqual(["deadbeef-run"]);
			store.close();
		} finally {
			setLogFile(null);
		}
	});

	test("a synchronous sendMessage throw is isolated — other recipients are still attempted", async () => {
		const dir = tmpDir("goblin-tn-log-");
		const logPath = join(dir, "goblin.log");
		setLogFile(logPath);
		try {
			const { store, journal } = crashBed((store) => {
				const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
				return { seeds: [{ runId: "cafef00d-run", convId: dm.id }] };
			});
			const { api, sends } = fakeApi({ throwOnChat: 222 });
			sendInterruptedTurnNotices(api, pendingInterrupted(journal), OPERATORS, () => undefined, journal);
			expect(sends).toHaveLength(2);
			for (const s of sends) {
				if (s.chat === 222) continue;
				s.settle.resolve({ ok: true });
			}
			await waitUntil(
				() => sent(logLines(logPath)).length + failed(logLines(logPath)).length === 2,
				"both send outcomes logged",
			);

			const lines = logLines(logPath);
			expect(sent(lines)).toHaveLength(1);
			expect(sent(lines)[0]!.chat).toBe(111);
			expect(failed(lines)).toHaveLength(1);
			expect(failed(lines)[0]!.chat).toBe(222);
			expect(failed(lines)[0]!.run).toBe("cafef00d-run");
			expect(String(failed(lines)[0]!.error)).toContain("sync send failure");
			// One operator got it — the notice claims despite the other's
			// synchronous throw.
			await waitUntil(() => pendingInterrupted(journal).length === 0, "notice claimed");
			store.close();
		} finally {
			setLogFile(null);
		}
	});
});

describe("stranded input notices", () => {
	const user = (text: string, metadata?: Message["metadata"]): Message => ({
		id: crypto.randomUUID(),
		role: "user",
		parts: [{ type: "text", text }],
		...(metadata === undefined ? {} : { metadata }),
	});
	const assistant = (text: string): Message => ({
		id: crypto.randomUUID(),
		role: "assistant",
		parts: [{ type: "text", text }],
	});

	// The strand scope is the dead process's lifetime: input appended
	// between two journal opens was accepted by the process that just
	// died. `mid` plays that lifetime — appends and run seeds — on the
	// first store; the returned journal is the restart's open.
	function lifetimeBed(mid: (store: ConversationStore, journal: TurnJournal) => void): {
		store: ConversationStore;
		journal: TurnJournal;
		dbPath: string;
	} {
		const dbPath = tmpDb("goblin-tn-");
		const first = openStore(dbPath);
		const firstJournal = openTurnJournal(first.db);
		mid(first, firstJournal);
		first.close();
		const store = openStore(dbPath);
		return { store, journal: openTurnJournal(store.db), dbPath };
	}

	test("counts only user events no run admitted and no reply answered; one line per conversation", async () => {
		const dir = tmpDir("goblin-tn-log-");
		const logPath = join(dir, "goblin.log");
		setLogFile(logPath);
		try {
			const { store, journal } = lifetimeBed((s, j) => {
				const dm = s.resolve({ kind: "dm", chatId: 1 }, "/w");
				s.setMeta(dm.id, { title: "ops room" });
				const other = s.resolve({ kind: "dm", chatId: 2 }, "/w");
				const quiet = s.resolve({ kind: "dm", chatId: 3 }, "/w");
				const app = s.resolve(appAddress("ops-app"), "/w");
				// Answered input an interrupted run owned — not stranded.
				const [asked] = s.append(dm.id, [user("earlier question")]);
				s.append(dm.id, [assistant("answer")]);
				// Fenced input: landed after the run's owned floor.
				s.append(dm.id, [user("did this land?")]);
				// Machinery speech and a legacy resume marker never count.
				s.append(dm.id, [user(`${programFireTag("nightly", "cron")}\ncharter`)]);
				s.append(dm.id, [
					user("resume please", { goblinResume: { sourceRunId: "aaaabbbb-dm" } }),
				]);
				s.append(other.id, [user("one"), user("two")]);
				// A user event an assistant reply already answered.
				s.append(quiet.id, [user("q")]);
				s.append(quiet.id, [assistant("a")]);
				s.append(app.id, [user("app input")]);
				j.beginRun({
					runId: "aaaabbbb-dm",
					conversationId: dm.id,
					epoch: 1,
					anchorSeq: null,
					steerMark: null,
					convSnapshot: {},
					toolNames: ["probe"],
					startedAt: STARTED,
					ownedInputSeqs: [asked!],
				});
			});

			expect(pendingStranded(journal).get("dm:1")).toBe(1);
			expect(pendingStranded(journal).get("dm:2")).toBe(2);
			expect(pendingStranded(journal).has("dm:3")).toBe(false);
			expect(pendingStranded(journal).get("app/ops-app")).toBe(1);
			// Post-open input belongs to the live runtime — the outbox row
			// fixed at open never picks it up.
			store.append("dm:1", [user("new input after boot")]);
			expect(pendingStranded(journal).get("dm:1")).toBe(1);

			const { api, sends } = fakeApi();
			const ret = sendStrandedInputNotices(
				api,
				journal.pendingBootNotices().stranded,
				OPERATORS,
				(id) => store.get(id)?.title ?? undefined,
				journal,
			);
			expect(ret).toBeUndefined();
			expect(sends).toHaveLength(6);
			for (const chat of OPERATORS) {
				expect(sends.filter((s) => s.chat === chat)).toHaveLength(3);
			}
			const dm1 = sends.find((s) => s.text.startsWith("ops room:"))!;
			expect(dm1.text).toBe(
				"ops room: 1 message(s) you sent before the restart " +
					"weren't answered — send a message in that conversation to continue",
			);
			const dm2 = sends.find((s) => s.text.startsWith("dm:2:"))!;
			expect(dm2.text).toBe(
				"dm:2: 2 message(s) you sent before the restart " +
					"weren't answered — send a message in that conversation to continue",
			);
			const appSend = sends.find((s) => s.text.startsWith("app/ops-app:"))!;
			expect(appSend.text).toContain(
				"1 message(s) you sent before the restart weren't answered",
			);
			expect(appSend.text).toContain("open that conversation in the app to continue");

			for (const s of sends) s.settle.resolve({ ok: true });
			const strandedSent = (lines: Line[]) =>
				lines.filter((l) => l.msg === "stranded input notice sent");
			await waitUntil(
				() => strandedSent(logLines(logPath)).length === 6,
				"all stranded sends logged",
			);
			// Every conversation reached an operator — all three notices claim.
			await waitUntil(
				() => journal.pendingBootNotices().stranded.length === 0,
				"stranded notices claimed on landing",
			);
			store.close();
		} finally {
			setLogFile(null);
		}
	});

	test("input created before the previous open is not flagged — it predates the dead process", () => {
		const dbPath = tmpDb("goblin-tn-");
		const first = openStore(dbPath);
		first.resolve({ kind: "dm", chatId: 1 }, "/w");
		first.append("dm:1", [user("pre-journal input")]);
		// Pre-journal input reads as history from before the turn
		// journal: stamp it strictly before this store's first open.
		first.db.run("UPDATE events SET created_at = '2020-01-01T00:00:00.000Z'");
		openTurnJournal(first.db);
		first.close();
		const store = openStore(dbPath);
		const journal = openTurnJournal(store.db);
		expect(pendingStranded(journal).size).toBe(0);
		store.close();
	});

	test("input accepted between two opens, unanswered and above the floor, is flagged", () => {
		const { store, journal } = lifetimeBed((s, j) => {
			s.resolve({ kind: "dm", chatId: 1 }, "/w");
			const [answered] = s.append("dm:1", [user("answered before")]);
			s.append("dm:1", [assistant("reply")]);
			s.append("dm:1", [user("accepted, never admitted")]);
			j.beginRun({
				runId: "run-owned",
				conversationId: "dm:1",
				epoch: 1,
				anchorSeq: null,
				steerMark: null,
				convSnapshot: {},
				toolNames: ["probe"],
				startedAt: STARTED,
				ownedInputSeqs: [answered!],
			});
		});
		expect(pendingStranded(journal).get("dm:1")).toBe(1);
		store.close();
	});

	test("the first open of a store flags nothing — no previous lifetime is known", () => {
		const store = openStore(tmpDb("goblin-tn-"));
		store.resolve({ kind: "dm", chatId: 1 }, "/w");
		store.append("dm:1", [user("unanswered old input")]);
		store.db.run("UPDATE events SET created_at = '2020-01-01T00:00:00.000Z'");
		const journal = openTurnJournal(store.db);
		expect(pendingStranded(journal).size).toBe(0);
		store.close();
	});

	test("a third open adds no second row — the debt is one row until delivered", async () => {
		const dbPath = tmpDb("goblin-tn-");
		const first = openStore(dbPath);
		first.resolve({ kind: "dm", chatId: 1 }, "/w");
		openTurnJournal(first.db);
		first.append("dm:1", [user("accepted by the first process")]);
		// The restart lands in a later tick so the input's created_at is
		// strictly before the second open's — the same-ms edge would
		// otherwise read as inside the second process's lifetime.
		await sleep(5);
		first.close();
		const second = openStore(dbPath);
		const journal2 = openTurnJournal(second.db);
		expect(pendingStranded(journal2).get("dm:1")).toBe(1);
		second.close();
		// The second boot's notice never sent (say it died before the
		// attach): the third open must not count the window again — one
		// owed row, not two.
		const third = openStore(dbPath);
		const journal3 = openTurnJournal(third.db);
		expect(journal3.pendingBootNotices().stranded).toEqual([
			{ id: expect.any(Number), conversationId: "dm:1", count: 1 },
		]);
		third.close();
	});
});

describe("landed reply re-delivery", () => {
	test("re-delivers the landed reply to its own chat, marks it delivered, and skips its notice", async () => {
		const { store, journal } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			const app = store.resolve(appAddress("ops-app"), "/w");
			const legacy = store.resolve({ kind: "dm", chatId: 9 }, "/w");
			store.append(dm.id, [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
			]);
			const [replySeq] = store.append(dm.id, [
				{
					id: "a1",
					role: "assistant",
					parts: [{ type: "text", text: "the reply that never sent" }],
				},
			]);
			store.append(app.id, [
				{ id: "a2", role: "assistant", parts: [{ type: "text", text: "app reply" }] },
			]);
			return {
				seeds: [
					{ runId: "aaaabbbb-dm", convId: dm.id, landed: replySeq! },
					{ runId: "ccccdddd-app", convId: app.id, landed: 1 },
					{ runId: "eeeeffff-legacy", convId: legacy.id, landed: null },
					{ runId: "99990000-plain", convId: dm.id },
				],
			};
		});

		expect(
			journal
				.landedPendingReplies()
				.map((r) => r.runId)
				.sort(),
		).toEqual(["aaaabbbb-dm", "ccccdddd-app", "eeeeffff-legacy"]);

		const { api, sends } = fakeApi({ autoResolve: true });
		const delivered = await redeliverLandedReplies(
			api,
			journal.landedPendingReplies(),
			store,
			journal,
		);
		expect(delivered).toEqual(new Set(["aaaabbbb-dm", "ccccdddd-app"]));

		// The dm reply went to the conversation's own chat, exactly once —
		// not to operators, not duplicated.
		expect(sends).toHaveLength(1);
		expect(sends[0]!.chat).toBe(1);
		expect(sends[0]!.text).toBe("the reply that never sent");
		sends[0]!.settle.resolve({ ok: true });
		expect(journal.get("aaaabbbb-dm")!.delivery).toBe("delivered");
		expect(journal.get("ccccdddd-app")!.delivery).toBe("delivered");
		expect(journal.get("eeeeffff-legacy")!.delivery).toBe("pending");

		// Notices go only to rows still owed one: the sender drops and
		// claims the re-delivered rows by reading their delivery state,
		// the legacy and plain interrupted rows get their DMs.
		sendInterruptedTurnNotices(
			api,
			journal.pendingBootNotices().interrupted,
			OPERATORS,
			() => undefined,
			journal,
		);
		const notices = sends.filter((s) => s.text.includes("interrupted turn"));
		expect(notices).toHaveLength(4);
		expect(notices.some((s) => s.text.includes("aaaabbbb"))).toBe(false);
		expect(notices.some((s) => s.text.includes("ccccdddd"))).toBe(false);
		expect(notices.filter((s) => s.text.includes("eeeeffff"))).toHaveLength(2);
		expect(notices.filter((s) => s.text.includes("99990000"))).toHaveLength(2);
		await waitUntil(
			() => journal.pendingBootNotices().interrupted.length === 0,
			"every interrupted notice sent or dropped",
		);

		// A second pass sends nothing and marks nothing — delivered rows
		// dropped out of the pending set.
		expect(
			await redeliverLandedReplies(api, journal.landedPendingReplies(), store, journal),
		).toEqual(new Set());
		expect(journal.landedPendingReplies().map((r) => r.runId)).toEqual([
			"eeeeffff-legacy",
		]);
		for (const s of sends) s.settle.resolve({ ok: true });
		await Promise.allSettled(sends.map((s) => s.settle.promise));
		store.close();
	});

	test("a re-delivered reply reads like the live one: formatted, with its parts apart", async () => {
		const { store, journal } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			const [replySeq] = store.append(dm.id, [
				{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "text", text: "Let me check." },
						{ type: "text", text: "**Done.**" },
					],
				},
			]);
			return { seeds: [{ runId: "aaaabbbb-dm", convId: dm.id, landed: replySeq! }] };
		});
		const { api, sends } = fakeApi({ autoResolve: true });
		await redeliverLandedReplies(api, journal.landedPendingReplies(), store, journal);
		expect(sends.map((s) => s.text)).toEqual(["Let me check.\n\n<b>Done.</b>"]);
		store.close();
	});

	test("a failed re-delivery stays pending and keeps its interrupted notice", async () => {
		const { store, journal } = crashBed((store) => {
			const dm = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			const [replySeq] = store.append(dm.id, [
				{
					id: "a1",
					role: "assistant",
					parts: [{ type: "text", text: "undelivered reply" }],
				},
			]);
			return { seeds: [{ runId: "aaaabbbb-dm", convId: dm.id, landed: replySeq! }] };
		});

		const { api, sends } = fakeApi();
		const pending = redeliverLandedReplies(
			api,
			journal.landedPendingReplies(),
			store,
			journal,
		);
		sends[0]!.settle.reject(new Error("telegram down"));
		expect(await pending).toEqual(new Set());
		expect(journal.get("aaaabbbb-dm")!.delivery).toBe("pending");

		sendInterruptedTurnNotices(
			api,
			journal.pendingBootNotices().interrupted,
			OPERATORS,
			() => undefined,
			journal,
		);
		expect(
			sends.filter((s) => s.text.includes("interrupted turn aaaabbbb")),
		).toHaveLength(2);
		for (const s of sends) {
			if (s.text.includes("interrupted turn")) s.settle.resolve({ ok: true });
		}
		await waitUntil(
			() => journal.pendingBootNotices().interrupted.length === 0,
			"notice claimed after landing",
		);
		await Promise.allSettled(sends.map((s) => s.settle.promise));
		store.close();
	});
});
