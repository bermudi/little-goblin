// A note's scope moves freely where a conversation's prompt is
// frozen — that cache-stability split is why flags stay off `rev`.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConversationStore } from "./conversation.ts";
import { appIdOf } from "./conversation-address.ts";
import { toFtsQuery } from "./conversation-events.ts";
import { flatLine } from "./flat-line.ts";
import { log } from "./log.ts";
import { noteChecklist } from "./note-checklist.ts";
import type { NoteChecklist } from "./note-checklist.ts";
import { noteBodyChange } from './note-edit.ts';
import type { NoteEdit, NoteEditMessage, NoteEditMeta, NoteEditPage } from './note-edit.ts';
import { LITTLE_GOBLIN_NOTE_OWNER, noteAccess } from './note-owner.ts';
import type { NoteBatchAction, NoteOwner, NoteSelection } from './note-owner.ts';
import { errorMessage } from "./narrow.ts";
import { headOf } from "./text-head.ts";

export type NoteSource = "app" | "agent" | "rewrite" | "append" | "restore";

const noteSourceSchema = z.enum(["app", "agent", "rewrite", "append", "restore"]);
const noteTextChangeSchema = z.object({ before: z.string(), after: z.string() });
const noteBodyChangeSchema = noteTextChangeSchema.extend({
	offset: z.number().int().nonnegative(),
});

function noteSource(value: string, column: string): NoteSource {
	const parsed = noteSourceSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`notes.${column}: ${z.prettifyError(parsed.error)}`);
	}
	return parsed.data;
}

function parseJsonColumn<T>(raw: string, schema: z.ZodType<T>, boundary: string): T {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (err) {
		throw new Error(`${boundary}: invalid JSON — ${errorMessage(err)}`);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`${boundary}: ${z.prettifyError(parsed.error)}`);
	}
	return parsed.data;
}
export const NOTE_BODY_MAX = 1_000_000;

function appConversationOf(conversation: string | undefined): string | null {
	return conversation !== undefined && appIdOf(conversation) !== null ? conversation : null;
}

function checkBodySize(body: string, previousLength = 0): void {
	// Legacy oversized notes must remain editable without permitting more growth.
	if (body.length <= Math.max(NOTE_BODY_MAX, previousLength)) return;
	log.info("note body size refused", {
		chars: body.length,
		previousChars: previousLength,
		maxChars: NOTE_BODY_MAX,
	});
	throw new NoteInputError(
		`note body exceeds ${NOTE_BODY_MAX} characters; existing oversized notes may only stay the same size or shrink`,
	);
}

export interface Note {
	id: string;
	// null = loose. No prompt cache — frozen indexes show the stale
	// scope until their next build.
	projectId: string | null;
	botId: string | null;
	title: string;
	body: string;
	// `rev` orders content only (the If-Match etag); `stateRev` orders
	// every accepted mutation — content AND flag — so a delayed flag
	// response can never pass for current.
	rev: number;
	stateRev: number;
	lastSource: NoteSource;
	pinnedAt: string | null;
	archivedAt: string | null;
	createdAt: string;
	updatedAt: string;
	lastChat?: string;
}

export function noteSourceBytes(note: Pick<Note, "id" | "title" | "rev" | "body">): string {
	return JSON.stringify({ id: note.id, title: note.title, rev: note.rev, body: note.body });
}

export interface NoteSummary {
	id: string;
	projectId: string | null;
	botId: string | null;
	title: string;
	rev: number;
	stateRev: number;
	pinnedAt: string | null;
	archivedAt: string | null;
	updatedAt: string;
	preview: string;
	checklist?: NoteChecklist;
}

export interface NoteVersionMeta {
	rev: number;
	source: NoteSource;
	conversation: string | null;
	at: string;
	bytes: number;
}

export interface NoteVersion extends NoteVersionMeta {
	title: string;
	body: string;
}

type NoteWriteOptions = NoteEditMessage & {
	conversation?: string | undefined;
	expectedRev?: number | undefined;
	expectedStateRev?: number | undefined;
};

type NoteCreate = NoteEditMessage & {
	conversation?: string | undefined;
	title: string;
	body?: string | undefined;
};

// Operator-facing refusals → HTTP 422; a conflict carries the current
// note so the 409 body can hand it back whole.
export class NoteInputError extends Error {}
export interface NoteRangeEdit {
	start?: number | undefined;
	end?: number | undefined;
	expected: string;
	text: string;
}

const PLACES_NAMED = 10;

function placesOf(body: string, expected: string): number[] {
	const places: number[] = [];
	for (let at = body.indexOf(expected); at !== -1 && places.length <= PLACES_NAMED; at = body.indexOf(expected, at + 1)) places.push(at);
	return places;
}

function placeEdit(body: string, { start, end, expected }: NoteRangeEdit): { start: number; end: number } | string {
	if (start !== undefined) {
		const stop = end ?? start + expected.length;
		if (expected === "") {
			if (start === 0 && stop === 0) return { start, end: stop };
			if (start < 0 || stop > body.length) return `range ${start}..${stop} out of bounds (body is ${body.length} chars)`;
			return start === stop
				? "expected is empty, so nothing shows the note is still as you read it — put the text next to the new text in expected and repeat it in text, or use append to add at the end"
				: "expected is empty but the range is not — put the text you are replacing in expected";
		}
		if (start >= 0 && stop >= start && stop <= body.length && body.slice(start, stop) === expected) return { start, end: stop };
		if (start >= 0 && body.startsWith(expected, start)) return { start, end: start + expected.length };
		const found = placesOf(body, expected);
		if (found.length === 0) return "expected text is not in the note — re-read the note";
		const more = found.length > PLACES_NAMED ? " and more" : "";
		return `expected text is not at start ${start}; it is at ${found.slice(0, PLACES_NAMED).join(", ")}${more} — re-read the note, then give the right start or leave start out`;
	}
	if (expected === "") {
		if (body === "") return { start: 0, end: 0 };
		return "expected is empty — to add text, put the text next to it in expected and repeat it in text";
	}
	const places = placesOf(body, expected);
	const [only] = places;
	if (only === undefined) return "expected text is not in the note — re-read the note";
	if (places.length === 1) return { start: only, end: only + expected.length };
	const more = places.length > PLACES_NAMED ? " and more" : "";
	return `expected text is in the note more than once, at ${places.slice(0, PLACES_NAMED).join(", ")}${more} — add more of the text around it, or give one of these as start`;
}

function inLineBreaksOf(body: string, edit: NoteRangeEdit): NoteRangeEdit {
	if (!body.includes("\r\n") || /(?<!\r)\n/.test(body)) return edit;
	const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
	return { ...edit, expected: crlf(edit.expected), text: crlf(edit.text) };
}

export class NoteRangeError extends Error {
	constructor(
		message: string,
		public readonly rev: number,
	) {
		super(message);
	}
}
export class NoteConflictError extends Error {
	constructor(public readonly note: Note) {
		super(`note ${note.id} is at rev ${note.rev}`);
	}
}

// Clients send only {id}; intake expands to this shape — history
// stores and the model view renders it, never a client-supplied body.
export const NOTE_PART = "data-note";
export const notePartDataSchema = z.object({
	id: z.string().min(1),
	title: z.string(),
	rev: z.number().int().positive(),
	body: z.string(),
	projectId: z.string().nullable(),
	inline: z.literal(true).optional(),
});
export type NotePartData = z.infer<typeof notePartDataSchema>;

// Fenced rendering shared by the note tool's read and the model view;
// a literal closing fence in the body is neutralized so operator text
// can't close its own fence. A closer is `</note` + optional
// whitespace + `>` (XML end tags may carry whitespace before `>`), any
// case — matching the bare `</note` prefix would mangle operator text
// like `</notebook>` in every model-facing rendering.
export function noteFence(d: { id: string; title: string; rev: number; body: string }): string {
	// id/title ride XML attributes — escape the full entity set, not
	// just quotes, or a crafted title can break out of the attribute.
	const attr = (s: string) =>
		s
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&apos;");
	const body = d.body.replace(/<\/note\s*>/gi, (m) => `<\\${m.slice(1)}`);
	return `<note id="${attr(d.id)}" rev="${d.rev}" title="${attr(d.title)}">\n${body}\n</note>`;
}

// A typing session is one version, not hundreds — an `app` write
// versions only on a source change or a gap this old.
const APP_VERSION_GAP_MS = 10 * 60 * 1000;
const VERSION_CAP = 100;
// flatLine's markdown rules aren't SQL — the preview flattens a
// bounded source prefix in JS. A body opening with ~4k of
// whitespace/markup under-fills the 200-char preview.
const LIST_PREVIEW_SOURCE_CHARS = 4096;
const LIST_DEFAULT_LIMIT = 200;
const CHECKLIST_CANDIDATE_SQL = "(instr(body_md, '[ ]') OR instr(body_md, '[x]') OR instr(body_md, '[X]'))";

export class NoteSelectionError extends Error {}

export interface NoteStore {
	create(input: NoteCreate, source?: "app" | "agent"): Note;
	get(id: string): Note | null;
	list(filter?: {
		owner?: NoteOwner | undefined;
		reachableBy?: string | undefined;
		q?: string | undefined;
		wordStart?: boolean | undefined;
		archived?: boolean | undefined;
		limit?: number | undefined;
	}): NoteSummary[];
	listChecklists(offset: number): NoteSummary[];
	// The one content-write path. expectedRev refuses a stale writer
	// with the live note; a no-op write bumps nothing.
	write(
		id: string,
		next: { title?: string | undefined; body?: string | undefined },
		source: NoteSource,
		opts?: NoteWriteOptions,
	): Note;
	// expectedRev guards only when title/body ride the patch.
	patch(
		id: string,
		next: {
			title?: string | undefined;
			body?: string | undefined;
			pinned?: boolean | undefined;
			archived?: boolean | undefined;
		},
		source: NoteSource,
		opts?: NoteWriteOptions,
	): Note;
	append(id: string, text: string, source: NoteSource, conversation?: string, message?: NoteEditMessage): Note;
	// UTF-16 offsets into body_md, each guarded by expected text — a
	// mismatch or overlap refuses the whole call with nothing written.
	replaceRanges(
		id: string,
		edits: NoteRangeEdit[],
		conversation?: string,
		message?: NoteEditMessage,
	): Note;
	// A restore IS a content write — expectedRev guards the live rev,
	// or a stale panel rolls newer work back silently.
	restore(id: string, rev: number, expectedRev: number): Note;
	setPinned(id: string, pinned: boolean): Note;
	setArchived(id: string, archived: boolean, conversation?: string): Note;
	listVersions(id: string): NoteVersionMeta[];
	getVersion(id: string, rev: number): NoteVersion | null;
	listEdits(id: string, before?: number): NoteEditPage;
	getEdit(id: string, rev: number): NoteEdit | null;
	// Archived only.
	delete(id: string): void;
	batch(selection: NoteSelection[], action: NoteBatchAction): void;
	chatBot(conversation: string): string;
	ownerName(note: Pick<Note, "botId">): string;
}

// Driven by openStore right after ensureProjectsSchema — project_id
// references that table.
export function ensureNotesSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS notes (
			id TEXT PRIMARY KEY,
			project_id TEXT REFERENCES projects(id),
			title TEXT NOT NULL,
			body_md TEXT NOT NULL DEFAULT '',
			rev INTEGER NOT NULL DEFAULT 1,
			last_source TEXT NOT NULL DEFAULT 'app',
			pinned_at TEXT,
			archived_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			state_rev INTEGER NOT NULL DEFAULT 1,
			bot_id TEXT DEFAULT '${LITTLE_GOBLIN_NOTE_OWNER}',
			last_chat TEXT
		)`);
	// Existing rows initialize to 1 — strictly below anything minted
	// after the upgrade.
	if (
		db
			.query<{ name: string }, []>("SELECT name FROM pragma_table_info('notes')")
			.all()
			.every((c) => c.name !== "state_rev")
	) {
		db.run("ALTER TABLE notes ADD COLUMN state_rev INTEGER NOT NULL DEFAULT 1");
	}
	if (db.query("SELECT 1 FROM pragma_table_info('notes') WHERE name = 'bot_id'").get() === null) {
		db.run(`ALTER TABLE notes ADD COLUMN bot_id TEXT DEFAULT '${LITTLE_GOBLIN_NOTE_OWNER}'`);
	}
	if (db.query("SELECT 1 FROM pragma_table_info('notes') WHERE name = 'last_chat'").get() === null) {
		db.run("ALTER TABLE notes ADD COLUMN last_chat TEXT");
	}
	db.run(`CREATE INDEX IF NOT EXISTS notes_checklist_candidates
		ON notes ((pinned_at IS NOT NULL) DESC, updated_at DESC)
		WHERE archived_at IS NULL AND ${CHECKLIST_CANDIDATE_SQL}`);
	// Full pre-write copies — `source` names the write that superseded
	// this state.
	db.run(`
		CREATE TABLE IF NOT EXISTS note_versions (
			note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
			rev INTEGER NOT NULL,
			title TEXT NOT NULL,
			body_md TEXT NOT NULL,
			source TEXT NOT NULL CHECK (source IN ('app','agent','rewrite','append','restore')),
			conversation TEXT,
			at TEXT NOT NULL,
			PRIMARY KEY (note_id, rev)
		)`);
	db.run(`
		CREATE TABLE IF NOT EXISTS note_edits (
			note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
			rev INTEGER NOT NULL,
			at TEXT NOT NULL,
			author_bot_id TEXT,
			what TEXT,
			reason TEXT,
			title_change TEXT,
			body_change TEXT,
			PRIMARY KEY (note_id, rev)
		)`);
	// External-content FTS5: rows join on notes.rowid — the TEXT
	// primary key isn't the rowid.
	// 'rebuild' reads the content table — no hand-rolled backfill.
	const created = db.transaction(() => {
		const created = [];
		const exists = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
		for (const [index, tokenizer] of [["notes_fts", "porter"], ["notes_word_fts", "unicode61"]] as const) {
			const missing = exists.get(index) === null;
			db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(
				title, body_md, content='notes', content_rowid='rowid', tokenize='${tokenizer}'
			)`);
			db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_ai AFTER INSERT ON notes BEGIN
				INSERT INTO ${index}(rowid, title, body_md) VALUES (new.rowid, new.title, new.body_md); END`);
			db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_ad AFTER DELETE ON notes BEGIN
				INSERT INTO ${index}(${index}, rowid, title, body_md)
				VALUES('delete', old.rowid, old.title, old.body_md); END`);
			db.run(`CREATE TRIGGER IF NOT EXISTS ${index}_au AFTER UPDATE ON notes BEGIN
				INSERT INTO ${index}(${index}, rowid, title, body_md)
				VALUES('delete', old.rowid, old.title, old.body_md);
				INSERT INTO ${index}(rowid, title, body_md) VALUES (new.rowid, new.title, new.body_md); END`);
			if (missing) {
				db.run(`INSERT INTO ${index}(${index}) VALUES('rebuild')`);
				created.push(index);
			}
		}
		return created;
	}).immediate();
	if (created.length > 0) {
		log.info("note search indexes initialized", { indexes: created });
	}
}

interface NoteRow {
	id: string;
	project_id: string | null;
	bot_id: string | null;
	title: string;
	body_md: string;
	rev: number;
	state_rev: number;
	last_source: string;
	pinned_at: string | null;
	archived_at: string | null;
	created_at: string;
	updated_at: string;
	last_chat: string | null;
}

type NoteListRow = Pick<
	NoteRow,
	| "id"
	| "project_id"
	| "bot_id"
	| "title"
	| "rev"
	| "state_rev"
	| "pinned_at"
	| "archived_at"
	| "updated_at"
	| "body_md"
>;

interface VersionRow {
	rev: number;
	title: string;
	body_md: string;
	source: string;
	conversation: string | null;
	at: string;
}

interface EditMetaRow {
	rev: number;
	at: string;
	author_bot_id: string | null;
	what: string | null;
	reason: string | null;
}

type EditRow = EditMetaRow & { title_change: string | null; body_change: string | null };

function toEditMeta(row: EditMetaRow, botName: (id: string) => string): NoteEditMeta {
	return {
		rev: row.rev,
		at: row.at,
		author: row.author_bot_id === null ? "operator" : { botId: row.author_bot_id, name: botName(row.author_bot_id) },
		what: row.what,
		reason: row.reason,
	};
}

function toNote(r: NoteRow): Note {
	return {
		id: r.id,
		projectId: r.project_id,
		botId: r.bot_id,
		title: r.title,
		body: r.body_md,
		rev: r.rev,
		stateRev: r.state_rev,
		lastSource: noteSource(r.last_source, "last_source"),
		pinnedAt: r.pinned_at,
		archivedAt: r.archived_at,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		...(r.last_chat === null ? {} : { lastChat: r.last_chat }),
	};
}

function toVersionMeta(
	r: Pick<VersionRow, "rev" | "source" | "conversation" | "at">,
	bytes: number,
): NoteVersionMeta {
	return {
		rev: r.rev,
		source: noteSource(r.source, "source"),
		conversation: r.conversation,
		at: r.at,
		bytes,
	};
}

const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;
const LIST_CONTINUATION = /^[ \t]+\S/;
const TABLE_ROW = /^[ \t]*\|/;

function continuesTable(kept: string, added: string): boolean {
	return TABLE_ROW.test(kept.slice(kept.lastIndexOf("\n") + 1)) && TABLE_ROW.test(added);
}

function endsInListItem(text: string): boolean {
	let end = text.length;
	for (;;) {
		const start = text.lastIndexOf("\n", end - 1) + 1;
		const line = text.slice(start, end).replace(/\r$/, "");
		if (LIST_ITEM.test(line)) return true;
		if (start === 0 || !LIST_CONTINUATION.test(line)) return false;
		end = start - 1;
	}
}

export function openNotes(
	store: ConversationStore,
	deps: {
		now?: (() => Date) | undefined;
	} = {},
): NoteStore {
	const db = store.db;
	const now = deps.now ?? (() => new Date());
	const qGet = db.query<NoteRow, [string]>("SELECT * FROM notes WHERE id = ?");
	const longLists = new Map<string, { rev: number; checklist: NoteChecklist | undefined }>();
	function checklistFor(row: NoteListRow) {
		if (row.body_md.length < LIST_PREVIEW_SOURCE_CHARS) return noteChecklist(row.body_md);
		const cached = longLists.get(row.id);
		if (cached?.rev === row.rev) return cached.checklist;
		const note = get(row.id);
		if (note?.rev !== row.rev) return undefined;
		const checklist = noteChecklist(note.body);
		if (longLists.size >= 1024) longLists.clear();
		longLists.set(row.id, { rev: row.rev, checklist });
		return checklist;
	}
	const qChecklistCandidates = db.query<NoteListRow, [number]>(
		`SELECT id, project_id, bot_id, title, rev, state_rev, pinned_at, archived_at, updated_at,
			substr(body_md, 1, ${LIST_PREVIEW_SOURCE_CHARS}) AS body_md
		 FROM notes
		 WHERE archived_at IS NULL AND ${CHECKLIST_CANDIDATE_SQL}
			AND rowid NOT IN (
				SELECT rowid FROM notes
				WHERE archived_at IS NULL
				ORDER BY pinned_at IS NOT NULL DESC, updated_at DESC, rowid ASC
				LIMIT ?
			)
		 ORDER BY pinned_at IS NOT NULL DESC, updated_at DESC, rowid ASC`,
	);
	function summarizeNote(r: NoteListRow): NoteSummary {
		const checklist = r.archived_at === null ? checklistFor(r) : undefined;
		return {
			id: r.id,
			projectId: r.project_id,
			botId: r.bot_id,
			title: r.title,
			rev: r.rev,
			stateRev: r.state_rev,
			pinnedAt: r.pinned_at,
			archivedAt: r.archived_at,
			updatedAt: r.updated_at,
			preview: headOf(flatLine(r.body_md), 200),
			...(checklist && { checklist }),
		};
	}
	const qExists = db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM notes WHERE id = ?");
	const qNewestVersion = db.query<{ at: string }, [string]>(
		"SELECT at FROM note_versions WHERE note_id = ? ORDER BY rev DESC LIMIT 1",
	);
	// Selecting body_md itself would materialize every full-history
	// copy to compute a byte count.
	const qVersionMetas = db.query<
		{ rev: number; source: string; conversation: string | null; at: string; bytes: number },
		[string]
	>(
		`SELECT rev, source, conversation, at, length(CAST(body_md AS BLOB)) AS bytes
		 FROM note_versions WHERE note_id = ? ORDER BY rev DESC`,
	);
	const qVersion = db.query<VersionRow, [string, number]>(
		"SELECT * FROM note_versions WHERE note_id = ? AND rev = ?",
	);
	const qEditMetas = db.query<EditMetaRow, [string, number, number]>(
		`SELECT rev, at, author_bot_id, what, reason FROM note_edits
		 WHERE note_id = ? AND rev < ? ORDER BY rev DESC LIMIT ?`,
	);
	const qEdit = db.query<EditRow, [string, number]>(
		"SELECT * FROM note_edits WHERE note_id = ? AND rev = ?",
	);

	function get(id: string): Note | null {
		const row = qGet.get(id);
		return row === null ? null : toNote(row);
	}

	function mustGet(id: string): Note {
		const note = get(id);
		if (note === null) throw new NoteInputError(`no such note: ${id}`);
		return note;
	}

	function chatBot(conversation: string): string {
		return store.bots.membership(conversation)?.botId ?? LITTLE_GOBLIN_NOTE_OWNER;
	}

	function botName(id: string): string {
		return id === LITTLE_GOBLIN_NOTE_OWNER ? "Little Goblin" : (store.bots.name(id) ?? id);
	}

	function ownerName(note: Pick<Note, "botId">): string {
		return note.botId === null ? "Global" : botName(note.botId);
	}

	function checkAgentWrite(note: Note, conversation: string): void {
		const access = noteAccess(note, chatBot(conversation));
		if (access === "write") return;
		log.info("note write refused", { note: note.id, conversation, access });
		throw new NoteInputError(
			access === "read"
				? `note ${note.id} belongs to ${ownerName(note)}; this chat can read it but not edit it`
				: `note ${note.id} belongs to another bot; this chat can't use it`,
		);
	}

	function checkBotOwner(botId: string | null): void {
		if (botId === null || botId === LITTLE_GOBLIN_NOTE_OWNER) return;
		if (store.bots.get(botId) === null) throw new NoteInputError(`no such bot: ${botId}`);
	}

	function recordEdit(previous: Pick<Note, "title" | "body">, next: Note, message: NoteWriteOptions) {
		const title = previous.title === next.title ? null : { before: previous.title, after: next.title };
		const body = noteBodyChange(previous.body, next.body);
		const membership = next.lastSource === "agent" && message.conversation !== undefined
			? store.bots.membership(message.conversation)
			: null;
		const authorBotId = next.lastSource === "agent" ? membership?.botId ?? LITTLE_GOBLIN_NOTE_OWNER : null;
		db.run(
			`INSERT INTO note_edits
			 (note_id, rev, at, author_bot_id, what, reason, title_change, body_change)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				next.id,
				next.rev,
				next.updatedAt,
				authorBotId,
				message.what?.trim() || null,
				message.reason?.trim() || null,
				title === null ? null : JSON.stringify(title),
				body === null ? null : JSON.stringify(body),
			],
		);
	}

	// Runs inside the caller's transaction — bun:sqlite nesting isn't
	// savepoints: an inner throw leaves the outer statements committed.
	function applyWrite(
		id: string,
		next: { title?: string | undefined; body?: string | undefined },
		source: NoteSource,
		opts: NoteWriteOptions,
	): Note {
		const current = mustGet(id);
		if (source === "agent" && opts.conversation !== undefined) {
			checkAgentWrite(current, opts.conversation);
		}
		if (current.archivedAt !== null) {
			throw new NoteInputError("note is archived");
		}
		if (opts.expectedRev !== undefined && opts.expectedRev !== current.rev) {
			log.info("note conflict", {
				note: id,
				expectedRev: opts.expectedRev,
				rev: current.rev,
			});
			throw new NoteConflictError(current);
		}
		if (opts.expectedStateRev !== undefined && opts.expectedStateRev !== current.stateRev) {
			log.info("note conflict", {
				note: id,
				expectedStateRev: opts.expectedStateRev,
				stateRev: current.stateRev,
			});
			throw new NoteConflictError(current);
		}
		const title = next.title === undefined || source === "restore" ? next.title ?? current.title : next.title.trim();
		if (title === "" && title !== current.title) throw new NoteInputError("note title is empty");
		const body = next.body ?? current.body;
		checkBodySize(body, current.body.length);
		if (title === current.title && body === current.body) return current;
		const lastChat = source === "agent" ? appConversationOf(opts.conversation) : current.lastChat ?? null;
		// The PRE-write state is the version — its `source` names the
		// write superseding it.
		let versioned = false;
		if (source !== "app" || current.lastSource !== "app") {
			versioned = true;
		} else {
			const newest = qNewestVersion.get(id);
			versioned = newest === null || now().getTime() - Date.parse(newest.at) > APP_VERSION_GAP_MS;
		}
		if (versioned) {
			db.run(
				`INSERT INTO note_versions (note_id, rev, title, body_md, source, conversation, at)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[
					id,
					current.rev,
					current.title,
					current.body,
					source,
					opts.conversation ?? null,
					now().toISOString(),
				],
			);
			db.run(
				`DELETE FROM note_versions WHERE note_id = ? AND rev NOT IN
					 (SELECT rev FROM note_versions WHERE note_id = ? ORDER BY rev DESC LIMIT ?)`,
				[id, id, VERSION_CAP],
			);
		}
		const updatedAt = now().toISOString();
		db.run(
			"UPDATE notes SET title = ?, body_md = ?, rev = rev + 1, state_rev = state_rev + 1, last_source = ?, updated_at = ?, last_chat = ? WHERE id = ?",
			[title, body, source, updatedAt, lastChat, id],
		);
		const updated = mustGet(id);
		recordEdit(current, updated, opts);
		log.info("note write", {
			note: id,
			rev: updated.rev,
			source,
			conversation: opts.conversation ?? null,
			charsBefore: current.body.length,
			charsAfter: body.length,
			versioned,
		});
		return updated;
	}

	function write(
		id: string,
		next: { title?: string | undefined; body?: string | undefined },
		source: NoteSource,
		opts: NoteWriteOptions = {},
	): Note {
		return db.transaction(() => applyWrite(id, next, source, opts))();
	}

	function applyMove(id: string, owner: NoteOwner): void {
		const botId = owner.botId;
		const current = get(id);
		if (current !== null && current.projectId === null && current.botId === botId) return;
		db.run(
			"UPDATE notes SET project_id = NULL, bot_id = ?, state_rev = state_rev + 1, last_chat = NULL WHERE id = ?",
			[botId, id],
		);
		log.info("note moved", { note: id, bot: botId });
	}

	function applyFlag(
		id: string,
		column: "pinned_at" | "archived_at",
		name: "pinned" | "archived",
		on: boolean,
	): void {
		const current = get(id);
		const already = column === "pinned_at" ? current?.pinnedAt : current?.archivedAt;
		if (current !== null && (already !== null) === on) return;
		db.run(`UPDATE notes SET ${column} = ?, state_rev = state_rev + 1 WHERE id = ?`, [
			on ? now().toISOString() : null,
			id,
		]);
		log.info(`note ${name}`, { note: id, [name]: on });
	}

	const patch: NoteStore["patch"] = (id, next, source, opts = {}) =>
		db.transaction(() => {
			const current = mustGet(id);
			if (opts.expectedStateRev !== undefined && opts.expectedStateRev !== current.stateRev) {
				log.info("note conflict", {
					note: id,
					expectedStateRev: opts.expectedStateRev,
					stateRev: current.stateRev,
				});
				throw new NoteConflictError(current);
			}
			if (next.pinned !== undefined) applyFlag(id, "pinned_at", "pinned", next.pinned);
			if (next.title !== undefined || next.body !== undefined) {
				applyWrite(id, next, source, { ...opts, expectedStateRev: undefined });
			}
			if (next.archived !== undefined) applyFlag(id, "archived_at", "archived", next.archived);
			return mustGet(id);
		})();

	const create = db.transaction((input: NoteCreate, source: "app" | "agent" = "app"): Note => {
		const title = input.title.trim();
		if (title === "") throw new NoteInputError("note title is empty");
		checkBodySize(input.body ?? "");
		const id = randomUUID();
		const at = now().toISOString();
		const lastChat = appConversationOf(input.conversation);
		db.run(
			`INSERT INTO notes (id, bot_id, title, body_md, rev, state_rev, last_source, created_at, updated_at, last_chat)
			 VALUES (?, COALESCE((SELECT bot_id FROM bot_chats WHERE conversation_id = ?), ?),
				?, ?, 1, 1, ?, ?, ?, ?)`,
			[
				id, input.conversation ?? null, LITTLE_GOBLIN_NOTE_OWNER,
				title, input.body ?? "", source, at, at, lastChat,
			],
		);
		const created = mustGet(id);
		recordEdit({ title: "", body: "" }, created, input);
		log.info("note created", { note: id, bot: created.botId, title });
		return created;
	});

	function applyDelete(id: string): void {
		db.run("DELETE FROM note_edits WHERE note_id = ?", [id]);
		db.run("DELETE FROM note_versions WHERE note_id = ?", [id]);
		db.run("DELETE FROM notes WHERE id = ?", [id]);
		log.info("note deleted", { note: id });
	}

	function requireArchived(note: Note): void {
		if (note.archivedAt === null) {
			throw new NoteInputError("only an archived note can be deleted — archive it first");
		}
	}

	return {
		create,
		get,
		list(filter = {}) {
			const clauses: string[] = [];
			const params: (string | number)[] = [];
			let join = "";
			if (filter.q !== undefined && filter.q !== "") {
				const match = toFtsQuery(filter.q, filter.wordStart);
				if (match === null) {
					// A query that strips to nothing matches nothing —
					// never a silent unfiltered list.
					clauses.push("1 = 0");
				} else {
					const index = filter.wordStart ? "notes_word_fts" : "notes_fts";
					join = `JOIN ${index} ON ${index}.rowid = n.rowid`;
					clauses.push(`${index} MATCH ?`);
					params.push(match);
				}
			}
			if (filter.owner !== undefined) {
				if (filter.owner.botId === null) {
					clauses.push("n.project_id IS NULL AND n.bot_id IS NULL");
				} else {
					clauses.push("n.project_id IS NULL AND n.bot_id = ?");
					params.push(filter.owner.botId);
				}
			} else if (filter.reachableBy !== undefined) {
				clauses.push("n.project_id IS NULL AND (n.bot_id IS NULL OR n.bot_id = ?)");
				params.push(filter.reachableBy);
			}
			clauses.push(
				filter.archived === true ? "n.archived_at IS NOT NULL" : "n.archived_at IS NULL",
			);
			params.push(filter.limit ?? LIST_DEFAULT_LIMIT);
			const rows = db
				.query<NoteListRow, (string | number)[]>(
					`SELECT n.id, n.project_id, n.bot_id, n.title, n.rev, n.state_rev, n.pinned_at,
						n.archived_at, n.updated_at,
						substr(n.body_md, 1, ${LIST_PREVIEW_SOURCE_CHARS}) AS body_md
					 FROM notes n ${join}
					 WHERE ${clauses.join(" AND ")}
					 ORDER BY n.pinned_at IS NOT NULL DESC, n.updated_at DESC, n.rowid ASC
					 LIMIT ?`,
				)
				.all(...params);
			return rows.map(summarizeNote);
		},
		listChecklists(offset) {
			return qChecklistCandidates.all(offset)
				.map(summarizeNote)
				.filter((summary) => summary.checklist !== undefined);
		},
		write,
		patch,
		append(id, text, source, conversation, message) {
			const current = mustGet(id);
			const kept = current.body.replace(/[\r\n]+$/, "");
			const added = text.replace(/^[\r\n]+/, "");
			const line = current.body.includes("\r\n") ? "\r\n" : "\n";
			const gap = (endsInListItem(kept) && LIST_ITEM.test(added)) || continuesTable(kept, added) ? line : line + line;
			const body = current.body === "" ? text : `${kept}${gap}${added}`;
			return write(id, { body }, source, { ...message, conversation, expectedRev: current.rev });
		},
		replaceRanges(id, edits, conversation, message) {
			const current = mustGet(id);
			if (conversation !== undefined) checkAgentWrite(current, conversation);
			const refuse = (reason: string): never => {
				log.info("note range refused", { note: id, conversation: conversation ?? null, reason });
				throw new NoteRangeError(reason, current.rev);
			};
			const sorted = edits.map((raw, i) => {
				const edit = inLineBreaksOf(current.body, raw);
				const place = placeEdit(current.body, edit);
				return typeof place === "string" ? refuse(`edit ${i}: ${place}`) : { ...place, text: edit.text };
			}).sort((a, b) => a.start - b.start);
			let prevEnd: number | null = null;
			for (const [i, e] of sorted.entries()) {
				if (prevEnd !== null && prevEnd > e.start) refuse(`edit ${i}: ranges overlap`);
				prevEnd = e.end;
			}
			// Back-to-front keeps earlier offsets valid while applying.
			let body = current.body;
			for (const e of [...sorted].reverse()) {
				body = body.slice(0, e.start) + e.text + body.slice(e.end);
			}
			return write(id, { body }, "agent", { ...message, conversation, expectedRev: current.rev });
		},
		restore(id, rev, expectedRev) {
			// One transaction: the version read and the guarded write must
			// see the same row — a concurrent bump between them would let
			// a stale caller roll live content back.
			return db.transaction(() => {
				const version = qVersion.get(id, rev);
				if (version === null) throw new NoteInputError(`note ${id} has no rev ${rev}`);
				const before = mustGet(id);
				const restored = applyWrite(
					id,
					{ title: version.title, body: version.body_md },
					"restore",
					{ expectedRev, what: `Restored revision ${rev}` },
				);
				if (restored.rev === before.rev) {
					log.info("note restore changed nothing", { note: id, fromRev: rev, rev: restored.rev });
				} else {
					log.info("note restored", { note: id, fromRev: rev, newRev: restored.rev });
				}
				return restored;
			})();
		},
		setPinned: (id, pinned) => patch(id, { pinned }, "app"),
		setArchived(id, archived, conversation) {
			return db.transaction(() => {
				const current = mustGet(id);
				if (conversation !== undefined) checkAgentWrite(current, conversation);
				if ((current.archivedAt !== null) !== archived) applyFlag(id, "archived_at", "archived", archived);
				return mustGet(id);
			})();
		},
		listVersions(id) {
			mustGet(id);
			return qVersionMetas.all(id).map((r) => toVersionMeta(r, r.bytes));
		},
		getVersion(id, rev) {
			mustGet(id);
			const row = qVersion.get(id, rev);
			return row === null ? null : { ...toVersionMeta(row, Buffer.byteLength(row.body_md)), title: row.title, body: row.body_md };
		},
		listEdits(id, before = Number.MAX_SAFE_INTEGER) {
			if (qExists.get(id) === null) throw new NoteInputError(`no such note: ${id}`);
			const limit = 50;
			const rows = qEditMetas.all(id, before, limit + 1);
			const edits = rows.slice(0, limit).map((row) => toEditMeta(row, botName));
			// oxlint-disable-next-line typescript/no-non-null-assertion -- rows.length > limit means edits (the first limit rows) is non-empty
			return { edits, before: rows.length > limit ? edits.at(-1)!.rev : null };
		},
		getEdit(id, rev) {
			const row = qEdit.get(id, rev);
			return row === null ? null : {
				...toEditMeta(row, botName),
				title:
					row.title_change === null
						? null
						: parseJsonColumn(row.title_change, noteTextChangeSchema, "notes.title_change"),
				body:
					row.body_change === null
						? null
						: parseJsonColumn(row.body_change, noteBodyChangeSchema, "notes.body_change"),
			};
		},
		delete(id) {
			db.transaction(() => {
			requireArchived(mustGet(id));
			applyDelete(id);
			})();
	},
	batch(selection, batch) {
		db.transaction(() => {
			if (batch.action === "move") checkBotOwner(batch.owner.botId);
			for (const { id, stateRev } of selection) {
				const note = get(id);
				if (note === null || note.stateRev !== stateRev) {
					log.info("note batch selection changed", { note: id, expected: stateRev, action: batch.action });
					throw new NoteSelectionError("A selected note changed. Review the list and select it again.");
				}
				if (batch.action === "delete") requireArchived(note);
			}
			for (const { id } of selection) {
				switch (batch.action) {
					case "move":
						applyMove(id, batch.owner);
						break;
					case "archive":
					case "restore":
						applyFlag(id, "archived_at", "archived", batch.action === "archive");
						break;
					case "delete":
						applyDelete(id);
						break;
				}
			}
		})();
		},
		chatBot,
		ownerName,
	};
}
