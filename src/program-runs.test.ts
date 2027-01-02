import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createProgramRuns, PROGRAM_RUNS_KEPT } from "./program-runs.ts";
import type { ProgramOutcome, ProgramRunFinishStatus } from "./program-runs.ts";
import { flushProgramAlerts, installProgramAlerts, recordRunNotice } from "./program-alerts.ts";
import { tmpDb } from "./testkit.ts";

const SCHEDULED = new Date("2026-12-20T09:00:00.000Z");
const STARTED = new Date("2026-12-20T09:00:05.000Z");

function createPrograms(db: Database): void {
	db.exec(`CREATE TABLE programs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		enabled INTEGER NOT NULL DEFAULT 1,
		target TEXT
	)`);
}

describe("program runs", () => {
	test("start records a starting occurrence and latest returns it", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const id = runs.start(7, SCHEDULED, STARTED);
			expect(typeof id).toBe("number");
			expect(runs.latest(7)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: STARTED.toISOString(),
				status: "starting",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
			expect(runs.latest(8)).toBeNull();
		} finally {
			db.close();
		}
	});

	test("repeated starts for the same occurrence are idempotent", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const id = runs.start(7, SCHEDULED, STARTED);
			const later = new Date("2026-12-20T09:00:09.000Z");
			expect(runs.start(7, SCHEDULED, later)).toBe(id);
			runs.finish(id, "submitted", later);
			expect(runs.start(7, SCHEDULED, new Date("2026-12-20T09:00:12.000Z"))).toBe(id);
			expect(runs.latest(7)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: later.toISOString(),
				status: "submitted",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
			expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM program_runs").get()?.n).toBe(1);
		} finally {
			db.close();
		}
	});

	test("latest returns the newest occurrence for each program", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const earlier = new Date("2026-12-20T08:00:00.000Z");
			const later = new Date("2026-12-20T10:00:00.000Z");
			const first = runs.start(7, earlier, earlier);
			const second = runs.start(7, later, later);
			const other = runs.start(8, earlier, earlier);
			expect(runs.latest(7)?.id).toBe(second);
			expect(runs.latest(8)?.id).toBe(other);
			expect(first).not.toBe(second);
			runs.finish(first, "skipped_late", later);
			expect(runs.latest(7)?.status).toBe("starting");
		} finally {
			db.close();
		}
	});

	test("finish records every outcome and updates updatedAt", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const outcomes: ProgramRunFinishStatus[] = [
				"submitted",
				"submit_failed",
				"skipped_late",
				"turn_completed",
				"turn_failed",
				"interrupted",
			];
			for (const [index, outcome] of outcomes.entries()) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				const id = runs.start(7, scheduled, STARTED);
				const at = new Date(STARTED.getTime() + (index + 1) * 60_000);
				runs.finish(id, outcome, at);
				expect(runs.latest(7)).toEqual({
					id,
					scheduledFor: scheduled.toISOString(),
					startedAt: STARTED.toISOString(),
					updatedAt: at.toISOString(),
					status: outcome,
					outcome: null,
					reason: null,
					conversationId: null,
					message: null,
					notice: null,
				});
			}
		} finally {
			db.close();
		}
	});

	test("submitted never overwrites a terminal state, including a synchronous callback", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const terminal: ProgramRunFinishStatus[] = [
				"submit_failed",
				"skipped_late",
				"turn_completed",
				"turn_failed",
				"interrupted",
			];
			for (const [index, outcome] of terminal.entries()) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				const id = runs.start(7, scheduled, STARTED);
				const terminalAt = new Date(STARTED.getTime() + 1_000);
				runs.finish(id, outcome, terminalAt);
				const submittedAt = new Date(STARTED.getTime() + 2_000);
				runs.finish(id, "submitted", submittedAt);
				expect(runs.latest(7)).toEqual({
					id,
					scheduledFor: scheduled.toISOString(),
					startedAt: STARTED.toISOString(),
					updatedAt: terminalAt.toISOString(),
					status: outcome,
					outcome: null,
					reason: null,
					conversationId: null,
					message: null,
					notice: null,
				});
			}
			const submittedId = runs.start(7, new Date(SCHEDULED.getTime() + 600_000), STARTED);
			runs.finish(submittedId, "submitted", STARTED);
			runs.finish(submittedId, "turn_completed", new Date(STARTED.getTime() + 1_000));
			runs.finish(submittedId, "submitted", new Date(STARTED.getTime() + 2_000));
			expect(runs.latest(7)?.status).toBe("turn_completed");
		} finally {
			db.close();
		}
	});

	test("a finished run is final: a late completion cannot turn an interrupted run into a success", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const id = runs.start(7, SCHEDULED, STARTED);
			runs.finish(id, "interrupted", STARTED);
			runs.finish(id, "turn_completed", new Date(STARTED.getTime() + 1_000));
			expect(runs.latest(7)?.status).toBe("interrupted");
		} finally {
			db.close();
		}
	});

	test("history is bounded per program without touching other programs", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const keptOther = runs.start(2, SCHEDULED, STARTED);
			for (let index = 0; index < PROGRAM_RUNS_KEPT + 5; index += 1) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				const id = runs.start(1, scheduled, scheduled);
				runs.finish(id, "turn_completed", scheduled);
			}
			expect(
				db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM program_runs WHERE program_id = ?").get(1)?.n,
			).toBe(PROGRAM_RUNS_KEPT);
			expect(
				db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM program_runs WHERE program_id = ?").get(2)?.n,
			).toBe(1);
			expect(runs.latest(2)?.id).toBe(keptOther);
			expect(runs.latest(1)?.scheduledFor).toBe(
				new Date(SCHEDULED.getTime() + (PROGRAM_RUNS_KEPT + 4) * 60_000).toISOString(),
			);
		} finally {
			db.close();
		}
	});

	test("pruning keeps active runs and deletes only old terminal runs", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const oldest = runs.start(1, SCHEDULED, STARTED);
			runs.finish(oldest, "submitted", STARTED);
			const firstTerminal = runs.start(1, new Date(SCHEDULED.getTime() + 60_000), STARTED);
			runs.finish(firstTerminal, "turn_completed", STARTED);
			for (let index = 2; index < PROGRAM_RUNS_KEPT + 1; index += 1) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				const id = runs.start(1, scheduled, scheduled);
				runs.finish(id, "turn_completed", scheduled);
			}
			const next = runs.start(
				1,
				new Date(SCHEDULED.getTime() + (PROGRAM_RUNS_KEPT + 1) * 60_000),
				STARTED,
			);
			runs.finish(next, "turn_completed", STARTED);
			expect(runs.get(oldest)?.status).toBe("submitted");
			expect(runs.get(firstTerminal)).toBeNull();
			const at = new Date(STARTED.getTime() + 60_000);
			runs.finish(oldest, "turn_completed", at);
			expect(runs.get(oldest)?.status).toBe("turn_completed");
			expect(
				db
					.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM program_runs WHERE program_id = 1")
					.get()?.n,
			).toBe(PROGRAM_RUNS_KEPT + 1);
		} finally {
			db.close();
		}
	});

	test("a re-offered terminal occurrence reopens instead of reusing a closed run", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			const runs = createProgramRuns(db);
			db.exec(`CREATE TABLE program_run_alerts (
				run_id INTEGER PRIMARY KEY,
				program_id INTEGER NOT NULL,
				scheduled_for TEXT NOT NULL,
				problem TEXT NOT NULL
			);
			CREATE TRIGGER program_run_terminal_alert
			AFTER UPDATE OF status ON program_runs
			WHEN OLD.status IN ('starting', 'submitted')
			AND (NEW.status IN ('submit_failed', 'skipped_late', 'turn_failed', 'interrupted')
				OR (NEW.status = 'turn_completed' AND COALESCE(NEW.outcome, 'unconfirmed') NOT IN ('done', 'no_change')))
			BEGIN
				INSERT INTO program_run_alerts (run_id, program_id, scheduled_for, problem)
				VALUES (NEW.id, NEW.program_id, NEW.scheduled_for,
					CASE WHEN NEW.status = 'turn_completed' THEN COALESCE(NEW.outcome, 'unconfirmed') ELSE NEW.status END);
			END;`);
			installProgramAlerts(db);
			const alerts = () =>
				db
					.query<{ run_id: number; problem: string }, []>(
						"SELECT run_id, problem FROM program_run_alerts ORDER BY run_id",
					)
					.all();
			db.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, program_run_id INTEGER, program_home TEXT)");
			db.run("INSERT INTO conversations (id) VALUES ('app/run-chat')");
			const id = runs.start(7, SCHEDULED, STARTED);
			runs.attachConversation(id, "app/run-chat");
			expect(runs.report(id, "done", "checked", STARTED, "All clear")).toBe(true);
			runs.finish(id, "submitted", STARTED);
			expect(runs.interruptPending(new Date(STARTED.getTime() + 1_000))).toBe(1);
			expect(alerts()).toEqual([{ run_id: id, problem: "interrupted" }]);
			const reopenedAt = new Date(STARTED.getTime() + 2_000);
			expect(runs.start(7, SCHEDULED, reopenedAt)).toBe(id);
			expect(runs.get(id)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: reopenedAt.toISOString(),
				updatedAt: reopenedAt.toISOString(),
				status: "starting",
				outcome: null,
				reason: null,
				conversationId: "app/run-chat",
				message: null,
				notice: null,
			});
			const reportedAt = new Date(STARTED.getTime() + 3_000);
			expect(runs.report(id, "blocked", "Missing access", reportedAt)).toBe(true);
			runs.finish(id, "turn_completed", reportedAt);
			expect(alerts()).toEqual([{ run_id: id, problem: "blocked" }]);
		} finally {
			db.close();
		}
	});

	test("reopening clears a pending alert so an earlier problem is not joined to a later outcome", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			const runs = createProgramRuns(db);
			installProgramAlerts(db);
			const pending = () =>
				db
					.query<{ run_id: number; problem: string }, []>(
						"SELECT run_id, problem FROM program_run_alerts ORDER BY run_id",
					)
					.all();
			const id = runs.start(7, SCHEDULED, STARTED);
			runs.finish(id, "submitted", STARTED);
			expect(runs.interruptPending(new Date(STARTED.getTime() + 1_000))).toBe(1);
			expect(pending()).toEqual([{ run_id: id, problem: "interrupted" }]);
			const reopenedAt = new Date(STARTED.getTime() + 2_000);
			expect(runs.start(7, SCHEDULED, reopenedAt)).toBe(id);
			expect(pending()).toEqual([]);
			const reportedAt = new Date(STARTED.getTime() + 3_000);
			expect(runs.report(id, "done", null, reportedAt)).toBe(true);
			runs.finish(id, "turn_completed", reportedAt);
			expect(pending()).toEqual([]);
			const notices: string[] = [];
			flushProgramAlerts(db, (text) => notices.push(text));
			expect(notices).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("a database from before replies gains the column and queues reports", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			db.exec(`CREATE TABLE program_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				program_id INTEGER NOT NULL,
				scheduled_for TEXT NOT NULL,
				started_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				status TEXT NOT NULL,
				outcome TEXT,
				reason TEXT,
				conversation_id TEXT,
				message TEXT,
				UNIQUE (program_id, scheduled_for)
			)`);
			db.run(
				"INSERT INTO program_runs (program_id, scheduled_for, started_at, updated_at, status, outcome) VALUES (7, ?, ?, ?, 'turn_completed', 'done')",
				[SCHEDULED.toISOString(), STARTED.toISOString(), STARTED.toISOString()],
			);
			const runs = createProgramRuns(db);
			installProgramAlerts(db);
			installProgramAlerts(db);
			const columns = db.query<{ name: string }, []>("PRAGMA table_info(program_runs)").all().map((c) => c.name);
			expect(columns).toContain("reply");
			expect(columns).toContain("chat_id");
			expect(runs.latest(7)?.status).toBe("turn_completed");
			const later = new Date(SCHEDULED.getTime() + 60_000);
			const id = runs.start(7, later, STARTED);
			expect(runs.report(id, "done", null, STARTED)).toBe(true);
			runs.finish(id, "turn_completed", STARTED, "Words.");
			const blank = runs.start(7, new Date(later.getTime() + 60_000), STARTED);
			runs.finish(blank, "turn_completed", STARTED);
			expect(
				db.query<{ run_id: number; problem: string }, []>("SELECT run_id, problem FROM program_run_alerts ORDER BY run_id").all(),
			).toEqual([
				{ run_id: id, problem: "report" },
				{ run_id: blank, problem: "unconfirmed" },
			]);
		} finally {
			db.close();
		}
	});

	test("only service startup interrupts unfinished occurrences", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			runs.start(1, SCHEDULED, STARTED);
			runs.finish(runs.start(2, SCHEDULED, STARTED), "submitted", STARTED);
			runs.finish(runs.start(3, SCHEDULED, STARTED), "turn_completed", STARTED);
			const next = createProgramRuns(db);
			expect(next.latest(2)?.status).toBe("submitted");
			expect(next.interruptPending(STARTED)).toBe(2);
			expect(next.interruptPending(STARTED)).toBe(0);
			expect(next.latest(1)?.status).toBe("interrupted");
			expect(next.latest(2)?.status).toBe("interrupted");
			expect(next.latest(3)?.status).toBe("turn_completed");
		} finally {
			db.close();
		}
	});

	test("rows survive reopening the database", () => {
		const path = tmpDb("goblin-program-runs-");
		const first = new Database(path);
		let id: number;
		try {
			const runs = createProgramRuns(first);
			id = runs.start(7, SCHEDULED, STARTED);
			runs.finish(id, "interrupted", new Date("2026-12-20T09:01:00.000Z"));
		} finally {
			first.close();
		}
		const second = new Database(path);
		try {
			const runs = createProgramRuns(second);
			expect(runs.latest(7)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: "2026-12-20T09:01:00.000Z",
				status: "interrupted",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
		} finally {
			second.close();
		}
	});

	test("get returns a run by id and null when missing", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const id = runs.start(7, SCHEDULED, STARTED);
			expect(runs.get(id)).toEqual(runs.latest(7));
			expect(runs.get(id + 1)).toBeNull();
		} finally {
			db.close();
		}
	});

	test("report records each outcome without changing execution status", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			const runs = createProgramRuns(db);
			const outcomes: ProgramOutcome[] = ["done", "no_change", "blocked", "needs_operator"];
			for (const [index, outcome] of outcomes.entries()) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				const id = runs.start(7, scheduled, STARTED);
				if (index % 2 === 1) runs.finish(id, "submitted", STARTED);
				const reportedAt = new Date(STARTED.getTime() + (index + 1) * 60_000);
				expect(runs.report(id, outcome, `why ${outcome}`, reportedAt)).toBe(true);
				expect(runs.get(id)).toEqual({
					id,
					scheduledFor: scheduled.toISOString(),
					startedAt: STARTED.toISOString(),
					updatedAt: reportedAt.toISOString(),
					status: index % 2 === 1 ? "submitted" : "starting",
					outcome,
					reason: `why ${outcome}`,
					conversationId: null,
					message: null,
					notice: null,
				});
			}
			const finished = runs.start(7, new Date(SCHEDULED.getTime() + 600_000), STARTED);
			expect(runs.report(finished, "done", null, STARTED)).toBe(true);
			const finishedAt = new Date(STARTED.getTime() + 1_000);
			runs.finish(finished, "turn_completed", finishedAt);
			expect(runs.get(finished)).toEqual({
				id: finished,
				scheduledFor: new Date(SCHEDULED.getTime() + 600_000).toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: finishedAt.toISOString(),
				status: "turn_completed",
				outcome: "done",
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
		} finally {
			db.close();
		}
	});

	test("report requires an active run and an enabled existing program", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1), (8, 0)");
			const runs = createProgramRuns(db);
			const at = new Date(STARTED.getTime() + 1_000);
			const id = runs.start(7, SCHEDULED, STARTED);
			db.run("UPDATE programs SET enabled = 0 WHERE id = 7");
			expect(runs.report(id, "done", "disabled", at)).toBe(false);
			expect(runs.get(id)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: STARTED.toISOString(),
				status: "starting",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
			db.run("UPDATE programs SET enabled = 1 WHERE id = 7");
			expect(runs.report(id, "blocked", "waiting", at)).toBe(true);
			const deleted = runs.start(7, new Date(SCHEDULED.getTime() + 60_000), STARTED);
			db.run("DELETE FROM programs WHERE id = 7");
			expect(runs.report(deleted, "done", null, at)).toBe(false);
			expect(runs.get(deleted)?.outcome).toBeNull();
			const disabled = runs.start(8, SCHEDULED, STARTED);
			expect(runs.report(disabled, "done", null, at)).toBe(false);
			expect(runs.get(disabled)?.outcome).toBeNull();
			const missing = runs.start(9, SCHEDULED, STARTED);
			expect(runs.report(missing, "done", null, at)).toBe(false);
			expect(runs.get(missing)?.outcome).toBeNull();
			db.run("INSERT INTO programs (id, enabled) VALUES (10, 1)");
			const late = runs.start(10, SCHEDULED, STARTED);
			runs.finish(late, "turn_completed", at);
			expect(runs.report(late, "done", null, new Date(at.getTime() + 1_000))).toBe(false);
			expect(runs.get(late)).toEqual({
				id: late,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: at.toISOString(),
				status: "turn_completed",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
		} finally {
			db.close();
		}
	});

	test("existing program_runs tables gain outcome and reason without losing rows", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`CREATE TABLE program_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				program_id INTEGER NOT NULL,
				scheduled_for TEXT NOT NULL,
				started_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				status TEXT NOT NULL,
				UNIQUE (program_id, scheduled_for)
			)`);
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			db.run(
				`INSERT INTO program_runs (program_id, scheduled_for, started_at, updated_at, status)
				 VALUES (7, ?, ?, ?, 'submitted')`,
				[SCHEDULED.toISOString(), STARTED.toISOString(), STARTED.toISOString()],
			);
			const runs = createProgramRuns(db);
			expect(runs.get(1)).toEqual({
				id: 1,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: STARTED.toISOString(),
				status: "submitted",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
			const at = new Date(STARTED.getTime() + 60_000);
			expect(runs.report(1, "needs_operator", "approve", at)).toBe(true);
			expect(runs.get(1)).toEqual({
				id: 1,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: at.toISOString(),
				status: "submitted",
				outcome: "needs_operator",
				reason: "approve",
				conversationId: null,
				message: null,
				notice: null,
			});
			createProgramRuns(db);
			expect(runs.get(1)?.outcome).toBe("needs_operator");
			const columns = db
				.query<{ name: string }, []>("PRAGMA table_info(program_runs)")
				.all()
				.map((column) => column.name);
			expect(columns).toContain("outcome");
			expect(columns).toContain("reason");
			expect(() => db.run("UPDATE program_runs SET outcome = 'bogus' WHERE id = 1")).toThrow();
		} finally {
			db.close();
		}
	});

	test("an existing program_runs table gains the notice columns and reopening clears a notice", () => {
		const db = new Database(":memory:");
		try {
			createPrograms(db);
			db.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			db.exec(`CREATE TABLE program_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				program_id INTEGER NOT NULL,
				scheduled_for TEXT NOT NULL,
				started_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				status TEXT NOT NULL,
				outcome TEXT,
				reason TEXT,
				conversation_id TEXT,
				message TEXT,
				reply TEXT,
				chat_id TEXT,
				UNIQUE (program_id, scheduled_for)
			)`);
			db.run(
				`INSERT INTO program_runs (program_id, scheduled_for, started_at, updated_at, status, outcome)
				 VALUES (7, ?, ?, ?, 'turn_completed', 'needs_operator')`,
				[SCHEDULED.toISOString(), STARTED.toISOString(), STARTED.toISOString()],
			);
			const runs = createProgramRuns(db);
			const columns = db
				.query<{ name: string }, []>("PRAGMA table_info(program_runs)")
				.all()
				.map((column) => column.name);
			expect(columns).toContain("notice_chat_id");
			expect(columns).toContain("notice_message_id");
			expect(runs.get(1)?.notice).toBeNull();
			recordRunNotice(db, 1, "app/notice", "message-1");
			expect(runs.get(1)?.notice).toEqual({ conversationId: "app/notice", messageId: "message-1" });
			const reopenedAt = new Date(STARTED.getTime() + 60_000);
			expect(runs.start(7, SCHEDULED, reopenedAt)).toBe(1);
			expect(runs.get(1)?.notice).toBeNull();
		} finally {
			db.close();
		}
	});

	test("report re-checks run and program authority at the write", () => {
		const path = tmpDb("goblin-program-runs-race-");
		const first = new Database(path);
		const second = new Database(path);
		try {
			createPrograms(first);
			first.run("INSERT INTO programs (id, enabled) VALUES (7, 1)");
			const runs = createProgramRuns(first);
			const other = createProgramRuns(second);
			const id = runs.start(7, SCHEDULED, STARTED);
			const at = new Date(STARTED.getTime() + 60_000);
			const racingDisable = {
				toISOString() {
					second.run("UPDATE programs SET enabled = 0 WHERE id = 7");
					return at.toISOString();
				},
			} as unknown as Date;
			expect(runs.report(id, "done", "race", racingDisable)).toBe(false);
			expect(runs.get(id)).toEqual({
				id,
				scheduledFor: SCHEDULED.toISOString(),
				startedAt: STARTED.toISOString(),
				updatedAt: STARTED.toISOString(),
				status: "starting",
				outcome: null,
				reason: null,
				conversationId: null,
				message: null,
				notice: null,
			});
			first.run("UPDATE programs SET enabled = 1 WHERE id = 7");
			const raced = runs.start(7, new Date(SCHEDULED.getTime() + 60_000), STARTED);
			const racingFinish = {
				toISOString() {
					other.finish(raced, "turn_completed", at);
					return at.toISOString();
				},
			} as unknown as Date;
			expect(runs.report(raced, "done", null, racingFinish)).toBe(false);
			expect(runs.get(raced)).toMatchObject({
				status: "turn_completed",
				outcome: null,
				reason: null,
			});
		} finally {
			first.close();
			second.close();
		}
	});
});
