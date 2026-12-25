// One module owns every marker spelling: a typo fails one schema
// instead of silently changing what reaches memory.

import { z } from "zod";
import { HANDOVER_PART } from "./handover-message.ts";
import { localTime } from "./local-time.ts";
import type { Message } from "./message.ts";

// Opens a program fire's machinery speech; the prefix is what
// isMachineryText matches on. #493-L18 — the occurrence names the
// schedule occurrence a late catch-up stands in for (absent on
// non-schedule triggers), and a coalesced count >1 says how many
// missed occurrences this one fire covers.
export function programFireTag(
	name: string,
	trigger: string,
	opts?: { occurrence?: Date | undefined; missed?: number | undefined },
): string {
	const extra =
		(opts?.occurrence !== undefined ? ` · occurrence: ${localTime(opts.occurrence.toISOString())}` : "") +
		(opts !== undefined && (opts.missed ?? 0) > 1 ? ` · coalesced: ${opts.missed}` : "");
	return `[program: ${name} · trigger: ${trigger}${extra}]`;
}

// Opens a delegation notice, same machinery-speech prefix rule; extra
// rides after the verdict, space-separated.
export function delegationNoticeTag(
	id: number,
	name: string,
	verdict: string,
	extra?: string,
): string {
	return `[delegation: #${id} ${name} · ${verdict}]${extra ? ` ${extra}` : ""}`;
}

// Opens a native-subagent settlement notice (design/agents.md →
// agent): the child's type and settlement status. The engine's notice
// text (agent-children.ts) must keep this exact prefix.
export function agentNoticeTag(type: string, status: string): string {
	return `[agent: ${type} · ${status}]`;
}

const goblinOrigin = z.object({ goblinOrigin: z.string().min(1) });

const LEGACY_MACHINERY_PREFIXES = [
	"[program: ",
	"[delegation: ",
	"[subagent: ",
	"[agent: ",
	"[project: ",
	"[watch #",
	"[desktop ",
	"The operator saved the API key for request ",
] as const;

const SCHEDULE_FIRE = /^\[program: [^\n]* · trigger: schedule(?: · [^\n]*)?\]/;

export function isScheduleFire(message: Message): boolean {
	const first = message.parts.find((part) => part.type === "text");
	return goblinOrigin.safeParse(message.metadata).success && first?.type === "text" && SCHEDULE_FIRE.test(first.text);
}

export function isMachineryText(text: string): boolean {
	return LEGACY_MACHINERY_PREFIXES.some((prefix) => text.startsWith(prefix));
}

export function isMachineryMessage(message: Message): boolean {
	if (goblinOrigin.safeParse(message.metadata).success) return true;
	if (message.parts.some((part) => part.type === HANDOVER_PART)) return true;
	const text = message.parts
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n");
	return isMachineryText(text);
}

// The id the compaction summary rides the model view under — a legibility
// label only, never a classification key: readers recognize the summary by
// its store-assigned boundary seq (#206), because client message ids are
// neither unique nor trusted and a client-chosen `compact-`-prefixed id is
// an ordinary client message.
export function compactionSummaryId(boundarySeq: number): string {
	return `compact-${boundarySeq}`;
}

// A recall block's id. Model-view fusion keys on positions, so the id
// only needs to be unique and legible.
export function memoryBlockId(anchorSeq: number): string {
	return `memory-${anchorSeq}`;
}

// The placeholder a corrupt history row degrades to — a note where a
// message was, never parsed back.
export function corruptRowId(seq: number): string {
	return `corrupt-${seq}`;
}
