import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appRollDestinationOf } from "./conversation-app-rolling.ts";
import { log } from "./log.ts";

export interface Ask {
	id: number;
	conversationId: string;
	question: string;
	options: string[];
	context: string | null;
	createdAt: string;
}

const rowSchema = z.object({
	id: z.number(),
	conversation_id: z.string(),
	question: z.string(),
	options: z.string(),
	context: z.string().nullable(),
	created_at: z.string(),
});

function parseAsk(row: unknown): Ask {
	const r = rowSchema.parse(row);
	return {
		id: r.id,
		conversationId: r.conversation_id,
		question: r.question,
		options: z.array(z.string()).parse(JSON.parse(r.options)),
		context: r.context,
		createdAt: r.created_at,
	};
}

export interface Asks {
	open(input: { conversationId: string; question: string; options?: string[]; context?: string }): Ask | { error: string };
	openRequired(input: { conversationId: string; question: string }): Ask;
	listOpen(conversationId: string): Ask[];
	close(id: number, by: "goblin" | "tap" | "dismiss", scopeOf?: string): "closed" | "already" | "missing" | "out-of-scope" | "operator-only";
	openForAttention(): Ask[];
}

export function makeAsks(db: Database, now: () => Date): Asks {
	const sameChat = (column: string, param: string) =>
		`${appRollDestinationOf(column)} = ${appRollDestinationOf(param)}`;
	const scope = sameChat("asks.conversation_id", "?1");
	const openCount = db.query<{ count: number }, [string]>(
		`SELECT COUNT(*) AS count FROM asks WHERE closed_at IS NULL AND ${scope}`,
	);
	const insert = db.query<unknown, [string, string, string, string, number, string | null]>(
		"INSERT INTO asks (conversation_id, question, options, created_at, operator_only, context) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
	);
	const list = db.query<unknown, [string]>(
		`SELECT * FROM asks WHERE closed_at IS NULL AND ${scope} ORDER BY created_at, id`,
	);
	const find = db.query<{ conversation_id: string; closed_at: string | null; operator_only: number }, [number]>(
		"SELECT conversation_id, closed_at, operator_only FROM asks WHERE id = ?",
	);
	const closeRow = db.query("UPDATE asks SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL");
	const insertDismissal = db.query("INSERT INTO ask_dismissals (ask_id) VALUES (?)");
	const attention = db.query<unknown, []>(
		`SELECT asks.* FROM asks JOIN conversations ON conversations.id = asks.conversation_id
		 WHERE asks.closed_at IS NULL AND conversations.archived_at IS NULL ORDER BY asks.created_at, asks.id`,
	);
	const writeQuestion = (
		conversationId: string,
		question: string,
		options: string[],
		operatorOnly: boolean,
		context: string | null,
	): Ask => {
		const row = insert.get(
			conversationId,
			question,
			JSON.stringify(options),
			now().toISOString(),
			operatorOnly ? 1 : 0,
			context,
		);
		if (row === null) throw new Error("ask insert returned no row");
		return parseAsk(row);
	};
	const closeAsk = db.transaction(
		(id: number, by: "goblin" | "tap" | "dismiss", scopeOf?: string): ReturnType<Asks["close"]> => {
			const row = find.get(id);
			if (row === null) return "missing";
			if (row.operator_only === 1 && by === "goblin") return "operator-only";
			if (scopeOf !== undefined) {
				const allowed = db.query<{ allowed: number }, [string, string]>(
					`SELECT ${sameChat("?1", "?2")} AS allowed`,
				).get(row.conversation_id, scopeOf)?.allowed === 1;
				if (!allowed) return "out-of-scope";
			}
			if (row.closed_at !== null) return "already";
			if (closeRow.run(now().toISOString(), by, id).changes === 0) return "already";
			if (by === "dismiss" && row.operator_only === 0) insertDismissal.run(id);
			log.info("ask closed", { ask: id, conversation: row.conversation_id, by });
			return "closed";
		},
	);
	return {
		open(input) {
			const question = input.question.trim();
			if (question.length < 1 || question.length > 500) return { error: "question must be 1–500 characters" };
			const context = input.context?.trim() ?? "";
			if (context.length > 400) return { error: "context must be at most 400 characters" };
			const options = (input.options ?? []).map((option) => option.trim());
			if (options.length !== 0 && (options.length < 2 || options.length > 4)) {
				return { error: "options must be absent or contain 2–4 labels" };
			}
			if (options.some((option) => option.length < 1 || option.length > 80)) {
				return { error: "each option must be 1–80 characters" };
			}
			if (new Set(options).size !== options.length) return { error: "options must be unique" };
			const ask = db.transaction(() => {
				const count = openCount.get(input.conversationId)?.count ?? 0;
				if (count >= 10) return { error: "There are already 10 open questions in this chat. Close one first." } as const;
				return writeQuestion(input.conversationId, question, options, false, context === "" ? null : context);
			})();
			if ("error" in ask) return ask;
			log.info("ask opened", { ask: ask.id, conversation: ask.conversationId, options: ask.options.length });
			return ask;
		},
		openRequired(input) {
			const ask = writeQuestion(input.conversationId, input.question, [], true, null);
			log.info("operator-only question opened", { ask: ask.id, conversation: ask.conversationId });
			return ask;
		},
		listOpen(conversationId) {
			return list.all(conversationId).map(parseAsk);
		},
		close(id, by, scopeOf) {
			return closeAsk(id, by, scopeOf);
		},
		openForAttention() {
			return attention.all().map(parseAsk);
		},
	};
}
