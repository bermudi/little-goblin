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
		cancelled_at TEXT,
		outside_origins TEXT
	)`);
	const columns = db.query<{ name: string }, []>("PRAGMA table_info(repeating_reminders)").all();
	if (!columns.some(({ name }) => name === "outside_origins")) {
		db.run("ALTER TABLE repeating_reminders ADD COLUMN outside_origins TEXT");
		db.run(`UPDATE repeating_reminders AS r
			SET outside_origins = (SELECT COALESCE(c.outside_mark_origins, '[]') FROM conversations c WHERE c.id = r.conversation_id)
			WHERE EXISTS (
				SELECT 1 FROM conversations c
				WHERE c.id = r.conversation_id AND c.outside_mark_seq IS NOT NULL
				AND COALESCE((SELECT e.created_at FROM events e WHERE e.conversation_id = c.id AND e.seq = c.outside_mark_seq), '') <= r.created_at
			)`);
	}
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_state_next ON repeating_reminders(state, next_fire)");
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_conversation_state ON repeating_reminders(conversation_id, state, id)");
}
