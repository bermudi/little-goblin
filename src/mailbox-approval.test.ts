import { expect, test } from "bun:test";
import { startMailApproval, type MailApprovalLane } from "./mail-approval.ts";
import { mailDraftVersion, openOutbox } from "./mail-outbox.ts";
import { AmbiguousSendError } from "./mail.ts";
import { mailboxHash, type MailboxSender } from "./mailbox.ts";
import { APP_ACTOR, telegramActor } from "./targets.ts";
import { tmpDb } from "./testkit.ts";

function fixture() {
	const db = tmpDb("mailbox-approval-");
	const store = openOutbox(db);
	const lane: MailApprovalLane = {
		async present() { return { kind: "posted", messageId: null, surface: "the app" }; },
		async notice() {},
		async settle() {},
		async strip() {},
	};
	const input = { to: ["person@example.test"], subject: "Report", body: "Hello", mailbox: true } as const;
	const draft = { ...input, to: [...input.to] };
	const address = { target: "app/mailbox-test" };
	let smtp: MailboxSender | null = null;
	const start = (outbox = store) => startMailApproval({
		outbox, lanes: { app: lane, telegram: lane }, smtpSender: () => smtp,
		mcpSender() { return null; }, reader() { return null; },
	});
	return { db, store, draft, address, start, smtp(value: MailboxSender | null) { smtp = value; } };
}

const smtpAddress = "goblin@example.test";
const senderId = mailboxHash("smtp");

test("the same SMTP draft requires an app tap, and a pending Gmail draft never switches senders", async () => {
	const f = fixture();
	let sent = 0;
	f.smtp({
		id: senderId, address: smtpAddress,
		async send(draft, authorize) {
			authorize();
			expect(draft).toEqual({ to: f.draft.to, subject: f.draft.subject, body: f.draft.body });
			sent++;
			return { kind: "sent", id: "local-result" };
		},
	});
	const approval = f.start();
	try {
		const { mailbox: _mailbox, ...gmail } = f.draft;
		await approval.requestDraft(gmail, f.address);
		expect(await approval.requestDraft(f.draft, { chatId: 123, threadId: null })).toEqual({
			error: "the dedicated mailbox requires app approval",
		});
		await approval.requestDraft(f.draft, f.address);
		const [old, row] = approval.pending();
		expect(row?.sender).toEqual({ address: smtpAddress, id: senderId });
		expect(sent).toBe(0);
		expect((await approval.decide(row!.id, "send", telegramActor(1))).kind).toBe("not-yours");
		expect((await approval.decide(old!.id, "send", APP_ACTOR)).kind).toBe("retry");
		expect((await approval.decide(row!.id, "send", APP_ACTOR, { draftVersion: mailboxHash("stale") })).kind).toBe("stale-draft");
		expect(sent).toBe(0);
		const opts = { draftVersion: mailDraftVersion(row!) };
		const decisions = await Promise.all([
			approval.decide(row!.id, "send", APP_ACTOR, opts),
			approval.decide(row!.id, "send", APP_ACTOR, opts),
		]);
		expect(decisions.map((result) => result.kind)).toEqual(["sent", "busy"]);
		expect(f.store.get(row!.id)?.sentId).toBe("local-result");
		expect(sent).toBe(1);
	} finally {
		await approval.stop();
		f.store.close();
	}
});

test("changing SMTP authority while connection is pending blocks message submission", async () => {
	const f = fixture();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let sent = 0;
	const original: MailboxSender = {
		id: senderId, address: smtpAddress,
		async send(_draft, authorize) {
			entered.resolve();
			await resume.promise;
			authorize();
			sent++;
			return { kind: "sent", id: "wrong" };
		},
	};
	f.smtp(original);
	const approval = f.start();
	try {
		await approval.requestDraft(f.draft, f.address);
		const row = approval.pending()[0]!;
		const pending = approval.decide(row.id, "send", APP_ACTOR, { draftVersion: mailDraftVersion(row) });
		await entered.promise;
		f.smtp({ ...original, id: mailboxHash("different host") });
		resume.resolve();
		expect((await pending).kind).toBe("retry");
		expect(f.store.get(row.id)?.status).toBe("pending");
		expect(sent).toBe(0);
	} finally {
		resume.resolve();
		await approval.stop();
		f.store.close();
	}
});

test("SMTP unknown outcome never resends, including after reopening the outbox", async () => {
	const f = fixture();
	let sends = 0;
	f.smtp({
		id: senderId, address: smtpAddress,
		async send(_draft, authorize) {
			authorize();
			sends++;
			throw new AmbiguousSendError("SMTP lost the receipt", undefined);
		},
	});
	const first = f.start();
	let id = 0;
	try {
		await first.requestDraft(f.draft, f.address);
		const row = first.pending()[0]!;
		id = row.id;
		expect((await first.decide(id, "send", APP_ACTOR, { draftVersion: mailDraftVersion(row) })).kind).toBe("unknown");
	} finally {
		await first.stop();
		f.store.close();
	}
	const reopened = openOutbox(f.db);
	const second = f.start(reopened);
	try {
		expect((await second.decide(id, "send", APP_ACTOR)).kind).toBe("unknown");
		expect(reopened.get(id)?.status).toBe("sending");
		expect(sends).toBe(1);
	} finally {
		await second.stop();
		reopened.close();
	}
});
