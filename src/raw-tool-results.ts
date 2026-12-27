import type { Database } from "bun:sqlite";
import { z } from "zod";
import { foldDeclarations, toolChangeSchema, TOOLS_PART } from "./agent/tool-declarations.ts";
import { log } from "./log.ts";

const RENDERED_BEFORE = ["artifact", "fetch", "screenshot", "script"];

const namedSchema = z.array(z.object({ name: z.string() }));
const capturedSchema = z.object({ tools: namedSchema });
const stampedEventSchema = z.object({
	message: z.object({ parts: z.array(z.object({ type: z.string(), data: z.unknown().optional() })) }),
});

function readable<T>(id: string, record: string, read: () => T): T | null {
	try {
		return read();
	} catch (err) {
		log.warn("tool record unreadable — trying the next one", err, { conversation: id, record });
		return null;
	}
}

function lastTurnToolNames(db: Database, id: string): ReadonlySet<string> | null {
	const row = db
		.query<{ tools_json: string }, [string]>(
			"SELECT tools_json FROM last_turn_tools WHERE conversation_id = ?",
		)
		.get(id);
	return row === null
		? null
		: new Set(namedSchema.parse(JSON.parse(row.tools_json)).map(({ name }) => name));
}

function stampedToolNames(db: Database, id: string): ReadonlySet<string> | null {
	const rows = db
		.query<{ data: string }, [string]>(
			`SELECT data FROM events
			 WHERE conversation_id = ? AND role = 'assistant' AND instr(data, '"type":"${TOOLS_PART}"') > 0
			 ORDER BY COALESCE(anchor_seq, seq), seq`,
		)
		.all(id);
	const changes = rows.flatMap(({ data }) =>
		stampedEventSchema
			.parse(JSON.parse(data))
			.message.parts.filter((part) => part.type === TOOLS_PART)
			.map((part) => toolChangeSchema.parse(part.data)),
	);
	return changes.length === 0 ? null : new Set(foldDeclarations(changes).keys());
}

function capturedToolNames(db: Database, id: string): ReadonlySet<string> | null {
	const row = db
		.query<{ payload: Uint8Array<ArrayBuffer> }, [string]>(
			"SELECT payload FROM context_windows WHERE conversation_id = ?",
		)
		.get(id);
	if (row === null) return null;
	const captured: unknown = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(row.payload)));
	return new Set(capturedSchema.parse(captured).tools.map(({ name }) => name));
}

function lastSentTools(db: Database, id: string): ReadonlySet<string> | null {
	return (
		readable(id, "last turn", () => lastTurnToolNames(db, id)) ??
		readable(id, "reply stamps", () => stampedToolNames(db, id)) ??
		readable(id, "captured window", () => capturedToolNames(db, id))
	);
}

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
		const results = db
			.query<{ conversation_id: string; tool: string; through_seq: number }, [string]>(
				`SELECT e.conversation_id, t.value AS tool, MAX(e.seq) AS through_seq
				 FROM events e JOIN json_each(?) t
				 WHERE e.role = 'assistant' AND instr(e.data, '"type":"tool-' || t.value || '"') > 0
				 GROUP BY e.conversation_id, t.value`,
			)
			.all(JSON.stringify(RENDERED_BEFORE));
		const insert = db.query(
			"INSERT INTO raw_tool_results (conversation_id, tool, through_seq) VALUES (?, ?, ?)",
		);
		const evidence = new Map<string, ReadonlySet<string> | null>();
		let marked = 0;
		for (const { conversation_id: id, tool, through_seq: throughSeq } of results) {
			let mounted = evidence.get(id);
			if (mounted === undefined) {
				mounted = lastSentTools(db, id);
				evidence.set(id, mounted);
			}
			if (mounted === null || mounted.has(tool)) continue;
			insert.run(id, tool, throughSeq);
			marked += 1;
		}
		const unknown = [...evidence].filter(([, mounted]) => mounted === null).map(([id]) => id);
		if (marked > 0) log.info("raw tool results kept for chats whose tool was off", { rows: marked });
		if (unknown.length > 0) {
			log.warn("no record of the last sent tools — old tool results count as sent with the tool on", {
				conversations: unknown,
			});
		}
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
