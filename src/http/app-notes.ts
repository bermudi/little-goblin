import { z } from "zod";
import { ProviderError, providerFailureMessage } from "../agent/provider-errors.ts";
import { appIdOf } from "../conversation-address.ts";
import { log } from "../log.ts";
import { NOTE_EDIT_MESSAGE_MAX } from "../note-edit.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from '../note-owner.ts';
import type { NoteOwner } from '../note-owner.ts';
import { NOTE_BODY_MAX, NoteConflictError, NoteInputError, NoteRangeError, NoteSelectionError } from '../notes.ts';
import type { Note, NoteStore } from '../notes.ts';
import { jsonBodyRefusal, NO_STORE } from './app-shared.ts';
import { forPerson, refusalText } from "./refusal-words.ts";
import type { AppChannelDeps } from './app-shared.ts';
import type {
	AppNote,
	AppNoteCreate,
	AppNoteList,
	AppNoteRewriteResponse,
	AppNoteSummary,
	AppNoteVersion,
	AppNoteVersionList,
} from "./app-wire.ts";
import { versionedJson } from "./live-version.ts";
import { matchGroup } from "../match-group.ts";
import { errorMessage } from "../narrow.ts";

const noteTitle = z.string().trim().min(1).max(200, forPerson("A note title can be at most 200 characters."));

const noteCreateBody: z.ZodType<AppNoteCreate> = z.strictObject({
	title: noteTitle,
	body: z.string().max(NOTE_BODY_MAX).optional(),
	conversation: z.string().refine((id) => appIdOf(id) !== null, "expected an app conversation id").optional(),
});

const notePatchBody = z
	.object({
		title: noteTitle.optional(),
		body: z.string().optional(),
		pinned: z.boolean().optional(),
		archived: z.boolean().optional(),
		source: z.enum(["app", "rewrite"]).optional(),
		reason: z.string().trim().max(NOTE_EDIT_MESSAGE_MAX).optional(),
	})
	.strict()
	.refine(
		(p) =>
			p.title !== undefined ||
			p.body !== undefined ||
			p.pinned !== undefined ||
			p.archived !== undefined,
		{ message: "nothing to write" },
	);

const noteAppendBody = z.object({ text: z.string().min(1).max(NOTE_BODY_MAX) });

const NOTE_LIST_LIMIT = 1000;

const noteOwner = z.strictObject({ botId: z.string().min(1).max(200).nullable() });

const noteBatch = z.object({
	selection: z.array(z.object({ id: z.string().min(1).max(200), stateRev: z.number().int().positive() }))
		.min(1)
		.max(NOTE_LIST_LIMIT)
		.refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, "Duplicate note"),
	change: z.discriminatedUnion("action", [
		z.object({ action: z.literal("move"), owner: noteOwner }),
		z.object({ action: z.enum(["archive", "restore", "delete"]) }),
	]),
});

const noteRewriteBody = z
	.object({
		selection: z
			.string()
			.min(1)
			.max(50_000, forPerson("Select at most 50,000 characters to rewrite."))
			.refine((s) => s.trim() !== "", { message: "selection is empty" }),
		instruction: z.string().trim().min(1).max(2_000, forPerson("The rewrite instruction can be at most 2,000 characters.")),
	})
	.strict();

function rewriteFailure(err: unknown): string {
	const guidance = providerFailureMessage(err, "try");
	if (guidance !== null) return guidance;
	if (err instanceof ProviderError) return "The model could not rewrite this. Check the model and try again.";
	return errorMessage(err);
}

function appNote(n: Note): AppNote {
	return {
		id: n.id,
		projectId: n.projectId,
		botId: n.botId,
		title: n.title,
		body: n.body,
		rev: n.rev,
		stateRev: n.stateRev,
		lastSource: n.lastSource,
		pinnedAt: n.pinnedAt,
		archivedAt: n.archivedAt,
		createdAt: n.createdAt,
		updatedAt: n.updatedAt,
	};
}

function appNoteSummary(s: ReturnType<NoteStore["list"]>[number]): AppNoteSummary {
	return {
		id: s.id,
		projectId: s.projectId,
		botId: s.botId,
		title: s.title,
		rev: s.rev,
		stateRev: s.stateRev,
		pinnedAt: s.pinnedAt,
		archivedAt: s.archivedAt,
		updatedAt: s.updatedAt,
		preview: s.preview,
	};
}

function noteResponse(n: Note, status = 200): Response {
	return Response.json(appNote(n), {
		status,
		headers: { ...NO_STORE, etag: `"${n.rev}"` },
	});
}

function noteError(err: unknown): Response | null {
	if (err instanceof NoteConflictError) {
		return Response.json(
			{ error: err.message, note: appNote(err.note) },
			{ status: 409, headers: { ...NO_STORE, etag: `"${err.note.rev}"` } },
		);
	}
	if (err instanceof NoteInputError && err.message.startsWith("no such note: ")) {
		return Response.json({ error: "This note was deleted." }, { status: 422, headers: NO_STORE });
	}
	if (err instanceof NoteSelectionError) {
		return Response.json({ error: err.message }, { status: 409, headers: NO_STORE });
	}
	if (err instanceof NoteInputError || err instanceof NoteRangeError) {
		return Response.json({ error: err.message }, { status: 422, headers: NO_STORE });
	}
	return null;
}

function ifMatchRev(req: Request): number | null {
	const header = req.headers.get("if-match");
	if (header === null) return null;
	const m = header.trim().match(/^(?:W\/)?"(\d+)"$/);
	if (m === null) return null;
	const rev = Number.parseInt(matchGroup(m, 1), 10);
	return Number.isSafeInteger(rev) ? rev : null;
}

export interface NoteListQuery {
	owner?: NoteOwner | undefined;
	q: string | null;
	archivedOnly: boolean;
}

export function noteListBody(
	deps: Pick<AppChannelDeps, "notes">,
	query: NoteListQuery,
): AppNoteList {
	const rows = deps.notes.list({
		owner: query.owner,
		...(query.q !== null && query.q !== "" ? { q: query.q, wordStart: true } : {}),
		...(query.archivedOnly ? { archived: true } : {}),
		limit: NOTE_LIST_LIMIT + 1,
	});
	return {
		notes: rows.slice(0, NOTE_LIST_LIMIT).map(appNoteSummary),
		truncated: rows.length > NOTE_LIST_LIMIT,
	};
}

export function noteListVersioned(deps: Pick<AppChannelDeps, "notes">): unknown {
	return {
		active: noteListBody(deps, { q: null, archivedOnly: false }),
		archived: noteListBody(deps, { q: null, archivedOnly: true }),
	};
}

export async function handleNotesRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	const path = url.pathname;

	if (path === "/api/app/notes") {
		if (req.method === "GET") {
			const q = url.searchParams.get("q");
			const archivedOnly = url.searchParams.get("archived") === "1";
			const ownerParam = url.searchParams.get("owner");
			const owner = ownerParam === "global"
				? { botId: null }
				: ownerParam === LITTLE_GOBLIN_NOTE_OWNER
						|| (ownerParam !== null && deps.store.bots.get(ownerParam) !== null)
					? { botId: ownerParam }
					: undefined;
			if (ownerParam !== null && owner === undefined) {
				return Response.json({ error: "invalid note owner" }, { status: 422, headers: NO_STORE });
			}
			const body = noteListBody(deps, { owner, q, archivedOnly });
			if (body.truncated) {
				log.warn("app note list truncated", {
					q: q ?? null,
					archived: archivedOnly,
				});
			}
			return owner === undefined && q === null && archivedOnly === false
				? versionedJson(body, noteListVersioned(deps))
				: Response.json(body, { headers: NO_STORE });
		}
		if (req.method === "POST") {
			const refusedJson = jsonBodyRefusal(req);
			if (refusedJson !== null) return refusedJson;
			let json: unknown;
			try {
				json = await req.json();
			} catch {
				return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
			}
			const parsed = noteCreateBody.safeParse(json);
			if (!parsed.success) {
				return Response.json(
					{ error: refusalText(parsed.error) },
					{ status: 422, headers: NO_STORE },
				);
			}
			try {
				const conversation = parsed.data.conversation;
				if (conversation !== undefined && deps.store.get(conversation) === null) {
					return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
				}
				const note = deps.notes.create(parsed.data);
				return noteResponse(note, 201);
			} catch (err) {
				const res = noteError(err);
				if (res !== null) return res;
				throw err;
			}
		}
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}

	if (path === "/api/app/notes/batch") {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = noteBatch.safeParse(json);
		if (!parsed.success) {
			return Response.json({ error: refusalText(parsed.error) }, { status: 422, headers: NO_STORE });
		}
		try {
			deps.notes.batch(parsed.data.selection, parsed.data.change);
			return Response.json({ ok: true }, { headers: NO_STORE });
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteRewriteMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/rewrite$/);
	if (noteRewriteMatch) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.rewriteNote === undefined) {
			return Response.json({ error: "rewrite unavailable" }, { status: 503, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = noteRewriteBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: refusalText(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		const note = deps.notes.get(matchGroup(noteRewriteMatch, 1));
		if (note === null) {
			return Response.json({ error: "This note was deleted." }, { status: 404, headers: NO_STORE });
		}
		if (note.archivedAt !== null) {
			// oxlint-disable-next-line typescript/no-non-null-assertion -- noteError always responds to a NoteInputError (see noteError above)
			return noteError(new NoteInputError("note is archived"))!;
		}
		let replacement: string;
		try {
			replacement = await deps.rewriteNote(note.id, parsed.data, req.signal);
		} catch (err) {
			log.warn("app note rewrite failed", err, { note: note.id });
			return Response.json({ error: rewriteFailure(err) }, { status: 502, headers: NO_STORE });
		}
		return Response.json({ replacement } satisfies AppNoteRewriteResponse, {
			headers: NO_STORE,
		});
	}

	const noteRestoreMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/versions\/(\d+)\/restore$/);
	if (noteRestoreMatch) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const expectedRev = ifMatchRev(req);
		if (expectedRev === null) {
			return Response.json(
				{ error: "If-Match required for restore" },
				{ status: 428, headers: NO_STORE },
			);
		}
		try {
			const note = deps.notes.restore(
				matchGroup(noteRestoreMatch, 1),
				Number.parseInt(matchGroup(noteRestoreMatch, 2), 10),
				expectedRev,
			);
			return noteResponse(note);
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteEditsMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/edits(?:\/(\d+))?$/);
	if (noteEditsMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const revision = noteEditsMatch[2];
		const before = url.searchParams.get("before");
		const parsed = z.coerce.number().int().positive().optional().safeParse(revision ?? before ?? undefined);
		if (!parsed.success) {
			return Response.json({ error: "invalid note revision" }, { status: 422, headers: NO_STORE });
		}
		if (revision !== undefined) {
			// oxlint-disable-next-line typescript/no-non-null-assertion -- parsed.success was checked above and revision (the parse input here) is defined, so data is a number
			const revisionNum = parsed.data!;
			const edit = deps.notes.getEdit(matchGroup(noteEditsMatch, 1), revisionNum);
			if (edit === null) {
				return Response.json({ error: "no recorded edit" }, { status: 404, headers: NO_STORE });
			}
			return Response.json(edit, { headers: NO_STORE });
		}
		try {
			return Response.json(deps.notes.listEdits(matchGroup(noteEditsMatch, 1), parsed.data), { headers: NO_STORE });
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteVersionMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/versions\/(\d+)$/);
	if (noteVersionMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		try {
			const version = deps.notes.getVersion(
				matchGroup(noteVersionMatch, 1),
				Number.parseInt(matchGroup(noteVersionMatch, 2), 10),
			);
			if (version === null) {
				return Response.json({ error: "no such version" }, { status: 404, headers: NO_STORE });
			}
			const body: AppNoteVersion = version;
			return Response.json(body, { headers: NO_STORE });
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteVersionsMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/versions$/);
	if (noteVersionsMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		try {
			const body: AppNoteVersionList = {
				versions: deps.notes.listVersions(matchGroup(noteVersionsMatch, 1)),
			};
			return Response.json(body, { headers: NO_STORE });
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteAppendMatch = path.match(/^\/api\/app\/notes\/([^/]+)\/append$/);
	if (noteAppendMatch) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = noteAppendBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: refusalText(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		try {
			const note = deps.notes.append(matchGroup(noteAppendMatch, 1), parsed.data.text, "append");
			return noteResponse(note);
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	const noteMatch = path.match(/^\/api\/app\/notes\/([^/]+)$/);
	if (noteMatch) {
		const noteId = matchGroup(noteMatch, 1);
		if (req.method === "GET") {
			const note = deps.notes.get(noteId);
			if (note === null) {
				return Response.json({ error: "This note was deleted." }, { status: 404, headers: NO_STORE });
			}
			return noteResponse(note);
		}
		if (req.method === "DELETE") {
			try {
				deps.notes.delete(noteId);
				return Response.json({ ok: true }, { headers: NO_STORE });
			} catch (err) {
				const res = noteError(err);
				if (res !== null) return res;
				throw err;
			}
		}
		if (req.method !== "PATCH") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = notePatchBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: refusalText(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		const note = deps.notes.get(noteId);
		if (note === null) {
			return Response.json({ error: "This note was deleted." }, { status: 404, headers: NO_STORE });
		}
		const patch = parsed.data;
		const wantsContent = patch.title !== undefined || patch.body !== undefined;
		let expectedRev: number | undefined;
		if (wantsContent) {
			const rev = ifMatchRev(req);
			if (rev === null) {
				return Response.json(
					{ error: "If-Match required for content writes" },
					{ status: 428, headers: NO_STORE },
				);
			}
			if (rev !== note.rev) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- noteError always responds to a NoteConflictError (see noteError above)
				return noteError(new NoteConflictError(note))!;
			}
			expectedRev = rev;
			if (note.archivedAt !== null) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- noteError always responds to a NoteInputError (see noteError above)
				return noteError(new NoteInputError("note is archived"))!;
			}
		}
		try {
			const updated = deps.notes.patch(noteId, parsed.data, parsed.data.source ?? "app", {
				expectedRev,
				reason: parsed.data.reason,
			});
			return noteResponse(updated);
		} catch (err) {
			const res = noteError(err);
			if (res !== null) return res;
			throw err;
		}
	}

	return null;
}
