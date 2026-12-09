// `send` never sends: it queues a pending row and the operator's tap
// decides it. Rows survive restarts, so pending drafts stay tappable
// across them. Every transition logs the recipient domain — never the
// body.

import { Database } from "bun:sqlite";
import { z } from "zod";
import { mailboxHash } from "./mailbox.ts";
import { domainOf } from "./mail.ts";
import { log } from "./log.ts";
import { SQLITE_BUSY_TIMEOUT_MS } from "./sqlite.ts";
import {
	telegramAddressOf,
	telegramTarget,
	validTarget,
	type ConversationTarget,
} from "./targets.ts";

export type OutboxStatus = "pending" | "sending" | "sent" | "cancelled" | "expired";

export interface OutboxEntry {
	id: number;
	to: string[];
	cc: string[];
	subject: string;
	body: string;
	sender: { address: string; id: string } | null;
	/** Gmail message id this answers — threading resolves at send time. */
	replyToId: string | null;
	/** Pinned conversation address — the draft lives where the tool ran. */
	target: ConversationTarget;
	/** Legacy transport projection derived from `target`; app rows use 0/null. */
	chatId: number;
	threadId: number | null;
	/** The draft message carrying the Send/Cancel buttons, once posted. */
	draftMessageId: number | null;
	status: OutboxStatus;
	createdAt: string;
	expiresAt: string;
	decidedAt: string | null;
	/** Gmail's id for the sent message — set on send. */
	sentId: string | null;
	/** The authenticated decision lane ("app" or "telegram:<user>"). */
	decidedBy: string | null;
}

export interface QueueDraft {
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	replyToId?: string | null;
	address: { target: ConversationTarget } | { chatId: number; threadId: number | null };
	sender?: NonNullable<OutboxEntry["sender"]>;
}

export interface OutboxStore {
	queue(input: QueueDraft, now?: Date): OutboxEntry;
	bindDraft(id: number, messageId: number): void;
	get(id: number): OutboxEntry | null;
	/** Compare-and-set decision: applies only while the row is still
	 *  pending — a double-tap or a sweeper race resolves to one winner. */
	decide(
		id: number,
		to: Exclude<OutboxStatus, "pending" | "sending">,
		now?: Date,
		sentId?: string,
		actor?: string,
	): boolean;
	/** Claim a pending row for a Gmail send (pending → sending), recorded
	 *  BEFORE the send so a crash mid-send never leaves a row the sweep
	 *  can stamp "never sent". Only the claim holder may complete,
	 *  release, or cancel the claim. */
	claimSend(id: number, actor?: string, expected?: { row: OutboxEntry; now: () => Date }): boolean;
	/** Settle a claimed row as sent with Gmail's message id. */
	completeSend(id: number, sentId: string, now?: Date, actor?: string): boolean;
	/** Release a claim back to pending — the send provably failed, so the
	 *  draft is re-tappable. */
	releaseSend(id: number): boolean;
	/** Settle a claimed row as cancelled — the operator abandons a claim
	 *  whose send outcome is unknown. */
	cancelSending(id: number, now?: Date, actor?: string): boolean;
	/** Unresolved pending and sending rows in queue order — the operator's actionable inbox. */
	pending(): OutboxEntry[];
	/** Mark every expired pending row; the watcher edits their drafts.
	 *  Rows the caller excludes (a send in flight) stay pending — the
	 *  send's own verdict decides them, and the next sweep retries. */
	expireDue(now?: Date, exclude?: (id: number) => boolean): OutboxEntry[];
	close(): void;
}

export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

const rowSchema = z.object({
	id: z.number(),
	to_json: z.string(),
	cc_json: z.string().nullable(),
	subject: z.string(),
	body: z.string(),
	reply_to_id: z.string().nullable(),
	target: z.string().refine(validTarget),
	draft_message_id: z.number().nullable(),
	status: z.enum(["pending", "sending", "sent", "cancelled", "expired"]),
	created_at: z.string(),
	expires_at: z.string(),
	decided_at: z.string().nullable(),
	sent_id: z.string().nullable(),
	decided_by: z.string().nullable(),
	smtp_address: z.email().nullable(),
	smtp_sender_id: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});

const addressArraySchema = z.array(z.string());

export function sameMailDraft(a: OutboxEntry, b: OutboxEntry): boolean {
	return a.id === b.id && a.target === b.target &&
		a.createdAt === b.createdAt && a.expiresAt === b.expiresAt &&
		a.subject === b.subject && a.body === b.body && a.replyToId === b.replyToId &&
		a.sender?.id === b.sender?.id && a.sender?.address === b.sender?.address &&
		JSON.stringify(a.to) === JSON.stringify(b.to) && JSON.stringify(a.cc) === JSON.stringify(b.cc);
}

export function mailDraftVersion(row: OutboxEntry): string {
	return mailboxHash([
		row.id, row.target, row.createdAt, row.expiresAt, row.sender?.id, row.sender?.address,
		row.to, row.cc, row.subject, row.body, row.replyToId,
	]);
}

// Address columns are JSON arrays — parse them against the shape so
// corruption names itself with the row, instead of surfacing later as
// a mislabeled `to.map is not a function`.
function parseAddresses(id: number, field: string, json: string): string[] {
	try {
		return addressArraySchema.parse(JSON.parse(json));
	} catch (err) {
		throw new Error(
			`mail outbox row ${id}: corrupt ${field} — ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

function rowToEntry(row: unknown): OutboxEntry {
	const r = rowSchema.parse(row);
	const telegram = telegramAddressOf(r.target);
	if ((r.smtp_address === null) !== (r.smtp_sender_id === null)) {
		throw new Error(`mail outbox row ${r.id}: incomplete SMTP sender`);
	}
	return {
		id: r.id,
		to: parseAddresses(r.id, "to", r.to_json),
		cc: r.cc_json === null ? [] : parseAddresses(r.id, "cc", r.cc_json),
		subject: r.subject,
		body: r.body,
		sender: r.smtp_address === null ? null : { address: r.smtp_address, id: r.smtp_sender_id! },
		replyToId: r.reply_to_id,
		target: r.target,
		chatId: telegram?.chatId ?? 0,
		threadId: telegram?.threadId ?? null,
		draftMessageId: r.draft_message_id,
		status: r.status,
		createdAt: r.created_at,
		expiresAt: r.expires_at,
		decidedAt: r.decided_at,
		sentId: r.sent_id,
		decidedBy: r.decided_by,
	};
}

export function openOutbox(dbPath: string): OutboxStore {
	const db = new Database(dbPath);
	db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec(`CREATE TABLE IF NOT EXISTS mail_outbox (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		to_json TEXT NOT NULL,
		cc_json TEXT,
		subject TEXT NOT NULL,
		body TEXT NOT NULL,
		reply_to_id TEXT,
		target TEXT NOT NULL,
		chat_id INTEGER NOT NULL DEFAULT 0,
		thread_id INTEGER,
		draft_message_id INTEGER,
		status TEXT NOT NULL,
		created_at TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		decided_at TEXT,
		sent_id TEXT,
		decided_by TEXT,
		smtp_address TEXT,
		smtp_sender_id TEXT
	)`);
	const cols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(mail_outbox)")
			.all()
			.map((c) => c.name),
	);
	if (!cols.has("target")) {
		db.exec("ALTER TABLE mail_outbox ADD COLUMN target TEXT");
		db.exec(`UPDATE mail_outbox SET target =
			CASE WHEN thread_id IS NULL THEN 'dm:' || chat_id
			     ELSE 'topic:' || chat_id || ':' || thread_id END
			WHERE target IS NULL`);
	}
	if (!cols.has("decided_by")) {
		db.exec("ALTER TABLE mail_outbox ADD COLUMN decided_by TEXT");
	}
	if (!cols.has("smtp_address")) db.exec("ALTER TABLE mail_outbox ADD COLUMN smtp_address TEXT");
	if (!cols.has("smtp_sender_id")) db.exec("ALTER TABLE mail_outbox ADD COLUMN smtp_sender_id TEXT");

	const qGet = db.query("SELECT * FROM mail_outbox WHERE id = ?");
	const qInsert = db.query(`INSERT INTO mail_outbox
		(to_json, cc_json, subject, body, reply_to_id, target, chat_id, thread_id,
		 draft_message_id, status, created_at, expires_at, decided_at, sent_id, decided_by, smtp_address, smtp_sender_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, NULL, NULL, NULL, ?, ?)`);
	const qBind = db.query("UPDATE mail_outbox SET draft_message_id = ? WHERE id = ?");
	const qDecide = db.query(
		"UPDATE mail_outbox SET status = ?, decided_at = ?, sent_id = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
	);
	const qClaim = db.query(
		"UPDATE mail_outbox SET status = 'sending' WHERE id = ? AND status = 'pending'",
	);
	const qComplete = db.query(
		"UPDATE mail_outbox SET status = 'sent', decided_at = ?, sent_id = ?, decided_by = ? WHERE id = ? AND status = 'sending'",
	);
	const qRelease = db.query(
		"UPDATE mail_outbox SET status = 'pending' WHERE id = ? AND status = 'sending'",
	);
	const qCancelSending = db.query(
		"UPDATE mail_outbox SET status = 'cancelled', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'sending'",
	);
	const qPending = db.query(
		"SELECT * FROM mail_outbox WHERE status IN ('pending', 'sending') ORDER BY id",
	);
	const qExpired = db.query(
		"SELECT * FROM mail_outbox WHERE status = 'pending' AND expires_at <= ? ORDER BY id",
	);
	const claimSend = (id: number, actor?: string): boolean => {
		const res = qClaim.run(id);
		if (res.changes === 0) return false;
		const entry = rowToEntry(qGet.get(id));
		log.info("mail outbox sending", {
			outbox: id,
			to: entry.to.map(domainOf),
			...(actor !== undefined ? { decidedBy: actor } : {}),
		});
		return true;
	};
	const claimExpected = db.transaction((id: number, actor: string | undefined, expected: { row: OutboxEntry; now: () => Date }) => {
		const fresh = qGet.get(id);
		if (fresh === null) return false;
		const row = rowToEntry(fresh);
		if (!sameMailDraft(row, expected.row) || expected.now().getTime() >= Date.parse(row.expiresAt)) return false;
		return claimSend(id, actor);
	});

	return {
		queue(input, now = new Date()) {
			const created = now.toISOString();
			const target =
				"target" in input.address
					? input.address.target
					: telegramTarget(input.address.chatId, input.address.threadId);
			if (!validTarget(target)) throw new Error(`invalid outbox destination "${target}"`);
			const telegram = telegramAddressOf(target);
			const res = qInsert.run(
				JSON.stringify(input.to),
				input.cc?.length ? JSON.stringify(input.cc) : null,
				input.subject,
				input.body,
				input.replyToId ?? null,
				target,
				telegram?.chatId ?? 0,
				telegram?.threadId ?? null,
				created,
				new Date(now.getTime() + OUTBOX_TTL_MS).toISOString(),
				input.sender?.address ?? null,
				input.sender?.id ?? null,
			);
			const id = Number(res.lastInsertRowid);
			log.info("mail outbox queued", {
				outbox: id,
				to: input.to.map(domainOf),
				...(input.cc?.length ? { cc: input.cc.map(domainOf) } : {}),
				...(input.replyToId ? { reply: true } : {}),
			});
			return rowToEntry(qGet.get(id));
		},

		bindDraft(id, messageId) {
			qBind.run(messageId, id);
		},

		get(id) {
			const row = qGet.get(id);
			return row === null ? null : rowToEntry(row);
		},

		decide(id, to, now = new Date(), sentId?: string, actor?: string) {
			const res = qDecide.run(to, now.toISOString(), sentId ?? null, actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(qGet.get(id));
			log.info(`mail outbox ${to}`, {
				outbox: id,
				to: entry.to.map(domainOf),
				...(actor !== undefined ? { decidedBy: actor } : {}),
			});
			return true;
		},

		claimSend(id, actor, expected) {
			return expected === undefined ? claimSend(id, actor) : claimExpected.immediate(id, actor, expected);
		},

		completeSend(id, sentId, now = new Date(), actor) {
			const res = qComplete.run(now.toISOString(), sentId, actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(qGet.get(id));
			log.info("mail outbox sent", {
				outbox: id,
				to: entry.to.map(domainOf),
				...(actor !== undefined ? { decidedBy: actor } : {}),
			});
			return true;
		},

		releaseSend(id) {
			const res = qRelease.run(id);
			if (res.changes === 0) return false;
			log.info("mail outbox send claim released — draft pending again", { outbox: id });
			return true;
		},

		cancelSending(id, now = new Date(), actor) {
			const res = qCancelSending.run(now.toISOString(), actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(qGet.get(id));
			log.info("mail outbox cancelled", {
				outbox: id,
				to: entry.to.map(domainOf),
				...(actor !== undefined ? { decidedBy: actor } : {}),
			});
			return true;
		},

		pending() {
			return qPending.all().map(rowToEntry);
		},

		expireDue(now = new Date(), exclude?: (id: number) => boolean) {
			const due = qExpired
				.all(now.toISOString())
				.map(rowToEntry)
				.filter((row) => !exclude?.(row.id));
			// The returned set is exactly the rows THIS sweep decided:
			// decide() re-checks pending and a racing tap wins its CAS, so
			// a row that lost would return with someone else's verdict —
			// and the caller would stamp "expired — never sent" over it
			// (unreachable today, honest under any refactor).
			const expired: OutboxEntry[] = [];
			for (const row of due) {
				if (this.decide(row.id, "expired", now)) expired.push(this.get(row.id)!);
			}
			return expired;
		},

		close() {
			db.close();
		},
	};
}
