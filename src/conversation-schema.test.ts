import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ensureSourcesTrackedColumn } from "./conversation-schema.ts";

test("legacy source tracking migration rolls back its column and backfill together", () => {
	const db = new Database(":memory:");
	try {
		db.run("CREATE TABLE conversations (id TEXT PRIMARY KEY)");
		db.run("INSERT INTO conversations(id) VALUES ('legacy')");
		db.run(`CREATE TRIGGER fail_source_backfill BEFORE UPDATE ON conversations
			BEGIN SELECT RAISE(ABORT, 'simulated interrupted backfill'); END`);
		expect(() => ensureSourcesTrackedColumn(db)).toThrow("simulated interrupted backfill");
		expect(
			db.query<{ name: string }, []>("PRAGMA table_info(conversations)")
				.all()
				.some((column) => column.name === "sources_tracked"),
		).toBe(false);
		db.run("DROP TRIGGER fail_source_backfill");
		ensureSourcesTrackedColumn(db);
		expect(db.query<{ sources_tracked: number }, []>(
			"SELECT sources_tracked FROM conversations WHERE id = 'legacy'",
		).get()?.sources_tracked).toBe(0);
		db.run("INSERT INTO conversations(id) VALUES ('new')");
		expect(db.query<{ sources_tracked: number }, []>(
			"SELECT sources_tracked FROM conversations WHERE id = 'new'",
		).get()?.sources_tracked).toBe(1);
	} finally {
		db.close();
	}
});
