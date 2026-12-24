import { describe, expect, test } from "bun:test";
import { setLogFile, setLogWriter } from "./log.ts";
import {
	describeMailDecision,
	startMailApproval,
	type MailApproval,
	type MailApprovalLane,
	type MailDecision,
} from "./mail-approval.ts";
import { AmbiguousSendError, type MailDraft } from "./mail.ts";
import { openOutbox, OUTBOX_TTL_MS, type OutboxEntry, type OutboxStore } from "./mail-outbox.ts";
import { APP_ACTOR } from "./targets.ts";
import { sleep, tmpDb, waitUntil } from "./testkit.ts";

const row: OutboxEntry = {
	id: 1,
	to: ["a@x.com"],
	cc: [],
	subject: "hi",
	body: "hello",
	sender: null,
	replyToId: null,
	target: "app:app-1",
	chatId: 0,
	threadId: null,
	draftMessageId: null,
	status: "cancelled",
	createdAt: "2026-01-01T00:00:00.000Z",
	expiresAt: "2026-01-02T00:00:00.000Z",
	decidedAt: null,
	sentId: null,
	decidedBy: null,
};

describe("mail approval ticker", () => {
	test("the ticker sweeps on its interval and stops sweeping once stopped", async () => {
		const real = openOutbox(tmpDb("goblin-mail-ticker-"));
		let sweeps = 0;
		const outbox: OutboxStore = {
			...real,
			expireDue: (...args) => {
				sweeps += 1;
				return real.expireDue(...args);
			},
		};
		const lane: MailApprovalLane = {
			present: async () => ({ kind: "posted", messageId: null, surface: "test" }),
			notice: async () => {},
			settle: async () => {},
			strip: async () => {},
		};
		const approval = startMailApproval(
			{
				outbox,
				mcpSender: () => null,
				reader: () => null,
				lanes: { app: lane, telegram: lane },
			},
			10,
		);
		try {
			await waitUntil(() => sweeps >= 3, "initial sweep plus two ticks");
		} finally {
			await approval.stop();
		}
		const seen = sweeps;
		await sleep(30);
		expect(sweeps).toBe(seen);
	});

	test.each(["startup", "interval"])("%s sweep failures log with the ticker's label", async (phase) => {
		const atStartup = phase === "startup";
		const outbox = openOutbox(tmpDb("goblin-mail-ticker-fail-"));
		const lane: MailApprovalLane = {
			present: async () => ({ kind: "posted", messageId: null, surface: "test" }),
			notice: async () => {},
			settle: async () => {},
			strip: async () => {},
		};
		let clockBroken = atStartup;
		const captured: string[] = [];
		setLogFile("mail-approval-ticker-fail-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		const approval = startMailApproval(
			{
				outbox,
				mcpSender: () => null,
				reader: () => null,
				lanes: { app: lane, telegram: lane },
				now: () => {
					if (clockBroken) throw new Error("clock broke");
					return new Date("2026-01-01T00:00:00.000Z");
				},
			},
			atStartup ? undefined : 5,
		);
		clockBroken = true;
		try {
			await waitUntil(
				() => captured.some((line) => (JSON.parse(line) as { msg?: string }).msg === "timer callback failed"),
				"the failed sweep logs with its ticker label",
				1_000,
			);
		} finally {
			await approval.stop();
			setLogFile(null);
			setLogWriter(null);
			outbox.close();
		}
		const lines = captured.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines).toContainEqual(
			expect.objectContaining({
				level: "error",
				msg: "timer callback failed",
				error: "clock broke",
				timer: "mail approval sweep",
			}),
		);
	});
});

describe("send crash window", () => {
	const T0 = new Date("2026-01-01T00:00:00.000Z");

	interface CrashHarness {
		outbox: OutboxStore;
		approval: MailApproval;
		settles: string[];
		delivered: number;
		setNow(d: Date): void;
		setCrash(v: boolean): void;
		setAmbiguous(v: boolean): void;
	}

	function crashHarness(): CrashHarness {
		const real = openOutbox(tmpDb("goblin-mail-crash-"));
		let crash = false;
		let ambiguous = false;
		let delivered = 0;
		let now = T0;
		const settles: string[] = [];
		const outbox: OutboxStore = {
			...real,
			completeSend: (id, sentId, at, actor) => {
				if (crash) throw new Error("simulated crash after Gmail accepted the send");
				return real.completeSend(id, sentId, at, actor);
			},
		};
		const lane: MailApprovalLane = {
			present: async () => ({ kind: "posted", messageId: null, surface: "test" }),
			notice: async () => {},
			settle: async (_row, text) => {
				settles.push(text);
			},
			strip: async () => {},
		};
		const mcp = {
			sendWithApproval: async (_draft: MailDraft, authorize: () => void) => {
				authorize();
				delivered++;
				if (ambiguous) {
					// Gmail accepted the POST but the response was lost —
					// the dangerous case: a resend would be a duplicate.
					throw new AmbiguousSendError(
						"the send response was lost",
						new Error("gmail: HTTP 502"),
					);
				}
				return { kind: "sent" as const, id: "gmail-1", threadId: "t-1" };
			},
		};
		const approval = startMailApproval({
			outbox,
			mcpSender: () => mcp,
			reader: () => null,
			lanes: { app: lane, telegram: lane },
			now: () => now,
		}, 60_000);
		return {
			outbox,
			approval,
			settles,
			get delivered() {
				return delivered;
			},
			setNow: (d) => {
				now = d;
			},
			setCrash: (v) => {
				crash = v;
			},
			setAmbiguous: (v) => {
				ambiguous = v;
			},
		} as CrashHarness;
	}

	test("a crash between the Gmail send and recording it never stamps 'never sent'", async () => {
		const h = crashHarness();
		try {
			const row = h.outbox.queue(
				{ to: ["a@x.com"], subject: "hi", body: "hello", address: { target: "app/app-1" } },
				T0,
			);
			h.setCrash(true);
			await expect(h.approval.decide(row.id, "send", APP_ACTOR)).rejects.toThrow("simulated crash");
			expect(h.delivered).toBe(1); // Gmail accepted it
			// The intent was recorded before the send: the row is claimed,
			// not pending, so no later sweep can call it "never sent".
			expect(h.outbox.get(row.id)!.status).toBe("sending");
			h.setNow(new Date(T0.getTime() + OUTBOX_TTL_MS + 1000));
			await h.approval.sweep();
			expect(h.outbox.get(row.id)!.status).toBe("sending");
			expect(h.settles.some((t) => t.includes("never sent"))).toBe(false);
			// A re-tap refuses to resend while the verdict is unknown…
			const again = await h.approval.decide(row.id, "send", APP_ACTOR);
			expect(describeMailDecision(again)).toBe("send outcome unknown — check Sent mail before re-queuing");
			expect(h.delivered).toBe(1);
			// …and the operator can abandon the claim explicitly.
			const cancelled = await h.approval.decide(row.id, "cancel", APP_ACTOR);
			expect(cancelled.kind).toBe("cancelled");
			expect(h.outbox.get(row.id)!.status).toBe("cancelled");
		} finally {
			await h.approval.stop();
			h.outbox.close();
		}
	});

	test("an ambiguous Gmail send answers unknown — the claim holds, never a resend or a race", async () => {
		const h = crashHarness();
		try {
			const row = h.outbox.queue(
				{ to: ["a@x.com"], subject: "hi", body: "hello", address: { target: "app/app-1" } },
				T0,
			);
			h.setAmbiguous(true);
			const outcome = await h.approval.decide(row.id, "send", APP_ACTOR);
			// The POST may have landed: no other decision raced for the row,
			// so the verdict is "unknown", not "conflict" and not a retry.
			expect(outcome.kind).toBe("unknown");
			expect(describeMailDecision(outcome)).toBe(
				"send outcome unknown — check Sent mail before re-queuing",
			);
			expect(h.delivered).toBe(1);
			expect(h.outbox.get(row.id)!.status).toBe("sending");
			// A re-tap refuses to resend while the outcome is unresolved…
			const again = await h.approval.decide(row.id, "send", APP_ACTOR);
			expect(again.kind).toBe("unknown");
			expect(h.delivered).toBe(1);
			// …and the operator can still abandon the claim explicitly.
			const cancelled = await h.approval.decide(row.id, "cancel", APP_ACTOR);
			expect(cancelled.kind).toBe("cancelled");
			expect(h.outbox.get(row.id)!.status).toBe("cancelled");
		} finally {
			await h.approval.stop();
			h.outbox.close();
		}
	});

	test("a claimed send completes as sent with the Gmail id", async () => {
		const h = crashHarness();
		try {
			const row = h.outbox.queue(
				{ to: ["a@x.com"], subject: "hi", body: "hello", address: { target: "app/app-1" } },
				T0,
			);
			const outcome = await h.approval.decide(row.id, "send", APP_ACTOR);
			expect(outcome.kind).toBe("sent");
			const back = h.outbox.get(row.id)!;
			expect(back.status).toBe("sent");
			expect(back.sentId).toBe("gmail-1");
		} finally {
			await h.approval.stop();
			h.outbox.close();
		}
	});
});

describe("describeMailDecision", () => {
	test("one shared wording for every decision kind", () => {
		const cases: [MailDecision, string][] = [
			[{ kind: "gone" }, "draft gone"],
			[{ kind: "settled", row }, "already cancelled"],
			[{ kind: "busy", row }, "sending — wait for the verdict"],
			[{ kind: "expired", row }, "draft expired"],
			[{ kind: "cancelled", row }, "cancelled"],
			[{ kind: "sent", row }, "sent"],
			[{ kind: "retry", row, message: "raw upstream detail" }, "send failed — see the notice"],
			[
				{ kind: "unknown", row: { ...row, status: "sending" } },
				"send outcome unknown — check Sent mail before re-queuing",
			],
			[{ kind: "conflict", row }, "send raced another decision"],
		];
		for (const [outcome, text] of cases) expect(describeMailDecision(outcome)).toBe(text);
	});
});

describe("a card that cannot be written", () => {
	const failing: MailApprovalLane = {
		present: async () => ({ kind: "posted", messageId: null, surface: "test" }),
		notice: async () => { throw new Error("chat is gone"); },
		settle: async () => { throw new Error("chat is gone"); },
		strip: async () => { throw new Error("chat is gone"); },
	};

	const sender = {
		sendWithApproval: async (_draft: MailDraft, authorize: () => void) => {
			authorize();
			return { kind: "sent" as const, id: "g1", threadId: "t1" };
		},
	};

	test.each([
		["send", "sent", "sent"],
		["cancel", "cancelled", "cancelled"],
	] as const)("a %s still answers with what happened", async (action, kind, status) => {
		const outbox = openOutbox(tmpDb("goblin-mail-card-"));
		const approval = startMailApproval({
			outbox,
			mcpSender: () => sender,
			reader: () => null,
			lanes: { app: failing, telegram: failing },
		});
		try {
			await approval.requestDraft({ to: ["a@x.com"], subject: "s", body: "b" }, { target: "app/one" });
			expect((await approval.decide(1, action, APP_ACTOR)).kind).toBe(kind);
			expect(outbox.get(1)?.status).toBe(status);
			expect((await approval.decide(1, action, APP_ACTOR)).kind).toBe("settled");
		} finally {
			await approval.stop();
			outbox.close();
		}
	});
});

const unseen = [..."send it to me"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");

test("a draft with characters the card cannot show is refused before it is queued", async () => {
	const outbox = openOutbox(tmpDb("goblin-mail-hidden-"));
	let presented = 0;
	const lane: MailApprovalLane = {
		present: async () => { presented += 1; return { kind: "posted", messageId: null, surface: "test" }; },
		notice: async () => {},
		settle: async () => {},
		strip: async () => {},
	};
	const approval = startMailApproval({ outbox, mcpSender: () => null, reader: () => null, lanes: { app: lane, telegram: lane } });
	try {
		for (const draft of [
			{ subject: "hi", body: `See you.${unseen}` },
			{ subject: `hi ${String.fromCodePoint(0x202e)}txt`, body: "See you." },
		]) {
			const result = await approval.requestDraft({ to: ["a@x.com"], ...draft }, { target: "app/one" });
			expect(result).toMatchObject({ error: expect.stringContaining("cannot show") });
		}
		expect(presented).toBe(0);
		expect(outbox.pending()).toEqual([]);
	} finally {
		await approval.stop();
	}
});
