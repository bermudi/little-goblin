import { log } from "../log.ts";
import type { MessageChunk } from "../message.ts";
import type { AdmittedMember, LiveWire } from "./admission.ts";

export type WireEnd =
	| { kind: "completed" }
	| { kind: "fenced"; shutdown?: true }
	| { kind: "error"; message: string };

export interface LiveSubscriber {
	onChunk(chunk: MessageChunk): void;
	onEnd(done: WireEnd): void;
}

export interface LiveChunks {
	startedAt: number;
	chunks: MessageChunk[];
	subscribers: Set<LiveSubscriber>;
	ended: boolean;
}

export function liveElapsed(live: LiveChunks, now = Date.now()): number {
	return Math.max(0, now - live.startedAt);
}

export function openLive(now = Date.now()): LiveChunks {
	return { startedAt: now, chunks: [], subscribers: new Set(), ended: false };
}

export function endLive(live: LiveChunks, done: WireEnd, convId: string): void {
	if (live.ended) return;
	live.ended = true;
	for (const sub of live.subscribers) {
		try {
			sub.onEnd(done);
		} catch (err) {
			live.subscribers.delete(sub);
			log.warn("subscriber onEnd failed — stream detached", err, {
				conversation: convId,
			});
		}
	}
	live.subscribers.clear();
}

export interface WireMember extends AdmittedMember {
	streamFailed?: boolean;
}

export type MemberSettlement = { kind: "fenced" } | { kind: "error"; message: string };

function replayWire(convId: string, turn: WireMember, live: LiveWire): void {
	if (turn.sink.delivery !== "stream") return;
	for (const c of live.chunks) {
		try {
			turn.sink.onStreamChunk(c);
		} catch (err) {
			turn.streamFailed = true;
			log.warn("sink onStreamChunk failed during replay — stream detached", err, {
				conversation: convId,
			});
			break;
		}
	}
}

export function emitChunk(
	convId: string,
	members: WireMember[],
	live: LiveChunks,
	chunk: MessageChunk,
): void {
	for (const m of members) {
		if (m.streamFailed === true) continue;
		try {
			if (m.sink.delivery === "stream") m.sink.onStreamChunk(chunk);
		} catch (err) {
			m.streamFailed = true;
			log.warn("sink onStreamChunk failed — stream detached", err, {
				conversation: convId,
			});
		}
	}
	live.chunks.push(chunk);
	for (const sub of live.subscribers) {
		try {
			sub.onChunk(chunk);
		} catch (err) {
			live.subscribers.delete(sub);
			log.warn("subscriber onChunk failed — stream detached", err, {
				conversation: convId,
			});
		}
	}
}

export function claimMembers<M extends WireMember>(
	convId: string,
	claim: () => M[],
	live: LiveWire,
	members: M[],
): M[] {
	const claimed = claim();
	members.push(...claimed);
	for (const m of claimed) replayWire(convId, m, live);
	return claimed;
}

export function joinMember<M extends WireMember>(
	convId: string,
	live: LiveWire,
	members: M[],
	member: M,
): void {
	members.push(member);
	replayWire(convId, member, live);
}
