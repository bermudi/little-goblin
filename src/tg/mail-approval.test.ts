import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Api } from "grammy";
import { fakeApi as fakeTelegramApi } from "../testkit/fake-api.ts";
import { TelegramTimeoutError } from "./deadline.ts";
import type { MailDraft, MailPoller } from "../mail.ts";
import { AmbiguousSendError } from "../mail.ts";
import { makeGmailMcpSender, type GmailMcpSender } from "../mail-mcp.ts";
import { FAKE_FORM_TITLE, fakeGmailMcp } from "../testkit/fake-gmail-mcp.ts";
import { openOutbox, OUTBOX_TTL_MS, type OutboxStore } from "../mail-outbox.ts";
import {
	startMailApproval,
	unavailableMailLane,
	type MailApproval,
	type MailApprovalDeps,
	type MailApprovalLane,
} from "../mail-approval.ts";
import {
	MAIL_CANCEL_PREFIX,
	MAIL_SEND_PREFIX,
	chunkDraft,
	makeTelegramMailLane,
	startTelegramMailApproval,
	type TelegramMailApproval,
} from "./mail-approval.ts";
import { tmpDb } from "../testkit.ts";
import { localTime } from "../local-time.ts";
import { setLogFile, setLogWriter } from "../log.ts";

test("draft chunk boundaries never split an emoji", () => {
	const chunks = chunkDraft(`${"x".repeat(3799)}🙂tail`);
	expect(chunks).toHaveLength(2);
	expect(chunks.join("")).toBe(`${"x".repeat(3799)}🙂tail`);
	expect(chunks[0]?.endsWith("🙂")).toBe(false);
	expect(chunks[1]?.startsWith("🙂")).toBe(true);
});

let gates: Array<Pick<MailApproval, "stop">> = [];
afterEach(async () => {
	for (const g of gates) await g.stop();
	gates = [];
});

const NOW = new Date("2026-09-26T10:00:00.000Z");
const ADDRESS = { chatId: -100, threadId: 7 };

interface ApiCalls {
	answers: Array<{ id: string; text?: string }>;
	edits: Array<{ chat: number; message: number; text: string }>;
	markups: Array<{ chat: number; message: number }>;
	sends: Array<{ chat: number; text: string; keyboard: boolean; buttons?: Array<{ text: string; data: string }> }>;
}

function fakeApi(calls: ApiCalls, messageId = 500): Api {
	return fakeTelegramApi({
		handlers: {
			answerCallbackQuery: async (id: string, opts?: { text?: string }) => {
				calls.answers.push({ id, ...(opts?.text !== undefined ? { text: opts.text } : {}) });
				return true;
			},
			editMessageText: async (chat: number, message: number, text: string) => {
				calls.edits.push({ chat, message, text });
				return { message_id: message };
			},
			editMessageReplyMarkup: async (chat: number, message: number) => {
				calls.markups.push({ chat, message });
				return { message_id: message };
			},
			sendMessage: async (
				chat: number,
				text: string,
				extra?: { reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } },
			) => {
				const buttons = extra?.reply_markup?.inline_keyboard.flat().map((b) => ({ text: b.text, data: b.callback_data }));
				calls.sends.push({ chat, text, keyboard: extra?.reply_markup !== undefined, ...(buttons ? { buttons } : {}) });
				return { message_id: messageId + calls.sends.length };
			},
		},
	}).api;
}

type FakeSend = (draft: MailDraft) => Promise<{ id: string; threadId: string }>;

function fakeSender(over: { send?: FakeSend } = {}): GmailMcpSender & { sent: unknown[] } {
	const sent: unknown[] = [];
	const send: FakeSend = over.send ?? (async (draft) => {
		sent.push(draft);
		return { id: "gmail-1", threadId: "thread-1" };
	});
	return {
		sent,
		async sendWithApproval(draft, authorize) {
			authorize();
			return { kind: "sent", ...await send(draft) };
		},
	};
}

// The threading lookup rides the gws reader — never the send token.
function fakeReader(
	over: Partial<Pick<MailPoller, "threadFor">> = {},
): MailPoller & { threaded: string[] } {
	const threaded: string[] = [];
	return {
		history: async () => ({ records: [], historyId: "1" }),
		matches: async () => ({ hits: [], historyId: "1" }),
		profileHistoryId: async () => "1",
		threaded,
		threadFor: async (id: string) => {
			threaded.push(id);
			return { threadId: "thread-1", messageId: "<orig@mail>" };
		},
		...over,
	};
}

interface HarnessDeps extends Omit<MailApprovalDeps, "lanes" | "mcpSender"> {
	api: Api;
	sender(): GmailMcpSender | null;
}

const appLane: MailApprovalLane = {
	present: async () => ({ kind: "posted", messageId: null, surface: "the app" }),
	notice: async () => {},
	settle: async () => {},
	strip: async () => {},
};

function setup(
	sender: GmailMcpSender | null = fakeSender(),
	reader: MailPoller | null = fakeReader(),
	outbox: OutboxStore = openOutbox(tmpDb("goblin-mailtap-")),
): {
	outbox: OutboxStore;
	calls: ApiCalls;
	deps: HarnessDeps;
	gate: TelegramMailApproval;
} {
	const calls: ApiCalls = { answers: [], edits: [], markups: [], sends: [] };
	const api = fakeApi(calls);
	const deps: HarnessDeps = {
		api,
		outbox,
		sender: () => sender,
		reader: () => reader,
		now: () => NOW,
	};
	// A long tick keeps the timer out of the test — the sweep is driven
	// through gate.sweep(). An empty outbox makes the boot catch-up a
	// no-op.
	const owner = startMailApproval(
		{
			outbox,
			mcpSender: () => deps.sender(),
			reader: () => deps.reader(),
			lanes: { app: appLane, telegram: makeTelegramMailLane(api) },
			now: () => deps.now?.() ?? new Date(),
		},
		60_000,
	);
	const gate = startTelegramMailApproval({ api, approval: owner });
	gates.push(owner);
	return { outbox, calls, deps, gate };
}

function queue(s: OutboxStore, at: Date = NOW) {
	return s.queue({ to: ["a@x.com"], subject: "hi", body: "hello", address: ADDRESS }, at);
}

const tap = (id: number, op: "send" | "cancel") => ({
	id: `q-${op}-${id}`,
	data: `${op === "send" ? MAIL_SEND_PREFIX : MAIL_CANCEL_PREFIX}${id}`,
	from: { id: 1 },
	message: { message_id: 500, chat: { id: -100 } },
});

describe("draft requests", () => {
	test("a request queues, posts, and binds as one unit", async () => {
		const { outbox, calls, gate } = setup();
		const out = await gate.requestDraft(
			{ to: ["a@x.com"], cc: ["b@y.com"], subject: "hi", body: "hello", replyToId: "m9" },
			ADDRESS,
		);
		if (!("queued" in out)) throw new Error("expected a queued verdict");
		expect(out.status).toContain("awaiting operator approval");
		const row = outbox.get(out.queued)!;
		expect(row.status).toBe("pending");
		expect(row.to).toEqual(["a@x.com"]);
		expect(row.cc).toEqual(["b@y.com"]);
		expect(row.subject).toBe("hi");
		expect(row.body).toBe("hello");
		expect(row.replyToId).toBe("m9");
		expect(row.chatId).toBe(-100);
		expect(row.threadId).toBe(7);
		expect(row.draftMessageId).toBe(501);
		expect(calls.sends).toHaveLength(1);
		expect(calls.sends[0]).toMatchObject({ chat: -100, keyboard: true });
		expect(calls.sends[0]!.text).toContain(`Draft #${row.id}`);
		expect(calls.sends[0]!.text).toContain("To: a@x.com");
		expect(calls.sends[0]!.text).toContain("Cc: b@y.com");
		expect(calls.sends[0]!.text).toContain("Subject: hi");
		expect(calls.sends[0]!.text).toContain("Reply to: m9");
		expect(calls.sends[0]!.text).toContain(`(expires ${localTime(row.expiresAt)})`);
		expect(calls.sends[0]!.text).toContain("hello");
		outbox.close();
	});

	test("the queued row's id is the buttons' id — request then tap sends", async () => {
		const { outbox, calls, gate } = setup();
		const out = await gate.requestDraft({ to: ["a@x.com"], subject: "hi", body: "hello" }, ADDRESS);
		if (!("queued" in out)) throw new Error("expected a queued verdict");
		await gate.handleTap(tap(out.queued, "send"));
		expect(outbox.get(out.queued)!.status).toBe("sent");
		expect(calls.edits[0]!.text).toContain("sent to a@x.com");
		outbox.close();
	});

	test("long drafts chunk, buttons on the last, truncation marked", async () => {
		const { outbox, calls, gate } = setup();
		const text = `${"para\n".repeat(5000)}tail`;
		const out = await gate.requestDraft({ to: ["a@x.com"], subject: "hi", body: text }, ADDRESS);
		const row = outbox.get((out as { queued: number }).queued)!;
		expect(calls.sends.length).toBeGreaterThan(1);
		expect(calls.sends.length).toBeLessThanOrEqual(4);
		expect(calls.sends.slice(0, -1).every((s) => !s.keyboard)).toBe(true);
		expect(calls.sends.at(-1)!.keyboard).toBe(true);
		expect(calls.sends.at(-1)!.text).toContain("truncated for Telegram");
		expect(row.draftMessageId).toBe(500 + calls.sends.length);
		outbox.close();
	});

	test("an accepted draft whose button post times out stays pending and its unbound button still sends", async () => {
		const sender = fakeSender();
		const { outbox, calls, deps, gate } = setup(sender);
		// Telegram accepted the message but the response was lost — a
		// callback can arrive with no message id bound.
		(deps.api as unknown as Record<string, unknown>).sendMessage = async (
			chat: number,
			text: string,
			extra?: { reply_markup?: unknown },
		) => {
			calls.sends.push({ chat, text, keyboard: extra?.reply_markup !== undefined });
			throw new TelegramTimeoutError("sendMessage", 30_000);
		};
		const out = await gate.requestDraft({ to: ["a@x.com"], subject: "hi", body: "hello" }, ADDRESS);
		if (!("queued" in out)) throw new Error("expected uncertain queued verdict");
		expect(out.status).toContain(`draft #${out.queued}`);
		expect(out.status).toContain("uncertain");
		expect(out.status).toContain("check the draft's card before retrying");
		expect(out.status).not.toContain("cancelled");
		expect(calls.sends).toHaveLength(1);
		expect(calls.sends[0]!.keyboard).toBe(true);
		expect(calls.sends[0]!.text).toContain(`Draft #${out.queued}`);
		expect(outbox.get(out.queued)).toMatchObject({
			status: "pending",
			draftMessageId: null,
			decidedAt: null,
		});
		await gate.handleTap(tap(out.queued, "send"));
		expect(sender.sent).toHaveLength(1);
		expect(outbox.get(out.queued)!.status).toBe("sent");
		expect(calls.edits).toContainEqual({
			chat: -100,
			message: 500,
			text: expect.stringContaining("sent to a@x.com"),
		});
		outbox.close();
	});

	test("a timeout on a later draft chunk does not cancel or post more chunks", async () => {
		const { outbox, calls, deps, gate } = setup();
		(deps.api as unknown as Record<string, unknown>).sendMessage = async (
			chat: number,
			text: string,
			extra?: { reply_markup?: unknown },
		) => {
			calls.sends.push({ chat, text, keyboard: extra?.reply_markup !== undefined });
			if (calls.sends.length === 2) throw new TelegramTimeoutError("sendMessage", 30_000);
			return { message_id: 500 + calls.sends.length };
		};
		const out = await gate.requestDraft(
			{ to: ["a@x.com"], subject: "hi", body: "x".repeat(4000) },
			ADDRESS,
		);
		if (!("queued" in out)) throw new Error("expected uncertain queued verdict");
		expect(out.status).toContain("check the draft's card before retrying");
		expect(calls.sends.map((s) => s.keyboard)).toEqual([false, true]);
		expect(outbox.get(out.queued)).toMatchObject({
			status: "pending",
			draftMessageId: null,
			decidedAt: null,
		});
		outbox.close();
	});

	test("a timeout before the buttons chunk cancels — no tap can ever decide the row", async () => {
		const store = openOutbox(tmpDb("goblin-mailtap-"));
		let seenId = 0;
		const outbox: OutboxStore = {
			...store,
			queue: (input, now) => {
				const row = store.queue(input, now);
				seenId = row.id;
				return row;
			},
		};
		const { calls, deps, gate } = setup(fakeSender(), fakeReader(), outbox);
		(deps.api as unknown as Record<string, unknown>).sendMessage = async (
			chat: number,
			text: string,
			extra?: { reply_markup?: unknown },
		) => {
			calls.sends.push({ chat, text, keyboard: extra?.reply_markup !== undefined });
			// The second (non-buttons) chunk's response is lost — posting
			// stops before the buttons ever run.
			if (calls.sends.length === 2) throw new TelegramTimeoutError("sendMessage", 30_000);
			return { message_id: 500 + calls.sends.length };
		};
		const out = await gate.requestDraft(
			{ to: ["a@x.com"], subject: "hi", body: "x".repeat(8000) },
			ADDRESS,
		);
		if (!("error" in out)) throw new Error("expected a cancelled error verdict");
		expect(out.error).toContain(`draft #${seenId}`);
		expect(out.error).toContain("cancelled");
		// The buttons chunk never ran — posting stopped at the timeout.
		expect(calls.sends.map((s) => s.keyboard)).toEqual([false, false]);
		expect(outbox.get(seenId)).toMatchObject({ status: "cancelled", draftMessageId: null });
		outbox.close();
	});

	test("a disabled Telegram lane fails presentation and cancels the draft, not a silent queue", async () => {
		const store = openOutbox(tmpDb("goblin-mailtap-"));
		let seenId = 0;
		const outbox: OutboxStore = {
			...store,
			queue: (input, now) => {
				const row = store.queue(input, now);
				seenId = row.id;
				return row;
			},
		};
		const owner = startMailApproval(
			{
				outbox,
				mcpSender: () => null,
				reader: () => fakeReader(),
				lanes: {
					app: appLane,
					telegram: unavailableMailLane("telegram channel is disabled"),
				},
				now: () => NOW,
			},
			60_000,
		);
		gates.push(owner);
		const out = await owner.requestDraft(
			{ to: ["a@x.com"], subject: "hi", body: "hello" },
			ADDRESS,
		);
		if (!("error" in out)) throw new Error("expected an unavailable-lane error verdict");
		expect(out.error).toBe(
			`posting draft #${seenId} failed — the draft was cancelled; retry when delivery recovers (telegram channel is disabled)`,
		);
		expect(outbox.get(seenId)!.status).toBe("cancelled");
		expect(outbox.get(seenId)!.decidedAt).toBe(NOW.toISOString());
		outbox.close();
	});

	test("a failed draft post cancels the row and returns a retryable error", async () => {
		const store = openOutbox(tmpDb("goblin-mailtap-"));
		let seenId = 0;
		const outbox: OutboxStore = {
			...store,
			queue: (input, now) => {
				const row = store.queue(input, now);
				seenId = row.id;
				return row;
			},
		};
		const calls: ApiCalls = { answers: [], edits: [], markups: [], sends: [] };
		const api = fakeApi(calls);
		(api as unknown as Record<string, unknown>).sendMessage = async () => {
			throw new Error("telegram: HTTP 502");
		};
		const owner = startMailApproval(
			{
				outbox,
				mcpSender: () => null,
				reader: () => fakeReader(),
				lanes: { app: appLane, telegram: makeTelegramMailLane(api) },
				now: () => NOW,
			},
			60_000,
		);
		const gate = startTelegramMailApproval({ api, approval: owner });
		gates.push(owner);
		const out = await gate.requestDraft({ to: ["a@x.com"], subject: "hi", body: "hello" }, ADDRESS);
		if (!("error" in out)) throw new Error("expected an error verdict");
		expect(out.error).toBe(
			`posting draft #${seenId} failed — the draft was cancelled; retry when delivery recovers (telegram: HTTP 502)`,
		);
		// No orphan — the row settles cancelled, not pending for 24h
		// with no buttons anywhere.
		const row = outbox.get(seenId)!;
		expect(row.status).toBe("cancelled");
		expect(row.decidedAt).not.toBeNull();
		expect(row.draftMessageId).toBeNull();
		outbox.close();
	});
});

describe("mail approval taps", () => {
	test("cancel settles the row and stamps the draft", async () => {
		const { outbox, calls, gate } = setup();
		const row = queue(outbox);
		await gate.handleTap(tap(row.id, "cancel"));
		expect(outbox.get(row.id)!.status).toBe("cancelled");
		expect(calls.answers).toEqual([{ id: `q-cancel-${row.id}`, text: "cancelled" }]);
		expect(calls.edits).toHaveLength(1);
		expect(calls.edits[0]!.text).toContain("cancelled — never sent");
		outbox.close();
	});

	test("send threads nothing without a reply target, then stamps sent", async () => {
		const { outbox, calls, deps, gate } = setup();
		const sender = fakeSender();
		deps.sender = () => sender;
		const row = queue(outbox);
		await gate.handleTap(tap(row.id, "send"));
		expect(sender.sent).toHaveLength(1);
		expect(sender.sent[0]).toMatchObject({ to: ["a@x.com"], subject: "hi", body: "hello" });
		expect(sender.sent[0]).not.toHaveProperty("threadId");
		const back = outbox.get(row.id)!;
		expect(back.status).toBe("sent");
		expect(back.sentId).toBe("gmail-1");
		expect(calls.answers).toEqual([{ id: `q-send-${row.id}` }]);
		expect(calls.edits[0]!.text).toContain("sent to a@x.com");
		outbox.close();
	});

	test("a reply resolves threading at send time through the reader", async () => {
		const sender = fakeSender();
		const reader = fakeReader();
		const { outbox, gate } = setup(sender, reader);
		const row = outbox.queue(
			{ to: ["a@x.com"], subject: "re", body: "b", replyToId: "m9", address: ADDRESS },
			NOW,
		);
		await gate.handleTap(tap(row.id, "send"));
		expect(reader.threaded).toEqual(["m9"]);
		expect(sender.sent[0]).toMatchObject({ threadId: "thread-1" });
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("a vanished reply target keeps the row pending with a notice", async () => {
		const reader = fakeReader({ threadFor: async () => null });
		const { outbox, calls, gate } = setup(fakeSender(), reader);
		const row = outbox.queue(
			{ to: ["a@x.com"], subject: "re", body: "b", replyToId: "ghost", address: ADDRESS },
			NOW,
		);
		await gate.handleTap(tap(row.id, "send"));
		expect(outbox.get(row.id)!.status).toBe("pending");
		expect(calls.sends).toHaveLength(1);
		expect(calls.sends[0]!.text).toContain("message this answers can't be found");
		outbox.close();
	});

	test("a threading lookup failure keeps the row pending with a retry notice", async () => {
		const reader = fakeReader({
			threadFor: async () => {
				throw new Error("gmail: HTTP 500");
			},
		});
		const { outbox, calls, gate } = setup(fakeSender(), reader);
		const row = outbox.queue(
			{ to: ["a@x.com"], subject: "re", body: "b", replyToId: "m9", address: ADDRESS },
			NOW,
		);
		await gate.handleTap(tap(row.id, "send"));
		expect(outbox.get(row.id)!.status).toBe("pending");
		expect(calls.sends[0]!.text).toContain("Send can retry");
		outbox.close();
	});

	test("a missing reader keeps a reply draft pending with a notice", async () => {
		const { outbox, calls, gate } = setup(fakeSender(), null);
		const row = outbox.queue(
			{ to: ["a@x.com"], subject: "re", body: "b", replyToId: "m9", address: ADDRESS },
			NOW,
		);
		await gate.handleTap(tap(row.id, "send"));
		expect(outbox.get(row.id)!.status).toBe("pending");
		expect(calls.sends[0]!.text).toContain("couldn't thread the reply");
		outbox.close();
	});

	test("a Gmail failure keeps the row pending with a retry notice", async () => {
		const sender = fakeSender({
			send: async () => {
				throw new Error("gmail: HTTP 500");
			},
		});
		const { outbox, calls, gate } = setup(sender);
		const row = queue(outbox);
		await gate.handleTap(tap(row.id, "send"));
		expect(outbox.get(row.id)!.status).toBe("pending");
		expect(calls.sends[0]!.text).toContain("Send can retry");
		outbox.close();
	});

	test("an ambiguous send toasts unknown — never the race wording", async () => {
		const sender = fakeSender({
			send: async () => {
				throw new AmbiguousSendError("the send response was lost", new Error("gmail: HTTP 502"));
			},
		});
		const { outbox, calls, gate } = setup(sender);
		const row = queue(outbox);
		await gate.handleTap(tap(row.id, "send"));
		// The claim holds: the row is sending, and no other decision raced
		// for it — the toast must agree with the honest notice, not call
		// it a race the operator can dismiss.
		expect(outbox.get(row.id)!.status).toBe("sending");
		expect(calls.sends[0]!.text).toContain("send outcome unknown");
		expect(calls.answers).toEqual([
			{
				id: `q-send-${row.id}`,
				text: "send outcome unknown — check Sent mail before re-queuing",
			},
		]);
		outbox.close();
	});

	test("an expired draft settles expired, never sent", async () => {
		const sender = fakeSender();
		const { outbox, calls, gate } = setup(sender);
		const row = queue(outbox, new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000));
		await gate.handleTap(tap(row.id, "send"));
		expect(sender.sent).toHaveLength(0);
		expect(outbox.get(row.id)!.status).toBe("expired");
		expect(calls.edits[0]!.text).toContain("expired — never sent");
		outbox.close();
	});

	test("a tap on a settled row strips the buttons and says so", async () => {
		const { outbox, calls, gate } = setup();
		const row = queue(outbox);
		outbox.decide(row.id, "cancelled", NOW);
		await gate.handleTap(tap(row.id, "send"));
		expect(calls.answers).toEqual([{ id: `q-send-${row.id}`, text: "already cancelled" }]);
		expect(calls.markups).toHaveLength(1);
		outbox.close();
	});

	test("a tap on a missing draft toasts and touches nothing", async () => {
		const { outbox, calls, gate } = setup();
		await gate.handleTap(tap(9999, "send"));
		expect(calls.answers).toEqual([{ id: "q-send-9999", text: "draft gone" }]);
		expect(calls.sends).toHaveLength(0);
		outbox.close();
	});

	test("a second tap inside a slow send toasts instead of double-sending", async () => {
		let release!: () => void;
		const gatePromise = new Promise<void>((r) => (release = r));
		const sender = fakeSender({
			send: async () => {
				await gatePromise;
				return { id: "gmail-1", threadId: "t" };
			},
		});
		const { outbox, calls, gate } = setup(sender);
		const row = queue(outbox);
		const first = gate.handleTap({ ...tap(row.id, "send"), id: "q-first" });
		await Bun.sleep(10);
		await gate.handleTap({ ...tap(row.id, "send"), id: "q-second" });
		release();
		await first;
		expect(calls.answers).toContainEqual({
			id: "q-second",
			text: "sending — wait for the verdict",
		});
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("stop() joins an in-flight send — the graceful path doesn't share the crash window", async () => {
		let release!: () => void;
		const gatePromise = new Promise<void>((r) => (release = r));
		const sender = fakeSender({
			send: async () => {
				await gatePromise;
				return { id: "gmail-1", threadId: "t" };
			},
		});
		const { outbox, gate } = setup(sender);
		const row = queue(outbox);
		const first = gate.handleTap({ ...tap(row.id, "send"), id: "q-first" });
		await Bun.sleep(10);
		// SIGTERM lands mid-send — stop must join the send rather than
		// let the row re-settle pending and get re-tapped (duplicate
		// email) on the next boot.
		let stopped = false;
		const stopP = gate.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(10);
		expect(stopped).toBe(false);
		release();
		await first;
		await stopP;
		expect(stopped).toBe(true);
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("cancel during a slow send is refused — the send's verdict wins", async () => {
		let release!: () => void;
		const gatePromise = new Promise<void>((r) => (release = r));
		const sender = fakeSender({
			send: async () => {
				await gatePromise;
				return { id: "gmail-1", threadId: "t" };
			},
		});
		const { outbox, calls, gate } = setup(sender);
		const row = queue(outbox);
		const first = gate.handleTap({ ...tap(row.id, "send"), id: "q-first" });
		await Bun.sleep(10);
		await gate.handleTap({ ...tap(row.id, "cancel"), id: "q-cancel" });
		release();
		await first;
		expect(calls.answers).toContainEqual({
			id: "q-cancel",
			text: "sending — wait for the verdict",
		});
		expect(calls.edits[0]!.text).toContain("sent to a@x.com");
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("a fuse burning out mid-send can't expire the row — the send decides it", async () => {
		let release!: () => void;
		const gatePromise = new Promise<void>((r) => (release = r));
		const sender = fakeSender({
			send: async () => {
				await gatePromise;
				return { id: "gmail-1", threadId: "t" };
			},
		});
		const { outbox, calls, deps, gate } = setup(sender);
		// Queued a minute ago — the fuse is still burning at tap time.
		const row = queue(outbox, new Date(NOW.getTime() - 60_000));
		let clock = NOW;
		deps.now = () => clock;
		const first = gate.handleTap({ ...tap(row.id, "send"), id: "q-first" });
		await Bun.sleep(10);
		// The fuse runs out while the Gmail send is in flight.
		clock = new Date(NOW.getTime() + OUTBOX_TTL_MS + 60_000);
		await gate.handleTap({ ...tap(row.id, "send"), id: "q-late" });
		release();
		await first;
		expect(calls.answers).toContainEqual({ id: "q-late", text: "sending — wait for the verdict" });
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("unconfigured mail keeps the draft with a notice", async () => {
		const { outbox, calls, gate } = setup(null);
		const row = queue(outbox);
		await gate.handleTap(tap(row.id, "send"));
		expect(outbox.get(row.id)!.status).toBe("pending");
		expect(calls.sends[0]!.text).toContain("not configured");
		outbox.close();
	});
});

describe("the expiry sweep", () => {
	test("the sweep stamps expired drafts and leaves the rest", async () => {
		const { outbox, calls, gate } = setup();
		const old = queue(outbox, new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000));
		outbox.bindDraft(old.id, 555);
		const fresh = outbox.queue({ to: ["b@y.com"], subject: "h", body: "b", address: ADDRESS }, NOW);
		await gate.sweep();
		expect(outbox.get(old.id)!.status).toBe("expired");
		expect(outbox.get(fresh.id)!.status).toBe("pending");
		expect(calls.edits).toEqual([
			{ chat: -100, message: 555, text: expect.stringContaining("expired") },
		]);
		outbox.close();
	});

	test("a lane settle failure in the sweep surfaces as an error line, never a swallow", async () => {
		const outbox = openOutbox(tmpDb("goblin-mailtap-"));
		const stale = outbox.queue(
			{ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		const throwing: MailApprovalLane = {
			present: async () => ({ kind: "posted", messageId: null, surface: "x" }),
			notice: async () => {},
			settle: async () => {
				throw new Error("app conversation gone");
			},
			strip: async () => {},
		};
		const captured: string[] = [];
		setLogFile("approval-sweep-settle-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			const gate = startMailApproval(
				{
					outbox,
						mcpSender: () => null,
					reader: () => fakeReader(),
					lanes: { app: throwing, telegram: throwing },
					now: () => NOW,
				},
				60_000,
			);
			gates.push(gate);
			await gate.sweep();
			await Bun.sleep(10);
			// The row was decided before the stamp — the state is right;
			// the failure must still surface.
			expect(outbox.get(stale.id)!.status).toBe("expired");
			const lines = captured
				.map((l) => JSON.parse(l) as Record<string, unknown>)
				.filter((l) => l.msg === "mail expiry settle failed");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatchObject({
				level: "error",
				outbox: stale.id,
				error: "app conversation gone",
			});
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		outbox.close();
	});

	test("a sweep racing a slow send refuses the row — the send's verdict wins", async () => {
		let release!: () => void;
		const gatePromise = new Promise<void>((r) => (release = r));
		const sender = fakeSender({
			send: async () => {
				await gatePromise;
				return { id: "gmail-1", threadId: "t" };
			},
		});
		const { outbox, calls, deps, gate } = setup(sender);
		// Queued a minute ago — the fuse is burning, not burnt, at tap time.
		const row = queue(outbox, new Date(NOW.getTime() - 60_000));
		let clock = NOW;
		deps.now = () => clock;
		const first = gate.handleTap({ ...tap(row.id, "send"), id: "q-first" });
		await Bun.sleep(10);
		// The fuse runs out mid-send — the sweep must refuse the row
		// instead of stamping a lie.
		clock = new Date(NOW.getTime() + OUTBOX_TTL_MS + 60_000);
		await gate.sweep();
		// Claimed ("sending") before the Gmail call — the sweep can no
		// longer stamp it "never sent" mid-send or after a crash.
		expect(outbox.get(row.id)!.status).toBe("sending");
		expect(calls.edits).toHaveLength(0);
		release();
		await first;
		expect(outbox.get(row.id)!.status).toBe("sent");
		outbox.close();
	});

	test("a restart: a fresh gate over the same store settles what expired while down", async () => {
		const outbox = openOutbox(tmpDb("goblin-mailtap-"));
		// Left behind by the previous process — one past its fuse, one
		// still pending with live buttons.
		const stale = outbox.queue(
			{ to: ["a@x.com"], subject: "h", body: "b", address: ADDRESS },
			new Date(NOW.getTime() - OUTBOX_TTL_MS - 1000),
		);
		outbox.bindDraft(stale.id, 555);
		const pending = outbox.queue(
			{ to: ["b@y.com"], subject: "h", body: "b", address: ADDRESS },
			NOW,
		);
		const { calls, gate } = setup(fakeSender(), fakeReader(), outbox);
		// The boot catch-up runs inside the factory — the stale row is
		// already settled when it returns.
		expect(outbox.get(stale.id)!.status).toBe("expired");
		await Bun.sleep(10);
		expect(calls.edits).toContainEqual({
			chat: -100,
			message: 555,
			text: expect.stringContaining("expired — never sent"),
		});
		// The sending set is factory state — a fresh gate's pending rows
		// keep their buttons and a tap decides.
		await gate.handleTap(tap(pending.id, "cancel"));
		expect(outbox.get(pending.id)!.status).toBe("cancelled");
		outbox.close();
	});
});

describe("Gmail's approval form in Telegram", () => {
	async function gmailSetup(opts?: Parameters<typeof fakeGmailMcp>[0]) {
		const google = fakeGmailMcp(opts);
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: google.fetch });
		const base = server.url.origin;
		const dbPath = tmpDb("goblin-mailtap-");
		const mcp = makeGmailMcpSender({
			auth: { resolve: async (name) => name, has: () => true, names: () => [] },
			clientId: "fixture-client",
			clientSecretAuth: "fixture-client-secret",
			sendAuth: "fixture-send-refresh",
			oauthBase: base,
			mcpEndpoint: `${base}/mcp/v1`,
		});
		const h = setup(mcp, fakeReader(), openOutbox(dbPath));
		const row = queue(h.outbox, new Date(NOW.getTime() - OUTBOX_TTL_MS + 60_000));
		h.outbox.bindDraft(row.id, 555);
		const formTap = (verb: "allow" | "deny", userId = 1) => {
			const form = h.calls.sends.findLast((s) => s.buttons?.some((b) => b.data.startsWith(`mail:${verb}:`)));
			const button = form?.buttons?.find((b) => b.data.startsWith(`mail:${verb}:`));
			if (button === undefined) throw new Error(`no ${verb} button posted`);
			return {
				id: `q-${verb}-${userId}`,
				data: button.data,
				from: { id: userId },
				message: { message_id: 900, chat: { id: -100 } },
			};
		};
		return {
			...h, google, row, dbPath, formTap,
			async close() {
				h.outbox.close();
				await server.stop(true);
			},
		};
	}

	test("Send posts Google's own form with only the one-time choices; Allow once sends exactly once", async () => {
		const h = await gmailSetup();
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			expect(h.google.calls).toHaveLength(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("pending");
			const form = h.calls.sends.at(-1)!;
			expect(form.text).toContain(FAKE_FORM_TITLE);
			expect(form.text).toContain("**To:** a@x.com");
			expect(form.text).toContain("hello");
			expect(form.buttons!.map((b) => b.text)).toEqual(["Allow once", "Don't allow"]);
			expect(h.calls.answers).toEqual([{ id: `q-send-${h.row.id}`, text: "Gmail needs your approval" }]);

			const allow = h.formTap("allow");
			await h.gate.handleTap(allow);
			expect(h.google.calls.map((c) => c.inputResponses?.approval_choice.content.approval_choice)).toEqual([
				undefined,
				"ALLOW_ONCE",
			]);
			expect(h.google.delivered).toHaveLength(1);
			expect(h.outbox.get(h.row.id)).toMatchObject({ status: "sent", sentId: "fixture-sent-1", decidedBy: "telegram:1" });
			expect(h.calls.markups).toContainEqual({ chat: -100, message: 900 });
			expect(h.calls.edits).toContainEqual({ chat: -100, message: 555, text: expect.stringContaining("sent to a@x.com") });

			await h.gate.handleTap({ ...allow, id: "q-replay" });
			expect(h.google.calls).toHaveLength(2);
			expect(h.google.delivered).toHaveLength(1);
		} finally {
			await h.close();
		}
	});

	test("Don't allow cancels the draft and Google delivers nothing", async () => {
		const h = await gmailSetup();
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			await h.gate.handleTap(h.formTap("deny"));
			expect(h.google.calls.at(-1)!.inputResponses?.approval_choice.content.approval_choice).toBe("DENY_ONCE");
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("cancelled");
			expect(h.calls.edits).toContainEqual({ chat: -100, message: 555, text: expect.stringContaining("denied in Gmail") });
		} finally {
			await h.close();
		}
	});

	test("a new Send asks Google again; the earlier form can't send", async () => {
		const h = await gmailSetup();
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			const old = h.formTap("allow");
			await h.gate.handleTap(tap(h.row.id, "send"));
			expect(h.google.calls).toHaveLength(2);
			await h.gate.handleTap({ ...old, id: "q-old" });
			expect(h.calls.answers.at(-1)).toEqual({
				id: "q-old",
				text: "This approval is no longer current. Tap Send to get a new one.",
			});
			expect(h.google.calls).toHaveLength(2);
			expect(h.google.delivered).toEqual([]);
			await h.gate.handleTap(h.formTap("allow"));
			expect(h.google.delivered).toHaveLength(1);
		} finally {
			await h.close();
		}
	});

	test("another Telegram user can't answer the operator's form", async () => {
		const h = await gmailSetup();
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			const markups = h.calls.markups.length;
			await h.gate.handleTap(h.formTap("allow", 2));
			expect(h.calls.answers.at(-1)!.text).toBe("Only the person who tapped Send can answer this approval.");
			expect(h.calls.markups).toHaveLength(markups);
			expect(h.google.calls).toHaveLength(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("pending");
			await h.gate.handleTap(h.formTap("allow"));
			expect(h.google.delivered).toHaveLength(1);
			expect(h.outbox.get(h.row.id)!.status).toBe("sent");
		} finally {
			await h.close();
		}
	});

	test("an unreadable reply to Don't allow cancels the draft, never 'outcome unknown'", async () => {
		const h = await gmailSetup({ brokenDenyReply: true });
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			await h.gate.handleTap(h.formTap("deny"));
			expect(h.google.calls.at(-1)!.inputResponses?.approval_choice.content.approval_choice).toBe("DENY_ONCE");
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("cancelled");
		} finally {
			await h.close();
		}
	});

	test("an admin policy block keeps the draft pending and retryable", async () => {
		const h = await gmailSetup({ adminBlock: true });
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			await h.gate.handleTap(h.formTap("allow"));
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("pending");
			expect(h.calls.answers.at(-1)!.text).toBe("send failed — see the notice");
		} finally {
			await h.close();
		}
	});

	test("a draft that expires while the first Send waits on OAuth says expired", async () => {
		const h = await gmailSetup({
			beforeMint: async () => {
				h.deps.now = () => new Date(NOW.getTime() + 120_000);
			},
		});
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			expect(h.google.calls).toHaveLength(0);
			expect(h.outbox.get(h.row.id)!.status).toBe("expired");
			expect(h.calls.answers.at(-1)!.text).toBe("draft expired");
		} finally {
			await h.close();
		}
	});

	test("a draft that expires before the answer is never sent", async () => {
		const h = await gmailSetup();
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			h.deps.now = () => new Date(NOW.getTime() + 120_000);
			await h.gate.handleTap(h.formTap("allow"));
			expect(h.google.calls).toHaveLength(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)!.status).toBe("expired");
		} finally {
			await h.close();
		}
	});

	test("a draft edited while the answer waits on OAuth is refused before the Gmail POST", async () => {
		let release!: () => void;
		const held = new Promise<void>((r) => (release = r));
		let minting!: () => void;
		const reached = new Promise<void>((r) => (minting = r));
		const h = await gmailSetup({
			beforeMint: async (count) => {
				if (count === 2) {
					minting();
					await held;
				}
			},
		});
		const editor = new Database(h.dbPath);
		try {
			await h.gate.handleTap(tap(h.row.id, "send"));
			const answer = h.gate.handleTap(h.formTap("allow"));
			await reached;
			editor.run("UPDATE mail_outbox SET body = ? WHERE id = ?", ["changed while waiting", h.row.id]);
			release();
			await answer;
			expect(h.calls.answers.at(-1)!.text).toContain("no longer current");
			expect(h.google.calls).toHaveLength(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)).toMatchObject({ status: "pending", body: "changed while waiting" });
		} finally {
			release();
			editor.close();
			await h.close();
		}
	});
});
