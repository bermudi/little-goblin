import type { Database } from "bun:sqlite";

export function ensureNavigationSchema(db: Database): void {
	db.run(`CREATE TABLE IF NOT EXISTS tg_dm_navigation (
		update_id INTEGER PRIMARY KEY,
		chat_id INTEGER NOT NULL,
		message_id INTEGER NOT NULL,
		command TEXT NOT NULL,
		result_json TEXT NOT NULL,
		UNIQUE(chat_id, message_id)
	)`);
	// Guard both identities if one chat/message arrives under another
	// update id. Remember aliases so that id cannot identify another command.
	db.run(`CREATE TABLE IF NOT EXISTS tg_dm_navigation_updates (
		update_id INTEGER PRIMARY KEY,
		receipt_id INTEGER NOT NULL REFERENCES tg_dm_navigation(update_id)
	)`);
}
