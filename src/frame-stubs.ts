// Screenshot frame stubs (issue #606): a screenshot tool output is a
// small JSON descriptor whose model-facing form rehydrates a PNG from
// its durable path. Frames are heavy — once a newer one exists, older
// ones must not ride every later request. This sweep keeps the newest
// frame live and commits a deterministic text stub for the rest through
// the same event-projection machinery cache pruning uses: the stored
// event is untouched (history and history_search still recover the
// descriptor), only the model-facing view is overlaid.
//
// Unlike cache pruning this is unconditional media hygiene, not a cache
// policy — it runs for every computer-type child conversation at the
// between-turn seam (runtime pruneBetweenTurns). Within a turn the
// prepareStep stub (turn/stream.ts) covers the same ground per step.

import { COMPUTER_AGENT_TYPE } from "./agent-types.ts";
import { frameCaption, parseFrameDescriptor } from "./agent/tools/computer.ts";
import type { ConversationStore } from "./conversation.ts";
import { projectionKey } from "./conversation-events.ts";
import { log } from "./log.ts";

// Projections carry route/settings scoping for cache-policy rows; frame
// stubs are not cache policy, so they use a fixed sentinel pair. The
// overlay and fork-copy paths key on (seq, tool_call_id) only.
const FRAME_ROUTE_KEY = "screenshot-frame";
const FRAME_SETTINGS_HASH = "screenshot-frame";

function isScreenshotPart(part: unknown): part is {
	type: string;
	toolCallId?: unknown;
	toolName?: unknown;
	state?: unknown;
	output?: unknown;
} {
	if (typeof part !== "object" || part === null) return false;
	const p = part as { type?: unknown; toolName?: unknown };
	return (
		p.type === "tool-screenshot" ||
		(p.type === "dynamic-tool" && p.toolName === "screenshot")
	);
}

const SUPERSEDED_FRAME_STUB =
	"[frame omitted — a newer screenshot superseded it; call screenshot for a fresh view]";

export function stubbedFrameText(texts: readonly string[]): string {
	return [...texts, SUPERSEDED_FRAME_STUB].join("\n");
}

function descriptorCaption(descriptor: string): string {
	const frame = parseFrameDescriptor(descriptor);
	return frame === null ? descriptor : frameCaption(frame);
}

// Commit text stubs for every screenshot output except the newest in
// the conversation. Returns the number of projections inserted (0 when
// there is nothing to stub or everything was already projected).
export function sweepScreenshotFrames(store: ConversationStore, convId: string): number {
	const conv = store.get(convId);
	// Only computer-type children can hold a desktop-bound screenshot
	// tool — every other conversation skips the history scan entirely.
	if (conv === null || conv.agentType !== COMPUTER_AGENT_TYPE.name) return 0;
	const detail = store.historyDetail(convId);
	const boundary = store.getCompaction(convId)?.boundarySeq ?? null;
	const projected = new Set(
		store.eventProjections(convId).map((p) => projectionKey(p.seq, p.toolCallId)),
	);
	const frames: { seq: number; toolCallId: string; output: string }[] = [];
	for (const entry of detail) {
		if (boundary !== null && (entry.anchorSeq ?? entry.seq) <= boundary) continue;
		for (const part of entry.message.parts) {
			if (!isScreenshotPart(part)) continue;
			const p = part;
			if (
				p.state !== "output-available" ||
				typeof p.output !== "string" ||
				typeof p.toolCallId !== "string"
			)
				continue;
			frames.push({ seq: entry.seq, toolCallId: p.toolCallId, output: p.output });
		}
	}
	// The newest frame stays live — it is the one the model can still
	// act on. Everything older becomes a stub.
	if (frames.length < 2) return 0;
	const rows: {
		seq: number;
		toolCallId: string;
		replacement: string;
		routeKey: string;
		settingsHash: string;
	}[] = [];
	for (const frame of frames.slice(0, -1)) {
		const key = projectionKey(frame.seq, frame.toolCallId);
		if (projected.has(key)) continue;
		projected.add(key);
		rows.push({
			seq: frame.seq,
			toolCallId: frame.toolCallId,
			replacement: stubbedFrameText([descriptorCaption(frame.output)]),
			routeKey: FRAME_ROUTE_KEY,
			settingsHash: FRAME_SETTINGS_HASH,
		});
	}
	if (rows.length === 0) return 0;
	// Synchronous commit — the next model request must already read the
	// projected view (same durability invariant as cache pruning).
	const inserted = store.applyEventProjections(convId, rows);
	if (inserted > 0) {
		log.info("screenshot frames stubbed", {
			conversation: convId,
			parts: inserted,
			keptLatest: true,
		});
	}
	return inserted;
}
