import type { Database } from "bun:sqlite";
import { z } from "zod";
import { parseAddress } from "../conversation-address.ts";
import { log } from "../log.ts";
import type { IncomingMedia } from "./media.ts";
import { ensureNavigationSchema } from "./navigation-schema.ts";

const idSchema = z.number().int().safe();
const mediaSchema = z
	.strictObject({
		fileId: z.string().min(1),
		fileUniqueId: z.string().min(1),
		fileName: z.string(),
		mimeType: z.string().min(1),
		transcribable: z.boolean().optional(),
	})
	.transform(
		({ transcribable, ...rest }): IncomingMedia =>
			transcribable === undefined ? rest : { ...rest, transcribable },
	);

export function validatedInboxMedia(media: unknown): IncomingMedia {
	return mediaSchema.parse(media);
}
const payloadSchema = z.strictObject({
	conversationId: z.string().min(1),
	chatId: idSchema,
	messageId: idSchema,
	text: z.string(),
	media: mediaSchema.nullable(),
	mediaError: z.string().nullable(),
	quoted: z
		.strictObject({
			messageId: idSchema,
			text: z.string(),
			// Set when text is the sender-selected quote excerpt
			// (msg.quote), not the whole replied-to message.
			excerpt: z.boolean().optional(),
			// Media noun of the reply target when text is empty — the
			// model still needs a reply marker (#493-L8).
			mediaKind: z.string().optional(),
		})
		.optional(),
	// Source topic for the intake typing ack — the destination
	// conversation may differ (ping rerouting), the ping belongs where
	// the user typed.
	threadId: idSchema.nullable().optional(),
});

export interface InboxPayload {
	conversationId: string;
	chatId: number;
	messageId: number;
	text: string;
	media: IncomingMedia | null;
	mediaError: string | null;
	quoted?:
		| {
				messageId: number;
				text: string;
				excerpt?: boolean | undefined;
				mediaKind?: string | undefined;
			}
		| undefined;
	threadId?: number | null | undefined;
}
export interface InboxEntry {
	updateId: number;
	payload: InboxPayload;
}

const rowSchema = z.object({
	update_id: idSchema,
	chat_id: idSchema,
	message_id: idSchema,
	conversation_id: z.string().min(1),
	payload_json: z.string().nullable(),
	committed_at: z.string().nullable(),
});

function decode(row: unknown): InboxEntry {
	const r = rowSchema.parse(row);
	if (r.committed_at !== null || r.payload_json === null) {
		throw new Error(`Telegram inbox update ${r.update_id} is not pending`);
	}
	let json: unknown;
	try {
		json = JSON.parse(r.payload_json);
	} catch (err) {
		throw new Error(`Invalid Telegram inbox JSON for update ${r.update_id}`, { cause: err });
	}
	const parsed = payloadSchema.safeParse(json);
	if (
		!parsed.success ||
		parsed.data.conversationId !== r.conversation_id ||
		parsed.data.chatId !== r.chat_id ||
		parsed.data.messageId !== r.message_id
	) {
		throw new Error(`Invalid Telegram inbox payload for update ${r.update_id}`);
	}
	return { updateId: r.update_id, payload: parsed.data };
}

const updateIdSchema = idSchema.nonnegative();

const isDmLaneKey = (key: string): boolean => {
	const parsed = parseAddress(key);
	return parsed !== null && parsed.kind === "dm" && parsed.chatId > 0;
};
const isRollingDmId = (id: string): boolean => {
	const parsed = parseAddress(id);
	return parsed !== null && parsed.kind === "rolling" && parsed.chatId > 0;
};
const dmLaneSchema = z.string().refine(isDmLaneKey, "dm lane key");
const rollingTargetSchema = z.string().refine(isRollingDmId, "rolling dm conversation id");

function archiveScope(laneKey: string, targetId?: string): number {
	const lane = parseAddress(laneKey);
	if (lane === null || lane.kind !== "dm" || lane.chatId <= 0) {
		throw new Error(`Telegram inbox lane is not a DM lane: ${laneKey}`);
	}
	if (targetId !== undefined) {
		const target = parseAddress(targetId);
		if (target === null || target.kind !== "rolling" || target.chatId !== lane.chatId) {
			throw new Error("Telegram inbox archive target is outside its DM lane");
		}
	}
	return lane.chatId;
}

const assignmentSchema = z.object({ target_id: rollingTargetSchema });

export function openTelegramInbox(db: Database): {
	record(updateId: number, payload: InboxPayload): boolean;
	admittedDestination(updateId: number, chatId: number, messageId: number): string | null;
	pendingByMessage(
		chatId: number,
		messageId: number,
	): { updateId: number; laneKey: string; mediaUniqueId: string | null } | null;
	amendPendingText(updateId: number, text: string): boolean;
	pending(): InboxEntry[];
	pendingIds(updateIds: readonly number[], laneKey: string): number[];
	archivePendingBefore(laneKey: string, beforeUpdateId: number, targetId: string): number;
	archivedTarget(updateId: number, laneKey: string): string | null;
	hasPendingBefore(laneKey: string, beforeUpdateId: number): boolean;
	assertRouteable(updateIds: number[], laneKey: string): boolean;
	commitBatch(updateIds: number[], conversationId: string, append: () => void): void;
} {
	ensureNavigationSchema(db);
	db.run(`CREATE TABLE IF NOT EXISTS tg_inbox (
		update_id INTEGER PRIMARY KEY,
		chat_id INTEGER NOT NULL,
		message_id INTEGER NOT NULL,
		conversation_id TEXT NOT NULL,
		payload_json TEXT,
		committed_at TEXT,
		UNIQUE(chat_id, message_id),
		CHECK ((committed_at IS NULL AND payload_json IS NOT NULL) OR
		       (committed_at IS NOT NULL AND payload_json IS NULL))
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS tg_inbox_archives (
		update_id INTEGER PRIMARY KEY REFERENCES tg_inbox(update_id),
		target_id TEXT NOT NULL
	)`);
	const selectArchive = db.query("SELECT target_id FROM tg_inbox_archives WHERE update_id = ?");
	const insertArchive = db.query(
		"INSERT INTO tg_inbox_archives (update_id, target_id) VALUES (?, ?)",
	);
	const selectBefore =
		db.query(`SELECT update_id, chat_id, message_id, conversation_id, payload_json, committed_at
		FROM tg_inbox WHERE conversation_id = ? AND update_id < ? AND committed_at IS NULL ORDER BY update_id`);
	function archivedTarget(updateId: number, laneKey: string): string | null {
		updateIdSchema.parse(updateId);
		archiveScope(laneKey);
		const assignment = selectArchive.get(updateId);
		if (!assignment) return null;
		const target = assignmentSchema.parse(assignment).target_id;
		archiveScope(laneKey, target);
		const row = rowSchema.parse(selectOne.get(updateId));
		if (row.conversation_id !== laneKey || row.chat_id !== archiveScope(laneKey)) {
			throw new Error("Telegram inbox archive has a mismatched lane");
		}
		return target;
	}
	const insert = db.query(`INSERT INTO tg_inbox
		(update_id, chat_id, message_id, conversation_id, payload_json)
		VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
	const selectPending =
		db.query(`SELECT update_id, chat_id, message_id, conversation_id, payload_json, committed_at
		FROM tg_inbox WHERE committed_at IS NULL ORDER BY update_id`);
	const selectOne =
		db.query(`SELECT update_id, chat_id, message_id, conversation_id, payload_json, committed_at
		FROM tg_inbox WHERE update_id = ?`);
	const selectMessage =
		db.query(`SELECT update_id, chat_id, message_id, conversation_id, payload_json, committed_at
		FROM tg_inbox WHERE chat_id = ? AND message_id = ?`);
	const commit = db.query(`UPDATE tg_inbox SET committed_at = ?, payload_json = NULL
		WHERE update_id = ? AND committed_at IS NULL`);
	const amendText = db.query(`UPDATE tg_inbox SET payload_json = ?
		WHERE update_id = ? AND committed_at IS NULL`);

	return {
		admittedDestination(updateId, chatId, messageId) {
			idSchema.parse(updateId);
			idSchema.parse(chatId);
			idSchema.parse(messageId);
			const byUpdate = selectOne.get(updateId);
			if (byUpdate !== null) {
				const row = rowSchema.parse(byUpdate);
				return row.chat_id === chatId && row.message_id === messageId ? row.conversation_id : null;
			}
			const byMessage = selectMessage.get(chatId, messageId);
			return byMessage === null ? null : rowSchema.parse(byMessage).conversation_id;
		},
		pendingByMessage(chatId, messageId) {
			idSchema.parse(chatId);
			idSchema.parse(messageId);
			const raw = selectMessage.get(chatId, messageId);
			if (raw === null) return null;
			const row = rowSchema.parse(raw);
			if (row.committed_at !== null) return null;
			const entry = decode(row);
			return {
				updateId: entry.updateId,
				laneKey: row.conversation_id,
				mediaUniqueId: entry.payload.media?.fileUniqueId ?? null,
			};
		},
		amendPendingText(updateId, text) {
			updateIdSchema.parse(updateId);
			z.string().parse(text);
			const raw = selectOne.get(updateId);
			if (raw === null) return false;
			const row = rowSchema.parse(raw);
			if (row.committed_at !== null) return false;
			const next = payloadSchema.parse({ ...decode(row).payload, text });
			if (amendText.run(JSON.stringify(next), updateId).changes !== 1) {
				throw new Error(`Telegram inbox update ${updateId} committed during its amend`);
			}
			log.info("telegram inbox pending input amended by edit", { updateId });
			return true;
		},
		record(updateId, payload) {
			const fields = {
				updateId,
				conversationId: payload.conversationId,
				chatId: payload.chatId,
				messageId: payload.messageId,
			};
			try {
				idSchema.parse(updateId);
				const valid = payloadSchema.parse(payload);
				const inserted =
					insert.run(
						updateId,
						valid.chatId,
						valid.messageId,
						valid.conversationId,
						JSON.stringify(valid),
					).changes === 1;
				if (!inserted) {
					const existing = rowSchema.parse(
						selectOne.get(updateId) ?? selectMessage.get(valid.chatId, valid.messageId),
					);
					if (
						existing.chat_id !== valid.chatId ||
						existing.message_id !== valid.messageId ||
						existing.conversation_id !== valid.conversationId ||
						(existing.payload_json !== null && existing.payload_json !== JSON.stringify(valid))
					) {
						throw new Error(`Telegram inbox conflicting identity for update ${updateId}`);
					}
				}
				log.info(inserted ? "telegram inbox recorded" : "telegram inbox duplicate", fields);
				return inserted;
			} catch (err) {
				log.error("telegram inbox record failed", undefined, {
					updateId: idSchema.safeParse(updateId).success ? updateId : null,
					chatId: idSchema.safeParse(payload.chatId).success ? payload.chatId : null,
					messageId: idSchema.safeParse(payload.messageId).success ? payload.messageId : null,
					errorKind: err instanceof Error ? err.name : "unknown",
				});
				throw err;
			}
		},
		pending() {
			try {
				return selectPending.all().map(decode);
			} catch (err) {
				log.error("telegram inbox pending read failed", undefined, {
					errorKind: err instanceof Error ? err.name : "unknown",
				});
				throw err;
			}
		},
		pendingIds(updateIds, laneKey) {
			z.array(updateIdSchema).parse(updateIds);
			z.string().min(1).parse(laneKey);
			if (new Set(updateIds).size !== updateIds.length)
				throw new Error("Duplicate Telegram inbox batch identities");
			return updateIds.filter((id) => {
				const row = rowSchema.parse(selectOne.get(id));
				if (row.conversation_id !== laneKey)
					throw new Error(`Telegram inbox update ${id} is in another lane`);
				if (row.committed_at !== null) return false;
				decode(row);
				return true;
			});
		},
		archivePendingBefore(laneKey, beforeUpdateId, targetId) {
			const fields = { laneKey, beforeUpdateId, targetId };
			try {
				const chatId = archiveScope(laneKey, targetId);
				updateIdSchema.parse(beforeUpdateId);
				const count = db.transaction(() => {
					const target = z
						.object({ id: rollingTargetSchema, chat_id: idSchema })
						.parse(db.query("SELECT id, chat_id FROM conversations WHERE id = ?").get(targetId));
					if (target.chat_id !== chatId)
						throw new Error("Telegram inbox archive target has a mismatched chat");
					let assigned = 0;
					for (const raw of selectBefore.all(laneKey, beforeUpdateId)) {
						const entry = decode(raw);
						if (entry.payload.chatId !== chatId)
							throw new Error("Telegram inbox archive input has a mismatched chat");
						if (archivedTarget(entry.updateId, laneKey) !== null) continue;
						insertArchive.run(entry.updateId, targetId);
						assigned++;
					}
					return assigned;
				})();
				log.info("telegram inbox inputs archived", { ...fields, archivedInputs: count });
				return count;
			} catch (err) {
				log.error("telegram inbox archive failed — rolled back", undefined, {
					laneKey: dmLaneSchema.safeParse(laneKey).success ? laneKey : null,
					beforeUpdateId: updateIdSchema.safeParse(beforeUpdateId).success ? beforeUpdateId : null,
					targetId: rollingTargetSchema.safeParse(targetId).success ? targetId : null,
					errorKind: err instanceof Error ? err.name : "unknown",
				});
				throw err;
			}
		},
		archivedTarget,
		hasPendingBefore(laneKey, beforeUpdateId) {
			const chatId = archiveScope(laneKey);
			updateIdSchema.parse(beforeUpdateId);
			const entries = selectBefore.all(laneKey, beforeUpdateId).map(decode);
			for (const entry of entries) {
				if (entry.payload.chatId !== chatId)
					throw new Error("Telegram inbox pending input has a mismatched chat");
			}
			return entries.length !== 0;
		},
		assertRouteable(updateIds, laneKey) {
			z.string().min(1).parse(laneKey);
			z.array(updateIdSchema).min(1).parse(updateIds);
			if (new Set(updateIds).size !== updateIds.length) return false;
			return updateIds.every((id) => {
				const raw = selectOne.get(id);
				if (!raw) return false;
				const row = rowSchema.parse(raw);
				if (row.committed_at !== null || row.conversation_id !== laneKey) return false;
				decode(row);
				return selectArchive.get(id) === null;
			});
		},
		commitBatch(updateIds, conversationId, append) {
			const fields = { updateIds, conversationId };
			try {
				if (
					updateIds.length === 0 ||
					new Set(updateIds).size !== updateIds.length ||
					!updateIds.every((id) => idSchema.safeParse(id).success) ||
					!z.string().min(1).safeParse(conversationId).success
				) {
					throw new Error("Invalid Telegram inbox batch");
				}
				db.transaction(() => {
					for (const id of updateIds) {
						const row = selectOne.get(id);
						if (!row) throw new Error(`Telegram inbox update ${id} is missing`);
						const lane = decode(row).payload.conversationId;
						const target = selectArchive.get(id) ? archivedTarget(id, lane) : null;
						if (lane !== conversationId && target !== conversationId) {
							throw new Error(`Telegram inbox update ${id} is in another conversation`);
						}
					}
					append();
					const now = new Date().toISOString();
					for (const id of updateIds) {
						if (commit.run(now, id).changes !== 1)
							throw new Error(`Telegram inbox update ${id} changed during commit`);
					}
				})();
				log.info("telegram inbox batch committed", fields);
			} catch (err) {
				log.error("telegram inbox batch failed — rolled back", undefined, {
					updateIds: z.array(idSchema).safeParse(updateIds).success ? updateIds : null,
					errorKind: err instanceof Error ? err.name : "unknown",
				});
				throw err;
			}
		},
	};
}
