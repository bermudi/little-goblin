// The outbox's invariants: send queues a pending row with a 24h fuse,
// decisions are compare-and-set (one winner between a tap and the
// sweeper), and expiry only ever takes pending rows.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openOutbox, OUTBOX_TTL_MS, type OutboxStore } from "./mail-outbox.ts";
import { tmpDb } from "./testkit.ts";

const NOW = new Date("2026-09-26T10:00:00.000Z");
const ADDRESS = { chatId: -100, threadId: 7 };

function store(): OutboxStore {
	return openOutbox(tmpDb("goblin-outbox-"));
}

describe("mail outbox", () => {
	test("a rolled-back outbox can list and claim Gmail drafts but cannot see SMTP drafts", () => {
		const path = tmpDb("goblin-outbox-rollback-");
		const draft = { to: ["a@example.test"], subject: "fixture", body: "body", address: ADDRESS };
		const sender = { address: "goblin@example.test", id: "a".repeat(64) };
		const newer = openOutbox(path);
		const smtp = newer.queue({ ...draft, sender }, NOW);
		const gmail = newer.queue(draft, NOW);
		const uncertain = newer.queue({ ...draft, sender }, NOW);
		expect(newer.claimSend(uncertain.id)).toBe(true);
		newer.close();

		const older = new Database(path);
		let afterRollback: number;
		try {
			const pending = older.query<{ id: number }, []>("SELECT * FROM mail_outbox WHERE status IN ('pending', 'sending') ORDER BY id");
			const get = older.query("SELECT * FROM mail_outbox WHERE id = ?");
			const claim = older.query("UPDATE mail_outbox SET status = 'sending' WHERE id = ? AND status = 'pending'");
			expect(pending.all().map(({ id }) => id)).toEqual([gmail.id]);
			expect(get.get(smtp.id)).toBeNull();
			expect(get.get(uncertain.id)).toBeNull();
			expect(claim.run(smtp.id).changes).toBe(0);
			expect(claim.run(gmail.id).changes).toBe(1);
			afterRollback = Number(older.query(`INSERT INTO mail_outbox
				(to_json, subject, body, target, status, created_at, expires_at)
				VALUES ('["a@example.test"]','fixture','body','app/chat-1','pending',?,?)`)
				.run(NOW.toISOString(), gmail.expiresAt).lastInsertRowid);
			expect(afterRollback).toBeGreaterThan(uncertain.id);
		} finally {
			older.close();
		}
		const upgraded = openOutbox(path);
		try {
			expect(upgraded.pending().map(({ id, status, sender }) => [id, status, sender?.address])).toEqual([
				[smtp.id, "pending", sender.address], [gmail.id, "sending", undefined],
				[uncertain.id, "sending", sender.address], [afterRollback, "pending", undefined],
			]);
			expect(upgraded.completeSend(uncertain.id, "smtp-fixture", NOW)).toBe(true);
			expect(upgraded.get(uncertain.id)?.sentId).toBe("smtp-fixture");
		} finally {
			upgraded.close();
		}
	});

	test("moving an SMTP draft from the preview outbox preserves the delivery claim", () => {
		const path = tmpDb("goblin-outbox-preview-");
		const preview = openOutbox(path);
		const row = preview.queue({ to: ["a@example.test"], subject: "fixture", body: "body", address: ADDRESS }, NOW);
		expect(preview.claimSend(row.id)).toBe(true);
		preview.close();
		const db = new Database(path);
		try {
			db.run("ALTER TABLE mail_outbox ADD COLUMN smtp_address TEXT");
			db.run("ALTER TABLE mail_outbox ADD COLUMN smtp_sender_id TEXT");
			db.run("UPDATE mail_outbox SET smtp_address = ?, smtp_sender_id = ? WHERE id = ?",
				["goblin@example.test", "a".repeat(64), row.id]);
			const upgraded = openOutbox(path);
			try {
				expect(db.query("SELECT * FROM mail_outbox WHERE id = ?").get(row.id)).toBeNull();
				expect(upgraded.pending()).toMatchObject([{ id: row.id, status: "sending", sender: { address: "goblin@example.test" } }]);
				expect(upgraded.claimSend(row.id)).toBe(false);
			} finally {
				upgraded.close();
			}
		} finally {
			db.close();
		}
	});

	test("queue writes a pending row with a 24h fuse", () => {
		const s = store();
		const row = s.queue({ to: ["a@x.com"], subject: "hi", body: "hello", address: ADDRESS }, NOW);
		expect(row.status).toBe("pending");
		expect(row.draftMessageId).toBeNull();
		expect(row.cc).toEqual([]);
		expect(new Date(row.expiresAt).getTime() - NOW.getTime()).toBe(OUTBOX_TTL_MS);
		expect(s.get(row.id)).toEqual(row);
	});

	test("queue accepts an app conversation target", () => {
		const s = store();
		const row = s.queue(
			{ to: ["a@x.com"], subject: "hi", body: "hello", address: { target: "app/chat-1" } },
			NOW,
		);
		expect(row.target).toBe("app/chat-1");
		expect(row.chatId).toBe(0);
		expect(row.threadId).toBeNull();
		s.close();
	});

	test("a pre-target outbox migrates its destination without deciding it", () => {
		const path = tmpDb("goblin-outbox-");
		const db = new Database(path);
		db.exec(`CREATE TABLE mail_outbox (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			to_json TEXT NOT NULL,
			cc_json TEXT,
			subject TEXT NOT NULL,
			body TEXT NOT NULL,
			reply_to_id TEXT,
			chat_id INTEGER NOT NULL,
			thread_id INTEGER,
			draft_message_id INTEGER,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			decided_at TEXT,
			sent_id TEXT
		)`);
		db.query(`INSERT INTO mail_outbox
			(to_json, subject, body, chat_id, thread_id, draft_message_id, status, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
			'["a@x.com"]',
			"hi",
			"body",
			-100,
			7,
			55,
			NOW.toISOString(),
			"2026-09-27T10:00:00.000Z",
		);
		db.close();
		const s = openOutbox(path);
		const row = s.get(1)!;
		expect(row.target).toBe("topic:-100:7");
		expect(row.chatId).toBe(-100);
		expect(row.threadId).toBe(7);
		expect(row.draftMessageId).toBe(55);
		expect(row.status).toBe("pending");
		s.close();
	});

	test("bindDraft pins the draft message; rows survive a reopen", () => {
		const path = tmpDb("goblin-outbox-");
		const s = openOutbox(path);
		const row = s.queue(
			{
				to: ["a@x.com"],
				cc: ["b@y.com"],
				subject: "hi",
				body: "hello",
				replyToId: "m1",
				address: ADDRESS,
			},
			NOW,
		);
		s.bindDraft(row.id, 4242);
		s.close();
		const reopened = openOutbox(path);
		const back = reopened.get(row.id)!;
		expect(back.draftMessageId).toBe(4242);
		expect(back.cc).toEqual(["b@y.com"]);
		expect(back.replyToId).toBe("m1");
		expect(back.status).toBe("pending");
		reopened.close();
	});

	test("decide is compare-and-set — only the first decision lands", () => {
		const s = store();
		const row = s.queue({ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		expect(s.decide(row.id, "sent", NOW, "gmail-1")).toBe(true);
		// A double-tap, or the sweeper racing the tap, loses.
		expect(s.decide(row.id, "cancelled", NOW)).toBe(false);
		expect(s.decide(9999, "cancelled", NOW)).toBe(false);
		const back = s.get(row.id)!;
		expect(back.status).toBe("sent");
		expect(back.sentId).toBe("gmail-1");
		expect(back.decidedAt).toBe(NOW.toISOString());
	});

	test("expireDue takes only lapsed pending rows", () => {
		const s = store();
		const old = s.queue(
			{ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		const fresh = s.queue({ to: ["b@y.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		const done = s.queue(
			{ to: ["c@z.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		s.decide(done.id, "cancelled", NOW);
		const expired = s.expireDue(NOW);
		expect(expired.map((r) => r.id)).toEqual([old.id]);
		expect(expired[0]!.status).toBe("expired");
		expect(s.get(fresh.id)!.status).toBe("pending");
		expect(s.get(done.id)!.status).toBe("cancelled");
	});

	test("the unresolved inbox retains a sending claim across reopen and past expiry", () => {
		const path = tmpDb("goblin-outbox-");
		const s = openOutbox(path);
		const row = s.queue({ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		expect(s.claimSend(row.id)).toBe(true);
		s.close();
		const reopened = openOutbox(path);
		expect(reopened.expireDue(new Date(NOW.getTime() + OUTBOX_TTL_MS + 1))).toEqual([]);
		expect(reopened.pending()).toMatchObject([{ id: row.id, status: "sending" }]);
		expect(reopened.cancelSending(row.id, NOW, "app")).toBe(true);
		expect(reopened.pending()).toEqual([]);
		reopened.close();
	});

	test("claimSend takes a pending row once; completeSend settles it from sending", () => {
		const s = store();
		const row = s.queue({ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		expect(s.claimSend(row.id, "app")).toBe(true);
		expect(s.get(row.id)!.status).toBe("sending");
		// A second claim (double-tap, another door) loses the CAS.
		expect(s.claimSend(row.id, "app")).toBe(false);
		// The generic decide stays pending-only — it cannot settle a claim.
		expect(s.decide(row.id, "cancelled", NOW)).toBe(false);
		expect(s.completeSend(row.id, "gmail-1", NOW, "app")).toBe(true);
		const back = s.get(row.id)!;
		expect(back.status).toBe("sent");
		expect(back.sentId).toBe("gmail-1");
		expect(back.decidedBy).toBe("app");
	});

	test("releaseSend returns a claimed row to pending for a retry", () => {
		const s = store();
		const row = s.queue({ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		expect(s.claimSend(row.id)).toBe(true);
		expect(s.releaseSend(row.id, NOW)).toBe(true);
		expect(s.get(row.id)!.status).toBe("pending");
		expect(s.releaseSend(row.id, NOW)).toBe(false); // no claim to release
	});

	test("expireDue never takes a sending row — a claimed send is not 'never sent'", () => {
		const s = store();
		const row = s.queue(
			{ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		expect(s.claimSend(row.id)).toBe(true);
		expect(s.expireDue(NOW)).toEqual([]);
		expect(s.get(row.id)!.status).toBe("sending");
	});

	test("cancelSending settles a claimed row the operator abandons", () => {
		const s = store();
		const row = s.queue({ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		expect(s.claimSend(row.id)).toBe(true);
		expect(s.cancelSending(row.id, NOW, "app")).toBe(true);
		expect(s.get(row.id)!.status).toBe("cancelled");
		expect(s.cancelSending(row.id, NOW, "app")).toBe(false);
	});

	test("expireDue leaves excluded rows pending — a mid-send draft is not the sweep's", () => {
		const s = store();
		const sending = s.queue(
			{ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		const lapsed = s.queue(
			{ to: ["b@y.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		const expired = s.expireDue(NOW, (id) => id === sending.id);
		expect(expired.map((r) => r.id)).toEqual([lapsed.id]);
		expect(s.get(sending.id)!.status).toBe("pending");
		expect(s.get(lapsed.id)!.status).toBe("expired");
	});
});
