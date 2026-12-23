import type { Database } from "bun:sqlite";

export function withdrawChatDrafts(db: Database, target: string): number[] {
	const tables = db.query<{ name: string }, []>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mail_outbox', 'smtp_outbox')",
	).all();
	return tables.flatMap(({ name }) => {
		db.run(`UPDATE ${name} SET cancel_on_release = 1 WHERE status = 'sending' AND target = ?`, [target]);
		return db.query<{ id: number }, [string]>(
			`UPDATE ${name} SET status = 'cancelled', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'pending' AND target = ? RETURNING id`,
		).all(target).map((row) => row.id);
	});
}
