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
import { frameCaption, parseFrameDescriptor } from "./tool-results.ts";
import type { FrameToolName } from "./tool-results.ts";
import type { ConversationStore } from "./conversation.ts";
import { projectionKey } from "./conversation-events.ts";
import { log } from "./log.ts";

// Projections carry route/settings scoping for cache-policy rows; frame
// stubs are not cache policy, so they use a fixed sentinel pair. The
// overlay and fork-copy paths key on (seq, tool_call_id) only.
const FRAME_ROUTE_KEY = "screenshot-frame";
const FRAME_SETTINGS_HASH = "screenshot-frame";

function framePartTool(part: unknown): FrameToolName | null {
	if (typeof part !== "object" || part === null) return null;
	const p = part as { type?: unknown; toolName?: unknown };
	if (p.type === "tool-screenshot" || (p.type === "dynamic-tool" && p.toolName === "screenshot")) {
		return "screenshot";
	}
	if (
		p.type === "tool-hand_screen" ||
		(p.type === "dynamic-tool" && p.toolName === "hand_screen")
	) {
		return "hand_screen";
	}
	return null;
}

function frameOutput(part: unknown): { output: string; toolCallId: string } | null {
	if (typeof part !== "object" || part === null) return null;
	if (!("state" in part) || part.state !== "output-available") return null;
	if (!("output" in part) || typeof part.output !== "string") return null;
	if (!("toolCallId" in part) || typeof part.toolCallId !== "string") return null;
	return { output: part.output, toolCallId: part.toolCallId };
}

function frameStubText(tool: FrameToolName): string {
	return tool === "hand_screen"
		? "[frame omitted — a newer hand_screen frame superseded it; call hand_screen for a fresh view]"
		: "[frame omitted — a newer screenshot superseded it; call screenshot for a fresh view]";
}

export function stubbedFrameText(texts: readonly string[], tool: FrameToolName = "screenshot"): string {
	return [...texts, frameStubText(tool)].join("\n");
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
	if (conv === null) return 0;
	const computerChild = conv.agentType === COMPUTER_AGENT_TYPE.name;
	const detail = store.historyDetail(convId);
	const boundary = store.getCompaction(convId)?.boundarySeq ?? null;
	const projected = new Set(
		store.eventProjections(convId).map((p) => projectionKey(p.seq, p.toolCallId)),
	);
	const frames: { seq: number; toolCallId: string; output: string; tool: FrameToolName }[] = [];
	for (const entry of detail) {
		if (boundary !== null && (entry.anchorSeq ?? entry.seq) <= boundary) continue;
		for (const part of entry.message.parts) {
			const tool = framePartTool(part);
			if (tool === null) continue;
			if (tool === "screenshot" && !computerChild) continue;
			const frame = frameOutput(part);
			if (frame === null) continue;
			frames.push({
				seq: entry.seq,
				toolCallId: frame.toolCallId,
				output: frame.output,
				tool,
			});
		}
	}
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
		const parsed = parseFrameDescriptor(frame.output);
		const tool = parsed?.tool ?? frame.tool;
		rows.push({
			seq: frame.seq,
			toolCallId: frame.toolCallId,
			replacement: stubbedFrameText([descriptorCaption(frame.output)], tool),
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
