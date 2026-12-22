import type { Database } from "bun:sqlite";

export function ensureRemindersSchema(db: Database): void {
	db.run(`CREATE TABLE IF NOT EXISTS repeating_reminders (
		id INTEGER PRIMARY KEY,
		conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
		cron TEXT NOT NULL,
		text TEXT NOT NULL,
		until TEXT,
		every_days INTEGER,
		every_weeks INTEGER,
		anchor TEXT NOT NULL,
		next_fire TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('active','ended','cancelled')),
		created_at TEXT NOT NULL,
		last_fired_at TEXT,
		ended_at TEXT,
		cancelled_at TEXT
	)`);
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_state_next ON repeating_reminders(state, next_fire)");
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_conversation_state ON repeating_reminders(conversation_id, state, id)");
}
