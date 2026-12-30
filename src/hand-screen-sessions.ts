import { randomBytes, randomUUID } from "node:crypto";
import { actPoints, imagePointInBounds, sanitizeScreenReason } from "./hand-screens.ts";
import type { HandScreenObservation, HandScreenSnapshot, ScreenSize } from "./hand-screens.ts";
import type { HandReply, HandScreenActWire, HandServerFrame } from "./hand-protocol.ts";
import { log } from "./log.ts";
import { after } from "./timing.ts";
import type { Timer } from "./timing.ts";

export class HandScreenError extends Error {
	readonly code:
		| "unsupported"
		| "in-use"
		| "offline"
		| "unknown-hand"
		| "not-active"
		| "paused"
		| "ended"
		| "cancelled"
		| "connection-lost"
		| "bad-observation"
		| "out-of-range"
		| "no-session"
		| "timeout";

	readonly sessionId: string | null;

	constructor(code: HandScreenError["code"], message: string, sessionId: string | null = null) {
		super(message);
		this.name = "HandScreenError";
		this.code = code;
		this.sessionId = sessionId;
	}
}

export interface HandScreenStarted {
	sessionId: string;
	hand: string;
}

export type HandScreenDecisionResult =
	| { ok: true; state: "asking" | "active" | "paused" | "ended" }
	| { ok: false; reason: "stale" };

export interface HandScreenCallOptions {
	signal?: AbortSignal | undefined;
}

export interface HandScreenStartOptions extends HandScreenCallOptions {
	toolCallId?: string | undefined;
}

export interface HandScreenTarget {
	id: string;
	name: string;
}

export interface HandScreenSessionTiming {
	askMs: number;
	idleMs: number;
	totalMs: number;
	lookMs: number;
	actGraceMs: number;
}

export interface HandScreenSessionDeps {
	send(handId: string, frame: HandServerFrame): boolean;
	online(handId: string): boolean;
	timing: HandScreenSessionTiming;
	now?: (() => number) | undefined;
	conversationArchived?: ((conversationId: string) => boolean) | undefined;
}

export interface HandScreenSessions {
	start(
		hand: HandScreenTarget,
		conversationId: string,
		reason: string,
		options?: HandScreenStartOptions,
	): Promise<HandScreenStarted>;
	look(
		hand: HandScreenTarget,
		conversationId: string,
		monitor?: number,
		options?: HandScreenCallOptions,
	): Promise<HandScreenObservation>;
	act(
		hand: HandScreenTarget,
		conversationId: string,
		observationId: string,
		act: HandScreenActWire,
		options?: HandScreenCallOptions,
	): Promise<HandScreenObservation>;
	end(hand: HandScreenTarget, conversationId: string): Promise<void>;
	decide(
		handId: string,
		sessionId: string,
		action: "allow" | "deny" | "continue" | "stop",
	): HandScreenDecisionResult;
	current(handId: string): HandScreenSnapshot | null;
	attention(): HandScreenSnapshot[];
	version(): string;
	onState(handId: string, frame: Extract<HandReply, { type: "screen_state" }>): void;
	onResult(
		handId: string,
		frame: Extract<HandReply, { type: "screen_look_result" | "screen_act_result" }>,
	): void;
	onError(handId: string, id: string, message: string): void;
	onConnectionLost(handId: string, reason: string): void;
	conversationArchived(conversationId: string): boolean;
	conversationStopped(conversationId: string): boolean;
}

interface PendingScreenOp {
	kind: "look" | "act";
	resolve: (observation: HandScreenObservation) => void;
	reject: (err: Error) => void;
	removeAbort: () => void;
	deadlineTimer: Timer | null;
}

interface ScreenSession {
	sessionId: string;
	handId: string;
	handName: string;
	conversationId: string;
	reason: string;
	state: "asking" | "active" | "paused" | "ended";
	toolCallId: string | null;
	decision: { action: "allow" | "deny"; source: "pc" | "app" } | null;
	cause: string | null;
	createdAt: number;
	createdAtIso: string;
	askTimer: Timer | null;
	idleTimer: Timer | null;
	totalTimer: Timer | null;
	startWaiter: { resolve: (value: HandScreenStarted) => void; reject: (err: Error) => void } | null;
	pending: PendingScreenOp | null;
	observation: { id: string; size: ScreenSize } | null;
	observationUsed: boolean;
	observationDropped: boolean;
	removeAbort: (() => void) | null;
}

function screenEndMessage(cause: string): string {
	if (cause === "nobody answered") return "nobody answered";
	if (cause === "denied") return "the request was denied";
	return `screen session ended: ${cause}`;
}

function actDurationMs(act: HandScreenActWire): number {
	if (act.action === "wait") return act.ms;
	if (act.action === "type") return act.text.length;
	return 0;
}

export function createHandScreenSessions(deps: HandScreenSessionDeps): HandScreenSessions {
	const timing = deps.timing;
	const now = deps.now ?? Date.now;
	const screenCurrent = new Map<string, ScreenSession>();
	const screenEnded: HandScreenSnapshot[] = [];
	let screenVersionCounter = 0;

	function screenBump(): void {
		screenVersionCounter += 1;
	}

	function screenSnapshot(session: ScreenSession): HandScreenSnapshot {
		return {
			sessionId: session.sessionId,
			handId: session.handId,
			handName: session.handName,
			conversationId: session.conversationId,
			state: session.state,
			reason: session.reason,
			cause: session.cause,
			toolCallId: session.toolCallId,
			createdAt: session.createdAtIso,
		};
	}

	function screenClearTimers(session: ScreenSession): void {
		session.askTimer?.cancel();
		session.askTimer = null;
		session.idleTimer?.cancel();
		session.idleTimer = null;
		session.totalTimer?.cancel();
		session.totalTimer = null;
	}

	function clearPending(session: ScreenSession): PendingScreenOp | null {
		const pending = session.pending;
		session.pending = null;
		if (pending !== null) {
			pending.deadlineTimer?.cancel();
			pending.deadlineTimer = null;
			pending.removeAbort();
		}
		return pending;
	}

	function endScreen(
		session: ScreenSession,
		cause: string,
		opts: { sendStop?: boolean; pendingError?: Error; startError?: Error } = {},
	): void {
		if (session.state === "ended") return;
		session.state = "ended";
		session.cause = cause;
		screenClearTimers(session);
		if (session.removeAbort !== null) {
			session.removeAbort();
			session.removeAbort = null;
		}
		if (opts.sendStop === true) {
			deps.send(session.handId, { type: "screen_stop", sessionId: session.sessionId });
		}
		if (screenCurrent.get(session.handId) === session) screenCurrent.delete(session.handId);
		screenEnded.push(screenSnapshot(session));
		if (screenEnded.length > 20) screenEnded.shift();
		screenBump();
		log.info("hand screen end", {
			hand: session.handName,
			session: session.sessionId,
			cause,
		});
		const pending = clearPending(session);
		if (pending !== null) {
			pending.reject(
				opts.pendingError ??
					new HandScreenError(
						cause === "paused" ? "paused" : cause === "connection lost" ? "connection-lost" : "ended",
						screenEndMessage(cause),
					),
			);
		}
		const waiter = session.startWaiter;
		session.startWaiter = null;
		if (waiter !== null) {
			waiter.reject(
				opts.startError ??
					new HandScreenError(
						cause === "turn stopped" ? "cancelled" : "ended",
						screenEndMessage(cause),
						session.sessionId,
					),
			);
		}
	}

	function screenArmIdle(session: ScreenSession): void {
		session.idleTimer?.cancel();
		session.idleTimer = after(timing.idleMs, "hand screen idle timeout", () => {
			if (session.state === "ended") return;
			endScreen(session, "idle timeout", { sendStop: true });
		});
	}

	function screenTransitionActive(session: ScreenSession): void {
		const wasAsking = session.state === "asking";
		session.state = "active";
		if (wasAsking) {
			session.askTimer?.cancel();
			session.askTimer = null;
		}
		screenArmIdle(session);
		screenBump();
		const waiter = session.startWaiter;
		session.startWaiter = null;
		if (waiter !== null) waiter.resolve({ sessionId: session.sessionId, hand: session.handName });
	}

	function screenForCall(hand: HandScreenTarget, conversationId: string): ScreenSession {
		const session = screenCurrent.get(hand.id);
		if (session === undefined) {
			throw new HandScreenError("no-session", `no screen session is running on "${hand.name}"`);
		}
		if (session.conversationId !== conversationId) {
			throw new HandScreenError("in-use", "screen session is in use by another conversation");
		}
		if (deps.conversationArchived?.(conversationId) === true) {
			endScreen(session, "conversation archived", { sendStop: true });
			throw new HandScreenError("ended", screenEndMessage("conversation archived"));
		}
		return session;
	}

	function onConnectionLost(handId: string, reason: string): void {
		const session = screenCurrent.get(handId);
		if (session === undefined) return;
		const cause = reason === "revoked" ? "revoked" : "connection lost";
		const pending = session.pending;
		let pendingError: Error | undefined;
		if (pending !== null && pending.kind === "act") {
			pendingError = new HandScreenError(
				"connection-lost",
				"the connection to the hand was lost while acting; the action may have happened and must not be blindly repeated",
			);
		} else if (pending !== null) {
			pendingError = new HandScreenError("connection-lost", "the connection to the hand was lost");
		}
		endScreen(session, cause, {
			sendStop: false,
			...(pendingError === undefined ? {} : { pendingError }),
		});
	}

	function onState(handId: string, frame: Extract<HandReply, { type: "screen_state" }>): void {
		const session = screenCurrent.get(handId);
		if (session === undefined || session.sessionId !== frame.sessionId) return;
		if (frame.state === "asking") return;
		if (frame.state === "active") {
			if (session.state === "asking" && session.decision === null) {
				session.decision = { action: "allow", source: "pc" };
				log.info("hand screen decision", {
					hand: session.handName,
					session: session.sessionId,
					decision: "allow",
					source: "pc",
				});
				screenTransitionActive(session);
				return;
			}
			if (session.state === "paused") {
				session.state = "active";
				screenBump();
				log.info("hand screen continue", {
					hand: session.handName,
					session: session.sessionId,
					source: "pc",
				});
			}
			return;
		}
		if (frame.state === "paused") {
			if (session.state !== "active") return;
			session.state = "paused";
			if (session.observation !== null) {
				session.observationDropped = true;
			}
			session.observation = null;
			session.observationUsed = false;
			screenBump();
			log.info("hand screen pause", { hand: session.handName, session: session.sessionId });
			const pending = clearPending(session);
			if (pending !== null) {
				pending.reject(
					new HandScreenError(
						"paused",
						"the screen session is paused because the operator is using this computer",
					),
				);
			}
			return;
		}
		const cause = frame.cause ?? "ended";
		if (session.state === "asking" && session.decision === null && (cause === "denied" || cause === "stopped")) {
			session.decision = { action: "deny", source: "pc" };
			log.info("hand screen decision", {
				hand: session.handName,
				session: session.sessionId,
				decision: "deny",
				source: "pc",
			});
		}
		endScreen(session, cause, { sendStop: false });
	}

	function onResult(
		handId: string,
		frame: Extract<HandReply, { type: "screen_look_result" | "screen_act_result" }>,
	): void {
		const session = screenCurrent.get(handId);
		if (session === undefined || session.sessionId !== frame.sessionId) return;
		const pending = session.pending;
		if (pending === null) return;
		const expectedKind = frame.type === "screen_look_result" ? "look" : "act";
		if (pending.kind !== expectedKind) return;
		clearPending(session);
		const observationId = randomBytes(12).toString("hex");
		session.observation = { id: observationId, size: frame.size };
		session.observationUsed = false;
		session.observationDropped = false;
		pending.resolve({
			observationId,
			png: Buffer.from(frame.png, "base64"),
			size: frame.size,
			monitors: frame.monitors,
			scale: frame.scale,
		});
	}

	function onError(handId: string, id: string, message: string): void {
		const session = screenCurrent.get(handId);
		if (session === undefined || session.sessionId !== id) return;
		if (session.state === "asking") {
			endScreen(session, message, { sendStop: false });
			return;
		}
		const pending = clearPending(session);
		if (pending === null) return;
		pending.reject(new HandScreenError("ended", message));
	}

	return {
		async start(hand, conversationId, reason, options = {}) {
			if (options.signal?.aborted === true) {
				throw new HandScreenError("cancelled", "the turn was stopped");
			}
			if (screenCurrent.has(hand.id)) {
				throw new HandScreenError("in-use", "screen session is already in use");
			}
			if (deps.conversationArchived?.(conversationId) === true) {
				throw new HandScreenError("ended", screenEndMessage("conversation archived"));
			}
			const cleanReason = sanitizeScreenReason(reason);
			if (cleanReason === "") {
				throw new HandScreenError("ended", "a reason is required");
			}
			const sessionId = randomUUID();
			const created = now();
			const session: ScreenSession = {
				sessionId,
				handId: hand.id,
				handName: hand.name,
				conversationId,
				reason: cleanReason,
				state: "asking",
				toolCallId: options.toolCallId ?? null,
				decision: null,
				cause: null,
				createdAt: created,
				createdAtIso: new Date(created).toISOString(),
				askTimer: null,
				idleTimer: null,
				totalTimer: null,
				startWaiter: null,
				pending: null,
				observation: null,
				observationUsed: false,
				observationDropped: false,
				removeAbort: null,
			};
			screenCurrent.set(hand.id, session);
			screenBump();
			log.info("hand screen start", {
				hand: hand.name,
				session: sessionId,
				conversation: conversationId,
			});
			const started = new Promise<HandScreenStarted>((resolve, reject) => {
				session.startWaiter = { resolve, reject };
			});
			const signal = options.signal;
			if (signal !== undefined) {
				const onAbort = (): void => {
					if (session.state === "ended") return;
					endScreen(session, "turn stopped", { sendStop: true });
				};
				signal.addEventListener("abort", onAbort, { once: true });
				session.removeAbort = () => signal.removeEventListener("abort", onAbort);
			}
			session.askTimer = after(timing.askMs, "hand screen ask timeout", () => {
				endScreen(session, "nobody answered", { sendStop: true });
			});
			session.totalTimer = after(timing.totalMs, "hand screen total timeout", () => {
				endScreen(session, "time limit", { sendStop: true });
			});
			if (!deps.send(hand.id, { type: "screen_start", sessionId, reason: cleanReason })) {
				endScreen(session, "connection lost", { sendStop: false });
			}
			return await started;
		},

		async look(hand, conversationId, monitor, options = {}) {
			const session = screenForCall(hand, conversationId);
			if (session.state === "paused") {
				throw new HandScreenError(
					"paused",
					"the screen session is paused because the operator is using this computer",
				);
			}
			if (session.state !== "active") {
				throw new HandScreenError(
					"not-active",
					session.state === "asking"
						? "the screen request has not been answered yet"
						: "the screen session is not active",
				);
			}
			if (options.signal?.aborted === true) {
				throw new HandScreenError("cancelled", "the turn was stopped");
			}
			if (session.pending !== null) {
				throw new HandScreenError("not-active", "another screen operation is in progress");
			}
			if (!deps.online(session.handId)) {
				throw new HandScreenError("offline", `hand "${session.handName}" is offline`);
			}
			screenArmIdle(session);
			return await new Promise<HandScreenObservation>((resolve, reject) => {
				const pending: PendingScreenOp = {
					kind: "look",
					resolve,
					reject,
					removeAbort: () => {},
					deadlineTimer: null,
				};
				const signal = options.signal;
				if (signal !== undefined) {
					const onAbort = (): void => {
						if (session.pending !== pending) return;
						clearPending(session);
						reject(new HandScreenError("cancelled", "the turn was stopped"));
						endScreen(session, "turn stopped", { sendStop: true });
					};
					signal.addEventListener("abort", onAbort, { once: true });
					pending.removeAbort = () => signal.removeEventListener("abort", onAbort);
				}
				session.pending = pending;
				pending.deadlineTimer = after(timing.lookMs, "hand screen look deadline", () => {
					if (session.pending !== pending) return;
					endScreen(session, "timed out", {
						sendStop: true,
						pendingError: new HandScreenError("timeout", "the screen did not answer the look in time"),
					});
				});
				if (
					!deps.send(session.handId, {
						type: "screen_look",
						sessionId: session.sessionId,
						...(monitor === undefined ? {} : { monitor }),
					})
				) {
					clearPending(session);
					reject(new HandScreenError("connection-lost", "the connection to the hand was lost"));
					endScreen(session, "connection lost", { sendStop: false });
				}
			});
		},

		async act(hand, conversationId, observationId, act, options = {}) {
			const session = screenForCall(hand, conversationId);
			if (session.state === "paused") {
				throw new HandScreenError(
					"paused",
					"the screen session is paused because the operator is using this computer",
				);
			}
			if (session.state !== "active") {
				throw new HandScreenError(
					"not-active",
					session.state === "asking"
						? "the screen request has not been answered yet"
						: "the screen session is not active",
				);
			}
			if (session.observationDropped) {
				throw new HandScreenError(
					"bad-observation",
					"the screen was paused, so the last picture is stale; take a new look before acting",
				);
			}
			const observation = session.observation;
			if (
				observation === null ||
				observation.id !== observationId ||
				session.observationUsed
			) {
				throw new HandScreenError(
					"bad-observation",
					"observation_id is not the newest unused observation; take a look first",
				);
			}
			const points = actPoints(act);
			if (points.some((point) => !imagePointInBounds(point, observation.size))) {
				throw new HandScreenError("out-of-range", "point is outside the last returned image");
			}
			if (options.signal?.aborted === true) {
				throw new HandScreenError("cancelled", "the turn was stopped");
			}
			if (session.pending !== null) {
				throw new HandScreenError("not-active", "another screen operation is in progress");
			}
			if (!deps.online(session.handId)) {
				throw new HandScreenError("offline", `hand "${session.handName}" is offline`);
			}
			session.observationUsed = true;
			screenArmIdle(session);
			log.info("hand screen act", {
				hand: session.handName,
				session: session.sessionId,
				kind: act.action,
			});
			return await new Promise<HandScreenObservation>((resolve, reject) => {
				const pending: PendingScreenOp = {
					kind: "act",
					resolve,
					reject,
					removeAbort: () => {},
					deadlineTimer: null,
				};
				const signal = options.signal;
				if (signal !== undefined) {
					const onAbort = (): void => {
						if (session.pending !== pending) return;
						clearPending(session);
						reject(new HandScreenError("cancelled", "the turn was stopped"));
						endScreen(session, "turn stopped", { sendStop: true });
					};
					signal.addEventListener("abort", onAbort, { once: true });
					pending.removeAbort = () => signal.removeEventListener("abort", onAbort);
				}
				session.pending = pending;
				pending.deadlineTimer = after(
					timing.actGraceMs + actDurationMs(act),
					"hand screen act deadline",
					() => {
						if (session.pending !== pending) return;
						endScreen(session, "timed out", {
							sendStop: true,
							pendingError: new HandScreenError(
								"timeout",
								"the screen did not answer the action in time; the action may have happened and must not be blindly repeated",
							),
						});
					},
				);
				if (
					!deps.send(session.handId, {
						type: "screen_act",
						sessionId: session.sessionId,
						observationId,
						act,
					})
				) {
					clearPending(session);
					reject(
						new HandScreenError(
							"connection-lost",
							"the connection to the hand was lost while acting; the action may have happened and must not be blindly repeated",
						),
					);
					endScreen(session, "connection lost", { sendStop: false });
				}
			});
		},

		async end(hand, conversationId) {
			const session = screenForCall(hand, conversationId);
			deps.send(session.handId, { type: "screen_stop", sessionId: session.sessionId });
			endScreen(session, "ended", { sendStop: false });
		},

		decide(handId, sessionId, action) {
			const session = screenCurrent.get(handId);
			if (session === undefined || session.sessionId !== sessionId) {
				return { ok: false, reason: "stale" };
			}
			if (action === "allow" || action === "deny") {
				if (session.state !== "asking" || session.decision !== null) {
					return { ok: false, reason: "stale" };
				}
				session.decision = { action, source: "app" };
				log.info("hand screen decision", {
					hand: session.handName,
					session: session.sessionId,
					decision: action,
					source: "app",
				});
				if (action === "allow") {
					screenTransitionActive(session);
					deps.send(session.handId, {
						type: "screen_decide",
						sessionId,
						action: "allow",
					});
				} else {
					deps.send(session.handId, {
						type: "screen_decide",
						sessionId,
						action: "deny",
					});
					endScreen(session, "denied", { sendStop: false });
				}
				return { ok: true, state: session.state };
			}
			if (action === "continue") {
				if (session.state !== "paused") return { ok: false, reason: "stale" };
				session.state = "active";
				screenBump();
				log.info("hand screen continue", {
					hand: session.handName,
					session: session.sessionId,
					source: "app",
				});
				deps.send(session.handId, {
					type: "screen_decide",
					sessionId,
					action: "continue",
				});
				return { ok: true, state: "active" };
			}
			deps.send(session.handId, { type: "screen_stop", sessionId });
			endScreen(session, "stopped", { sendStop: false });
			return { ok: true, state: "ended" };
		},

		current(handId) {
			const session = screenCurrent.get(handId);
			return session === undefined ? null : screenSnapshot(session);
		},

		attention() {
			const current = [...screenCurrent.values()].map(screenSnapshot);
			const ended = screenEnded.map((item) => ({ ...item }));
			return [...ended, ...current].sort((a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.sessionId.localeCompare(b.sessionId),
			);
		},

		version() {
			return String(screenVersionCounter);
		},

		onState,
		onResult,
		onError,
		onConnectionLost,

		conversationArchived(conversationId) {
			let endedAny = false;
			for (const session of [...screenCurrent.values()]) {
				if (session.conversationId !== conversationId) continue;
				deps.send(session.handId, { type: "screen_stop", sessionId: session.sessionId });
				endScreen(session, "conversation archived", { sendStop: false });
				endedAny = true;
			}
			return endedAny;
		},

		conversationStopped(conversationId) {
			let endedAny = false;
			for (const session of [...screenCurrent.values()]) {
				if (session.conversationId !== conversationId) continue;
				deps.send(session.handId, { type: "screen_stop", sessionId: session.sessionId });
				endScreen(session, "turn stopped", { sendStop: false });
				endedAny = true;
			}
			return endedAny;
		},
	};
}
