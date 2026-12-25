import { expect, test } from "bun:test";
import { join } from "node:path";
import { mailTool } from "../agent/tools/mail.ts";
import { makeAppMailLane } from "../app-approvals.ts";
import { appAddress } from "../conversation-address.ts";
import { startMailApproval, type MailDraftInput } from "../mail-approval.ts";
import type { GmailMcpSender } from "../mail-mcp.ts";
import { openOutbox } from "../mail-outbox.ts";
import type { Message } from "../message.ts";
import { APP_ACTOR } from "../targets.ts";
import { deferred, waitUntil } from "../testkit.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { APP_TOKEN_NAME, createAndChat, setup } from "./app-testing.ts";
import type { AppApprovalsResponse, AppAttentionResponse } from "./app-wire.ts";

const CHAT = "app/chat-01";
const user = (id: string, text = id): Message => ({ id, role: "user", parts: [{ type: "text", text }] });
const mail = (subject: string): MailDraftInput => ({ to: ["ana@example.test"], subject, body: subject });
const callsMail = (subject: string) => ({
	kind: "reply" as const,
	parts: [{ type: "tool-call" as const, toolName: "mail", input: { action: "send", ...mail(subject) } }],
});
const says = (text: string) => ({ kind: "reply" as const, parts: [{ type: "text" as const, text }] });

function harness() {
	const model = sdkScript();
	const app = setup({
		token: APP_TOKEN_NAME,
		scriptedModel: model,
		liveSweepMs: 60_000,
		makeTools: (conv) => ({
			mail: mailTool({
				requestDraft: (input) => approval.requestDraft(input, { target: conv.id }),
				withdrawDraft: (id) => approval.withdrawDraft(id, "gmail", { target: conv.id }),
				waitingDrafts: () => approval.waitingDrafts("gmail", { target: conv.id }),
			}),
		}),
	});
	const outbox = openOutbox(join(app.home, "goblin.sqlite"));
	const sent: string[] = [];
	const gate = { beforeClaim: async () => {}, afterClaim: async () => {}, form: false };
	const sender: GmailMcpSender = {
		async sendWithApproval(draft, authorize, answer) {
			await gate.beforeClaim();
			authorize();
			await gate.afterClaim();
			if (gate.form && answer === undefined) {
				return {
					kind: "form",
					challenge: { form: { title: "t", message: "m", choices: [] }, requestState: "s", argumentsJson: "{}", credential: "c" },
				};
			}
			sent.push(draft.subject);
			return { kind: "sent", id: "sent-id", threadId: "thread" };
		},
	};
	const approval = startMailApproval({
		outbox,
		mcpSender: () => sender,
		smtpSender: () => ({ id: "a".repeat(64), address: "goblin@example.test", send: sender.sendWithApproval }) as never,
		reader: () => null,
		lanes: { app: makeAppMailLane(app.store), telegram: makeAppMailLane(app.store) },
	}, 60_000);
	app.appDeps.approvals = {
		program: { pending: () => [], get: () => null, base: () => null, candidate: () => null, decide: async () => ({ kind: "refused", proposal: null, refusal: "gone" }) },
		mail: approval,
	};
	const post = (path: string, body: unknown) => app.call(path, {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	});
	return {
		...app, model, outbox, sent, gate, approval, post,
		seed(id = "chat-01") {
			const conv = app.store.resolve(appAddress(id), "/w");
			app.store.append(conv.id, [user("u1")]);
			return conv.id;
		},
		async draft(subject: string, target = CHAT, mailbox = false) {
			const result = await approval.requestDraft({ ...mail(subject), ...(mailbox ? { mailbox: true as const } : {}) }, { target });
			if ("error" in result) throw new Error(result.error);
			return result.queued;
		},
		pending: () => outbox.pending().map((row) => row.subject),
		async close() {
			app.http.stop();
			await approval.stop();
			await app.runtime.shutdown();
			outbox.close();
			app.store.close();
		},
	};
}

test.each(["edit", "retry"] as const)("%s cancels only the removed turn's draft and Needs you follows", async (action) => {
	const h = harness();
	h.model.script(
		callsMail("first"), says("one"), callsMail("second"), says("two"), callsMail("replacement"), says("three"),
	);
	try {
		await createAndChat(h.call);
		await waitUntil(() => h.model.calls() === 2 && !h.runtime.busy(CHAT), "first turn");
		await h.post("/api/app/chat", { conversationId: CHAT, message: user("m2") });
		await waitUntil(() => h.model.calls() === 4 && !h.runtime.busy(CHAT), "second turn");
		const second = h.outbox.pending().find((row) => row.subject === "second")!;
		expect(h.pending()).toEqual(["first", "second"]);
		const res = await h.post("/api/app/chat", action === "retry"
			? { conversationId: CHAT, retry: true }
			: { conversationId: CHAT, message: user("m2b"), editMessageId: "m2" });
		expect(res.status).toBe(202);
		await waitUntil(() => h.model.calls() === 6 && !h.runtime.busy(CHAT), "rerun turn");
		expect(h.pending()).toEqual(["first", "replacement"]);
		expect(h.outbox.get(second.id)).toMatchObject({ status: "cancelled", decidedBy: null, sentId: null });
		const attention = await (await h.call("/api/app/attention")).json() as AppAttentionResponse;
		expect(attention.items.filter((item) => item.kind === "mail-approval").map((item) => item.title)).toEqual(["first", "replacement"]);
		const approvals = await (await h.call("/api/app/approvals")).json() as AppApprovalsResponse;
		expect(approvals.mail.map((row) => row.subject)).toEqual(["first", "replacement"]);
		const stale = await h.post(`/api/app/approvals/mail/${second.id}`, { action: "send" });
		expect(await stale.json()).toEqual({ status: "settled", message: "already cancelled" });
		expect(h.sent).toEqual([]);
	} finally {
		await h.close();
	}
});

test("the rewind alone moves the live Needs you and approvals versions", async () => {
	const h = harness();
	h.seed();
	await h.draft("removed");
	const seen: { attention: string; approvals: string }[] = [];
	const live = h.appDeps.live.subscribe((versions) => seen.push(versions));
	try {
		h.store.editUserMessage(CHAT, "u1", user("u1b"));
		await waitUntil(() => {
			const last = seen.at(-1);
			return last !== undefined && last.attention !== live.versions.attention && last.approvals !== live.versions.approvals;
		}, "live versions move");
	} finally {
		live.unsubscribe();
		await h.close();
	}
});

test("drafts sharing one timestamp are cut by transcript position, for both senders", async () => {
	const h = harness();
	try {
		h.seed();
		const kept = [await h.draft("kept"), await h.draft("kept smtp", CHAT, true)];
		h.store.append(CHAT, [user("u2")]);
		const removed = [await h.draft("removed"), await h.draft("removed smtp", CHAT, true)];
		const at = "2026-12-20T12:00:00.000Z";
		h.store.db.run("UPDATE events SET created_at = ?", [at]);
		h.store.db.run("UPDATE mail_outbox SET created_at = ?", [at]);
		h.store.db.run("UPDATE smtp_outbox SET created_at = ?", [at]);
		expect(h.store.editUserMessage(CHAT, "u2", user("u2b"))?.mailDrafts).toBe(2);
		expect(kept.map((id) => h.outbox.get(id)?.status)).toEqual(["pending", "pending"]);
		expect(removed.map((id) => h.outbox.get(id)?.status)).toEqual(["cancelled", "cancelled"]);
	} finally {
		await h.close();
	}
});

test("other chats, foreign markers and decided drafts keep their state", async () => {
	const h = harness();
	try {
		h.seed();
		h.seed("chat-02");
		const other = await h.draft("other chat", "app/chat-02");
		const marker = (id: number, role: "system" | "user" = "system"): Message => ({
			id: crypto.randomUUID(), role, parts: [{ type: "data-approval", data: { kind: "mail", id } }],
		});
		h.store.append(CHAT, [marker(other)]);
		const sending = await h.draft("sending");
		const sent = await h.draft("sent");
		const expired = await h.draft("expired");
		h.outbox.claimSend(sending);
		h.outbox.claimSend(sent);
		h.outbox.completeSend(sent, "gmail-id");
		h.outbox.decide(expired, "expired");
		const unmarked = h.outbox.queue({ ...mail("unmarked"), address: { target: CHAT } }).id;
		h.store.append(CHAT, [marker(unmarked, "user")]);
		const before = [other, sending, sent, expired, unmarked].map((id) => h.outbox.get(id));
		expect(h.store.editUserMessage(CHAT, "u1", user("u1b"))?.mailDrafts).toBe(0);
		expect([other, sending, sent, expired, unmarked].map((id) => h.outbox.get(id))).toEqual(before);
	} finally {
		await h.close();
	}
});

test("an edit that rolls back leaves the draft pending", async () => {
	const h = harness();
	try {
		h.seed();
		const id = await h.draft("still here");
		h.store.db.run("CREATE TRIGGER reject_edit BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'edit rejected'); END");
		expect(() => h.store.editUserMessage(CHAT, "u1", user("u1b"))).toThrow("edit rejected");
		h.store.db.run("DROP TRIGGER reject_edit");
		expect(h.outbox.get(id)?.status).toBe("pending");
		expect(JSON.stringify(h.store.history(CHAT))).toContain("data-approval");
	} finally {
		await h.close();
	}
});

test("an edit that lands while Send is held before its claim prevents the send", async () => {
	const h = harness();
	const entered = deferred<void>();
	const release = deferred<void>();
	h.gate.beforeClaim = async () => { entered.resolve(); await release.promise; };
	try {
		h.seed();
		const id = await h.draft("removed");
		const tap = h.approval.decide(id, "send", APP_ACTOR);
		await entered.promise;
		h.store.editUserMessage(CHAT, "u1", user("u1b"));
		release.resolve();
		expect((await tap).kind).toBe("conflict");
		expect(h.sent).toEqual([]);
		expect(h.outbox.get(id)?.status).toBe("cancelled");
	} finally {
		await h.close();
	}
});

test("an edit that lands after the send claim leaves that send alone", async () => {
	const h = harness();
	const entered = deferred<void>();
	const release = deferred<void>();
	h.gate.afterClaim = async () => { entered.resolve(); await release.promise; };
	try {
		h.seed();
		const id = await h.draft("claimed");
		const tap = h.approval.decide(id, "send", APP_ACTOR);
		await entered.promise;
		expect(h.store.editUserMessage(CHAT, "u1", user("u1b"))?.mailDrafts).toBe(0);
		expect(h.outbox.get(id)?.status).toBe("sending");
		release.resolve();
		expect((await tap).kind).toBe("sent");
		expect(h.outbox.get(id)?.status).toBe("sent");
	} finally {
		await h.close();
	}
});

test("an open Gmail approval form cannot send after the edit", async () => {
	const h = harness();
	h.gate.form = true;
	try {
		h.seed();
		const id = await h.draft("removed");
		const shown = await h.approval.decide(id, "send", APP_ACTOR);
		if (shown.kind !== "form") throw new Error(shown.kind);
		h.store.editUserMessage(CHAT, "u1", user("u1b"));
		expect((await h.approval.decide(id, { formId: shown.formId, choice: "ALLOW_ONCE" }, APP_ACTOR)).kind).toBe("settled");
		expect(h.sent).toEqual([]);
	} finally {
		await h.close();
	}
});

for (const outcome of ["form", "failure"]) {
	test(`a removed mail card stays withdrawn when a send returns a ${outcome}`, async () => {
		const h = harness();
		const entered = deferred<void>();
		const release = deferred<void>();
		h.gate.form = outcome === "form";
		h.gate.afterClaim = async () => {
			entered.resolve();
			await release.promise;
			if (outcome === "failure") throw new Error("rejected by fixture");
		};
		try {
			h.seed();
			const id = await h.draft("obsolete");
			const tap = h.approval.decide(id, "send", APP_ACTOR);
			await entered.promise;
			h.store.editUserMessage(CHAT, "u1", user("changed"));
			expect(h.outbox.get(id)?.status).toBe("sending");
			release.resolve();
			await tap;
			expect(h.outbox.get(id)?.status).toBe("cancelled");
			expect((await h.approval.decide(id, "send", APP_ACTOR)).kind).toBe("settled");
			expect(h.sent).toEqual([]);
		} finally {
			release.resolve();
			await h.close();
		}
	});
}
