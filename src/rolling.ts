import type { Message } from "./message.ts";
import { hasInlineParts, isInlinePart, proseOf } from "./inline-parts.ts";
import { paths } from "./home-layout.ts";
import type { Conversation } from "./conversation-read.ts";
import type { ConversationStore } from "./conversation.ts";
import { formatAddress, parseAddress } from "./conversation-address.ts";
import { System1Error } from './system1.ts';
import type { System1Client, System1Decision, System1Question } from './system1.ts';
import { log } from "./log.ts";
import type { Runtime } from "./runtime.ts";
import { after } from './timing.ts';
import type { Timer } from './timing.ts';
import { isObject } from "./narrow.ts";
import { headOf } from "./text-head.ts";


// Telegram: private chat ids are positive, group ids negative.
export function isRollingChat(chatId: number): boolean {
	return chatId > 0;
}

// "dm:<chat>" is deliberately the same string the legacy conversation id
// uses — inbox rows recorded before the rolling ruling stay valid.
export function rollingChatId(laneKey: string): number | null {
	const parsed = parseAddress(laneKey);
	return parsed !== null && parsed.kind === "dm" && isRollingChat(parsed.chatId)
		? parsed.chatId
		: null;
}

export type RollDecidedBy =
	| "gap" // inside the quiet window, or a forced join of current
	| "unanswered" // no assistant reply yet — no exchange to judge against
	| "busy" // a live turn absorbs the input as steering
	| "reply" // a quoted reply continues what it quotes — no check
	| "command" // /voice, /memory — settings commands own their roll
	| "fire" // a scheduled program landing in the DM
	| "first" // no current conversation exists yet
	| "check" // the follow-up check judged the burst
	| "fallback" // the check couldn't run — join current, answer the message
	| "manual";

export interface RollResult {
	conv: Conversation;
	rolled: boolean;
	decidedBy: RollDecidedBy;
	probability?: number;
}

export interface RollLane {
	current(): Conversation | null;
	mint(): Conversation;
	logs: {
		rolled: string;
		continued: string;
		fields: Record<string, unknown>;
		rolledFields: Record<string, unknown>;
	};
}

export interface RollDeps {
	store: ConversationStore;
	runtime: Pick<Runtime, "busy">;
	// Live read — a config save applies on the next message.
	gapMinutes: () => number;
	// Resolved per call (the client is built after the bot in the
	// composition root). undefined = no check available — join current.
	gate?: () => Pick<System1Client, "decide"> | undefined;
	now?: () => Date;
	// Interactive ceiling: the client's own 30s timeout is too long to
	// hold an operator's message. Passed into the client so primary +
	// backup abort within it; the outer deadline bounds a gate that
	// ignores the option.
	checkDeadlineMs?: number;
}

// Below p(follow-up) the burst starts a new subject and rolls.
export const FRESH_BELOW = 0.3;
const CHECK_DEADLINE_MS = 3_000;
const HEAD_CHARS = 2_000;
const OLDER_CHARS = 600;
const PREVIOUS_EXCHANGES = 4;

export const FOLLOW_UP_QUESTIONS: Record<string, System1Question> = {
	follow_up: {
		type: "noul",
		instructions:
			"The operator messaged their personal assistant after a quiet gap. Decide whether the new message continues the recent conversation or starts a new subject. `previous` lists the last exchanges, newest first.",
		criteria: {
			true: "The new message continues one of the previous exchanges: it refers back to one (a pronoun, ellipsis, or 'and also' that only makes sense with it), answers a question the assistant asked, or asks more about a subject they covered.",
			false:
				"The new message starts a new subject: it is understandable on its own and is not about any of the previous exchanges.",
		},
	},
};

// A fallback trigger, not a bug — typed so the catch can tell it from
// a real failure.
class RollDeadlineError extends Error {
	constructor() {
		super("follow-up check deadline");
	}
}

function laneRoll(
	lane: RollLane,
	from: Conversation | null,
	decidedBy: RollDecidedBy,
	gapMinutes: number | null,
	probability?: number,
): RollResult {
	const conv = lane.mint();
	const fields = {
		from: from?.id ?? null,
		to: conv.id,
		gapMinutes,
		decidedBy,
		...(probability !== undefined ? { probability } : {}),
	};
	log.info(lane.logs.rolled, { ...lane.logs.rolledFields, ...fields });
	return { conv, rolled: true, decidedBy, ...(probability !== undefined ? { probability } : {}) };
}

export type ManualRoll =
	| { kind: "rolled"; conv: Conversation }
	| { kind: "busy"; conv: Conversation }
	| { kind: "empty"; conv: Conversation };

export function rollLaneNow(
	deps: Pick<RollDeps, "store" | "runtime">,
	lane: RollLane,
): ManualRoll {
	const current = lane.current();
	if (current === null) return { kind: "rolled", conv: laneRoll(lane, null, "manual", null).conv };
	if (deps.runtime.busy(current.id)) return { kind: "busy", conv: current };
	if (
		deps.store.lastEntry(current.id, "user") === null &&
		deps.store.lastEntry(current.id, "assistant") === null
	) {
		return { kind: "empty", conv: current };
	}
	return { kind: "rolled", conv: laneRoll(lane, current, "manual", null).conv };
}

function laneContinued(
	lane: RollLane,
	conv: Conversation,
	decidedBy: RollDecidedBy,
	gapMinutes: number,
	probability?: number,
): RollResult {
	const fields = {
		conversation: conv.id,
		gapMinutes,
		decidedBy,
		...(probability !== undefined ? { probability } : {}),
	};
	log.info(lane.logs.continued, fields);
	return { conv, rolled: false, decidedBy, ...(probability !== undefined ? { probability } : {}) };
}

function elapsedMs(deps: RollDeps, conv: Conversation): number {
	const now = deps.now ? deps.now() : new Date();
	return now.getTime() - new Date(deps.store.lastActivityAt(conv.id)).getTime();
}

// Head-cut — the state carries the shape of the exchange, not a transcript.
export function projectRollText(parts: readonly Message["parts"][number][]): string {
	const refOf = (part: Extract<Message["parts"][number], { type: `data-${string}` }>) =>
		isObject(part.data) ? part.data : null;
	if (hasInlineParts(parts)) {
		const out = [proseOf(parts)];
		for (const part of parts) {
			if (part.type !== "data-attachment") continue;
			const ref = refOf(part);
			if (isInlinePart(part)) {
				if (typeof ref?.transcript === "string" && ref.transcript !== "") {
					out.push(`[voice: ${ref.transcript}]`);
				}
				continue;
			}
			if (typeof ref?.transcript === "string" && ref.transcript !== "") {
				out.push(`[voice: ${ref.transcript}]`);
			} else if (typeof ref?.mediaType === "string" && ref.mediaType.startsWith("image/")) {
				out.push("[photo]");
			} else {
				out.push(`[file: ${typeof ref?.filename === "string" ? ref.filename : "unnamed"}]`);
			}
		}
		return headOf(out.join("\n"), HEAD_CHARS);
	}
	const out: string[] = [];
	for (const part of parts) {
		if (part.type === "text") {
			out.push(part.text);
			continue;
		}
		if (part.type !== "data-attachment") continue;
		const ref = refOf(part);
		if (typeof ref?.transcript === "string" && ref.transcript !== "") {
			out.push(`[voice: ${ref.transcript}]`);
		} else if (typeof ref?.mediaType === "string" && ref.mediaType.startsWith("image/")) {
			out.push("[photo]");
		} else {
			out.push(`[file: ${typeof ref?.filename === "string" ? ref.filename : "unnamed"}]`);
		}
	}
	return headOf(out.join("\n"), HEAD_CHARS);
}

// A missing side is the rare all-assistant or unrenderable edge — it
// still reads "".
export function checkState(history: Message[], gapMinutes: number, burstText: string): string {
	const previous: Array<{ user: string; assistant: string }> = [];
	let pendingAssistant: string | null = null;
	for (let i = history.length - 1; i >= 0 && previous.length < PREVIOUS_EXCHANGES; i--) {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- i counts down from history.length - 1 to 0
		const m = history[i]!;
		if (m.role === "assistant") {
			if (pendingAssistant === null) pendingAssistant = projectRollText(m.parts);
			continue;
		}
		if (m.role !== "user") continue;
		previous.push({ user: projectRollText(m.parts), assistant: pendingAssistant ?? "" });
		pendingAssistant = null;
	}
	if (previous.length === 0) previous.push({ user: "", assistant: pendingAssistant ?? "" });
	return JSON.stringify({
		gapMinutes,
		previous: previous.map((exchange, index) =>
			index === 0
				? exchange
				: {
						user: headOf(exchange.user, OLDER_CHARS),
						assistant: headOf(exchange.assistant, OLDER_CHARS),
					},
		),
		next: headOf(burstText, HEAD_CHARS),
	});
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: Timer | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = after(ms, "rolling deadline", () => reject(new RollDeadlineError()));
	});
	return Promise.race([p, deadline]).finally(() => {
		if (timer !== undefined) timer.cancel();
	});
}

// Synchronous triggers never run the check — they roll or join by rule.
export function routeLane(
	deps: RollDeps,
	lane: RollLane,
	trigger: "reply" | "command" | "fire" | "current",
): RollResult {
	const current = lane.current();
	if (current === null) return laneRoll(lane, null, "first", null);
	if (deps.runtime.busy(current.id)) return { conv: current, rolled: false, decidedBy: "busy" };
	const elapsed = elapsedMs(deps, current);
	const gapMinutes = Math.floor(elapsed / 60_000);
	if (elapsed < deps.gapMinutes() * 60_000) {
		return { conv: current, rolled: false, decidedBy: "gap" };
	}
	switch (trigger) {
		case "reply":
			return laneContinued(lane, current, "reply", gapMinutes);
		case "command":
			return laneRoll(lane, current, "command", gapMinutes);
		case "fire":
			return laneRoll(lane, current, "fire", gapMinutes);
		case "current":
			return laneContinued(lane, current, "gap", gapMinutes);
	}
}

// Check failures fail open into current (the message still needs an
// answer); anything that isn't a System1Error or the deadline propagates.
export async function routeLaneMessage(
	deps: RollDeps,
	lane: RollLane,
	burstText: string,
	stillRouteable: () => boolean = () => true,
): Promise<RollResult> {
	const current = lane.current();
	if (current === null) return laneRoll(lane, null, "first", null);
	if (deps.runtime.busy(current.id)) return { conv: current, rolled: false, decidedBy: "busy" };
	const elapsed = elapsedMs(deps, current);
	const gapMinutes = Math.floor(elapsed / 60_000);
	if (elapsed < deps.gapMinutes() * 60_000) {
		return { conv: current, rolled: false, decidedBy: "gap" };
	}
	// No assistant reply yet — nothing to judge against, so join
	// without asking. Rolling here would orphan a fragment behind a
	// second "— new conversation —" marker. Cheap one-row probe first;
	// the full history is only needed once a reply exists to judge.
	if (deps.store.lastEntry(current.id, "assistant") === null) {
		return laneContinued(lane, current, "unanswered", gapMinutes);
	}
	const history = deps.store.history(current.id);
	const gate = deps.gate?.();
	if (gate === undefined) {
		log.warn("follow-up check", {
			...lane.logs.fields,
			conversation: current.id,
			ms: 0,
			kind: "no gate",
		});
		return laneContinued(lane, current, "fallback", gapMinutes);
	}
	const started = Date.now();
	const vanished = (): RollResult | null =>
		deps.store.get(current.id) === null && lane.current() === null
			? laneRoll(lane, null, "first", null)
			: null;
	let decision: System1Decision;
	try {
		decision = await withDeadline(
			gate.decide(checkState(history, gapMinutes, burstText), FOLLOW_UP_QUESTIONS, {
				timeoutMs: deps.checkDeadlineMs ?? CHECK_DEADLINE_MS,
			}),
			deps.checkDeadlineMs ?? CHECK_DEADLINE_MS,
		);
	} catch (err) {
		if (!(err instanceof System1Error) && !(err instanceof RollDeadlineError)) throw err;
		log.warn("follow-up check", {
			...lane.logs.fields,
			conversation: current.id,
			ms: Date.now() - started,
			kind: err instanceof System1Error ? err.kind : "deadline",
		});
		const afterFailedCheck = vanished();
		if (afterFailedCheck !== null) return afterFailedCheck;
		if (!stillRouteable()) {
			// Navigation may have moved the pin while the check ran.
			const pinned = lane.current();
			return { conv: pinned ?? current, rolled: false, decidedBy: "command" };
		}
		// The address can still have rolled while the failed check ran
		// — join the new current rather than answering the superseded one.
		const pinned = lane.current();
		if (pinned !== null && pinned.id !== current.id) {
			return laneContinued(lane, pinned, "gap", gapMinutes);
		}
		return laneContinued(lane, current, "fallback", gapMinutes);
	}
	const probability = decision.answers["follow_up"] ?? 1;
	const checkMs = Date.now() - started;
	const afterCheck = vanished();
	if (afterCheck !== null) {
		log.info("follow-up check", {
			...lane.logs.fields,
			conversation: current.id,
			probability,
			ms: checkMs,
			inputTokens: decision.inputTokens,
			cost: decision.cost,
			outcome: "vanished",
		});
		return afterCheck;
	}
	if (!stillRouteable()) {
		log.info("follow-up check superseded by navigation", {
			...lane.logs.fields,
			conversation: current.id,
			probability,
			ms: checkMs,
			inputTokens: decision.inputTokens,
			cost: decision.cost,
		});
		return { conv: lane.current() ?? current, rolled: false, decidedBy: "command", probability };
	}
	const fresh = probability < FRESH_BELOW;
	log.info("follow-up check", {
		...lane.logs.fields,
		conversation: current.id,
		probability,
		ms: checkMs,
		inputTokens: decision.inputTokens,
		cost: decision.cost,
		outcome: fresh ? "fresh" : "continue",
	});
	// A fire/command/burst can roll the address while the check ran —
	// join wherever the pin points now, never roll twice.
	const pinned = lane.current();
	if (pinned !== null && pinned.id !== current.id) {
		return laneContinued(lane, pinned, "gap", gapMinutes, probability);
	}
	// The pin didn't move, but the conversation may have gone busy or
	// absorbed fresh activity mid-check — a roll now would strand that
	// exchange on a stale fork.
	if (deps.runtime.busy(current.id)) {
		return { conv: current, rolled: false, decidedBy: "busy", probability };
	}
	if (elapsedMs(deps, current) < deps.gapMinutes() * 60_000) {
		return laneContinued(lane, current, "gap", gapMinutes, probability);
	}
	return fresh
		? laneRoll(lane, current, "check", gapMinutes, probability)
		: laneContinued(lane, current, "check", gapMinutes, probability);
}

function dmLane(deps: RollDeps, chatId: number): RollLane {
	return {
		current: () => deps.store.currentDm(chatId),
		mint: () => deps.store.rollDm(chatId, paths.workspace()),
		logs: {
			rolled: "dm rolled",
			continued: "dm continued past gap",
			fields: { chat: chatId },
			rolledFields: { address: formatAddress({ kind: "dm", chatId }) },
		},
	};
}

export function routeDm(
	deps: RollDeps,
	chatId: number,
	trigger: "reply" | "command" | "fire" | "current",
): RollResult {
	return routeLane(deps, dmLane(deps, chatId), trigger);
}

export async function routeDmMessage(
	deps: RollDeps,
	chatId: number,
	burstText: string,
	stillRouteable: () => boolean = () => true,
): Promise<RollResult> {
	return routeLaneMessage(deps, dmLane(deps, chatId), burstText, stillRouteable);
}
