// The spin-off/branch copy: forkToApp copies model state into a fresh
// app conversation in one transaction — events verbatim, the latest
// compaction pointer, every memory_contexts row, committed projections
// with their pruning markers retargeted. Pure move from conversation.ts.

import type { Database } from "bun:sqlite";
import type { BotStore } from "./bots.ts";
import { appAddress, formatAddress } from "./conversation-address.ts";
import type { ConversationQueries, Row } from "./conversation-queries.ts";
import type { ConversationMetaPatch, ModelSettings } from "./conversation-settings.ts";
import { modelSettingsSchema } from "./conversation-settings.ts";
import { retargetPruningMarker } from "./pruning-marker.ts";
import { copyRawToolResults } from "./raw-tool-results.ts";
import { ensureSourcesSchema } from "./sources.ts";

// toConversation arrives as a dep, not an import: conversation-read sits
// inside the frozen import-cycle cluster, and importing it — even as a
// type — would pull this module in (import-cycles.test.ts). The factory
// is generic over the mapped shape for the same reason.
export function makeConversationFork<TConversation>(
	db: Database,
	queries: Pick<
		ConversationQueries,
		| "qGet"
		| "qInsertConv"
		| "qAllEvents"
		| "qEventsThrough"
		| "qInsertEvent"
		| "qCompaction"
		| "qInsertCompaction"
		| "qContextsFor"
		| "qContextsThrough"
		| "qInsertContext"
		| "qAllProjections"
		| "qProjectionsThrough"
		| "qInsertProjection"
	>,
	applyPatch: (id: string, patch: ConversationMetaPatch) => void,
	toConversation: (r: Row) => TConversation,
	bots: Pick<BotStore, "membership" | "attachSideChat">,
) {
	ensureSourcesSchema(db);
	const {
		qGet,
		qInsertConv,
		qAllEvents,
		qEventsThrough,
		qInsertEvent,
		qCompaction,
		qInsertCompaction,
		qContextsFor,
		qContextsThrough,
		qInsertContext,
		qAllProjections,
		qProjectionsThrough,
		qInsertProjection,
	} = queries;
	const qSourceMark = db.query<{
		outside_mark_seq: number | null;
		outside_mark_origins: string | null;
		sources_tracked: number;
	}, [string]>(
		"SELECT outside_mark_seq, outside_mark_origins, sources_tracked FROM conversations WHERE id = ?",
	);

	function forkToApp(
		fromId: string,
		appId: string,
		defaultCwd: string,
		title: string | null,
		defaults?: ModelSettings,
		opts?: {
			throughSeq?: number;
			projectId?: string | null;
			// A branch copies a real title; a spin-off's provisional name
			// stays implicit so the retitle path can improve it.
			titleImplicit?: boolean;
		},
	) {
		return db.transaction(() => {
			const id = formatAddress(appAddress(appId));
			const through = opts?.throughSeq;
			qInsertConv.run(id, 0, null, defaultCwd, new Date().toISOString());
			db.run(
				"UPDATE conversations SET copied_from = (SELECT COALESCE(copied_from, id) FROM conversations WHERE id = ?) WHERE id = ?",
				[fromId, id],
			);
			// The memory opt-out is copied state — an excluded DM's text
			// stays unsearchable and unretained in the fork too. A
			// gate-written exclusion keeps its marker so the fork lifts
			// with the same project re-open the source would.
			const source = qGet.get(fromId);
			const sourceMark = qSourceMark.get(fromId);
			if (sourceMark === null || sourceMark === undefined) {
				throw new Error(`conversation ${fromId} missing source provenance during fork`);
			}
			const markWasCopied =
				sourceMark.outside_mark_seq !== null &&
				(through === undefined || sourceMark.outside_mark_seq <= through);
			if (markWasCopied) {
				db.run(
					"UPDATE conversations SET outside_mark_seq = ?, outside_mark_origins = ? WHERE id = ?",
					[sourceMark.outside_mark_seq, sourceMark.outside_mark_origins, id],
				);
			}
			if (sourceMark.sources_tracked !== 1) {
				db.run("UPDATE conversations SET sources_tracked = 0 WHERE id = ?", [id]);
			}
			if (source?.fixed_workdir != null) {
				db.run("UPDATE conversations SET fixed_workdir = ?, cwd = ? WHERE id = ?", [
					source.fixed_workdir, source.fixed_workdir, id,
				]);
			}
			const bot = bots.membership(fromId);
			if (bot !== null) bots.attachSideChat(id, bot.botId);
			applyPatch(id, {
				...(title === null ? {} : { title }),
				titleImplicit: title === null ? true : (opts?.titleImplicit ?? true),
				memoryExcluded: source?.memory_excluded === 1,
				...(source?.memory_excluded_by_project === 1
					? { memoryExcludedByProject: true }
					: {}),
				...(defaults === undefined ? {} : modelSettingsSchema.parse(defaults)),
			});
			if (opts?.projectId !== undefined && opts.projectId !== null) {
				const bound = db.run("UPDATE conversations SET project_id = ? WHERE id = ?", [
					opts.projectId,
					id,
				]);
				if (bound.changes !== 1) throw new Error(`conversation ${id} project bind failed`);
			}
			// The FTS triggers fire on these inserts — correct: the app
			// pool's search should see the copied exchange.
			const events =
				through === undefined ? qAllEvents.all(fromId) : qEventsThrough.all(fromId, through);
			for (const e of events) {
				qInsertEvent.run(
					id,
					e.seq,
					e.role,
					e.data,
					e.anchor_seq,
					e.created_at,
					bot === null ? e.memory_eligible : 0,
				);
			}
			db.run(
				`UPDATE conversations SET read_seq = COALESCE(
					(SELECT MAX(seq) FROM events WHERE conversation_id = conversations.id), 0
				) WHERE id = ?`,
				[id],
			);
			// Only the latest pointer copies — it alone steers the model
			// view — and its eligibility with it: the fork's memory-bound
			// view must match the source's. A branch drops a pointer whose
			// boundary lies past its cut: the summary would describe events
			// the branch does not hold. Equality keeps it — the pointer
			// folds the inclusive prefix (causal position ≤ boundary),
			// which is exactly what the branch holds at that cut. The split
			// columns copy with the row (#403): the event copy is causal,
			// so whenever boundary_seq ≤ through the split event is copied
			// too — its causal key is ≤ the boundary — and the branch's
			// view serves the same sliced suffix as the source's.
			const compaction = qCompaction.get(fromId);
			if (compaction !== null && (through === undefined || compaction.boundary_seq <= through)) {
				qInsertCompaction.run(
					id,
					compaction.boundary_seq,
					compaction.summary,
					bot === null ? compaction.summary_eligible : 0,
					compaction.tokens_before,
					compaction.model,
					compaction.created_at,
					compaction.tail_events,
					compaction.split_seq,
					compaction.split_part,
				);
				db.run(
					`INSERT OR IGNORE INTO source_records(kind, key, sha256, trust, origins, conversation, created_at)
					 SELECT kind, ?, sha256, trust, origins, ?, created_at
					 FROM source_records WHERE kind = 'prompt' AND key = ?`,
					[
						`compaction:${id}:${compaction.boundary_seq}`,
						id,
						`compaction:${fromId}:${compaction.boundary_seq}`,
					],
				);
			}
			for (const c of through === undefined
				? qContextsFor.all(fromId)
				: qContextsThrough.all(fromId, through)) {
				qInsertContext.run(id, c.anchor_seq, c.content, c.source_ids, c.created_at);
			}
			// Committed projections ride along — the fork's model view
			// replays the same markers, and the events they overlay came
			// through the copy above untouched. One rewrite: the marker's
			// recovery address names the source id, so point it at the
			// fork or recovery would read another conversation's events
			// (refused for an excluded fork) and die with the source.
			const projections =
				through === undefined
					? qAllProjections.all(fromId)
					: qProjectionsThrough.all(fromId, through);
			for (const p of projections) {
				qInsertProjection.run(
					id,
					p.seq,
					p.tool_call_id,
					retargetPruningMarker(p.replacement, p.seq, p.tool_call_id, fromId, id),
					p.route_key,
					p.settings_hash,
					p.created_at,
				);
			}
			copyRawToolResults(db, fromId, id);
			const created = qGet.get(id);
			if (!created) throw new Error(`conversation ${id} insert failed`);
			return toConversation(created);
		})();
	}

	return { forkToApp };
}
