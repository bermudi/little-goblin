// The conversation store's prepared statements, prepared once at
// open. Pure preparation — every statement's SQL and parameter
// shape lives here; the store owns what they mean.

import type { Database } from "bun:sqlite";
import { HANDOVER_PART, HANDOVER_STOP_PART } from "./handover-message.ts";

export interface Row {
	id: string;
	chat_id: number;
	thread_id: number | null;
	title: string | null;
	title_implicit: number;
	cwd: string; // kept: column exists in existing DBs; never read into Conversation
	fixed_workdir: string | null;
	model: string | null;
	thinking: string | null;
	voice: number;
	memory_excluded: number;
	// Set only when a project's memory gate stamped memory_excluded — an
	// operator's own exclusion carries 0 and survives the gate re-opening.
	memory_excluded_by_project: number;
	// "guest" = the sandbox persona: no private files in, nothing about
	// the operator out. Frozen at creation.
	persona: string;
	epoch: number;
	created_at: string;
	previous_dm_id: string | null; // internal navigation link, never on the wire
	archived_at: string | null;
	pinned_at: string | null;
	project_id: string | null;
	// Native subagents: the origin conversation (NULL after its delete)
	// and the agent-type mark — non-null agent_type = child conversation.
	parent_conversation_id: string | null;
	agent_type: string | null;
	program_run_id: number | null;
}

// The causal key the events_causal index is keyed on (the DDL lives in
// conversation-schema.ts). SQLite serves an expression from an expression
// index only when the text matches, so the DDL and every statement below
// must share this constant — drift silently degrades to full scan + sort.
export const CAUSAL_KEY_SQL = "COALESCE(anchor_seq, seq)";

export const MESSAGE_ID_SQL = "json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.message.id')";
export const EVENTS_BY_MESSAGE_ID_SQL = `SELECT seq, role, data FROM events WHERE conversation_id = ? AND ${MESSAGE_ID_SQL} = ? ORDER BY seq`;
export const HISTORY_SLIM_SQL = "SELECT seq, anchor_seq, role, created_at FROM events WHERE conversation_id = ? ORDER BY seq";
export const MESSAGE_IDS_SQL = `SELECT seq, ${MESSAGE_ID_SQL} AS mid FROM events WHERE conversation_id = ? AND +seq IN (SELECT value FROM json_each(?)) ORDER BY +seq`;

// The model view's bounded twin: the compaction cut lives in SQL,
// so pre-boundary rows (data blobs included) are never read/parsed.
// Ordered by the causal key so events_causal serves the scan with no
// temp sort; detailFromRows re-sorts to the same order anyway.
export const HISTORY_CAUSAL_SQL = `SELECT seq, anchor_seq, role, data, created_at FROM events WHERE conversation_id = ? AND ${CAUSAL_KEY_SQL} > ? ORDER BY ${CAUSAL_KEY_SQL}, seq`;
// Causal-last event of one role — ORDER BY the causal key, not seq:
// a late answer (high seq, early anchor) is causally earlier.
export const LAST_BY_ROLE_SQL = `SELECT seq, anchor_seq, role, data FROM events WHERE conversation_id = ? AND role = ? ORDER BY ${CAUSAL_KEY_SQL} DESC, seq DESC LIMIT 1`;
export const NEW_REPLY_SEQ_SQL = `(SELECT e.seq FROM events e WHERE e.conversation_id = conversations.id
	AND e.role = 'assistant' AND e.seq > conversations.read_seq
	AND conversations.agent_type IS NULL ORDER BY e.seq DESC LIMIT 1)`;
// A branch's copy source: the causal prefix, cut exactly where the
// compaction cut reads — a late answer to an earlier question rides
// with its question, never past the branch point. Ordered by seq (the
// copy lands as-is), so the causal index serves the lookup, not the sort.
export const EVENTS_THROUGH_SQL = `SELECT seq, role, data, anchor_seq, created_at, memory_eligible FROM events
				 WHERE conversation_id = ? AND ${CAUSAL_KEY_SQL} <= ? ORDER BY seq`;
// A branch's projection copy rides the copied event set, not the raw
// seq: a late answer that rides with its question takes its overlay
// along — without it the branch's model view would serve the full
// output where the source serves the replacement.
export const PROJECTIONS_THROUGH_SQL = `SELECT seq, tool_call_id, replacement, route_key, settings_hash, created_at
				 FROM event_projections WHERE conversation_id = ?1
				 AND seq IN (SELECT seq FROM events WHERE conversation_id = ?1
				  AND ${CAUSAL_KEY_SQL} <= ?2) ORDER BY seq`;
// An edit's causal cut: the events the cut drops, and the projections
// keyed on that same event set — the sweep order lives with the queries.
export const REWIND_EVENTS_SQL = `DELETE FROM events WHERE conversation_id = ?1
				AND ${CAUSAL_KEY_SQL} >= ?2
				AND COALESCE(json_extract(
					CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.message.parts[0].type'
				), '') NOT IN ('${HANDOVER_PART}', '${HANDOVER_STOP_PART}')`;
export const REWIND_PROJECTIONS_SQL = `DELETE FROM event_projections WHERE conversation_id = ?1
				 AND seq IN (SELECT seq FROM events WHERE conversation_id = ?1
				  AND ${CAUSAL_KEY_SQL} >= ?2)`;

export function prepareConversationQueries(db: Database) {
	const qCompaction = db.query<
		{
			boundary_seq: number;
			summary: string;
			summary_eligible: number;
			tokens_before: number;
			model: string;
			created_at: string;
			tail_events: number | null;
			split_seq: number | null;
			split_part: number | null;
		},
		[string]
	>(
		"SELECT boundary_seq, summary, summary_eligible, tokens_before, model, created_at, tail_events, split_seq, split_part FROM compactions WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
	);
	// Every pointer, oldest first — the transcript's fold marks.
	const qCompactions = db.query<
		{
			boundary_seq: number;
			summary: string;
			tokens_before: number;
			tail_events: number | null;
			model: string;
			created_at: string;
			split_seq: number | null;
			split_part: number | null;
		},
		[string]
	>(
		"SELECT boundary_seq, summary, tokens_before, tail_events, model, created_at, split_seq, split_part FROM compactions WHERE conversation_id = ? ORDER BY id",
	);
	const qInsertCompaction = db.query(
		"INSERT INTO compactions (conversation_id, boundary_seq, summary, summary_eligible, tokens_before, model, created_at, tail_events, split_seq, split_part) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const qGet = db.query<Row, [string]>("SELECT * FROM conversations WHERE id = ?");
	const qInsertConv = db.query(
		`INSERT INTO conversations (id, chat_id, thread_id, title, cwd, created_at, epoch, sources_tracked)
			 VALUES (?, ?, ?, NULL, ?, ?,
				COALESCE((SELECT epoch + 1 FROM conversation_epoch_hwm WHERE conversation_id = ?1), 0), 1)`,
	);
	const qDmRoll = db.query<{ current_id: string; n: number; selected_at: string | null }, [number]>(
		"SELECT current_id, n, selected_at FROM dm_rolls WHERE chat_id = ?",
	);
	// rollDm's pointer-less recovery: every candidate id that could carry
	// a rolling ordinal for this chat — extant private rows plus the
	// delete tombstones (a deleted dm:<chat>:<n> must never re-mint: its
	// epoch tokens may still be outstanding). A plain id list fed through
	// rollingDmOrdinal is enough — malformed, legacy and foreign-chat ids
	// all decode to null there.
	const qDmOrdinalCandidates = db.query<{ id: string }, [number, string]>(
		`SELECT id FROM conversations WHERE chat_id = ? AND thread_id IS NULL
			 UNION
			 SELECT conversation_id AS id FROM conversation_epoch_hwm
			 WHERE conversation_id LIKE 'dm:' || ? || ':%'`,
	);
	const qDmRollHighwater = db.query<{ n: number }, [number]>(
		"SELECT n FROM dm_roll_highwater WHERE chat_id = ?",
	);
	const qUpsertRoll = db.query(
		`INSERT INTO dm_rolls (chat_id, current_id, n, selected_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(chat_id) DO UPDATE SET current_id = excluded.current_id,
			 n = excluded.n, selected_at = excluded.selected_at`,
	);
	const qSelectPrevious = db.query(
		"UPDATE dm_rolls SET current_id = ?, selected_at = ? WHERE chat_id = ?",
	);
	const qLastActivity = db.query<{ created_at: string }, [string]>(
		"SELECT created_at FROM events WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1",
	);
	const qHistory = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string; created_at: string },
		[string]
	>(
		"SELECT seq, anchor_seq, role, data, created_at FROM events WHERE conversation_id = ? ORDER BY seq",
	);
	const qToolHistory = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string; created_at: string },
		[string]
	>(
		"SELECT seq, anchor_seq, role, data, created_at FROM events WHERE conversation_id = ? AND role = 'assistant' AND instr(data, '\"type\":\"data-tools\"') > 0 ORDER BY seq",
	);
	const qHistoryCausal = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string; created_at: string },
		[string, number]
	>(HISTORY_CAUSAL_SQL);
	// The one event a split pointer half-folds (#403): its causal key sits
	// at the boundary, so the causal cut above drops it — the kept suffix
	// is fetched by seq and spliced back in at read time.
	const qEventBySeq = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string; created_at: string },
		[string, number]
	>("SELECT seq, anchor_seq, role, data, created_at FROM events WHERE conversation_id = ? AND seq = ?");
	// The transcript's skeleton without message payloads: windowing,
	// fold-mark positions and rateable-winner detection all read this —
	// the app's paged history must never parse data for unserved rows.
	const qHistorySlim = db.query<
		{ seq: number; anchor_seq: number | null; role: string; created_at: string },
		[string]
	>(HISTORY_SLIM_SQL);
	// Full rows for one served window; the seq list rides a json_each
	// parameter so one prepared statement serves every window size.
	const qHistoryData = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string; created_at: string },
		[string, string]
	>(
		"SELECT seq, anchor_seq, role, data, created_at FROM events WHERE conversation_id = ? AND seq IN (SELECT value FROM json_each(?))",
	);
	// Message ids for a seq set — the rating seam joins durable seqs to
	// the envelope's message.id without parsing every row. Corrupt rows
	// surface NULL; the caller names them like corruptPlaceholder does.
	const qMessageIds = db.query<{ seq: number; mid: string | null }, [string, string]>(MESSAGE_IDS_SQL);
	const qEventsByMessageId = db.query<{ seq: number; role: string; data: string }, [string, string]>(
		EVENTS_BY_MESSAGE_ID_SQL,
	);
	const qLastByRole = db.query<
		{ seq: number; anchor_seq: number | null; role: string; data: string },
		[string, string]
	>(LAST_BY_ROLE_SQL);
	const qLastEventSeq = db.query<{ seq: number | null }, [string]>(
		"SELECT MAX(seq) AS seq FROM events WHERE conversation_id = ?",
	);
	const qLastReplyAnchor = db.query<{ anchor_seq: number | null }, [string]>(
		"SELECT anchor_seq FROM events WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
	);
	const qNextSeq = db.query<{ n: number }, [string]>(
		`SELECT MAX(
				COALESCE((SELECT MAX(seq) FROM events WHERE conversation_id = ?1), 0),
				COALESCE((SELECT seq_highwater FROM conversations WHERE id = ?1), 0)
			) AS n`,
	);
	// Memory-bound filter inputs: eligible seqs + folded-span ineligible
	// count.
	const qEligibleSeqs = db.query<{ seq: number }, [string]>(
		"SELECT seq FROM events WHERE conversation_id = ? AND memory_eligible = 1",
	);
	const qIneligibleFolded = db.query<{ n: number }, [string, number]>(
		`SELECT COUNT(*) AS n FROM events
			WHERE conversation_id = ?1
			  AND memory_eligible = 0
			  AND ((anchor_seq IS NOT NULL AND anchor_seq <= ?2)
			    OR (anchor_seq IS NULL AND seq <= ?2))`,
	);
	const qInsertEvent = db.query(
		"INSERT INTO events (conversation_id, seq, role, data, anchor_seq, created_at, memory_eligible) VALUES (?, ?, ?, ?, ?, ?, ?)",
	);
	// forkToApp's copy source — verbatim, created_at and the eligibility
	// stamp included (unlike the history view).
	const qCopiedChatsSending = db.query<{ data: string }, [string, string]>(
		`WITH first AS (
			SELECT conversation_id, seq, role, created_at FROM events WHERE conversation_id = ?1 ORDER BY seq LIMIT 1
		), copies AS (
			SELECT c.id, COALESCE(k.boundary_seq, 0) AS boundary, k.split_seq
			FROM first CROSS JOIN conversations c CROSS JOIN events e
			ON e.conversation_id = c.id AND e.seq = first.seq
			LEFT JOIN compactions k
			ON k.id = (SELECT id FROM compactions WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1)
			WHERE c.id <> first.conversation_id AND e.role = first.role AND e.created_at = first.created_at
		)
		SELECT e.data FROM copies CROSS JOIN events e
		ON e.conversation_id = copies.id AND e.seq >= copies.boundary
		WHERE (COALESCE(e.anchor_seq, e.seq) > copies.boundary OR e.seq = copies.split_seq) AND instr(e.data, ?2) > 0`,
	);
	const qAllEvents = db.query<
		{
			seq: number;
			role: string;
			data: string;
			anchor_seq: number | null;
			created_at: string;
			memory_eligible: number;
		},
		[string]
	>(
		"SELECT seq, role, data, anchor_seq, created_at, memory_eligible FROM events WHERE conversation_id = ? ORDER BY seq",
	);
	const qEventsThrough = db.query<
		{
			seq: number;
			role: string;
			data: string;
			anchor_seq: number | null;
			created_at: string;
			memory_eligible: number;
		},
		[string, number]
	>(EVENTS_THROUGH_SQL);
	const qContextsFor = db.query<
		{ anchor_seq: number; content: string; source_ids: string; created_at: string },
		[string]
	>(
		"SELECT anchor_seq, content, source_ids, created_at FROM memory_contexts WHERE conversation_id = ? ORDER BY anchor_seq",
	);
	const qInsertContext = db.query(
		"INSERT INTO memory_contexts (conversation_id, anchor_seq, content, source_ids, created_at) VALUES (?, ?, ?, ?, ?)",
	);
	// A branch keeps the recall slices that still describe its own prefix.
	const qContextsThrough = db.query<
		{ anchor_seq: number; content: string; source_ids: string; created_at: string },
		[string, number]
	>(
		"SELECT anchor_seq, content, source_ids, created_at FROM memory_contexts WHERE conversation_id = ? AND anchor_seq <= ? ORDER BY anchor_seq",
	);
	// The overlay read and the fork's verbatim copy source.
	const qProjections = db.query<
		{ seq: number; tool_call_id: string; replacement: string },
		[string]
	>(
		"SELECT seq, tool_call_id, replacement FROM event_projections WHERE conversation_id = ? ORDER BY seq",
	);
	const qAllProjections = db.query<
		{
			seq: number;
			tool_call_id: string;
			replacement: string;
			route_key: string;
			settings_hash: string;
			created_at: string;
		},
		[string]
	>(
		"SELECT seq, tool_call_id, replacement, route_key, settings_hash, created_at FROM event_projections WHERE conversation_id = ? ORDER BY seq",
	);
	const qInsertProjection = db.query(
		"INSERT OR IGNORE INTO event_projections (conversation_id, seq, tool_call_id, replacement, route_key, settings_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
	);
	const qProjectionsThrough = db.query<
		{
			seq: number;
			tool_call_id: string;
			replacement: string;
			route_key: string;
			settings_hash: string;
			created_at: string;
		},
		[string, number]
	>(PROJECTIONS_THROUGH_SQL);
	const qEpoch = db.query<{ epoch: number }, [string]>(
		"SELECT epoch FROM conversations WHERE id = ?",
	);
	const visibleHistory = `c.memory_excluded = 0
			  AND (?1 IS NULL OR e.conversation_id LIKE ?1)
			  AND (?2 IS NULL OR EXISTS (
				SELECT 1 FROM bot_chats WHERE conversation_id = c.id AND bot_id = ?2
			  ))
			  AND (?3 IS NULL OR e.conversation_id <> ?3 OR COALESCE(e.anchor_seq, e.seq) <= ?4 OR e.seq = ?5)
			  AND e.id NOT IN (SELECT value FROM json_each(?6))`;
	const searchScopeOf = (index: "events_fts" | "events_word_fts") => `FROM ${index}
			JOIN events e ON ${index}.rowid = e.id
			JOIN conversations c ON c.id = e.conversation_id
			WHERE ${index} MATCH ?7 AND ${visibleHistory}`;
	const searchScope = searchScopeOf("events_fts");
	// FTS rowids join to events for the hit and conversations for the
	// title + live exclusion flag; FTS5's default rank is best-first.
	const searchRowsIn = (scope: string) => db.query<
		{
			id: number;
			cid: string;
			seq: number;
			role: string;
			data: string;
			created_at: string;
			title: string | null;
		},
		[string | null, string | null, string | null, number, number | null, string, string, number]
	>(
		`SELECT e.id AS id, e.conversation_id AS cid, e.seq AS seq, e.role AS role,
				e.data AS data, e.created_at AS created_at, c.title AS title
			${scope}
			ORDER BY rank LIMIT ?8`,
	);
	const qSearch = searchRowsIn(searchScope);
	const qSearchWords = searchRowsIn(searchScopeOf("events_word_fts"));
	const qSearchCount = db.query<{ n: number }, [string | null, string | null, string | null, number, number | null, string, string]>(
		`SELECT COUNT(*) AS n ${searchScope}`,
	);
	const qMatching = db.query<{ id: number }, [string, string]>(
		"SELECT rowid AS id FROM events_fts WHERE events_fts MATCH ?1 AND rowid + 0 IN (SELECT value FROM json_each(?2))",
	);
	const qSearchable = db.query<{ n: number }, [string | null, string | null, string | null, number, number | null, string]>(
		`SELECT COUNT(*) AS n FROM events e JOIN conversations c ON c.id = e.conversation_id
		 WHERE e.role IN ('user','assistant') AND ${visibleHistory}`,
	);
	const qSaidBetween = db.query<
		{ cid: string; seq: number; role: string; data: string; created_at: string; title: string | null },
		[string | null, string | null, string | null, number, number | null, string, string, string]
	>(
		`SELECT e.conversation_id AS cid, e.seq AS seq, e.role AS role, e.data AS data,
				e.created_at AS created_at, c.title AS title
			FROM events e JOIN conversations c ON c.id = e.conversation_id
			WHERE e.role = 'user' AND e.created_at >= ?7 AND e.created_at < ?8
			AND c.agent_type IS NULL AND ${visibleHistory}
			ORDER BY e.created_at DESC, e.id DESC`,
	);
	const qContext = db.query<
		{ seq: number; role: string; data: string; created_at: string },
		[string, number, number]
	>(
		`SELECT seq, role, data, created_at FROM events
			WHERE conversation_id = ? AND seq BETWEEN ? AND ? ORDER BY seq`,
	);
	const qListApp = db.query<
		{
			id: string;
			title: string | null;
			created_at: string;
			archived_at: string | null;
			pinned_at: string | null;
			project_id: string | null;
			parent_conversation_id: string | null;
			last_event_id: number | null;
			new_reply: number | null;
			model: string | null;
			thinking: string | null;
			memory_excluded: number;
		},
		[]
	>(
		`SELECT id, title, created_at, archived_at, pinned_at, project_id, parent_conversation_id, model, thinking,
			memory_excluded,
			(SELECT e.id FROM events e WHERE e.conversation_id = conversations.id
				ORDER BY e.seq DESC LIMIT 1) AS last_event_id,
			${NEW_REPLY_SEQ_SQL} AS new_reply
			FROM conversations
			WHERE id LIKE 'app/%' AND program_run_id IS NULL AND NOT EXISTS (
				SELECT 1 FROM app_rolls WHERE app_rolls.conversation_id = conversations.id
			) ORDER BY created_at, rowid`,
	);
	const qListAppIds = db.query<{ id: string }, []>(
		"SELECT id FROM conversations WHERE id LIKE 'app/%' ORDER BY created_at, rowid",
	);
	const qAppRollCurrent = db.query<{ n: number; conversation_id: string }, []>(
		"SELECT n, conversation_id FROM app_rolls ORDER BY n DESC LIMIT 1",
	);
	const qAppRollChain = db.query<{ n: number; conversation_id: string }, [number]>(
		"SELECT n, conversation_id FROM app_rolls ORDER BY n DESC LIMIT ?",
	);
	const qIsAppRoll = db.query<{ present: number }, [string]>(
		"SELECT 1 AS present FROM app_rolls WHERE conversation_id = ?",
	);
	const qAppRollHighwater = db.query<{ n: number }, []>(
		"SELECT n FROM app_roll_highwater WHERE id = 1",
	);
	const qAppRollHighwaterUpsert = db.query(
		"INSERT INTO app_roll_highwater (id, n) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET n = MAX(app_roll_highwater.n, excluded.n)",
	);
	const qInsertAppRoll = db.query(
		"INSERT INTO app_rolls (n, conversation_id, created_at) VALUES (?, ?, ?)",
	);
	const qDeleteAppRoll = db.query("DELETE FROM app_rolls WHERE conversation_id = ?");
	// A native-subagent child (design/agents.md → agent): an app row born
	// with its parent link, agent-type mark, and memory off — a child's
	// exchanges are never operator exchanges. Same epoch high-water rule
	// as qInsertConv.
	const qInsertAgentConv = db.query(
		`INSERT INTO conversations (id, chat_id, thread_id, title, title_implicit, cwd, created_at, epoch,
			 parent_conversation_id, agent_type, memory_excluded)
			VALUES (?, 0, NULL, ?, 1, ?, ?,
				COALESCE((SELECT epoch + 1 FROM conversation_epoch_hwm WHERE conversation_id = ?1), 0),
				?, ?, 1)`,
	);
	// Freshness and preview source; the rowid rides along as activity
	// order — created_at ties within a millisecond can't order two writes.
	const qLastAppEvent = db.query<
		{ id: number; seq: number; role: string; data: string; created_at: string },
		[string]
	>(
		`SELECT id, seq, role, data, created_at FROM events
			WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1`,
	);
	const qNewReply = db.query<{ new_reply: number | null }, [string]>(
		`SELECT ${NEW_REPLY_SEQ_SQL} AS new_reply FROM conversations WHERE id = ?`,
	);
	// deleteConversation's sweep — children before the row (the FK
	// demands it); the events delete fires the FTS trigger per row.
	const qDeleteEvents = db.query("DELETE FROM events WHERE conversation_id = ?");
	const qDeleteCompactions = db.query("DELETE FROM compactions WHERE conversation_id = ?");
	const qDeleteContexts = db.query("DELETE FROM memory_contexts WHERE conversation_id = ?");
	const qDeleteWindows = db.query("DELETE FROM context_windows WHERE conversation_id = ?");
	// #418: a rewind or delete retires every native session record — the
	// SDK transcript still holds the retracted content, so the record
	// can never honestly resume.
	const qDeleteClaudeSessions = db.query("DELETE FROM claude_sessions WHERE conversation_id = ?");
	const qDeleteConv = db.query("DELETE FROM conversations WHERE id = ?");
	// An edit's targeted deletes, all keyed by the same causal cut. Each
	// dependent was derived from the events the cut drops, so keeping it
	// would let the model (or the rail) read a transcript that no longer
	// exists. Projections and ratings key on the causal event set itself:
	// a late answer that rides with its question keeps its projection (the
	// overlay follows the event it rewrites) and its rating — so the
	// projection delete reads events and must run before the event delete.
	const qRewindEvents = db.query(REWIND_EVENTS_SQL);
	const qRewindCompactions = db.query(
		// The split pointer retires with the event it halves: a row whose
		// split event is rewound must never survive to slice a missing row
		// (#403). boundary_seq alone would keep it — the split event's seq
		// sits above the boundary.
		"DELETE FROM compactions WHERE conversation_id = ? AND (boundary_seq >= ? OR split_seq >= ?)",
	);
	const qRewindContexts = db.query(
		"DELETE FROM memory_contexts WHERE conversation_id = ? AND anchor_seq >= ?",
	);
	const qRewindProjections = db.query(REWIND_PROJECTIONS_SQL);
	// A rating row denormalizes its event's seq and anchor, so the causal
	// key evaluated on the row is the rated event's fate; a legacy null
	// event_seq falls back to the anchor, as before.
	const qRewindRatings = db.query(
		`DELETE FROM reply_ratings WHERE channel = 'app' AND conversation_id = ?1
			 AND COALESCE(anchor_seq, event_seq) >= ?2`,
	);
	const qRaiseSeqHighwater = db.query(
		`UPDATE conversations SET seq_highwater = MAX(seq_highwater,
				COALESCE((SELECT MAX(seq) FROM events WHERE conversation_id = ?1), 0))
			 WHERE id = ?1`,
	);

	return {
		qCompaction,
		qCompactions,
		qInsertCompaction,
		qGet,
		qInsertConv,
		qInsertAgentConv,
		qDmRoll,
		qDmOrdinalCandidates,
		qDmRollHighwater,
		qUpsertRoll,
		qSelectPrevious,
		qLastActivity,
		qHistory,
		qToolHistory,
		qHistoryCausal,
		qEventBySeq,
		qHistorySlim,
		qHistoryData,
		qMessageIds,
		qEventsByMessageId,
		qLastByRole,
		qLastEventSeq,
		qLastReplyAnchor,
		qNextSeq,
		qEligibleSeqs,
		qIneligibleFolded,
		qInsertEvent,
		qAllEvents,
		qCopiedChatsSending,
		qEventsThrough,
		qContextsFor,
		qInsertContext,
		qContextsThrough,
		qProjections,
		qAllProjections,
		qInsertProjection,
		qProjectionsThrough,
		qEpoch,
		qSearch,
		qSearchWords,
		qSearchCount,
		qMatching,
		qSearchable,
		qSaidBetween,
		qContext,
		qListApp,
		qListAppIds,
		qAppRollCurrent,
		qAppRollChain,
		qIsAppRoll,
		qAppRollHighwater,
		qAppRollHighwaterUpsert,
		qInsertAppRoll,
		qDeleteAppRoll,
		qLastAppEvent,
		qNewReply,
		qDeleteEvents,
		qDeleteCompactions,
		qDeleteContexts,
		qDeleteWindows,
		qDeleteClaudeSessions,
		qDeleteConv,
		qRewindEvents,
		qRewindCompactions,
		qRewindContexts,
		qRewindProjections,
		qRewindRatings,
		qRaiseSeqHighwater,
	};
}

export type ConversationQueries = ReturnType<typeof prepareConversationQueries>;
