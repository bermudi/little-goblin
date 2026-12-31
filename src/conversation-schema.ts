import type { Database } from "bun:sqlite";
import { ensureBotsSchema } from "./bots.ts";
import { isPrivateChatId, rollingDmOrdinal } from "./conversation-address.ts";
import { CAUSAL_KEY_SQL, MESSAGE_ID_SQL } from "./conversation-queries.ts";
import type { Row } from "./conversation-queries.ts";
import { ensureAppPushSchema } from "./app-push-schema.ts";
import { ensureClaudeSessionsSchema } from "./claude-sessions.ts";
import { log } from "./log.ts";
import { MemoryQueue } from "./memory/queue.ts";
import { ensureNotesSchema } from "./notes.ts";
import { ensureChatNotePinsSchema } from "./chat-note-pins.ts";
import { ensureProjectsSchema } from "./projects.ts";
import { ensureRatingsSchema } from "./reply-ratings.ts";
import { ensureWakeSchema } from "./wake-store.ts";
import { ensureWatchesSchema } from "./watches.ts";
import { ensureWindowSchema } from "./window-capture.ts";
import { ensureSourcesSchema } from "./sources.ts";
import { ensureRawToolResultsSchema } from "./raw-tool-results.ts";

export function ensureSourcesTrackedColumn(db: Database): void {
	const exists = db
		.query<{ name: string }, []>("PRAGMA table_info(conversations)")
		.all()
		.some((column) => column.name === "sources_tracked");
	if (exists) return;
	db.transaction(() => {
		db.run("ALTER TABLE conversations ADD COLUMN sources_tracked INTEGER NOT NULL DEFAULT 1");
		db.run("UPDATE conversations SET sources_tracked = 0");
	})();
}

function ftsTextOf(qual: string): string {
	return (
		`(CASE WHEN json_valid(${qual}.data) THEN ` +
		`(SELECT coalesce(group_concat(CASE json_extract(value,'$.type') ` +
		`WHEN 'text' THEN json_extract(value,'$.text') ` +
		`WHEN 'data-attachment' THEN json_extract(value,'$.data.transcript') END,' '), '') ` +
		`FROM json_each(json_extract(${qual}.data,'$.message.parts'))) ELSE '' END)`
	);
}

const EVENT_INDEXES = [
	["events_fts", "porter"],
	["events_word_fts", "unicode61"],
] as const;

type EventIndex = (typeof EVENT_INDEXES)[number][0];

const triggersOf = (index: EventIndex) =>
	[
		[`${index}_ai`, "new"],
		[`${index}_ad`, "old"],
		[`${index}_au`, "new"],
	] as const;

function dropStaleEventIndex(db: Database, index: EventIndex): void {
	const trigger = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?");
	const stale = triggersOf(index).some(([name, row]) => {
		const sql = trigger.get(name)?.sql;
		return sql !== undefined && !sql.includes(ftsTextOf(row));
	});
	if (!stale) return;
	for (const [name] of triggersOf(index)) db.run(`DROP TRIGGER IF EXISTS ${name}`);
	db.run(`DROP TABLE IF EXISTS ${index}`);
	log.info("history search index outdated — rebuilding", { index });
}

function ensureEventIndex(db: Database, index: EventIndex, tokenizer: string): void {
	dropStaleEventIndex(db, index);
	const ftsFresh =
		db
			.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?")
			.get(index)?.n === 0;
	db.run(
		`CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(text, content='', content_rowid='id', tokenize='${tokenizer}')`,
	);
	db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_ai AFTER INSERT ON events
			WHEN NEW.role IN ('user','assistant')
			BEGIN INSERT INTO ${index}(rowid, text) VALUES (new.id, ${ftsTextOf("new")}); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_ad AFTER DELETE ON events
			WHEN OLD.role IN ('user','assistant')
			BEGIN INSERT INTO ${index}(${index}, rowid, text) VALUES('delete', old.id, ${ftsTextOf("old")}); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_au AFTER UPDATE ON events
			WHEN NEW.role IN ('user','assistant')
			BEGIN INSERT INTO ${index}(${index}, rowid, text) VALUES('delete', old.id, ${ftsTextOf("old")});
			INSERT INTO ${index}(rowid, text) VALUES (new.id, ${ftsTextOf("new")}); END`);
	// Backfill once for upgrading DBs, from the trigger's projection.
	if (ftsFresh) {
		const rows = db.run(`INSERT INTO ${index}(rowid, text)
				SELECT id, ${ftsTextOf("events")} FROM events WHERE role IN ('user','assistant')`).changes;
		if (rows > 0) log.info("history search index built", { index, rows });
	}
}

function addProgramHome(db: Database): void {
	db.transaction(() => {
		db.run("ALTER TABLE conversations ADD COLUMN program_home TEXT");
		const tables = db
			.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'program_runs')")
			.get();
		if (tables?.n !== 2) return;
		const linked = db.run(`UPDATE conversations SET program_home = (
				SELECT p.target FROM program_runs r JOIN programs p ON p.id = r.program_id
				WHERE r.id = conversations.program_run_id
			) WHERE program_run_id IS NOT NULL`).changes;
		const excluded = db
			.query<{ id: string }, []>(`UPDATE conversations SET memory_excluded = 1
				WHERE memory_excluded = 0
				AND program_home IN (SELECT id FROM conversations WHERE memory_excluded = 1)
				RETURNING id`)
			.all()
			.map(({ id }) => id);
		const cancelled = excluded.length === 0 ? 0 : new MemoryQueue(db).cancelConversations(excluded);
		log.info("run chats linked to their program's chat", { runs: linked, excluded: excluded.length, cancelled });
	})();
}

export function ensureConversationSchema(db: Database): void {
	db.run(`
			CREATE TABLE IF NOT EXISTS conversations (
				id TEXT PRIMARY KEY,
				chat_id INTEGER NOT NULL,
				thread_id INTEGER,
				title TEXT,
				title_implicit INTEGER NOT NULL DEFAULT 0,
				cwd TEXT NOT NULL,
				model TEXT,
				thinking TEXT,
				voice INTEGER NOT NULL DEFAULT 0,
				epoch INTEGER NOT NULL DEFAULT 0,
				outside_mark_seq INTEGER,
				outside_mark_origins TEXT,
				sources_tracked INTEGER NOT NULL DEFAULT 1,
				program_run_id INTEGER,
				created_at TEXT NOT NULL
			)`);
	// Must precede the column migrations — project_id below REFERENCES
	// this table.
	ensureProjectsSchema(db);
	ensureBotsSchema(db);
	ensureNotesSchema(db);
	// Companion schemas whose rows reference conversations: ensured here
	// so deleteConversation's anchor check and wake sweep always find
	// their tables on this handle, and the FK chain is complete from the
	// first open. context_windows carries no FK — the ensure keeps the
	// sweep's delete unconditional on every handle.
	ensureWakeSchema(db);
	ensureWatchesSchema(db);
	ensureWindowSchema(db);
	const convCols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(conversations)")
			.all()
			.map((c) => c.name),
	);
	if (!convCols.has("outside_mark_seq")) {
		db.run("ALTER TABLE conversations ADD COLUMN outside_mark_seq INTEGER");
	}
	if (!convCols.has("outside_mark_origins")) {
		db.run("ALTER TABLE conversations ADD COLUMN outside_mark_origins TEXT");
	}
	ensureSourcesTrackedColumn(db);
	ensureSourcesSchema(db);
	if (!convCols.has("title_implicit")) {
		db.run("ALTER TABLE conversations ADD COLUMN title_implicit INTEGER NOT NULL DEFAULT 0");
	}
	if (!convCols.has("voice")) {
		db.run("ALTER TABLE conversations ADD COLUMN voice INTEGER NOT NULL DEFAULT 0");
	}
	if (!convCols.has("memory_excluded")) {
		db.run("ALTER TABLE conversations ADD COLUMN memory_excluded INTEGER NOT NULL DEFAULT 0");
	}
	// Which exclusions a project's gate wrote — the re-open path clears
	// exactly those and leaves the operator's own flag untouched.
	if (!convCols.has("memory_excluded_by_project")) {
		db.run(
			"ALTER TABLE conversations ADD COLUMN memory_excluded_by_project INTEGER NOT NULL DEFAULT 0",
		);
	}
	if (!convCols.has("persona")) {
		db.run("ALTER TABLE conversations ADD COLUMN persona TEXT NOT NULL DEFAULT 'personal'");
	}
	if (!convCols.has("archived_at")) {
		db.run("ALTER TABLE conversations ADD COLUMN archived_at TEXT");
	}
	if (!convCols.has("pinned_at")) {
		db.run("ALTER TABLE conversations ADD COLUMN pinned_at TEXT");
	}
	// The highest seq this conversation has ever written. An edit deletes
	// a tail and appends again; MAX(seq) alone would re-mint every seq the
	// tail spent, silently re-binding stale rating and journal rows to new
	// events. Appends therefore start above both this mark and MAX(seq).
	if (!convCols.has("seq_highwater")) {
		db.run("ALTER TABLE conversations ADD COLUMN seq_highwater INTEGER NOT NULL DEFAULT 0");
	}
	// Written once by bindProject — deliberately not on
	// ConversationMetaPatch.
	if (!convCols.has("project_id")) {
		db.run("ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id)");
	}
	if (!convCols.has("fixed_workdir")) {
		db.run("ALTER TABLE conversations ADD COLUMN fixed_workdir TEXT");
	}
	// Native subagents (design/agents.md → agent): a child conversation
	// names its origin. SET NULL — a child outlives its parent's delete
	// (its history stays readable; settlement then just has nowhere to
	// report). agent_type non-null IS the "this row is a child" mark.
	if (!convCols.has("parent_conversation_id")) {
		db.run(
			"ALTER TABLE conversations ADD COLUMN parent_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL",
		);
	}
	if (!convCols.has("copied_from")) {
		db.run("ALTER TABLE conversations ADD COLUMN copied_from TEXT");
	}
	if (!convCols.has("agent_type")) {
		db.run("ALTER TABLE conversations ADD COLUMN agent_type TEXT");
	}
	if (!convCols.has("program_run_id")) {
		db.run("ALTER TABLE conversations ADD COLUMN program_run_id INTEGER");
	}
	if (!convCols.has("program_home")) addProgramHome(db);
	// The epoch high-water mark outlives its conversation row: a deleted
	// id's final epoch is recorded on delete, and every later mint of the
	// same id starts above it — a turn that captured a token under the old
	// generation can never pass the fresh row's authority check.
	db.run(`
			CREATE TABLE IF NOT EXISTS conversation_epoch_hwm (
				conversation_id TEXT PRIMARY KEY,
				epoch INTEGER NOT NULL
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id TEXT NOT NULL REFERENCES conversations(id),
				seq INTEGER NOT NULL,
				role TEXT NOT NULL,
				data TEXT NOT NULL,
				anchor_seq INTEGER,
				created_at TEXT NOT NULL,
				memory_eligible INTEGER NOT NULL DEFAULT 0,
				UNIQUE(conversation_id, seq)
			)`);
	ensureChatNotePinsSchema(db);
	if (!convCols.has("read_seq")) {
		db.transaction(() => {
			db.run("ALTER TABLE conversations ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0");
			const stamped = db.run(
				`UPDATE conversations SET read_seq = COALESCE(
					(SELECT MAX(seq) FROM events WHERE conversation_id = conversations.id), 0
				)`,
			).changes;
			log.info("conversation read marks stamped — prior replies historical", {
				conversations: stamped,
			});
		})();
	}
	const eventCols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(events)")
			.all()
			.map((c) => c.name),
	);
	if (!eventCols.has("anchor_seq")) {
		db.run("ALTER TABLE events ADD COLUMN anchor_seq INTEGER");
	}
	// Per-event durable answer to "may this text ever reach the memory
	// service?" DEFAULT 0 keeps every pre-stamp row ineligible — the
	// append-time flag is unreconstructable, and enabling memory must not
	// silently backfill.
	if (!eventCols.has("memory_eligible")) {
		db.run("ALTER TABLE events ADD COLUMN memory_eligible INTEGER NOT NULL DEFAULT 0");
		const stamped = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events").get()?.n;
		log.info("event memory eligibility stamped — prior rows historical", {
			events: stamped ?? 0,
		});
	}
	// Causal key for the model-view cut and the last-by-role read. The
	// expression is CAUSAL_KEY_SQL, shared with every query that filters
	// or sorts on it — SQLite won't use the index unless the text matches.
	// Must run after the anchor_seq migration above — legacy DBs lack
	// the column until then.
	db.run(
		`CREATE INDEX IF NOT EXISTS events_causal ON events(conversation_id, ${CAUSAL_KEY_SQL}, seq)`,
	);
	db.run(`CREATE INDEX IF NOT EXISTS events_message_id ON events(conversation_id, ${MESSAGE_ID_SQL}, seq)`);
	db.run("CREATE INDEX IF NOT EXISTS events_skeleton ON events(conversation_id, seq, anchor_seq, role, created_at)");
	// Contentless FTS5, not external-content — events stores JSON
	// envelopes, so there is no plain-text column to point at. Created
	// before the envelope migration below so the update trigger re-indexes
	// migrated rows.
	for (const [index, tokenizer] of EVENT_INDEXES) db.transaction(() => ensureEventIndex(db, index, tokenizer))();

	// Compaction pointers, append-only; the newest row per conversation
	// is the active boundary. summary_eligible DEFAULT 0 fails legacy
	// rows closed, the same way the event stamp does.
	db.run(`
			CREATE TABLE IF NOT EXISTS compactions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id TEXT NOT NULL REFERENCES conversations(id),
				boundary_seq INTEGER NOT NULL,
				summary TEXT NOT NULL,
				summary_eligible INTEGER NOT NULL DEFAULT 0,
				tokens_before INTEGER NOT NULL,
				model TEXT NOT NULL,
				created_at TEXT NOT NULL
			)`);
	// getCompaction/listCompactions filter + order by conversation —
	// without this the latest-pointer read scans every compaction row.
	db.run("CREATE INDEX IF NOT EXISTS compactions_conv_id ON compactions(conversation_id, id)");
	const compactCols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(compactions)")
			.all()
			.map((c) => c.name),
	);
	if (!compactCols.has("summary_eligible")) {
		db.run("ALTER TABLE compactions ADD COLUMN summary_eligible INTEGER NOT NULL DEFAULT 0");
	}
	// Fold-time tail size — underivable later (an edit can drop tail
	// events while the pointer survives), so it is recorded, not
	// computed. NULL on rows that predate the column.
	if (!compactCols.has("tail_events")) {
		db.run("ALTER TABLE compactions ADD COLUMN tail_events INTEGER");
	}
	// #403 split turns: the second pointer. A row that halves one event
	// names it — split_seq is the half-folded event, split_part the part
	// index where the kept suffix starts (a step-start edge, never inside
	// a step). Both NULL on ordinary rows; both set on split rows. The
	// boundary keeps its meaning for every existing classifier (causal
	// key ≤ boundary_seq is folded) — the split event is the one recorded
	// exception: parts [0, part) fold, [part, end) stay verbatim.
	if (!compactCols.has("split_seq")) {
		db.run("ALTER TABLE compactions ADD COLUMN split_seq INTEGER");
	}
	if (!compactCols.has("split_part")) {
		db.run("ALTER TABLE compactions ADD COLUMN split_part INTEGER");
	}
	// Frozen system prompts: the bytes a conversation started with, served
	// verbatim — file edits load at conversation boundaries, never
	// mid-run, so a live prefix cache is never rewritten.
	db.run(`
			CREATE TABLE IF NOT EXISTS prompt_snapshots (
				conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
				text TEXT NOT NULL,
				sources TEXT NOT NULL,
				built_at TEXT NOT NULL,
				tools_json TEXT
			)`);
	const snapshotCols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(prompt_snapshots)")
			.all()
			.map((c) => c.name),
	);
	if (!snapshotCols.has("tools_json")) {
		db.run("ALTER TABLE prompt_snapshots ADD COLUMN tools_json TEXT");
	}
	db.run(`
			CREATE TABLE IF NOT EXISTS last_turn_tools (
				conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
				epoch INTEGER NOT NULL,
				tools_json TEXT NOT NULL
			)`);
	// Committed tool-result projections: one row says "in the
	// model-facing view, this event's tool result reads as this marker
	// instead". events is never touched — the overlay replays
	// byte-identically across turns and restarts, so this is a
	// sanctioned rewrite that does not move the request bytes again
	// after commit. route/settings stamps record the policy the row was
	// committed under; reads never consult them.
	db.run(`
			CREATE TABLE IF NOT EXISTS event_projections (
				conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
				seq INTEGER NOT NULL,
				tool_call_id TEXT NOT NULL,
				replacement TEXT NOT NULL,
				route_key TEXT NOT NULL,
				settings_hash TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (conversation_id, seq, tool_call_id)
			)`);
	// The 👍/👎 tap record's DDL lives with its owner module
	// (reply-ratings.ts); ensured here so the rewind sweep's delete and
	// the ratings reads always find the table on this handle.
	ensureRatingsSchema(db);
	// #418: the native Claude SDK session table lives with its owner
	// module (claude-sessions.ts).
	ensureClaudeSessionsSchema(db);
	// App inputs stay outside transcript history until a running lane claims
	// them. Keep their table DDL in this schema module to avoid a cycle through
	// the conversation store.
	db.run(`
			CREATE TABLE IF NOT EXISTS app_pending_input (
				id TEXT PRIMARY KEY,
				conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
				mode TEXT NOT NULL CHECK (mode IN ('steer', 'followUp')),
				message JSON NOT NULL,
				created_at TEXT NOT NULL
			)`);
	db.run(
		"CREATE INDEX IF NOT EXISTS app_pending_input_conversation_created ON app_pending_input(conversation, created_at, id)",
	);
	ensureAppPushSchema(db);
	// One delivered Telegram bubble → the reply event it renders. The
	// 🔊 button resolves the full reply text by chat+message id across
	// restarts; every chunk of a split reply maps to the same seq.
	// Conversation delete cascades; an event rewind leaves the row
	// orphaned and the lookup misses (the reply is gone either way).
	db.run(`
			CREATE TABLE IF NOT EXISTS telegram_deliveries (
				conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
				message_id INTEGER NOT NULL,
				seq INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (conversation_id, message_id)
			)`);
	// One current rolling DM per private chat; n only grows, so a
	// reverted db still mints fresh ids.
	db.run(`
			CREATE TABLE IF NOT EXISTS dm_rolls (
				chat_id INTEGER PRIMARY KEY,
				current_id TEXT NOT NULL REFERENCES conversations(id),
				n INTEGER NOT NULL
			)`);
	// Rolling-ordinal high-water, retained after its current conversation
	// is deleted (e.g. persona demotion clearing personal history).
	// deleteConversation drops the FK-enforced dm_rolls row but first
	// copies its n here, so the next rollDm never reuses an abandoned id
	// or collides with a surviving one.
	db.run(`
			CREATE TABLE IF NOT EXISTS dm_roll_highwater (
				chat_id INTEGER PRIMARY KEY,
				n INTEGER NOT NULL
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS app_rolls (
				n INTEGER PRIMARY KEY,
				conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
				created_at TEXT NOT NULL
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS app_roll_highwater (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				n INTEGER NOT NULL
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS asks (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id TEXT NOT NULL,
				question TEXT NOT NULL,
				options TEXT NOT NULL,
				context TEXT,
				created_at TEXT NOT NULL,
				operator_only INTEGER NOT NULL DEFAULT 0,
				closed_at TEXT,
				closed_by TEXT CHECK (closed_by IN ('goblin','tap','dismiss'))
			)`);
	const askCols = db.query<{ name: string }, []>("PRAGMA table_info(asks)").all();
	if (!askCols.some((column) => column.name === "operator_only")) {
		db.run("ALTER TABLE asks ADD COLUMN operator_only INTEGER NOT NULL DEFAULT 0");
	}
	if (!askCols.some((column) => column.name === "context")) {
		db.run("ALTER TABLE asks ADD COLUMN context TEXT");
	}
	db.run(`
			CREATE TABLE IF NOT EXISTS ask_dismissals (
				ask_id INTEGER PRIMARY KEY REFERENCES asks(id) ON DELETE CASCADE,
				conversation_id TEXT,
				seq INTEGER
			)`);
	db.run("CREATE INDEX IF NOT EXISTS asks_conversation_closed ON asks(conversation_id, closed_at)");
	// Manual DM navigation is additive. The presence of the link column
	// is the one-time migration marker: never rebuild links on later boots,
	// or a /back → /new branch would silently become chronological again.
	const rollCols = new Set(
		db
			.query<{ name: string }, []>("PRAGMA table_info(dm_rolls)")
			.all()
			.map((c) => c.name),
	);
	db.transaction(() => {
		if (!convCols.has("previous_dm_id")) {
			db.run(
				"ALTER TABLE conversations ADD COLUMN previous_dm_id TEXT REFERENCES conversations(id) ON DELETE SET NULL",
			);
			const sessionsByChat = new Map<number, { id: string; ordinal: number }[]>();
			const rows = db
				.query<Pick<Row, "id" | "chat_id" | "thread_id">, []>(
					"SELECT id, chat_id, thread_id FROM conversations",
				)
				.all();
			for (const row of rows) {
				if (!isPrivateChatId(row.chat_id)) continue;
				const ordinal = rollingDmOrdinal(row, row.chat_id);
				if (ordinal === null) continue;
				const sessions = sessionsByChat.get(row.chat_id) ?? [];
				sessions.push({ id: row.id, ordinal });
				sessionsByChat.set(row.chat_id, sessions);
			}
			// The numeric suffix is the creation high-water mark. Wall-clock
			// timestamps can run backwards; row insertion order is not identity.
			for (const sessions of sessionsByChat.values()) {
				sessions.sort((a, b) => a.ordinal - b.ordinal);
				let previous: string | null = null;
				for (const session of sessions) {
					db.run("UPDATE conversations SET previous_dm_id = ? WHERE id = ?", [
						previous,
						session.id,
					]);
					previous = session.id;
				}
			}
		}
		if (!rollCols.has("selected_at")) {
			db.run("ALTER TABLE dm_rolls ADD COLUMN selected_at TEXT");
		}
	})();
	// Legacy rows predate the envelope — wrap once, in place, before
	// any read this boot (reads are strict). Only well-formed bare
	// UIMessages match (top-level string `id`); corrupt rows degrade.
	const bare =
		db
			.query<{ n: number }, []>(
				`SELECT COUNT(*) AS n FROM events
				 WHERE json_valid(data)
				   AND json_type(data, '$.v') IS NULL
				   AND json_type(data, '$.message') IS NULL
				   AND json_type(data, '$.id') = 'text'`,
			)
			.get()?.n ?? 0;
	if (bare > 0) {
		db.run(
			`UPDATE events SET data = json_object('v', 1, 'message', json(data))
				 WHERE json_valid(data)
				   AND json_type(data, '$.v') IS NULL
				   AND json_type(data, '$.message') IS NULL
				   AND json_type(data, '$.id') = 'text'`,
		);
		log.info("history payload envelopes migrated", { rows: bare });
	}
	ensureRawToolResultsSchema(db);
}
