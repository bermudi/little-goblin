// Read views over stored events: the causal history, the model-
// facing view cut at the compaction boundary with committed
// projections overlaid, full-text search, and context paging —
// plus the one projection write. Every reader here serves the
// stored rows; only modelEntries rewrites, and only in memory.

import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Message } from "./message.ts";
import { mentionName } from "./inline-parts.ts";
import { log } from "./log.ts";
import { corruptPlaceholder, parseEvent, projectionKey, ftsTerms, summaryMessage, toFtsQuery } from './conversation-events.ts';
import type { Compaction } from './conversation-events.ts';
import { spokenWords } from "./conversation-preview.ts";
import { corruptRowId, isMachineryMessage } from "./tags.ts";
import type { ConversationQueries } from "./conversation-queries.ts";
import { messageText } from "./memory/mod.ts";

export interface HistoryHit {
	conversationId: string;
	title: string | null;
	messageId: string;
	seq: number;
	role: string;
	text: string;
	createdAt: string;
}

export interface HistorySearchOptions {
	channelPrefix?: string;
	botId?: string;
	match?: "all" | "any";
	viewedBy?: string;
	wordStart?: boolean;
	demote?: (hit: HistoryHit) => boolean;
}

export type HistoryViewer = Pick<HistorySearchOptions, "channelPrefix" | "botId" | "viewedBy">;

export interface HistoryContextRow {
	seq: number;
	role: string;
	// The parsed stored event — tool calls included.
	message: Message;
	createdAt: string;
}

// The causal skeleton of one event: everything windowing, fold-mark
// placement and rateable-winner detection needs, without the payload.
export interface HistorySlimEntry {
	seq: number;
	anchorSeq: number | null;
	role: string;
	createdAt: string;
}

const attachmentRef = z.object({ filename: z.string().optional(), path: z.string().optional() });
const DISTINCTIVE_SHARE = 0.5;
const SEARCH_LIMIT_MAX = 50;
const DEMOTED_PAGE = 64;
const RERANK_PAGE = 512;
const MIN_WEIGHT = 1e-6;

interface RowHit {
	id: number;
	hit: HistoryHit;
}

interface WeighedTerm {
	term: string;
	rarity: number;
	weight: number;
}

type SearchScope = readonly [string | null, string | null, string | null, number, number | null, string];

function wordlessNames(message: Message): string {
	return message.parts.flatMap((part) => {
		if (part.type !== "data-attachment") return mentionName(part) ?? [];
		const ref = attachmentRef.safeParse(part.data).data;
		return [`[attachment: ${ref?.filename ?? ref?.path ?? "unnamed"}]`];
	}).join(" ");
}

export function makeConversationHistory(
	db: Database,
	queries: Pick<
		ConversationQueries,
		| "qHistory"
		| "qToolHistory"
		| "qHistoryCausal"
		| "qEventBySeq"
		| "qHistorySlim"
		| "qHistoryData"
		| "qMessageIds"
		| "qLastByRole"
		| "qProjections"
		| "qInsertProjection"
		| "qSearch"
		| "qSearchWords"
		| "qSearchCount"
		| "qMatching"
		| "qSearchable"
		| "qSaidBetween"
		| "qContext"
	>,
	getCompaction: (id: string) => Compaction | null,
) {
	const {
		qHistory,
		qToolHistory,
		qHistoryCausal,
		qEventBySeq,
		qHistorySlim,
		qHistoryData,
		qMessageIds,
		qLastByRole,
		qProjections,
		qInsertProjection,
		qSearch,
		qSearchWords,
		qSearchCount,
		qMatching,
		qSearchable,
		qSaidBetween,
		qContext,
	} = queries;

	// The message id is the only identity the client and the store share;
	// resolve it by decoding rows (the JSON envelope is not a column the
	// wire can address). Corrupt rows decode to null and simply never
	// match.
	function findEvent(
		id: string,
		messageId: string,
	): { seq: number; role: string; anchorSeq: number | null } | null {
		for (const row of qHistory.all(id)) {
			const message = parseEvent(id, row.seq, row.role, row.data);
			if (message !== null && message.id === messageId) {
				return { seq: row.seq, role: row.role, anchorSeq: row.anchor_seq };
			}
		}
		return null;
	}

	function messageEvent(id: string, messageId: string) {
		const found = findEvent(id, messageId);
		return found === null ? null : { seq: found.seq, role: found.role };
	}

	function* searchRows(match: string, scope: SearchScope, limit: number, query = qSearch): Generator<RowHit> {
		for (const r of query.iterate(...scope, match, limit)) {
			const message = parseEvent(r.cid, r.seq, r.role, r.data);
			if (message === null) continue;
			yield {
				id: r.id,
				hit: {
					conversationId: r.cid,
					title: r.title,
					messageId: message.id,
					seq: r.seq,
					role: r.role,
					text: spokenWords(message),
					createdAt: r.created_at,
				},
			};
		}
	}

	function rankedHits(match: string, scope: SearchScope, wanted: number, demote: HistorySearchOptions["demote"]) {
		const kept: RowHit[] = [];
		const demoted: RowHit[] = [];
		for (const row of searchRows(match, scope, demote ? -1 : wanted)) {
			if (demote?.(row.hit)) {
				if (demoted.length < SEARCH_LIMIT_MAX) demoted.push(row);
			} else {
				kept.push(row);
				if (kept.length === wanted) break;
			}
		}
		return { kept, demoted };
	}

	function findRepeats(match: string, scope: SearchScope, demote: HistorySearchOptions["demote"]) {
		const ids: number[] = [];
		const hits: RowHit[] = [];
		if (demote) {
			let seen = 0;
			for (const row of searchRows(match, scope, -1)) {
				if (demote(row.hit)) {
					ids.push(row.id);
					if (hits.length < SEARCH_LIMIT_MAX) hits.push(row);
				}
				if (++seen >= DEMOTED_PAGE && ids.length < seen / 2) break;
			}
		}
		return { ids, hits };
	}

	function weighTerms(unique: readonly string[], scope: SearchScope) {
		const searchable = qSearchable.get(...scope)?.n ?? 0;
		const terms = unique.flatMap((term): WeighedTerm[] => {
			const n = qSearchCount.get(...scope, term)?.n ?? 0;
			return n === 0 ? [] : [{
				term,
				rarity: Math.log(1 + searchable / n),
				weight: Math.max(MIN_WEIGHT, Math.log((searchable - n + 0.5) / (n + 0.5))),
			}];
		});
		const floor = Math.max(...terms.map((t) => t.rarity)) * DISTINCTIVE_SHARE;
		const common = terms.filter((t) => t.rarity < floor && t.weight > MIN_WEIGHT);
		return {
			distinctive: terms.filter((t) => t.rarity >= floor),
			support: common.toSorted((a, b) => b.rarity - a.rarity)[0],
		};
	}

	function byWeight(rows: readonly RowHit[], terms: readonly WeighedTerm[], repeatId: number | undefined): RowHit[] {
		const ids = JSON.stringify([...(repeatId === undefined ? [] : [repeatId]), ...rows.map((r) => r.id)]);
		const scores = new Map<number, number>();
		const shared = new Set<number>();
		for (const { term, weight } of terms) {
			const matches = qMatching.all(term, ids);
			const repeated = matches.some(({ id }) => id === repeatId);
			for (const { id } of matches) {
				scores.set(id, (scores.get(id) ?? 0) + weight);
				if (repeated) shared.add(id);
			}
		}
		return rows.toSorted((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) ||
			Number(shared.has(b.id)) - Number(shared.has(a.id)));
	}

	function relatedHits(query: string, scope: SearchScope, wanted: number, demote: HistorySearchOptions["demote"]): RowHit[] {
		const unique = [...new Set(ftsTerms(query.toLowerCase()))];
		if (unique.length < 2) return [];
		const repeats = findRepeats(unique.join(" OR "), scope, demote);
		const [prefix, bot, viewer, folded, split] = scope;
		const without = (ids: readonly number[]): SearchScope => [prefix, bot, viewer, folded, split, JSON.stringify(ids)];
		const rest = without(repeats.ids);
		const { distinctive, support } = weighTerms(unique, rest);
		if (distinctive.length === 0) return repeats.hits;
		const match = distinctive.map((t) => t.term).join(" OR ");
		const scored = support === undefined ? distinctive : [...distinctive, support];
		const { kept, demoted } = rankedHits(match, rest, scored.length === 1 ? wanted : RERANK_PAGE, demote);
		const found = byWeight(kept, scored, repeats.ids[0]);
		if (support !== undefined && found.length < wanted) {
			const seen = without([...repeats.ids, ...found.map(r => r.id), ...demoted.map(r => r.id)]);
			const extra = rankedHits(support.term, seen, wanted - found.length, demote);
			found.push(...extra.kept);
			demoted.push(...extra.demoted);
		}
		return [...found, ...repeats.hits, ...demoted];
	}

	function wordStartHits(query: string, scope: SearchScope, wanted: number): RowHit[] {
		const words = toFtsQuery(query, true);
		const stems = toFtsQuery(query);
		if (words === null || stems === null) return [];
		const found = [...searchRows(words, scope, wanted, qSearchWords)];
		if (found.length === wanted) return found;
		const [prefix, bot, viewer, folded, split] = scope;
		const unseen: SearchScope = [prefix, bot, viewer, folded, split, JSON.stringify(found.map((row) => row.id))];
		return [...found, ...searchRows(stems, unseen, wanted - found.length)];
	}

	function scopeFor({ channelPrefix, botId, viewedBy }: HistoryViewer): SearchScope {
		const fold = viewedBy === undefined ? null : getCompaction(viewedBy);
		return [channelPrefix ?? null, botId ?? null, viewedBy ?? null, fold?.boundarySeq ?? 0, fold?.split?.seq ?? null, "[]"];
	}

	function saidBetween(from: Date, before: Date, viewer: HistoryViewer = {}): HistoryHit[] {
		const said: HistoryHit[] = [];
		for (const r of qSaidBetween.iterate(...scopeFor(viewer), from.toISOString(), before.toISOString())) {
			const message = parseEvent(r.cid, r.seq, r.role, r.data);
			if (message === null || isMachineryMessage(message)) continue;
			const text = messageText(message).trim() || wordlessNames(message);
			if (text === "") continue;
			said.push({ conversationId: r.cid, title: r.title, messageId: message.id, seq: r.seq, role: r.role, text, createdAt: r.created_at });
		}
		return said;
	}

	function searchHistory(query: string, limit: number, options: HistorySearchOptions = {}): HistoryHit[] {
		const { demote } = options;
		const scope = scopeFor(options);
		const wanted = Math.max(1, Math.min(limit, SEARCH_LIMIT_MAX));
		const top = (rows: readonly RowHit[]) => rows.slice(0, wanted).map((r) => r.hit);
		if (options.wordStart === true) return top(wordStartHits(query, scope, wanted));
		if (options.match === "any") return top(relatedHits(query, scope, wanted, demote));
		const match = toFtsQuery(query);
		if (match === null) return [];
		const { kept, demoted } = rankedHits(match, scope, wanted, demote);
		return top([...kept, ...demoted]);
	}

	function eventContext(id: string, seq: number, window: number) {
		const w = Math.max(0, Math.min(window, 25));
		const rows: HistoryContextRow[] = [];
		for (const r of qContext.all(id, seq - w, seq + w)) {
			const message = parseEvent(id, r.seq, r.role, r.data);
			if (message === null) continue;
			rows.push({
				seq: r.seq,
				role: r.role,
				message,
				createdAt: r.created_at,
			});
		}
		return rows;
	}

	function history(id: string) {
		return historyEntries(id).map((e) => e.message);
	}

	function historyEntries(id: string) {
		return historyDetail(id).map((e) => ({ seq: e.seq, message: e.message }));
	}

	function toolHistoryEntries(id: string) {
		return detailFromRows(id, qToolHistory.all(id)).map((e) => ({ seq: e.seq, message: e.message }));
	}

	type RawRow = {
		seq: number;
		anchor_seq: number | null;
		role: string;
		data: string;
		created_at: string;
	};

	// Arrival order stays on disk; the causal sort puts each anchored
	// response right after its user event. Key = anchor ?? seq,
	// tiebreak = seq — an anchor always precedes its own seq.
	function causalOrder<T extends { seq: number; anchorSeq: number | null }>(rows: T[]): T[] {
		rows.sort((a, b) => {
			const ka = a.anchorSeq ?? a.seq;
			const kb = b.anchorSeq ?? b.seq;
			return ka - kb || a.seq - b.seq;
		});
		return rows;
	}

	function detailFromRows(id: string, raw: RawRow[]) {
		return causalOrder(
			raw.map((r) => ({
				seq: r.seq,
				anchorSeq: r.anchor_seq,
				createdAt: r.created_at,
				message: parseEvent(id, r.seq, r.role, r.data) ?? corruptPlaceholder(r.seq, r.role),
			})),
		);
	}

	function historyDetail(id: string) {
		return detailFromRows(id, qHistory.all(id));
	}

	// The whole transcript's causal skeleton — the paged reader's index.
	// No payloads cross the wire on this read.
	function historySlim(id: string): HistorySlimEntry[] {
		return causalOrder(
			qHistorySlim.all(id).map((r) => ({
				seq: r.seq,
				anchorSeq: r.anchor_seq,
				role: r.role,
				createdAt: r.created_at,
			})),
		);
	}

	// Payloads for one served window, causal-ordered like historyDetail.
	function historyData(id: string, seqs: readonly number[]) {
		if (seqs.length === 0) return [];
		return detailFromRows(id, qHistoryData.all(id, JSON.stringify(seqs)));
	}

	// Stored message ids for a seq set — corrupt rows name themselves
	// like corruptPlaceholder so the rating seam sees the same id either
	// way.
	function messageIdsForSeqs(id: string, seqs: readonly number[]): Map<number, string> {
		if (seqs.length === 0) return new Map();
		return new Map(
			qMessageIds
				.all(id, JSON.stringify(seqs))
				.map((r) => [r.seq, r.mid ?? corruptRowId(r.seq)]),
		);
	}

	// One-row reader for "what is the last <role> message?" callers —
	// the causal-last row, parsed alone instead of the whole history.
	function lastEntry(id: string, role: string) {
		const row = qLastByRole.get(id, role);
		if (row === null || row === undefined) return null;
		return {
			seq: row.seq,
			message: parseEvent(id, row.seq, row.role, row.data) ?? corruptPlaceholder(row.seq, row.role),
		};
	}

	function modelEntries(id: string) {
		const compaction = getCompaction(id);
		// Filter on the causal key: an anchored response to a compacted
		// user event has a high seq but an early causal position — it
		// belongs to the summarized span, not the tail. With a boundary
		// the cut is in SQL (qHistoryCausal); without one the full
		// causal view is the model view.
		const detail =
			compaction === null
				? historyDetail(id)
				: detailFromRows(id, qHistoryCausal.all(id, compaction.boundarySeq));
		// #403 split turns: the causal cut above drops the one event the
		// pointer half-folds (its causal key sits AT the boundary) — its
		// kept suffix is fetched by seq and spliced back at its causal
		// position, right after the summary, ahead of every event the SQL
		// kept (their causal keys are strictly greater). The slice keeps
		// the event's own id and metadata; read-time minting over the
		// immutable row is deterministic, so the view is byte-stable
		// across reopens like the summary's.
		if (compaction !== null && compaction.split !== null) {
			const split = compaction.split;
			const row = qEventBySeq.get(id, split.seq);
			if (row === null) {
				log.warn("split event missing from history — suffix not served", {
					conversation: id,
					seq: split.seq,
					part: split.part,
					boundary: compaction.boundarySeq,
				});
			} else {
				const message =
					parseEvent(id, row.seq, row.role, row.data) ?? corruptPlaceholder(row.seq, row.role);
				detail.unshift({
					seq: row.seq,
					anchorSeq: row.anchor_seq,
					createdAt: row.created_at,
					message: { ...message, parts: message.parts.slice(split.part) },
				});
			}
		}
		const entries = detail.map((e) => ({ seq: e.seq, message: e.message }));
		// Committed pruning projections overlay the model-facing view
		// only — parseEvent returns fresh objects, so mutating them
		// here can never touch the stored row or the readers that must
		// serve originals (history, context, search).
		const projections = qProjections.all(id);
		if (projections.length > 0) {
			const byPart = new Map(
				projections.map((p) => [projectionKey(p.seq, p.tool_call_id), p.replacement] as const),
			);
			for (const entry of entries) {
				for (const part of entry.message.parts) {
					const p = part as {
						type: string;
						toolCallId?: unknown;
						state?: unknown;
						output?: unknown;
					};
					if (
						!(p.type.startsWith("tool-") || p.type === "dynamic-tool") ||
						p.state !== "output-available" ||
						typeof p.toolCallId !== "string" ||
						typeof p.output !== "string"
					)
						continue;
					const replacement = byPart.get(projectionKey(entry.seq, p.toolCallId));
					if (replacement !== undefined) p.output = replacement;
				}
			}
		}
		return compaction === null
			? entries
			: [{ seq: compaction.boundarySeq, message: summaryMessage(compaction, id) }, ...entries];
	}

	function eventProjections(id: string) {
		return qProjections
			.all(id)
			.map((p) => ({ seq: p.seq, toolCallId: p.tool_call_id, replacement: p.replacement }));
	}

	function applyEventProjections(
		id: string,
		rows: {
			seq: number;
			toolCallId: string;
			replacement: string;
			routeKey: string;
			settingsHash: string;
		}[],
	) {
		const createdAt = new Date().toISOString();
		return db.transaction(() => {
			let inserted = 0;
			for (const r of rows) {
				inserted += qInsertProjection.run(
					id,
					r.seq,
					r.toolCallId,
					r.replacement,
					r.routeKey,
					r.settingsHash,
					createdAt,
				).changes;
			}
			return inserted;
		})();
	}

	return {
		messageEvent,
		searchHistory,
		saidBetween,
		eventContext,
		history,
		historyEntries,
		toolHistoryEntries,
		historyDetail,
		historySlim,
		historyData,
		messageIdsForSeqs,
		lastEntry,
		modelEntries,
		eventProjections,
		applyEventProjections,
	};
}
