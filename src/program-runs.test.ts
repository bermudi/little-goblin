import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createProgramRuns, PROGRAM_RUNS_KEPT } from "./program-runs.ts";
import type { ProgramRunFinishStatus } from "./program-runs.ts";
import { tmpDb } from "./testkit.ts";

const SCHEDULED = new Date("2026-12-20T09:00:00.000Z");
const STARTED = new Date("2026-12-20T09:00:05.000Z");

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

	test("history is bounded per program without touching other programs", () => {
		const db = new Database(":memory:");
		try {
			const runs = createProgramRuns(db);
			const keptOther = runs.start(2, SCHEDULED, STARTED);
			for (let index = 0; index < PROGRAM_RUNS_KEPT + 5; index += 1) {
				const scheduled = new Date(SCHEDULED.getTime() + index * 60_000);
				runs.start(1, scheduled, scheduled);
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
			});
		} finally {
			second.close();
		}
	});
});
