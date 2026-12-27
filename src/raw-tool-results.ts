import type { Database } from "bun:sqlite";
import { log } from "./log.ts";

const RENDERED_BEFORE = ["artifact", "fetch", "screenshot", "script"];

export function ensureRawToolResultsSchema(db: Database): void {
	const exists = db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw_tool_results'",
		)
		.get();
	if (exists !== null) return;
	db.transaction(() => {
		db.run(`
			CREATE TABLE raw_tool_results (
				conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
				tool TEXT NOT NULL,
				through_seq INTEGER NOT NULL,
				PRIMARY KEY (conversation_id, tool)
			)`);
		const rows = db.run(
			`INSERT INTO raw_tool_results (conversation_id, tool, through_seq)
			 SELECT l.conversation_id, t.value, MAX(e.seq)
			 FROM last_turn_tools l
			 JOIN json_each(?) t
			 JOIN events e ON e.conversation_id = l.conversation_id
				AND e.role = 'assistant'
				AND instr(e.data, '"type":"tool-' || t.value || '"') > 0
			 WHERE json_valid(l.tools_json)
				AND NOT EXISTS (
					SELECT 1 FROM json_each(l.tools_json) m WHERE json_extract(m.value, '$.name') = t.value
				)
			 GROUP BY l.conversation_id, t.value`,
			[JSON.stringify(RENDERED_BEFORE)],
		).changes;
		if (rows > 0) log.info("raw tool results kept for chats whose tool was off", { rows });
	})();
}

export function rawToolResults(db: Database, conversationId: string): ReadonlyMap<string, number> {
	return new Map(
		db
			.query<{ tool: string; through_seq: number }, [string]>(
				"SELECT tool, through_seq FROM raw_tool_results WHERE conversation_id = ?",
			)
			.all(conversationId)
			.map((row) => [row.tool, row.through_seq]),
	);
}

export function copyRawToolResults(db: Database, from: string, to: string): void {
	db.run(
		`INSERT INTO raw_tool_results (conversation_id, tool, through_seq)
		 SELECT ?1, r.tool, MIN(r.through_seq, copied.seq)
		 FROM raw_tool_results r
		 JOIN (SELECT MAX(seq) AS seq FROM events WHERE conversation_id = ?1) copied
		 WHERE r.conversation_id = ?2 AND copied.seq IS NOT NULL`,
		[to, from],
	);
}
