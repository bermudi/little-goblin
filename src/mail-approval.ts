// Channel-neutral mail approval owner. Queueing, expiry, in-flight
// exclusion, threading, Gmail send and the outbox CAS live here;
// transports only present the draft, render controls, report notices,
// and stamp their own UI.

import { randomUUID } from "node:crypto";
import { hiddenTextRefusal } from "./hidden-text.ts";
import { AmbiguousSendError, domainOf } from './mail.ts';
import type { MailDraft, MailPoller } from './mail.ts';
import type { MailboxSender } from "./mailbox.ts";
import type { GmailMailChallenge, GmailMailChoice, GmailMailForm, GmailMcpSender } from "./mail-mcp.ts";
import { mailDraftVersion, sameMailDraft } from './mail-outbox.ts';
import type { OutboxEntry, OutboxStore, QueueDraft, ReplaceRefusal } from './mail-outbox.ts';
import { localTime } from "./local-time.ts";
import { log } from "./log.ts";
import { APP_ACTOR, appConversationOf, telegramAddressOf, telegramTarget } from './targets.ts';
import type { ConversationTarget, DecisionActor } from './targets.ts';
import { every } from "./timing.ts";

const SWEEP_TICK_MS = 5 * 60_000;
const LISTED_BODY_CHARS = 2000;

export interface MailDraftInput {
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	replyToId?: string;
	mailbox?: true;
	replaces?: number;
}

export type MailDraftAddress =
	| { target: ConversationTarget }
	| { chatId: number; threadId: number | null };

export type MailPresentationResult =
	| { kind: "posted"; messageId: number | null; surface: string }
	// Delivery may already exist; the row remains pending and actionable.
	| { kind: "uncertain"; detail: string }
	// Presentation definitely failed before controls existed; cancel the row.
	| { kind: "failed"; detail: string };

export interface MailApprovalLane {
	present(row: OutboxEntry): Promise<MailPresentationResult>;
	notice(row: OutboxEntry, text: string): Promise<void>;
	settle(row: OutboxEntry, text: string, opts?: { messageId?: number }): Promise<void>;
	strip(row: OutboxEntry, opts?: { messageId?: number }): Promise<void>;
}

/** A transport lane for a channel that was not booted. Presentation
 * fails explicitly; lifecycle calls stay no-ops so an existing durable
 * row remains readable and cancelable through another approval door. */
export function unavailableMailLane(reason: string): MailApprovalLane {
	return {
		present: async (row) => {
			log.warn("mail draft presentation unavailable", {
				outbox: row.id,
				target: row.target,
				reason,
			});
			return { kind: "failed", detail: reason };
		},
		notice: async (row, text) => {
			log.warn("mail notice skipped — channel disabled", {
				outbox: row.id,
				target: row.target,
				text: text.slice(0, 160),
				reason,
			});
		},
		settle: async (row) => {
			log.debug("mail draft stamp skipped — channel disabled", {
				outbox: row.id,
				target: row.target,
				reason,
			});
		},
		strip: async (row) => {
			log.debug("mail draft controls strip skipped — channel disabled", {
				outbox: row.id,
				target: row.target,
				reason,
			});
		},
	};
}

export interface MailApprovalDeps {
	outbox: OutboxStore;
	mcpSender(): GmailMcpSender | null;
	smtpSender?(): MailboxSender | null;
	reader(): MailPoller | null;
	lanes: {
		app: MailApprovalLane;
		telegram: MailApprovalLane;
	};
	now?(): Date;
	appRollDestination?(conversationId: string): string;
}

export type MailDecision =
	| { kind: "gone" }
	| { kind: "settled"; row: OutboxEntry }
	| { kind: "busy"; row: OutboxEntry }
	| { kind: "expired"; row: OutboxEntry }
	| { kind: "cancelled"; row: OutboxEntry }
	| { kind: "sent"; row: OutboxEntry }
	| { kind: "form"; row: OutboxEntry; formId: string; form: GmailMailForm }
	| { kind: "stale-form" }
	| { kind: "stale-draft" }
	| { kind: "not-yours" }
	| { kind: "retry"; row: OutboxEntry; message: string }
	// An ambiguous Gmail send: the POST may have landed and no other
	// decision raced for the row — the verdict is unknown, not a conflict.
	| { kind: "unknown"; row: OutboxEntry }
	| { kind: "conflict"; row: OutboxEntry };

export function describeMailDecision(outcome: MailDecision): string {
	switch (outcome.kind) {
		case "gone":
			return "draft gone";
		case "settled":
			return `already ${outcome.row.status}`;
		case "busy":
			return "sending — wait for the verdict";
		case "expired":
			return "draft expired";
		case "cancelled":
			return "cancelled";
		case "sent":
			return "sent";
		case "form":
			return "Gmail needs your approval";
		case "stale-form":
			return "This approval is no longer current. Tap Send to get a new one.";
		case "stale-draft":
			return "This draft changed. Review the current card before tapping Send again.";
		case "not-yours":
			return "Only the person who tapped Send can answer this approval.";
		case "retry":
			return "send failed — see the notice";
		case "unknown":
			return `send outcome unknown — ${sendCheck(outcome.row)}`;
		case "conflict":
			return "send raced another decision";
	}
}

export interface WaitingDraft {
	number: number;
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	replyToId?: string;
	state: string;
	created: string;
}

export interface MailApproval {
	requestDraft(
		input: MailDraftInput,
		address: MailDraftAddress,
	): Promise<{ queued: number; status: string } | { error: string }>;
	withdrawDraft(
		id: number,
		route: "gmail" | "mailbox",
		address: MailDraftAddress,
	): Promise<{ cancelled: number; status: string } | { error: string }>;
	waitingDrafts(route: "gmail" | "mailbox", address: MailDraftAddress): { drafts: WaitingDraft[] };
	decide(
		id: number,
		action: MailAction,
		actor: DecisionActor,
		opts?: { messageId?: number; draftVersion?: string },
	): Promise<MailDecision>;
	pending(): OutboxEntry[];
	get(id: number): OutboxEntry | null;
	sweep(): Promise<void>;
	stop(): Promise<void>;
}

export type MailAction = "send" | "cancel" | { formId: string; choice: GmailMailChoice };

interface PendingMailForm {
	id: string;
	row: OutboxEntry;
	actor: DecisionActor;
	sender: GmailMcpSender;
	challenge: GmailMailChallenge;
}

type SettledMailDecision = Exclude<MailDecision, { kind: "form" }>;

class MailSendRefused extends Error {
	constructor(readonly outcome: SettledMailDecision) {
		super(outcome.kind);
	}
}

export function sendCheck(row: OutboxEntry, context: "unknown" | "cancelled" | "unresolved" = "unknown"): string {
	const check = row.sender === null
		? (context === "unknown" ? "check Sent mail" : "check Gmail Sent")
		: "verify delivery with the recipient or mail host";
	return `${check} before ${context === "unresolved" ? "cancelling or re-queuing" : "re-queuing"}`;
}

function replaceRefusalText(id: number, refusal: ReplaceRefusal): string {
	switch (refusal) {
		case "missing":
		case "other-chat":
			return `draft #${id} does not belong to this chat — nothing was changed or queued`;
		case "other-sender":
			return `draft #${id} uses a different sending account — nothing was changed or queued`;
		case "sending":
			return `draft #${id} is being sent or its send outcome is unknown — nothing was changed or queued; ask the operator before drafting another`;
		case "sent":
			return `draft #${id} was already sent — nothing was changed or queued`;
		case "cancelled":
		case "expired":
			return `draft #${id} is already ${refusal} — nothing was queued; leave out replaces to stage a separate draft`;
	}
}

function withdrawRefusalText(id: number, refusal: ReplaceRefusal): string {
	switch (refusal) {
		case "missing":
		case "other-chat":
			return `draft #${id} does not belong to this chat — nothing was changed`;
		case "other-sender":
			return `draft #${id} was made with the other mail tool — cancel it there`;
		case "sending":
			return `draft #${id} is being sent or its send outcome is unknown — it was not cancelled; tell the operator`;
		case "sent":
			return `draft #${id} was already sent and cannot be recalled`;
		case "cancelled":
		case "expired":
			return `draft #${id} is already ${refusal} — it was never sent`;
	}
}

export function startMailApproval(deps: MailApprovalDeps, tickMs = SWEEP_TICK_MS): MailApproval {
	const inFlight = new Map<number, Promise<void>>();
	const forms = new Map<number, PendingMailForm>();
	const clock = () => deps.now?.() ?? new Date();

	const laneFor = (row: OutboxEntry): MailApprovalLane =>
		telegramAddressOf(row.target) === null ? deps.lanes.app : deps.lanes.telegram;

	const bestEffort = (lane: MailApprovalLane): MailApprovalLane => {
		const attempt = async (row: OutboxEntry, step: string, work: () => Promise<void>): Promise<void> => {
			try {
				await work();
			} catch (err) {
				log.warn("mail draft card update failed — the decision stands", err, { outbox: row.id, step });
			}
		};
		return {
			present: (row) => lane.present(row),
			notice: (row, text) => attempt(row, "notice", () => lane.notice(row, text)),
			settle: (row, text, opts) => attempt(row, "settle", () => lane.settle(row, text, opts)),
			strip: (row, opts) => attempt(row, "strip", () => lane.strip(row, opts)),
		};
	};

	const reachableFrom = (address: MailDraftAddress) => {
		const here = "target" in address ? address.target : telegramTarget(address.chatId, address.threadId);
		return (target: string): boolean => target === here || deps.appRollDestination?.(target) === here;
	};

	const withdrawDraft: MailApproval["withdrawDraft"] = async (id, route, address) => {
		const result = deps.outbox.withdraw(id, route, reachableFrom(address), clock());
		if ("refused" in result) return { error: withdrawRefusalText(id, result.refused) };
		forms.delete(id);
		try {
			await laneFor(result.withdrawn).settle(result.withdrawn, `🚫 Draft #${id} cancelled — never sent.`);
		} catch (err) {
			log.warn("withdrawn mail draft stamp failed", err, { outbox: id });
		}
		return { cancelled: id, status: `draft #${id} is cancelled and was never sent` };
	};

	const waitingDrafts: MailApproval["waitingDrafts"] = (route, address) => {
		const isReachable = reachableFrom(address);
		return {
			drafts: deps.outbox.pending()
				.filter((row) => isReachable(row.target) && (row.sender === null ? "gmail" : "mailbox") === route)
				.filter((row) => row.status === "sending" || clock().getTime() < Date.parse(row.expiresAt))
				.map((row) => ({
					number: row.id,
					to: row.to,
					...(row.cc.length > 0 ? { cc: row.cc } : {}),
					subject: row.subject,
					body: row.body.length <= LISTED_BODY_CHARS
						? row.body
						: `${row.body.slice(0, LISTED_BODY_CHARS).replace(/[\uD800-\uDBFF]$/, "")}… [cut]`,
					...(row.replyToId === null ? {} : { replyToId: row.replyToId }),
					state: row.status === "sending"
						? "the operator tapped Send; whether it went out is not known yet"
						: forms.has(row.id)
						? `the operator tapped Send; Gmail asks them to choose on the card until ${localTime(row.expiresAt)}`
						: `waiting for the operator to tap Send until ${localTime(row.expiresAt)}`,
					created: localTime(row.createdAt),
				})),
		};
	};

	const requestDraft = async (
		input: MailDraftInput,
		address: MailDraftAddress,
	): Promise<{ queued: number; status: string } | { error: string }> => {
		const { mailbox, replaces, ...draft } = input;
		const hidden = hiddenTextRefusal(draft.subject, draft.body, ...draft.to, ...(draft.cc ?? []));
		if (hidden !== null) return { error: hidden };
		let sender: QueueDraft["sender"];
		if (mailbox === true) {
			if (!("target" in address) || appConversationOf(address.target) === null) {
				return { error: "the dedicated mailbox requires app approval" };
			}
			if (draft.replyToId !== undefined) return { error: "the dedicated mailbox does not support reply threading" };
			const smtp = deps.smtpSender?.();
			if (!smtp) return { error: "the dedicated mailbox is not configured" };
			sender = { address: smtp.address, id: smtp.id };
		}
		const queued: QueueDraft = { ...draft, address, ...(sender ? { sender } : {}) };
		let row: OutboxEntry;
		let replaced: OutboxEntry | null = null;
		if (replaces === undefined) {
			row = deps.outbox.queue(queued);
		} else {
			const result = deps.outbox.replace(replaces, queued, reachableFrom(address), clock());
			if ("refused" in result) return { error: replaceRefusalText(replaces, result.refused) };
			({ row, replaced } = result);
			forms.delete(replaces);
		}
		const settleReplaced = async (text: string): Promise<void> => {
			if (replaced === null) return;
			try {
				await laneFor(replaced).settle(replaced, text);
			} catch (err) {
				log.warn("replaced mail draft stamp failed", err, { outbox: replaced.id, replacedBy: row.id });
			}
		};
		const replacedText = `🔁 Draft #${replaces} replaced by #${row.id} — #${replaces} was never sent.`;
		const replacedStatus = replaced === null ? "" : `; draft #${replaced.id} was replaced and never sent`;
		let presented: MailPresentationResult;
		try {
			presented = await laneFor(row).present(row);
		} catch (err) {
			presented = {
				kind: "failed",
				detail: err instanceof Error ? err.message : String(err),
			};
		}
		if (presented.kind === "posted") {
			if (presented.messageId !== null) deps.outbox.bindDraft(row.id, presented.messageId);
			await settleReplaced(replacedText);
			return {
				queued: row.id,
				status: `awaiting operator approval — draft #${row.id} is in ${presented.surface}${replacedStatus}`,
			};
		}
		if (presented.kind === "uncertain") {
			await settleReplaced(replacedText);
			return {
				queued: row.id,
				status: `draft #${row.id} delivery is uncertain — no automatic cancellation or retry; check the draft's card before retrying (${presented.detail})${replacedStatus}`,
			};
		}
		if (!deps.outbox.decide(row.id, "cancelled", clock())) {
			const status = deps.outbox.get(row.id)?.status ?? "gone";
			log.warn("mail draft presentation failed after the draft was decided", {
				outbox: row.id,
				target: row.target,
				status,
				error: presented.detail,
			});
			await settleReplaced(replacedText);
			return {
				queued: row.id,
				status: `posting draft #${row.id} failed (${presented.detail}), but it was already acted on and is ${status} — do not stage it again${replacedStatus}`,
			};
		}
		log.warn("mail draft presentation failed — draft cancelled", {
			outbox: row.id,
			target: row.target,
			error: presented.detail,
		});
		await settleReplaced(
			`🚫 Draft #${replaces} cancelled — never sent. Its replacement #${row.id} could not be shown and was cancelled too.`,
		);
		return {
			error: `posting draft #${row.id} failed — the draft was cancelled; retry when delivery recovers (${presented.detail})${
				replaced === null ? "" : `. Draft #${replaced.id} was also cancelled and never sent, so retry without replaces`
			}`,
		};
	};

	const decide = async (
		id: number,
		action: MailAction,
		actor: DecisionActor,
		opts?: { messageId?: number; draftVersion?: string },
	): Promise<MailDecision> => {
		const row = deps.outbox.get(id);
		if (row === null) {
			forms.delete(id);
			return { kind: "gone" };
		}
		if (row.sender !== null && (actor !== APP_ACTOR || appConversationOf(row.target) === null)) {
			return { kind: "not-yours" };
		}
		const lane = bestEffort(laneFor(row));
		const now = clock();
		if (row.status === "sending") {
			// A claimed row: a live send in this process is busy; a claim
			// with no live send is a crash survivor — its Gmail outcome is
			// unknown, so Send never resends it, but the operator can
			// abandon the claim explicitly once Gmail is checked.
			if (inFlight.has(id)) return { kind: "busy", row };
			if (action === "cancel") {
				if (!deps.outbox.cancelSending(id, now, actor)) {
					const fresh = deps.outbox.get(id);
					return fresh === null ? { kind: "gone" } : { kind: "settled", row: fresh };
				}
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
				const fresh = deps.outbox.get(id)!;
				await lane.settle(
					fresh,
					`🚫 Draft #${id} cancelled — the send outcome is unknown; ${sendCheck(row, "cancelled")}.`,
					opts,
				);
				return { kind: "cancelled", row: fresh };
			}
			log.warn("mail tap on a stuck sending row — send outcome unknown, not resending", {
				outbox: id,
			});
			return { kind: "unknown", row };
		}
		if (row.status !== "pending") {
			forms.delete(id);
			await lane.strip(row, opts);
			return { kind: "settled", row };
		}
		if (inFlight.has(id)) return { kind: "busy", row };
		if (now.getTime() >= new Date(row.expiresAt).getTime()) {
			forms.delete(id);
			if (!deps.outbox.decide(id, "expired", now)) {
				const fresh = deps.outbox.get(id);
				return fresh === null ? { kind: "gone" } : { kind: "settled", row: fresh };
			}
			// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
			const fresh = deps.outbox.get(id)!;
			await lane.settle(fresh, `⌛ Draft #${id} expired — never sent.`, opts);
			return { kind: "expired", row: fresh };
		}
		if (action === "cancel") {
			forms.delete(id);
			if (!deps.outbox.decide(id, "cancelled", now, undefined, actor)) {
				const fresh = deps.outbox.get(id);
				return fresh === null ? { kind: "gone" } : { kind: "settled", row: fresh };
			}
			// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
			const fresh = deps.outbox.get(id)!;
			await lane.settle(fresh, `🚫 Draft #${id} cancelled — never sent.`, opts);
			return { kind: "cancelled", row: fresh };
		}
		if (row.sender !== null && opts?.draftVersion !== mailDraftVersion(row)) {
			log.info("SMTP approval refused — draft card is stale", { outbox: row.id });
			return { kind: "stale-draft" };
		}

		const mcp = row.sender === null ? deps.mcpSender() : null;
		const smtp = row.sender === null ? null : deps.smtpSender?.() ?? null;
		const smtpMatches = smtp !== null && smtp.id === row.sender?.id && smtp.address === row.sender?.address;
		const form = typeof action === "object" ? forms.get(id) : undefined;
		if (typeof action === "object") {
			if (form === undefined || form.id !== action.formId) return { kind: "stale-form" };
			if (form.actor !== actor) return { kind: "not-yours" };
			forms.delete(id);
			if (form.sender !== mcp || !sameMailDraft(row, form.row)) return { kind: "stale-form" };
		} else {
			forms.delete(id);
		}
		const answer = typeof action === "object" && form !== undefined
			? { challenge: form.challenge, choice: action.choice }
			: undefined;
		const sendMessage = smtpMatches
			? smtp.send
			: mcp === null ? null
				: (draft: MailDraft, authorize: () => void) => mcp.sendWithApproval(draft, authorize, answer);
		const send = (async (): Promise<MailDecision> => {
			try {
				const result = await sendApproved(deps, row, lane, now, actor, opts, sendMessage, () => {
					if (row.sender === null ? deps.mcpSender() !== mcp : deps.smtpSender?.() !== smtp) {
						throw new MailSendRefused(row.sender === null ? { kind: "stale-form" } : {
							kind: "retry", row, message: "The sending account changed. Cancel this draft and stage a new one.",
						});
					}
				});
				if (result.kind !== "form") return result;
				if (mcp === null) throw new Error("only Gmail MCP can request a form");
				const formId = randomUUID();
				forms.set(id, { id: formId, row, actor, sender: mcp, challenge: result.challenge });
				log.info("mail send awaiting Gmail approval", { outbox: id, actor });
				return { kind: "form", row, formId, form: result.challenge.form };
			} finally {
				inFlight.delete(id);
			}
		})();
		// The tracked copy swallows the rejection — the caller owns the
		// original promise; an untracked throw (a crash-class failure
		// recording the send) must not also surface as unhandled.
		inFlight.set(
			id,
			send.then(
				() => undefined,
				() => undefined,
			),
		);
		return send;
	};

	const sweep = async (): Promise<void> => {
		const now = clock();
		let rows: OutboxEntry[];
		try {
			rows = deps.outbox.expireDue(now, (id) => inFlight.has(id));
		} catch (err) {
			log.error("outbox expiry sweep failed", err);
			return;
		}
		// The row is decided before the lane stamps it — a settle failure
		// loses only the stamp, but it must surface: every error path logs.
		await Promise.allSettled(
			rows.map(async (row) => {
				forms.delete(row.id);
				try {
					await laneFor(row).settle(row, `⌛ Draft #${row.id} expired — never sent.`);
				} catch (err) {
					log.error("mail expiry settle failed", err, {
						outbox: row.id,
						target: row.target,
					});
				}
			}),
		);
		if (rows.length > 0) log.info("outbox expiry swept", { count: rows.length });
	};

	const timer = every(tickMs, "mail approval sweep", sweep, { immediate: true });

	return {
		requestDraft,
		withdrawDraft,
		waitingDrafts,
		decide,
		pending: () => deps.outbox.pending(),
		get: (id) => deps.outbox.get(id),
		sweep,
		stop: async () => {
			timer.cancel();
			const waits = [...inFlight.values()];
			if (waits.length > 0) {
				log.info("mail approval — joining in-flight send on shutdown", {
					sends: waits.length,
				});
			}
			await Promise.allSettled(waits);
			forms.clear();
		},
	};
}

async function sendApproved(
	deps: MailApprovalDeps,
	row: OutboxEntry,
	lane: MailApprovalLane,
	now: Date,
	actor: DecisionActor,
	opts: { messageId?: number } | undefined,
	sendMessage: GmailMcpSender["sendWithApproval"] | MailboxSender["send"] | null,
	checkSender: () => void,
): Promise<SettledMailDecision | { kind: "form"; challenge: GmailMailChallenge }> {
	const retry = async (message: string): Promise<SettledMailDecision> => {
		const fresh = deps.outbox.get(row.id);
		if (fresh === null) return { kind: "gone" };
		if (fresh.status !== "pending") {
			log.info("mail send stopped after the draft was decided", { outbox: row.id, status: fresh.status });
			return { kind: "conflict", row: fresh };
		}
		await lane.notice(row, message);
		return { kind: "retry", row, message };
	};
	if (sendMessage === null) {
		const message = row.sender === null ? "⚠️ mail is not configured — the draft stays queued."
			: "⚠️ the approved sending account is no longer configured — the draft stays queued.";
		return retry(message);
	}
	let threadId: string | undefined;
	if (row.replyToId !== null) {
		const reader = deps.reader();
		if (reader === null) {
			const message =
				"⚠️ mail reading is not configured — couldn't thread the reply — Send can retry.";
			return retry(message);
		}
		let ctx: { threadId: string; messageId: string | null } | null;
		try {
			ctx = await reader.threadFor(row.replyToId);
		} catch (err) {
			log.error("mail send threading lookup failed", err, { outbox: row.id });
			const message = `⚠️ couldn't reach Gmail to thread the reply (${err instanceof Error ? err.message : String(err)}) — Send can retry.`;
			return retry(message);
		}
		if (ctx === null) {
			const message =
				"⚠️ the message this answers can't be found — cancel this draft, or ask Goblin to write it again without the reply.";
			return retry(message);
		}
		threadId = ctx.threadId;
	}
	let claimed = false;
	let result: Awaited<ReturnType<NonNullable<typeof sendMessage>>>;
	try {
		result = await sendMessage({
			to: row.to,
			...(row.cc.length > 0 ? { cc: row.cc } : {}),
			subject: row.subject,
			body: row.body,
			...(threadId !== undefined ? { threadId } : {}),
		}, () => {
			checkSender();
			let claimAt = now;
			const expected = { row, now: () => (claimAt = deps.now?.() ?? new Date()) };
			if (!deps.outbox.claimSend(row.id, actor, expected)) {
				const fresh = deps.outbox.get(row.id);
				throw new MailSendRefused(fresh === null ? { kind: "gone" }
					: fresh.status === "pending" && claimAt.getTime() >= new Date(fresh.expiresAt).getTime()
						? { kind: "expired", row: fresh }
						: fresh.status === "pending" ? { kind: row.sender === null ? "stale-form" : "stale-draft" }
					: { kind: "conflict", row: fresh });
			}
			claimed = true;
		});
	} catch (err) {
		if (err instanceof MailSendRefused) {
			log.info("mail send refused at action time", { outbox: row.id, reason: err.outcome.kind });
			if (err.outcome.kind === "expired") {
				if (!deps.outbox.decide(row.id, "expired", now)) {
					const fresh = deps.outbox.get(row.id);
					return fresh === null ? { kind: "gone" } : { kind: "settled", row: fresh };
				}
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
				const fresh = deps.outbox.get(row.id)!;
				await lane.settle(fresh, `⌛ Draft #${row.id} expired — never sent.`, opts);
				return { kind: "expired", row: fresh };
			}
			if (err.outcome.kind === "retry") return retry(err.outcome.message);
			return err.outcome;
		}
		if (err instanceof AmbiguousSendError) {
			// The POST may have landed. Leave the row "sending" (the crash
			// case the claim exists for): no release, no retry invitation.
			// The row is claimed, not raced — "unknown", never "conflict".
			log.error("mail send outcome unknown — row left sending, not resending", err, {
				outbox: row.id,
				to: row.to.map(domainOf),
			});
			const message = `⚠️ send outcome unknown (${err.message}) — ${sendCheck(row)}; not retrying automatically.`;
			await lane.notice(row, message);
			const fresh = deps.outbox.get(row.id);
			return fresh === null ? { kind: "gone" } : { kind: "unknown", row: fresh };
		}
		if (claimed && !deps.outbox.releaseSend(row.id, now)) {
			log.warn("mail send failed and its claim was already settled", { outbox: row.id });
			const fresh = deps.outbox.get(row.id);
			return fresh === null ? { kind: "gone" } : { kind: "conflict", row: fresh };
		}
		log.error("mail send failed — draft stays pending for a retry", err, {
			outbox: row.id,
			to: row.to.map(domainOf),
		});
		const message = `⚠️ send failed (${err instanceof Error ? err.message : String(err)}) — Send can retry.`;
		return retry(message);
	}
	if (result.kind === "form") {
		if (deps.outbox.releaseSend(row.id, now)) return result;
		const fresh = deps.outbox.get(row.id);
		return fresh === null ? { kind: "gone" } : { kind: "conflict", row: fresh };
	}
	if (result.kind === "denied") {
		if (!deps.outbox.cancelSending(row.id, now, actor)) {
			const fresh = deps.outbox.get(row.id);
			return fresh === null ? { kind: "gone" } : { kind: "conflict", row: fresh };
		}
		// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
		const fresh = deps.outbox.get(row.id)!;
		await lane.settle(fresh, `🚫 Draft #${row.id} denied in Gmail — never sent.`, opts);
		return { kind: "cancelled", row: fresh };
	}
	if (!deps.outbox.completeSend(row.id, result.id, now, actor)) {
		log.warn("mail sent but the row was already decided — possible duplicate", { outbox: row.id });
		const fresh = deps.outbox.get(row.id);
		return fresh === null ? { kind: "gone" } : { kind: "conflict", row: fresh };
	}
	// oxlint-disable-next-line typescript/no-non-null-assertion -- the decide/cancel just above succeeded synchronously, so the row is present
	const fresh = deps.outbox.get(row.id)!;
	await lane.settle(
		fresh,
		`✅ Draft #${row.id} sent to ${row.to.join(", ")} — "${row.subject || "(no subject)"}".`,
		opts,
	);
	return { kind: "sent", row: fresh };
}
