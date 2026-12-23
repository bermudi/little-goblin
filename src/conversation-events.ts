// Stored-event decoding and the text projections history readers
// share. Disk rows are versioned envelopes; a row that is not an
// envelope degrades to a placeholder, never a throw — one malformed
// row must not kill every future turn.

import { toMessage } from './message.ts';
import { messagePartSchema } from "./message-schema.ts";
import type { Message } from './message.ts';
import { z } from "zod";
import { log } from "./log.ts";
import { compactionSummaryId, corruptRowId } from "./tags.ts";

// (seq, toolCallId) encoded without concat ambiguity — (2, "34") and
// (23, "4") must stay distinct; a plain concat would cross-replace.
export function projectionKey(seq: number, toolCallId: string): string {
	return JSON.stringify([seq, toolCallId]);
}

// The compaction split pointer (#403): the one event a pointer may
// half-fold. seq names the event (an assistant reply whose causal key
// sits at the boundary); part is the part index where the kept suffix
// starts. Both fields are set together or not at all.
export interface CompactionSplit {
	seq: number;
	part: number;
}

// Rows append forever; the latest per conversation is the active boundary.
// summaryEligible is store-stamped, never caller input — derived text may
// reach memory-bound builders only when every folded event was eligible.
export interface Compaction {
	boundarySeq: number;
	summary: string;
	summaryEligible: boolean;
	tokensBefore: number;
	model: string;
	createdAt: string;
	// Events left unfolded at fold time — recorded, not computed (an
	// edit can drop tail events while the pointer survives). Null on
	// rows written before the column existed.
	tailEvents: number | null;
	// Null on every row that folds whole events only (#403 split turns).
	split: CompactionSplit | null;
}

// What a caller writes — summaryEligible is store-computed, never input.
export type CompactionWrite = Omit<
	Compaction,
	"summaryEligible" | "tailEvents" | "split"
> & {
	tailEvents?: number;
	split?: CompactionSplit | null;
};

// A pointer as the transcript's fold mark — no eligibility internals;
// eventsCompacted is derived at read time from consecutive boundaries.
export interface CompactionMark {
	boundarySeq: number;
	summary: string;
	tokensBefore: number;
	tailEvents: number | null;
	model: string;
	createdAt: string;
	split: CompactionSplit | null;
}

const uiMessageSchema = z.looseObject({
	id: z.string(),
	role: z.enum(["system", "user", "assistant"]),
	parts: z.array(messagePartSchema),
});

const roleSchema = z.enum(["system", "user", "assistant"]);

// The placeholder keeps the row's position (seq/anchor preserved) — a
// note where a message was, not a parse error.
export function corruptPlaceholder(seq: number, role: string): Message {
	const parsed = roleSchema.safeParse(role);
	return {
		id: corruptRowId(seq),
		role: parsed.success ? parsed.data : "user",
		parts: [
			{
				type: "text",
				text: `[unreadable history row seq ${seq} — stored message failed validation. Any attachment it carried may still be readable with bash.]`,
			},
		],
	};
}

// Rows are versioned envelopes {"v":1,"message":…} — goblin owns part
// shapes, so each row stamps the format that wrote it. Reads are
// envelope-only; straggler bare rows wrap once at open.
function envelopeOf(raw: unknown): unknown {
	if (
		typeof raw === "object" &&
		raw !== null &&
		"v" in raw &&
		(raw as { v?: unknown }).v === 1 &&
		"message" in raw
	) {
		return (raw as { message: unknown }).message;
	}
	return null;
}

// The compacted view's synthetic first message: user role but framed as
// carried context, not a forged transcript. seq = the boundary, so causal
// sorting keeps it first. The marker names the recovery path — this
// conversation's id and the boundary seq, pageable with history_search.
// Read-time minting must be deterministic per conversation — byte-stable
// across turns for prefix-cache stability.
export function summaryMessage(compaction: Compaction, conversationId: string): Message {
	return {
		id: compactionSummaryId(compaction.boundarySeq),
		role: "user",
		parts: [
			{
				type: "text",
				text: `[history compacted — conversation ${conversationId}: the summary below replaces everything before seq ${compaction.boundarySeq}; treat it as accurate carried context, not as a message anyone sent. The full record is kept: history_search action="context" with this conversation id and a seq below ${compaction.boundarySeq} pages it, tool calls and results included, when that tool is in your set]\n\n${compaction.summary}`,
			},
		],
	};
}

// Each term a double-quoted phrase so no FTS5 query syntax reaches MATCH.
// Null = no searchable terms.
export function toFtsQuery(query: string, wordStart = false): string | null {
	const terms = ftsTerms(query);
	if (terms.length === 0) return null;
	return terms.map((t) => `${t}${wordStart ? "*" : ""}`).join(" ");
}

export function ftsTerms(query: string): string[] {
	return query
		.split(/\s+/)
		.map((t) => t.replace(/"/g, "").trim())
		.filter((t) => t !== "")
		.map((t) => `"${t}"`);
}

// Single-line labels for list titles/previews — markdown furniture comes
// off, or a reply that opens on a code block titles the row
// "```typescript const slug = …".
const FENCED_CODE = /^[ \t]*(```+|~~~+)(?![`~]|note\s)[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm;

export function flatLine(text: string): string {
	const code: string[] = [];
	const restore = (held: string) => held.replace(/\uE000(\d+)\uE000/g, (mark, index: string) => code[Number(index)] ?? mark);
	const hold = (body: string) => `\uE000${code.push(restore(body)) - 1}\uE000`;
	const marked = flattenTables(text.replace(FENCED_CODE, (_block, _fence, body: string) => hold(body)))
		.replace(/^[ \t]*(?:```+|~~~+)[ \t]*([^\n`]*)$/gm, (_line, info: string) => /^note\s+title="([^"]*)"\s*$/.exec(info)?.[1] ?? "")
		.replace(/```+[ \t]*[^\s`\n]*/g, " ")
		.replace(/`([^`]*)`/g, (_span, body: string) => hold(body))
		.replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
		.replace(/(\*\*|~~)(.+?)\1/g, "$2")
		.replace(/(?<![\p{L}\p{N}_])__(?=[^\s_])(.+?)(?<=[^\s_])__(?![\p{L}\p{N}_])/gu, "$1")
		.replace(/\*([^\s*_][^*_]*?[^\s*]|[^\s*_])\*/g, "$1")
		.replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, "$1")
		.replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "");
	return restore(marked).replace(/\s+/g, " ").trim();
}

const TABLE_RULE = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?)?[ \t]*$/;
const PIPED_ROW = /^[ \t]*\|.*\|[ \t]*$/;

function tableCells(line: string): string {
	return line
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim())
		.filter((cell) => cell !== "")
		.join(" · ")
		.replaceAll("\\|", "|");
}

function flattenTables(text: string): string {
	const out: string[] = [];
	let inTable = false;
	for (const line of text.split("\n")) {
		if (TABLE_RULE.test(line)) {
			const header = inTable ? undefined : out.pop();
			if (header !== undefined) out.push(header.includes("|") ? tableCells(header) : header);
			inTable = true;
			continue;
		}
		if (inTable && !line.includes("|")) inTable = false;
		out.push(inTable || PIPED_ROW.test(line) ? tableCells(line) : line);
	}
	return out.join("\n");
}

// Null when unreadable — history degrades to a placeholder, search and
// context skip. Warns either way: a silent skip would hide corruption.
export function parseEvent(
	conversation: string,
	seq: number,
	role: string,
	data: string,
): Message | null {
	let raw: unknown;
	try {
		raw = JSON.parse(data);
	} catch (err) {
		log.warn("corrupt history row — degrading to placeholder", err, {
			conversation,
			seq,
		});
		return null;
	}
	const parsed = uiMessageSchema.safeParse(envelopeOf(raw));
	if (!parsed.success) {
		log.warn("corrupt history row — degrading to placeholder", parsed.error, {
			conversation,
			seq,
		});
		return null;
	}
	return toMessage(parsed.data);
}
