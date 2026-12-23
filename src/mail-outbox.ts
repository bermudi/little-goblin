// `send` never sends: it queues a pending row and the operator's tap
// decides it. Rows survive restarts, so pending drafts stay tappable
// across them. Every transition logs the recipient domain — never the
// body.

import { Database } from "bun:sqlite";
import { z } from "zod";
import { mailboxHash } from "./mailbox.ts";
import { domainOf } from "./mail.ts";
import { log } from "./log.ts";
import { reserveSiblingRowId, SQLITE_BUSY_TIMEOUT_MS } from "./sqlite.ts";
import { telegramAddressOf, telegramTarget, validTarget } from './targets.ts';
import type { ConversationTarget } from './targets.ts';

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

export type ReplaceRefusal = "missing" | "other-chat" | "other-sender" | Exclude<OutboxStatus, "pending">;

export type ReplaceResult = { row: OutboxEntry; replaced: OutboxEntry } | { refused: ReplaceRefusal };

export type WithdrawResult = { withdrawn: OutboxEntry } | { refused: ReplaceRefusal };

export interface OutboxStore {
	queue(input: QueueDraft, now?: Date): OutboxEntry;
	replace(
		id: number,
		input: QueueDraft,
		isReachable: (target: ConversationTarget) => boolean,
		now: Date,
	): ReplaceResult;
	withdraw(
		id: number,
		route: "gmail" | "mailbox",
		isReachable: (target: ConversationTarget) => boolean,
		now: Date,
	): WithdrawResult;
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
	releaseSend(id: number, now: Date): boolean;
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
	smtp_address: z.email().nullable().default(null),
	smtp_sender_id: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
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
		// oxlint-disable-next-line typescript/no-non-null-assertion -- the mismatch throw just above guarantees smtp_sender_id is set when smtp_address is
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

const createOutboxTable = (table: "mail_outbox" | "smtp_outbox") =>
	`CREATE TABLE IF NOT EXISTS ${table} (
		id INTEGER PRIMARY KEY ${table === "mail_outbox" ? "AUTOINCREMENT" : ""},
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
		decided_by TEXT
		${table === "smtp_outbox" ? ", smtp_address TEXT NOT NULL, smtp_sender_id TEXT NOT NULL" : ""}
	)`;

function outboxStatements(db: Database, table: "mail_outbox" | "smtp_outbox") {
	const smtp = table === "smtp_outbox";
	return {
		get: db.query(`SELECT * FROM ${table} WHERE id = ?`),
		insert: db.query(`INSERT INTO ${table}
			(id, to_json, cc_json, subject, body, reply_to_id, target, chat_id, thread_id,
			 status, created_at, expires_at${smtp ? ", smtp_address, smtp_sender_id" : ""})
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?${smtp ? ", ?, ?" : ""}) RETURNING *`),
		bind: db.query(`UPDATE ${table} SET draft_message_id = ? WHERE id = ?`),
		decide: db.query(`UPDATE ${table} SET status = ?, decided_at = ?, sent_id = ?, decided_by = ? WHERE id = ? AND status = 'pending'`),
		claim: db.query(`UPDATE ${table} SET status = 'sending' WHERE id = ? AND status = 'pending'`),
		complete: db.query(`UPDATE ${table} SET status = 'sent', decided_at = ?, sent_id = ?, decided_by = ? WHERE id = ? AND status = 'sending'`),
		release: db.query<{ status: string }, [string, number]>(`UPDATE ${table}
			SET status = CASE WHEN cancel_on_release THEN 'cancelled' ELSE 'pending' END,
				decided_at = CASE WHEN cancel_on_release THEN ? ELSE NULL END
			WHERE id = ? AND status = 'sending' RETURNING status`),
		cancelSending: db.query(`UPDATE ${table} SET status = 'cancelled', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'sending'`),
		pending: db.query(`SELECT * FROM ${table} WHERE status IN ('pending', 'sending')`),
		expired: db.query(`SELECT * FROM ${table} WHERE status = 'pending' AND expires_at <= ?`),
	};
}

function ensureOutboxSchema(db: Database) {
	db.exec(createOutboxTable("mail_outbox"));
	db.exec(createOutboxTable("smtp_outbox"));
	for (const table of ["mail_outbox", "smtp_outbox"]) {
		if (!db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some(col => col.name === "cancel_on_release")) {
			db.exec(`ALTER TABLE ${table} ADD COLUMN cancel_on_release INTEGER NOT NULL DEFAULT 0`);
		}
	}
	const cols = new Set(
		db.query<{ name: string }, []>("PRAGMA table_info(mail_outbox)").all().map((c) => c.name),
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
	if (cols.has("smtp_address") && cols.has("smtp_sender_id")) {
		const fields = `id, to_json, cc_json, subject, body, reply_to_id, target, chat_id, thread_id,
			draft_message_id, status, created_at, expires_at, decided_at, sent_id, decided_by, smtp_address, smtp_sender_id`;
		const where = "smtp_address IS NOT NULL OR smtp_sender_id IS NOT NULL";
		const moved = db.run(`INSERT INTO smtp_outbox (${fields}) SELECT ${fields} FROM mail_outbox WHERE ${where}`).changes;
		if (moved > 0) {
			db.run(`DELETE FROM mail_outbox WHERE ${where}`);
			log.info("SMTP drafts moved out of Gmail outbox", { count: moved });
		}
	}
}

export function withdrawChatDrafts(db: Database, target: ConversationTarget, now: Date): number[] {
	const tables = db.query<{ name: string }, []>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mail_outbox', 'smtp_outbox')",
	).all();
	return tables.flatMap(({ name }) => {
		db.run(`UPDATE ${name} SET cancel_on_release = 1 WHERE status = 'sending' AND target = ?`, [target]);
		return db.query<{ id: number }, [string, string]>(
			`UPDATE ${name} SET status = 'cancelled', decided_at = ? WHERE status = 'pending' AND target = ? RETURNING id`,
		).all(now.toISOString(), target).map((row) => row.id);
	});
}

export function openOutbox(dbPath: string): OutboxStore {
	const db = new Database(dbPath);
	db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
	db.exec("PRAGMA journal_mode = WAL");
	db.transaction(() => ensureOutboxSchema(db)).immediate();

	const gmail = outboxStatements(db, "mail_outbox");
	const smtp = outboxStatements(db, "smtp_outbox");
	const smtpExists = db.query("SELECT 1 FROM smtp_outbox WHERE id = ?");
	const tableFor = (id: number) => smtpExists.get(id) !== null ? smtp : gmail;
	const ordered = (rows: unknown[]) => rows.map(rowToEntry).sort((a, b) => a.id - b.id);
	const claimSend = (id: number, actor?: string): boolean => {
		const table = tableFor(id);
		const res = table.claim.run(id);
		if (res.changes === 0) return false;
		const entry = rowToEntry(table.get.get(id));
		log.info("mail outbox sending", {
			outbox: id,
			to: entry.to.map(domainOf),
			...(actor !== undefined ? { decidedBy: actor } : {}),
		});
		return true;
	};
	const claimExpected = db.transaction((id: number, actor: string | undefined, expected: { row: OutboxEntry; now: () => Date }) => {
		const fresh = tableFor(id).get.get(id);
		if (fresh === null) return false;
		const row = rowToEntry(fresh);
		if (!sameMailDraft(row, expected.row) || expected.now().getTime() >= Date.parse(row.expiresAt)) return false;
		return claimSend(id, actor);
	});

	const insertDraft = (input: QueueDraft, now: Date): OutboxEntry => {
		const created = now.toISOString();
		const target =
			"target" in input.address
				? input.address.target
				: telegramTarget(input.address.chatId, input.address.threadId);
		if (!validTarget(target)) throw new Error(`invalid outbox destination "${target}"`);
		const telegram = telegramAddressOf(target);
		const fields = [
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
		];
		const sender = input.sender;
		return rowToEntry(sender === undefined
			? gmail.insert.get(null, ...fields)
			: db.transaction(() => smtp.insert.get(reserveSiblingRowId(db, "mail_outbox"), ...fields, sender.address, sender.id)).immediate());
	};
	const logQueued = (entry: OutboxEntry): void => {
		log.info("mail outbox queued", {
			outbox: entry.id,
			to: entry.to.map(domainOf),
			...(entry.cc.length ? { cc: entry.cc.map(domainOf) } : {}),
			...(entry.replyToId ? { reply: true } : {}),
		});
	};
	const withdrawDraft = db.transaction((
		id: number,
		route: "gmail" | "mailbox",
		isReachable: (target: ConversationTarget) => boolean,
		now: Date,
	): WithdrawResult => {
		const table = tableFor(id);
		const found = table.get.get(id);
		if (found === null) return { refused: "missing" };
		const old = rowToEntry(found);
		if (!isReachable(old.target)) return { refused: "other-chat" };
		if ((old.sender === null ? "gmail" : "mailbox") !== route) return { refused: "other-sender" };
		if (old.status !== "pending") return { refused: old.status };
		if (now.getTime() >= Date.parse(old.expiresAt)) return { refused: "expired" };
		if (table.decide.run("cancelled", now.toISOString(), null, "goblin", id).changes !== 1) {
			throw new Error(`mail outbox row ${id}: pending draft changed inside its withdrawal`);
		}
		return { withdrawn: rowToEntry(table.get.get(id)) };
	});

	const replaceDraft = db.transaction((
		id: number,
		input: QueueDraft,
		isReachable: (target: ConversationTarget) => boolean,
		now: Date,
	): ReplaceResult => {
		const table = tableFor(id);
		const found = table.get.get(id);
		if (found === null) return { refused: "missing" };
		const old = rowToEntry(found);
		if (!isReachable(old.target)) return { refused: "other-chat" };
		if (old.status !== "pending") return { refused: old.status };
		if (now.getTime() >= Date.parse(old.expiresAt)) return { refused: "expired" };
		if (old.sender?.id !== input.sender?.id || old.sender?.address !== input.sender?.address) {
			return { refused: "other-sender" };
		}
		if (table.decide.run("cancelled", now.toISOString(), null, null, id).changes !== 1) {
			throw new Error(`mail outbox row ${id}: pending draft changed inside its replacement`);
		}
		return { row: insertDraft(input, now), replaced: rowToEntry(table.get.get(id)) };
	});

	return {
		queue(input, now = new Date()) {
			const entry = insertDraft(input, now);
			logQueued(entry);
			return entry;
		},

		replace(id, input, isReachable, now) {
			const result = replaceDraft.immediate(id, input, isReachable, now);
			if ("refused" in result) {
				log.info("mail outbox replacement refused", { outbox: id, reason: result.refused });
				return result;
			}
			log.info("mail outbox cancelled", {
				outbox: id,
				to: result.replaced.to.map(domainOf),
				replacedBy: result.row.id,
			});
			logQueued(result.row);
			return result;
		},

		withdraw(id, route, isReachable, now) {
			const result = withdrawDraft.immediate(id, route, isReachable, now);
			if ("refused" in result) {
				log.info("mail outbox withdrawal refused", { outbox: id, reason: result.refused });
			} else {
				log.info("mail outbox cancelled", {
					outbox: id,
					to: result.withdrawn.to.map(domainOf),
					decidedBy: "goblin",
				});
			}
			return result;
		},

		bindDraft(id, messageId) {
			tableFor(id).bind.run(messageId, id);
		},

		get(id) {
			const row = tableFor(id).get.get(id);
			return row === null ? null : rowToEntry(row);
		},

		decide(id, to, now = new Date(), sentId?: string, actor?: string) {
			const table = tableFor(id);
			const res = table.decide.run(to, now.toISOString(), sentId ?? null, actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(table.get.get(id));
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
			const table = tableFor(id);
			const res = table.complete.run(now.toISOString(), sentId, actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(table.get.get(id));
			log.info("mail outbox sent", {
				outbox: id,
				to: entry.to.map(domainOf),
				...(actor !== undefined ? { decidedBy: actor } : {}),
			});
			return true;
		},

		releaseSend(id, now) {
			const res = tableFor(id).release.get(now.toISOString(), id);
			if (!res) return false;
			if (res.status === "cancelled") {
				log.info("mail send claim released after edit — draft cancelled", { outbox: id });
				return false;
			}
			log.info("mail outbox send claim released — draft pending again", { outbox: id });
			return true;
		},

		cancelSending(id, now = new Date(), actor) {
			const table = tableFor(id);
			const res = table.cancelSending.run(now.toISOString(), actor ?? null, id);
			if (res.changes === 0) return false;
			const entry = rowToEntry(table.get.get(id));
			log.info("mail outbox cancelled", {
				outbox: id,
				to: entry.to.map(domainOf),
				...(actor !== undefined ? { decidedBy: actor } : {}),
			});
			return true;
		},

		pending() {
			return ordered([...gmail.pending.all(), ...smtp.pending.all()]);
		},

		expireDue(now = new Date(), exclude?: (id: number) => boolean) {
			const at = now.toISOString();
			const due = ordered([...gmail.expired.all(at), ...smtp.expired.all(at)])
				.filter((row) => !exclude?.(row.id));
			// The returned set is exactly the rows THIS sweep decided:
			// decide() re-checks pending and a racing tap wins its CAS, so
			// a row that lost would return with someone else's verdict —
			// and the caller would stamp "expired — never sent" over it
			// (unreachable today, honest under any refactor).
			const expired: OutboxEntry[] = [];
			for (const row of due) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- decide just succeeded synchronously above, so the row is present
				if (this.decide(row.id, "expired", now)) expired.push(this.get(row.id)!);
			}
			return expired;
		},

		close() {
			db.close();
		},
	};
}
