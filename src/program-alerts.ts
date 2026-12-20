import type { Database } from "bun:sqlite";
import { z } from "zod";
import { log } from "./log.ts";

const problemSchema = z.enum([
	"submit_failed",
	"skipped_late",
	"turn_failed",
	"interrupted",
	"blocked",
	"needs_operator",
	"unconfirmed",
	"message",
]);

const descriptions: Record<z.infer<typeof problemSchema>, string> = {
	submit_failed: "could not start",
	skipped_late: "missed its allowed time window",
	turn_failed: "failed during execution",
	interrupted: "was interrupted",
	blocked: "reported a blocker",
	needs_operator: "needs your help",
	unconfirmed: "finished without confirming the task",
	message: "says",
};

const alertSchema = z.object({
	run_id: z.number().int().positive(),
	program_id: z.number().int().positive(),
	scheduled_for: z.iso.datetime(),
	outcome: z.enum(["done", "no_change", "blocked", "needs_operator"]).nullable(),
	problem: problemSchema,
	message: z.string().nullable(),
	conversation_id: z.string().nullable(),
});

export function installProgramAlerts(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS program_run_alerts (
		run_id INTEGER PRIMARY KEY,
		program_id INTEGER NOT NULL,
		scheduled_for TEXT NOT NULL,
		problem TEXT NOT NULL
	);
	DROP TRIGGER IF EXISTS program_run_terminal_alert;
	CREATE TRIGGER program_run_terminal_alert
	AFTER UPDATE OF status ON program_runs
	WHEN OLD.status IN ('starting', 'submitted')
	AND (NEW.status IN ('submit_failed', 'skipped_late', 'turn_failed', 'interrupted')
		OR (NEW.status = 'turn_completed' AND COALESCE(NEW.outcome, 'unconfirmed') NOT IN ('done', 'no_change'))
		OR (NEW.status = 'turn_completed' AND NEW.message IS NOT NULL AND NEW.conversation_id IS NOT NULL AND NEW.outcome IN ('done', 'no_change')))
	BEGIN
		INSERT OR REPLACE INTO program_run_alerts (run_id, program_id, scheduled_for, problem)
		VALUES (NEW.id, NEW.program_id, NEW.scheduled_for,
			CASE
				WHEN NEW.status = 'turn_completed' AND NEW.message IS NOT NULL AND NEW.conversation_id IS NOT NULL AND NEW.outcome IN ('done', 'no_change') THEN 'message'
				WHEN NEW.status = 'turn_completed' THEN COALESCE(NEW.outcome, 'unconfirmed')
				ELSE NEW.status
			END);
	END;
	DROP TRIGGER IF EXISTS program_run_reopen_clears_alert;
	CREATE TRIGGER program_run_reopen_clears_alert
	AFTER UPDATE OF status ON program_runs
	WHEN NEW.status = 'starting' AND OLD.status NOT IN ('starting', 'submitted')
	BEGIN
		DELETE FROM program_run_alerts WHERE run_id = NEW.id;
	END;`);
}

export function flushProgramAlerts(db: Database, notify: (text: string) => void): void {
	const pending = db.query<{ run_id: number }, []>(
		"SELECT run_id FROM program_run_alerts ORDER BY run_id LIMIT 25",
	);
	const detail = db.query<unknown, [number]>(
		`SELECT a.*, r.outcome, r.message, r.conversation_id FROM program_run_alerts a
		 LEFT JOIN program_runs r ON r.id = a.run_id WHERE a.run_id = ?`,
	);
	const acknowledge = db.query("DELETE FROM program_run_alerts WHERE run_id = ?");
	const deliver = db.transaction((id: number) => {
		const row = detail.get(id);
		if (row === null) return;
		const parsed = alertSchema.safeParse(row);
		if (!parsed.success) {
			log.error("invalid scheduled alert", parsed.error, { runId: id });
			notify(`Scheduled run #${id} has an unreadable result. Check Programs for details.`);
		} else {
			const { problem, program_id, scheduled_for, outcome, message, conversation_id } = parsed.data;
			const prior =
				problem !== "message" && outcome && outcome !== problem
					? ` after reporting ${outcome.replaceAll("_", " ")}`
					: "";
			const said = message === null || conversation_id === null ? "" : `: ${message}`;
			notify(`Program #${program_id} ${descriptions[problem]}${prior}${said} (scheduled for ${scheduled_for}). Check Programs for details.`);
		}
		acknowledge.run(id);
	});
	for (const { run_id } of pending.all()) {
		try {
			deliver.immediate(run_id);
			log.info("scheduled execution alert delivered", { runId: run_id });
		} catch (err) {
			log.error("scheduled execution alert pending until next scan", err, { runId: run_id });
		}
	}
}
