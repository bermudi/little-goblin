import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appendEventPart } from "./chat-note-pins.ts";
import { appRollDestinationOf } from "./conversation-app-rolling.ts";
import { log } from "./log.ts";
import type { Message } from "./message.ts";

export const ASK_DISMISSALS_PART = "data-ask-dismissals";
export const askDismissalsDataSchema = z.object({
	text: z.string(),
	askIds: z.array(z.number().int().positive()).min(1),
	otherChat: z.boolean(),
});

interface OwedDismissal {
	askId: number;
	conversationId: string;
	question: string;
}

function quoted(text: string): string {
	return JSON.stringify(text.replace(/\s+/g, " ").trim());
}

export function openAskDismissals(db: Database) {
	const sameChat = (column: string, param: string) =>
		`${appRollDestinationOf(column)} = ${appRollDestinationOf(param)}`;
	const owed = db.query<OwedDismissal, [string]>(`
		SELECT d.ask_id AS askId, a.conversation_id AS conversationId, a.question AS question
		FROM ask_dismissals d JOIN asks a ON a.id = d.ask_id
		WHERE (d.seq IS NULL OR NOT EXISTS (
			SELECT 1 FROM events e WHERE e.conversation_id = d.conversation_id AND e.seq = d.seq
		))
		AND ${sameChat("a.conversation_id", "?1")}
		ORDER BY a.created_at, a.id
	`);
	const record = db.query("UPDATE ask_dismissals SET conversation_id = ?, seq = ? WHERE ask_id = ?");
	const reanchor = db.query("UPDATE ask_dismissals SET seq = ? WHERE conversation_id = ? AND seq = ?");
	const stamp = appendEventPart(db);
	return {
		reanchorRetry(conversation: string, oldSeq: number, newSeq: number): void {
			reanchor.run(newSeq, conversation, oldSeq);
		},
		capture: db.transaction((conversation: string, seq: number, message: Message): Message => {
			if (message.role !== "user" || message.parts.some((part) => part.type === ASK_DISMISSALS_PART)) {
				return message;
			}
			const rows = owed.all(conversation);
			if (rows.length === 0) return message;
			const part = {
				type: ASK_DISMISSALS_PART,
				data: {
					text: rows
						.map(
							(row) =>
								`[The operator closed your question ${quoted(row.question)} with "No answer needed". It no longer waits for an answer.]`,
						)
						.join("\n"),
					askIds: rows.map((row) => row.askId),
					otherChat: rows.some((row) => row.conversationId !== conversation),
				},
			} as const;
			if (stamp.run(JSON.stringify(part), conversation, seq, message.id).changes !== 1) {
				throw new Error(`Could not save ask dismissals for ${conversation} at input ${seq}`);
			}
			for (const row of rows) record.run(conversation, seq, row.askId);
			log.info("ask dismissals recorded", { conversation, seq, count: rows.length });
			return { ...message, parts: [...message.parts, part] };
		}),
	};
}

export type AskDismissals = ReturnType<typeof openAskDismissals>;
