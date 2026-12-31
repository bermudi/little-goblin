import { STEER_PART, steerPartDataSchema } from "../../../src/agent/steer-parts.ts";

export interface SteerMarker {
	messageId: string;
	at: string;
}

export interface SteerPartShape {
	type: string;
	data?: unknown;
}

export function parseSteerMarker(part: SteerPartShape): SteerMarker | null {
	if (part.type !== STEER_PART) return null;
	const parsed = steerPartDataSchema.safeParse(part.data);
	return parsed.success ? parsed.data : null;
}

export function replySteerMarkers(parts: readonly SteerPartShape[]): SteerMarker[] {
	const markers: SteerMarker[] = [];
	for (const part of parts) {
		const marker = parseSteerMarker(part);
		if (marker !== null) markers.push(marker);
	}
	return markers;
}

export function splitReply<T extends SteerPartShape>(parts: T[]): {
	segments: T[][];
	markers: SteerMarker[];
} {
	if (!parts.some((part) => part.type === STEER_PART)) {
		return { segments: [parts], markers: [] };
	}
	const segments: T[][] = [[]];
	const markers: SteerMarker[] = [];
	for (const part of parts) {
		if (part.type === STEER_PART) {
			const marker = parseSteerMarker(part);
			if (marker === null) continue;
			markers.push(marker);
			segments.push([]);
			continue;
		}
		const current = segments[segments.length - 1];
		if (current !== undefined) current.push(part);
	}
	return { segments, markers };
}

export function segmentDraws(parts: readonly SteerPartShape[]): boolean {
	return parts.some((part) => part.type !== "step-start");
}

export function continuedDurationMs(at: string, nextAt: string | null | undefined): number | null {
	if (nextAt === null || nextAt === undefined || nextAt === "") return null;
	const start = Date.parse(at);
	const end = Date.parse(nextAt);
	if (Number.isNaN(start) || Number.isNaN(end)) return null;
	const ms = end - start;
	return ms < 0 ? null : ms;
}
