import type { Database } from "bun:sqlite";
import { parseEvent } from "./conversation-events.ts";
import type { Message } from "./message.ts";

export function makeConversationDeliveries(db: Database, textOf: (message: Message) => string) {
	function recordDelivery(id: string, messageId: number, seq: number): void {
		db.run(
			"INSERT OR REPLACE INTO telegram_deliveries (conversation_id, message_id, seq, created_at) VALUES (?, ?, ?, ?)",
			[id, messageId, seq, new Date().toISOString()],
		);
	}

	function deliveredReplyText(chatId: number, messageId: number): string | null {
		const row = db
			.query<
				{ conversation_id: string; seq: number; role: string; data: string },
				[number, number]
			>(
				`SELECT td.conversation_id, td.seq, e.role, e.data
				 FROM telegram_deliveries td
				 JOIN conversations c ON c.id = td.conversation_id
				 JOIN events e ON e.conversation_id = td.conversation_id AND e.seq = td.seq
				 WHERE c.chat_id = ? AND td.message_id = ?`,
			)
			.get(chatId, messageId);
		if (!row) return null;
		const message = parseEvent(row.conversation_id, row.seq, row.role, row.data);
		if (message === null) return null;
		const text = textOf(message);
		return text === "" ? null : text;
	}

	return { recordDelivery, deliveredReplyText };
}
