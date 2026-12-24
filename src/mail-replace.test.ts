import { afterEach, expect, test } from "bun:test";
import { makeAppMailLane } from "./app-approvals.ts";
import type { Config } from "./config-schema.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { startMailApproval, type MailApprovalLane, type MailDraftInput, type MailPresentationResult } from "./mail-approval.ts";
import type { GmailMcpSender } from "./mail-mcp.ts";
import { mailDraftVersion, openOutbox, OUTBOX_TTL_MS } from "./mail-outbox.ts";
import { mailboxHash, type MailboxSender } from "./mailbox.ts";
import { APP_ACTOR } from "./targets.ts";
import { tmpDb, tmpDir } from "./testkit.ts";

const CHAT = { target: "app/dinner" };
const NOW = new Date("2026-01-01T12:00:00.000Z");
const POSTED: MailPresentationResult = { kind: "posted", messageId: null, surface: "the app" };
const config = {
	model: "zai/m",
	thinking: "medium",
	providers: { zai: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "zai" } },
} as unknown as Config;

const mail = (time: string, replaces?: number): MailDraftInput => ({
	to: ["ana@example.test"],
	subject: "Dinner",
	body: `Dinner at ${time}`,
	...(replaces === undefined ? {} : { replaces }),
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(opts: { appRollDestination?: (id: string) => string; lane?: MailApprovalLane } = {}) {
	const db = tmpDb("mail-replace-");
	const outbox = openOutbox(db);
	const sent: string[] = [];
	const settled: { id: number; text: string }[] = [];
	const notices: string[] = [];
	const control = {
		now: NOW,
		smtp: null as MailboxSender | null,
		mcp: null as GmailMcpSender | null,
		asksForm: false,
		beforeClaim: async () => {},
		afterClaim: async () => {},
		present: async (_id: number): Promise<MailPresentationResult> => POSTED,
		settle: async () => {},
	};
	const lane: MailApprovalLane = opts.lane ?? {
		present: (row) => control.present(row.id),
		async notice(_row, text) { notices.push(text); },
		async settle(row, text) {
			await control.settle();
			settled.push({ id: row.id, text });
		},
		async strip() {},
	};
	const sender: GmailMcpSender = {
		async sendWithApproval(draft, authorize, answer) {
			await control.beforeClaim();
			authorize();
			await control.afterClaim();
			if (control.asksForm && answer === undefined) {
				return {
					kind: "form",
					challenge: {
						form: { title: "Approve", message: "Send?", choices: [{ value: "ALLOW_ONCE", label: "Allow once" }] },
						requestState: "s",
						argumentsJson: "{}",
						credential: "c",
					},
				};
			}
			sent.push(draft.body);
			return { kind: "sent", id: "gmail-1", threadId: "thread-1" };
		},
	};
	const approval = startMailApproval({
		outbox,
		mcpSender: () => control.mcp ?? sender,
		smtpSender: () => control.smtp,
		reader: () => null,
		lanes: { app: lane, telegram: lane },
		now: () => control.now,
		...(opts.appRollDestination === undefined ? {} : { appRollDestination: opts.appRollDestination }),
	}, 60_000);
	cleanups.push(async () => {
		await approval.stop();
		outbox.close();
	});
	const draft = async (input: MailDraftInput, address: { target: string } = CHAT): Promise<number> => {
		const result = await approval.requestDraft(input, address);
		if ("error" in result) throw new Error(result.error);
		return result.queued;
	};
	return { db, outbox, approval, control, sent, settled, notices, draft };
}

function gate() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		resume: resume.resolve,
		hold: async () => {
			entered.resolve();
			await resume.promise;
		},
	};
}

const smtpSender = (address: string): MailboxSender => ({
	id: mailboxHash(address),
	address,
	async send() { throw new Error("unexpected SMTP send"); },
});

test("a replacement cancels the old draft, sends nothing, and only the new draft can be sent", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	const result = await f.approval.requestDraft(mail("16:00", old), CHAT);
	if ("error" in result) throw new Error(result.error);
	expect(result.status).toContain(`awaiting operator approval — draft #${result.queued} is in the app`);
	expect(result.status).toContain(`draft #${old} was replaced and never sent`);
	expect(f.sent).toEqual([]);
	expect(f.outbox.get(old)?.status).toBe("cancelled");
	expect(f.approval.pending().map((row) => row.id)).toEqual([result.queued]);
	expect(f.settled).toEqual([{ id: old, text: `🔁 Draft #${old} replaced by #${result.queued} — #${old} was never sent.` }]);
	expect((await f.approval.decide(old, "send", APP_ACTOR)).kind).toBe("settled");
	expect((await f.approval.decide(result.queued, "send", APP_ACTOR)).kind).toBe("sent");
	expect(f.sent).toEqual(["Dinner at 16:00"]);
});

test("a replacement that lands before Send claims the old draft stops that send", async () => {
	const f = fixture();
	const held = gate();
	const old = await f.draft(mail("15:00"));
	f.control.beforeClaim = held.hold;
	const tap = f.approval.decide(old, "send", APP_ACTOR);
	await held.entered;
	const next = await f.draft(mail("16:00", old));
	held.resume();
	expect((await tap).kind).toBe("conflict");
	expect(f.sent).toEqual([]);
	expect(f.approval.pending().map((row) => row.id)).toEqual([next]);
});

test("a send that fails after its draft was replaced never promises a retry", async () => {
	const f = fixture();
	const held = gate();
	const old = await f.draft(mail("15:00"));
	f.control.beforeClaim = async () => {
		await held.hold();
		throw new Error("credential refresh failed");
	};
	const tap = f.approval.decide(old, "send", APP_ACTOR);
	await held.entered;
	await f.draft(mail("16:00", old));
	held.resume();
	expect(await tap).toMatchObject({ kind: "conflict", row: { id: old, status: "cancelled" } });
	expect(f.notices).toEqual([]);
});

test("a replacement is refused once Send claimed the draft, and after it was sent", async () => {
	const f = fixture();
	const held = gate();
	const old = await f.draft(mail("15:00"));
	f.control.afterClaim = held.hold;
	const tap = f.approval.decide(old, "send", APP_ACTOR);
	await held.entered;
	expect(await f.approval.requestDraft(mail("16:00", old), CHAT)).toEqual({ error: expect.stringContaining("being sent") });
	expect(f.approval.pending().map((row) => row.id)).toEqual([old]);
	held.resume();
	expect((await tap).kind).toBe("sent");
	expect(await f.approval.requestDraft(mail("16:00", old), CHAT)).toEqual({ error: expect.stringContaining("already sent") });
	expect(f.sent).toEqual(["Dinner at 15:00"]);
	expect(f.approval.pending()).toEqual([]);
	expect(f.settled.map(({ text }) => text)).toEqual([expect.stringContaining("sent to ana@example.test")]);
});

test("a Gmail form opened for the old draft cannot send after replacement", async () => {
	const f = fixture();
	f.control.asksForm = true;
	const old = await f.draft(mail("15:00"));
	const shown = await f.approval.decide(old, "send", APP_ACTOR);
	if (shown.kind !== "form") throw new Error(shown.kind);
	await f.draft(mail("16:00", old));
	expect((await f.approval.decide(old, { formId: shown.formId, choice: "ALLOW_ONCE" }, APP_ACTOR)).kind).toBe("settled");
	expect(f.sent).toEqual([]);
});

test("two connections replacing one draft leave one replacement", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	const other = openOutbox(f.db);
	cleanups.push(() => other.close());
	const first = f.outbox.replace(old, { ...mail("16:00"), address: CHAT }, () => true, NOW);
	const second = other.replace(old, { ...mail("17:00"), address: CHAT }, () => true, NOW);
	expect(first).toMatchObject({ row: { body: "Dinner at 16:00" }, replaced: { id: old, status: "cancelled" } });
	expect(second).toEqual({ refused: "cancelled" });
	expect(f.outbox.pending()).toHaveLength(1);
});

test("a replacement that cannot be stored leaves the old draft pending", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	expect(() => f.outbox.replace(old, { ...mail("16:00"), address: { target: "nowhere" } }, () => true, NOW))
		.toThrow("invalid outbox destination");
	expect(f.outbox.pending().map((row) => [row.id, row.status])).toEqual([[old, "pending"]]);
});

test("an unknown, cancelled or expired draft is refused and nothing is queued", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	const cancelled = await f.draft(mail("15:30"));
	await f.approval.decide(cancelled, "cancel", APP_ACTOR);
	expect(await f.approval.requestDraft(mail("16:00", 999), CHAT)).toEqual({ error: expect.stringContaining("does not belong to this chat") });
	expect(await f.approval.requestDraft(mail("16:00", cancelled), CHAT)).toEqual({ error: expect.stringContaining("already cancelled") });
	f.control.now = new Date(Date.now() + 2 * OUTBOX_TTL_MS);
	expect(await f.approval.requestDraft(mail("16:00", old), CHAT)).toEqual({ error: expect.stringContaining("already expired") });
	expect(f.outbox.pending().map((row) => row.id)).toEqual([old]);
});

test("a replacement keeps the sending account", async () => {
	const f = fixture();
	f.control.smtp = smtpSender("goblin@example.test");
	const gmail = await f.draft(mail("15:00"));
	const smtp = await f.draft({ ...mail("15:00"), mailbox: true });
	const refused = { error: expect.stringContaining("different sending account") };
	expect(await f.approval.requestDraft({ ...mail("16:00", gmail), mailbox: true }, CHAT)).toEqual(refused);
	expect(await f.approval.requestDraft(mail("16:00", smtp), CHAT)).toEqual(refused);
	f.control.smtp = smtpSender("other@example.test");
	expect(await f.approval.requestDraft({ ...mail("16:00", smtp), mailbox: true }, CHAT)).toEqual(refused);
	expect(f.approval.pending().map((row) => row.id)).toEqual([gmail, smtp]);
	f.control.smtp = smtpSender("goblin@example.test");
	const next = await f.draft({ ...mail("16:00", smtp), mailbox: true });
	expect(f.outbox.get(next)?.sender?.address).toBe("goblin@example.test");
	expect(f.approval.pending().map((row) => row.id)).toEqual([gmail, next]);
});

test("the current main chat can replace an earlier roll's draft; no other chat can", async () => {
	const store = openStore(tmpDb("mail-replace-rolls-"));
	cleanups.push(() => store.close());
	const first = store.rollApp(config).id;
	const newest = store.rollApp(config).id;
	const chat = (name: string) => store.resolve(appAddress(name), paths.workspace(), config).id;
	const [side, botFirst, botSide] = [chat("side"), chat("bot-main"), chat("bot-side")];
	const converted = store.bots.convertSideChat(botFirst, "Dinners", NOW.getTime(), () => false);
	if (converted.kind !== "converted") throw new Error(converted.kind);
	store.bots.patch(converted.bot.id, { folder: tmpDir() });
	const botNewest = store.rollBotMain(converted.bot.id, config).id;
	store.bots.attachSideChat(botSide, converted.bot.id);
	const f = fixture({ appRollDestination: store.appRollDestination, lane: makeAppMailLane(store) });
	const tryReplace = async (from: string, to: string) => {
		const old = await f.draft(mail("15:00"), { target: from });
		const result = await f.approval.requestDraft(mail("16:00", old), { target: to });
		return "queued" in result;
	};
	expect(await tryReplace(first, newest)).toBe(true);
	expect(JSON.stringify(store.history(newest))).toContain("data-approval");
	expect(JSON.stringify(store.history(first))).toContain("was never sent");
	expect(await tryReplace(newest, first)).toBe(false);
	expect(await tryReplace(side, side)).toBe(true);
	expect(await tryReplace(side, newest)).toBe(false);
	expect(await tryReplace(newest, side)).toBe(false);
	expect(await tryReplace(botFirst, botNewest)).toBe(true);
	expect(await tryReplace(botSide, botNewest)).toBe(false);
	expect(await tryReplace(botNewest, botSide)).toBe(false);
	expect(await tryReplace(botNewest, newest)).toBe(false);
});

test.each(["reports", "throws"])("when the new card %s a failure, both drafts are cancelled and the result says so", async (how) => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	f.control.present = async () => {
		if (how === "throws") throw new Error("card write failed");
		return { kind: "failed", detail: "card write failed" };
	};
	const result = await f.approval.requestDraft(mail("16:00", old), CHAT);
	expect(result).toEqual({ error: expect.stringContaining(`Draft #${old} was also cancelled and never sent`) });
	expect(f.approval.pending()).toEqual([]);
	expect(f.settled).toEqual([{ id: old, text: expect.stringContaining("could not be shown and was cancelled too") }]);
	expect(f.sent).toEqual([]);
});

test("an uncertain card keeps the replacement pending and the old draft cancelled", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	f.control.present = async () => ({ kind: "uncertain", detail: "timed out" });
	const result = await f.approval.requestDraft(mail("16:00", old), CHAT);
	if ("error" in result) throw new Error(result.error);
	expect(result.status).toContain("delivery is uncertain");
	expect(result.status).toContain(`draft #${old} was replaced and never sent`);
	expect(f.approval.pending().map((row) => row.id)).toEqual([result.queued]);
});

test("a card failure does not claim to cancel a draft the operator already sent", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	f.control.present = async (id) => {
		await f.approval.decide(id, "send", APP_ACTOR);
		throw new Error("live update failed");
	};
	const result = await f.approval.requestDraft(mail("16:00", old), CHAT);
	expect(result).toEqual({ queued: expect.any(Number), status: expect.stringContaining("already acted on and is sent") });
	expect(f.sent).toEqual(["Dinner at 16:00"]);
});

test("a failed stamp on the old card does not fail the replacement", async () => {
	const f = fixture();
	const old = await f.draft(mail("15:00"));
	f.control.settle = async () => { throw new Error("old chat deleted"); };
	const next = await f.draft(mail("16:00", old));
	expect(f.approval.pending().map((row) => row.id)).toEqual([next]);
});

test("a cancelled draft leaves its card, cannot be sent, and cannot be cancelled twice", async () => {
	const f = fixture();
	const id = await f.draft(mail("15:00"));
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toEqual({
		cancelled: id, status: `draft #${id} is cancelled and was never sent`,
	});
	expect(f.outbox.get(id)?.status).toBe("cancelled");
	expect(f.approval.pending()).toEqual([]);
	expect(f.settled).toEqual([{ id, text: `🚫 Draft #${id} cancelled — never sent.` }]);
	expect((await f.approval.decide(id, "send", APP_ACTOR)).kind).toBe("settled");
	expect(f.sent).toEqual([]);
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toMatchObject({ error: expect.stringContaining("already cancelled") });
	expect(await f.approval.withdrawDraft(9_999, "gmail", CHAT)).toMatchObject({ error: expect.stringContaining("does not belong to this chat") });
});

test("cancelling is refused from another chat, the other mail tool, and once Send claimed the draft", async () => {
	const f = fixture();
	const id = await f.draft(mail("15:00"));
	expect(await f.approval.withdrawDraft(id, "gmail", { target: "app/other" })).toMatchObject({ error: expect.stringContaining("does not belong to this chat") });
	expect(await f.approval.withdrawDraft(id, "mailbox", CHAT)).toMatchObject({ error: expect.stringContaining("other mail tool") });
	expect(f.outbox.get(id)?.status).toBe("pending");
	const held = gate();
	f.control.afterClaim = held.hold;
	const tap = f.approval.decide(id, "send", APP_ACTOR);
	await held.entered;
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toMatchObject({ error: expect.stringContaining("was not cancelled") });
	held.resume();
	expect((await tap).kind).toBe("sent");
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toMatchObject({ error: expect.stringContaining("already sent") });
	expect(f.sent).toEqual(["Dinner at 15:00"]);
});

test("a cancel that lands before Send claims the draft stops that send", async () => {
	const f = fixture();
	const held = gate();
	const id = await f.draft(mail("15:00"));
	f.control.beforeClaim = held.hold;
	const tap = f.approval.decide(id, "send", APP_ACTOR);
	await held.entered;
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toMatchObject({ cancelled: id });
	held.resume();
	expect((await tap).kind).not.toBe("sent");
	expect(f.sent).toEqual([]);
	expect(f.outbox.get(id)?.status).toBe("cancelled");
});

test("the waiting list shows this chat's open drafts, and not decided, expired or other chats' ones", async () => {
	const f = fixture();
	const first = await f.draft(mail("15:00"));
	const second = await f.draft(mail("16:00"));
	expect(f.approval.waitingDrafts("gmail", CHAT).drafts).toEqual([
		expect.objectContaining({ number: first, body: "Dinner at 15:00", state: expect.stringContaining("waiting for the operator") }),
		expect.objectContaining({ number: second, body: "Dinner at 16:00" }),
	]);
	expect(f.approval.waitingDrafts("gmail", { target: "app/other" })).toEqual({ drafts: [] });
	expect(f.approval.waitingDrafts("mailbox", CHAT)).toEqual({ drafts: [] });
	await f.approval.withdrawDraft(first, "gmail", CHAT);
	const held = gate();
	f.control.afterClaim = held.hold;
	const tap = f.approval.decide(second, "send", APP_ACTOR);
	await held.entered;
	expect(f.approval.waitingDrafts("gmail", CHAT).drafts).toEqual([
		expect.objectContaining({ number: second, state: expect.stringContaining("not known yet") }),
	]);
	held.resume();
	await tap;
	expect(f.approval.waitingDrafts("gmail", CHAT)).toEqual({ drafts: [] });
	await f.draft(mail("17:00"));
	expect(f.approval.waitingDrafts("gmail", CHAT).drafts).toHaveLength(1);
	f.control.now = new Date(Date.now() + 2 * OUTBOX_TTL_MS);
	expect(f.approval.pending()).toHaveLength(1);
	expect(f.approval.waitingDrafts("gmail", CHAT)).toEqual({ drafts: [] });
});

test("a waiting reply names the message it answers, so a correction stays in the thread", async () => {
	const f = fixture();
	await f.draft({ ...mail("15:00"), replyToId: "msg-7" });
	await f.draft(mail("16:00"));
	const [reply, plain] = f.approval.waitingDrafts("gmail", CHAT).drafts;
	expect(reply?.replyToId).toBe("msg-7");
	expect(plain !== undefined && "replyToId" in plain).toBe(false);
});

test("a draft that waits on Gmail's own question says so, and not that Send is next", async () => {
	const f = fixture();
	f.control.asksForm = true;
	const id = await f.draft(mail("15:00"));
	expect((await f.approval.decide(id, "send", APP_ACTOR)).kind).toBe("form");
	const listed = f.approval.waitingDrafts("gmail", CHAT).drafts;
	expect(listed).toEqual([expect.objectContaining({ number: id, state: expect.stringContaining("Gmail asks") })]);
	expect(listed[0]?.state).not.toContain("tap Send");
	expect(JSON.stringify(listed)).not.toContain("credential");
});

test("deleting a chat withdraws its waiting drafts and leaves other chats' drafts", async () => {
	const db = tmpDb("mail-chat-delete-");
	const store = openStore(db);
	const outbox = openOutbox(db);
	cleanups.push(() => {
		outbox.close();
		store.close();
	});
	const gone = store.resolve(appAddress("gone"), "/w");
	const kept = store.resolve(appAddress("kept"), "/w");
	const queue = (target: string, sender?: MailboxSender) => outbox.queue({
		to: ["ana@example.test"],
		subject: "Dinner",
		body: "Dinner at 8",
		address: { target },
		...(sender === undefined ? {} : { sender: { address: sender.address, id: sender.id } }),
	}, NOW).id;
	const waiting = queue(gone.id);
	const own = queue(gone.id, { address: "goblin@example.test", id: mailboxHash("smtp"), send: async () => ({ kind: "sent", id: "x" }) });
	const inFlight = queue(gone.id);
	outbox.claimSend(inFlight);
	const other = queue(kept.id);

	store.deleteConversationTree(gone.id);

	expect([waiting, own, inFlight, other].map((id) => outbox.get(id)?.status)).toEqual(["cancelled", "cancelled", "sending", "pending"]);
	expect(outbox.releaseSend(inFlight, NOW)).toBe(false);
	expect(outbox.get(inFlight)?.status).toBe("cancelled");
});

test("a mailbox draft that cannot go out as asked is refused and never becomes a Gmail draft", async () => {
	const f = fixture();
	const ask = (input: Partial<MailDraftInput>, target = CHAT.target) =>
		f.approval.requestDraft({ ...mail("15:00"), mailbox: true, ...input }, { target });
	expect(await ask({})).toEqual({ error: "the dedicated mailbox is not configured" });
	f.control.smtp = smtpSender("goblin@example.test");
	expect(await ask({}, "dm:5")).toEqual({ error: "the dedicated mailbox requires app approval" });
	expect(await ask({ replyToId: "msg-7" })).toEqual({ error: "the dedicated mailbox does not support reply threading" });
	const unseen = String.fromCodePoint(0xe0041);
	expect(await ask({ cc: [`ben${unseen}@example.test`] })).toEqual({ error: expect.stringContaining("cannot show") });
	expect(f.outbox.pending()).toEqual([]);
});

test("a draft made for one mailbox account is not sent by another", async () => {
	const f = fixture();
	f.control.smtp = smtpSender("goblin@example.test");
	const id = await f.draft({ ...mail("15:00"), mailbox: true });
	const row = f.outbox.get(id)!;
	f.control.smtp = {
		...smtpSender("other@example.test"),
		async send(_draft, authorize) {
			authorize();
			return { kind: "sent", id: "wrong account" };
		},
	};
	expect((await f.approval.decide(id, "send", APP_ACTOR, { draftVersion: mailDraftVersion(row) })).kind).toBe("retry");
	expect(f.notices).toEqual([expect.stringContaining("no longer configured")]);
	expect(f.outbox.get(id)?.status).toBe("pending");
});

test("an answer to Gmail's question counts once, and not after a newer tap or a changed credential", async () => {
	const f = fixture();
	f.control.asksForm = true;
	const id = await f.draft(mail("15:00"));
	const ask = async () => {
		const shown = await f.approval.decide(id, "send", APP_ACTOR);
		if (shown.kind !== "form") throw new Error(shown.kind);
		return { formId: shown.formId, choice: "ALLOW_ONCE" as const };
	};
	const fail = async () => { throw new Error("network down"); };

	const used = await ask();
	f.control.afterClaim = fail;
	expect((await f.approval.decide(id, used, APP_ACTOR)).kind).toBe("retry");
	f.control.afterClaim = async () => {};
	expect((await f.approval.decide(id, used, APP_ACTOR)).kind).toBe("stale-form");

	const older = await ask();
	f.control.beforeClaim = fail;
	expect((await f.approval.decide(id, "send", APP_ACTOR)).kind).toBe("retry");
	f.control.beforeClaim = async () => {};
	expect((await f.approval.decide(id, older, APP_ACTOR)).kind).toBe("stale-form");

	const before = await ask();
	f.control.mcp = { sendWithApproval: async () => ({ kind: "sent", id: "wrong", threadId: "t" }) };
	expect((await f.approval.decide(id, before, APP_ACTOR)).kind).toBe("stale-form");
	expect(f.outbox.get(id)?.status).toBe("pending");
	expect(f.sent).toEqual([]);
});

test("a draft lasts 24 hours, and at that instant it can be neither withdrawn nor swept as waiting", async () => {
	const f = fixture();
	const id = await f.draft(mail("15:00"));
	const { createdAt, expiresAt } = f.outbox.get(id)!;
	expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(24 * 60 * 60 * 1000);
	f.control.now = new Date(expiresAt);
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toEqual({ error: expect.stringContaining("already expired") });
	await f.approval.sweep();
	expect(f.outbox.get(id)?.status).toBe("expired");
	expect(f.settled).toEqual([{ id, text: `⌛ Draft #${id} expired — never sent.` }]);
});

test("while a tap is still going out, other taps wait and the expiry sweep leaves the draft to it", async () => {
	const f = fixture();
	const held = gate();
	const id = await f.draft(mail("15:00"));
	f.control.beforeClaim = held.hold;
	const tap = f.approval.decide(id, "send", APP_ACTOR);
	await held.entered;
	expect((await f.approval.decide(id, "send", APP_ACTOR)).kind).toBe("busy");
	expect((await f.approval.decide(id, "cancel", APP_ACTOR)).kind).toBe("busy");
	f.control.now = new Date(f.outbox.get(id)!.expiresAt);
	await f.approval.sweep();
	expect(f.outbox.get(id)?.status).toBe("pending");
	held.resume();
	expect((await tap).kind).toBe("expired");
	expect(f.sent).toEqual([]);
	expect(f.settled).toEqual([{ id, text: `⌛ Draft #${id} expired — never sent.` }]);
});

test("the waiting list keeps a draft that is going out past its expiry, and cuts a long body cleanly", async () => {
	const f = fixture();
	const held = gate();
	const id = await f.draft({ ...mail("15:00"), body: `${"a".repeat(1999)}😀 and the rest` });
	expect(f.approval.waitingDrafts("gmail", CHAT).drafts[0]?.body).toBe(`${"a".repeat(1999)}… [cut]`);
	f.control.afterClaim = held.hold;
	const tap = f.approval.decide(id, "send", APP_ACTOR);
	await held.entered;
	f.control.now = new Date(Date.now() + 2 * OUTBOX_TTL_MS);
	expect(f.approval.waitingDrafts("gmail", CHAT).drafts.map((draft) => draft.number)).toEqual([id]);
	held.resume();
	await tap;
});

test("a failed stamp on a withdrawn card does not undo the withdrawal", async () => {
	const f = fixture();
	const id = await f.draft(mail("15:00"));
	f.control.settle = async () => { throw new Error("chat deleted"); };
	expect(await f.approval.withdrawDraft(id, "gmail", CHAT)).toMatchObject({ cancelled: id });
	expect(f.outbox.get(id)?.status).toBe("cancelled");
});
