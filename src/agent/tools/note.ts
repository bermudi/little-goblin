import { z } from "zod";
import { localTime } from "../../local-time.ts";
import { defineTool } from "../../tool.ts";
import { NOTE_EDIT_MESSAGE_MAX } from "../../note-edit.ts";
import {
	NOTE_BODY_MAX,
	NoteConflictError,
	NoteInputError,
	NoteRangeError,
	noteFence,
	noteSourceBytes,
} from "../../notes.ts";
import type { Note, NoteStore } from "../../notes.ts";
import { LITTLE_GOBLIN_NOTE_OWNER, noteAccess } from "../../note-owner.ts";
import type { SourceStore } from "../../sources.ts";
import { wholeBoundary } from "../../text-head.ts";

export interface NoteToolDeps {
	notes: NoteStore;
	conversation: string;
	editHistory?: boolean;
	legacyDeclaration?: boolean;
	sources?: SourceStore;
}

const listSchema = z.object({
	action: z.literal("list"),
	query: z.string().optional(),
	archived: z.boolean().optional(),
});
const READ_CHARS = 64_000;
const LIST_LIMIT = 200;

const readSchema = z.object({
	action: z.literal("read"),
	id: z.string().min(1),
	offset: z.number().int().min(0).optional(),
});
const createSchema = z.object({
	action: z.literal("create"),
	title: z.string().min(1).max(200),
	body: z.string({ error: "create needs the note's text in body; an empty body makes an empty note" }).max(NOTE_BODY_MAX),
	text: z.undefined({ error: "create takes the content in body, not text" }).optional(),
});
const appendSchema = z.object({
	action: z.literal("append"),
	id: z.string().min(1),
	text: z.string().min(1).max(NOTE_BODY_MAX),
});
const replaceSchema = z.object({
	action: z.literal("replace"),
	id: z.string().min(1),
	body: z.string().max(NOTE_BODY_MAX).optional(),
	title: z.string().min(1).max(200).optional(),
	rev: z.number().int().positive(),
});
const rangeSchema = z.object({
	action: z.literal("replace_range"),
	id: z.string().min(1),
	edits: z
		.array(
			z.object({
				start: z.number().int().min(0).optional(),
				end: z.number().int().min(0).optional(),
				expected: z.string().max(NOTE_BODY_MAX),
				text: z.string().max(NOTE_BODY_MAX),
			}),
		)
		.min(1)
		.max(500),
});
const archiveSchema = z.object({
	action: z.enum(["archive", "restore"]),
	id: z.string().min(1),
});
const actionSchema = z.discriminatedUnion("action", [
	listSchema,
	readSchema,
	createSchema,
	appendSchema,
	replaceSchema,
	rangeSchema,
	archiveSchema,
]);

const legacyActions = ["list", "read", "create", "append", "replace", "replace_range", "archive", "restore"] as const;
const inputShape = {
	action: z.enum(legacyActions),
	query: z.string().optional(),
	archived: z.boolean().optional(),
	id: z.string().optional(),
	offset: z.number().int().min(0).optional(),
	title: z.string().optional(),
	body: z.string().optional(),
	text: z.string().optional(),
	rev: z.number().int().positive().optional(),
	edits: rangeSchema.shape.edits.optional(),
};
const projectEraInputShape = {
	scope: z.enum(["here", "all"]).optional(),
	where: z.enum(["here", "loose"]).optional(),
};
const legacyInputShape = {
	action: inputShape.action,
	query: inputShape.query,
	archived: inputShape.archived,
	scope: projectEraInputShape.scope,
	id: inputShape.id,
	offset: inputShape.offset,
	title: inputShape.title,
	body: inputShape.body,
	where: projectEraInputShape.where,
	text: inputShape.text,
	rev: inputShape.rev,
	edits: inputShape.edits,
};

const editMessageShape = {
	what: z.string().trim().min(1).max(NOTE_EDIT_MESSAGE_MAX),
	reason: z.string().trim().min(1).max(NOTE_EDIT_MESSAGE_MAX),
};
const editHistorySchema = z.discriminatedUnion("action", [
	listSchema,
	readSchema,
	createSchema.extend({
		what: editMessageShape.what.optional(),
		reason: editMessageShape.reason.optional(),
	}),
	appendSchema.extend(editMessageShape),
	replaceSchema.extend(editMessageShape),
	rangeSchema.extend(editMessageShape),
	archiveSchema,
	z.object({
		action: z.literal("history"),
		id: readSchema.shape.id,
		before: replaceSchema.shape.rev.optional(),
	}),
	z.object({
		action: z.literal("diff"),
		id: readSchema.shape.id,
		rev: replaceSchema.shape.rev,
		offset: readSchema.shape.offset,
	}),
]);

function validateAction(schema: typeof actionSchema | typeof editHistorySchema) {
	return (value: unknown, ctx: z.RefinementCtx) => {
		const result = schema.safeParse(value);
		if (!result.success)
			for (const issue of result.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
			}
	};
}

const MISPLACED_BODY_FIELDS = ["text", "content", "markdown"] as const;

function refuseMisplacedBody<T extends z.ZodType>(schema: T) {
	return z.preprocess((raw, ctx) => {
		if (typeof raw !== "object" || raw === null || !("action" in raw) || raw.action !== "create") return raw;
		for (const field of MISPLACED_BODY_FIELDS) {
			if (field in raw && (raw as Record<string, unknown>)[field] !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: [field],
					message: `create needs the note's text in body, not ${field}`,
				});
			}
		}
		return raw;
	}, schema);
}

export const noteInputSchema = refuseMisplacedBody(
	z.object(inputShape).superRefine(validateAction(actionSchema)),
);
const legacyNoteInputSchema = refuseMisplacedBody(
	z.object(legacyInputShape).superRefine(validateAction(actionSchema)),
);
const historyInputShape = {
	...inputShape,
	action: z.enum([...legacyActions, "history", "diff"]),
	before: replaceSchema.shape.rev.optional().describe("List edits with revisions below this value"),
	what: editMessageShape.what.optional().describe("Required on edits. Summarize what changed"),
	reason: editMessageShape.reason.optional().describe("Required on edits. Explain why"),
};
const noteHistoryInputSchema = refuseMisplacedBody(
	z.object(historyInputShape).superRefine(validateAction(editHistorySchema)),
);
const legacyNoteHistoryInputSchema = refuseMisplacedBody(z.object({
	...legacyInputShape,
	action: historyInputShape.action,
	before: historyInputShape.before,
	what: historyInputShape.what,
	reason: historyInputShape.reason,
}).superRefine(validateAction(editHistorySchema)));

export const NOTE_HISTORY_DESCRIPTION = " For every edit, provide `what` changed and the `reason` for it. Use history with id to see authors and messages; use its before cursor for earlier edits. Use diff with id and rev to read changed text, paging with nextOffset.";

function actionable(err: unknown): { error: string; rev?: number } | null {
	if (err instanceof NoteConflictError) {
		return {
			error: `the note is at rev ${err.note.rev} — re-read it and retry`,
			rev: err.note.rev,
		};
	}
	if (err instanceof NoteRangeError) {
		return { error: err.message, rev: err.rev };
	}
	if (err instanceof NoteInputError) {
		return { error: err.message };
	}
	return null;
}

function ownerFields(
	n: Pick<Note, "botId">,
	deps: NoteToolDeps,
	chatBot: string,
): Record<string, unknown> {
	return {
		owner: deps.notes.ownerName(n),
		...(noteAccess(n, chatBot) === "read" ? { readOnly: true } : {}),
	};
}

function noteView(n: Note, deps: NoteToolDeps, chatBot: string): Record<string, unknown> {
	return { id: n.id, title: n.title, rev: n.rev, ...ownerFields(n, deps, chatBot), updated: localTime(n.updatedAt) };
}

function recordNoteSource(note: Note, deps: NoteToolDeps, prior?: Note): void {
	if (prior === undefined) {
		deps.sources?.recordWrite("note", note.id, noteSourceBytes(note), deps.conversation);
		return;
	}
	deps.sources?.recordPartialWrite(
		"note",
		note.id,
		noteSourceBytes(note),
		noteSourceBytes(prior),
		deps.conversation,
	);
}

function unavailable(id: string): { error: string } {
	return { error: `note ${id} belongs to another bot; this chat can't use it` };
}

const NOTE_DESCRIPTION = "Notes are the operator's own writing — persistent pages they can watch you edit. Use read before editing. Prefer append or replace_range over replace: replace_range swaps expected, the exact text now in the body, for text. expected must be in the note once: include enough of the line, or give start, its character offset in the full body. To add a line, put the line next to it in expected and repeat it in text. To delete a line, put it and its line break in expected and leave text empty. If expected is not found, the note changed — read it again. replace swaps the whole body, the title or both, and requires the rev read returned; to rename a note, give only title; to clear it, give an empty body. read returns up to 64000 chars of body — page longer notes with offset. Bodies cap at 1,000,000 chars — writes past it refuse. When the operator wants a note gone or deleted, use archive and say in a few words that it is put away and can come back: it leaves the list, keeps its text, and restore returns it. Archived notes are read-only; list shows them with archived true. List shows the notes this chat can use; create makes one owned by this chat's bot.";
const LEGACY_NOTE_DESCRIPTION = "Notes are the operator's own writing — persistent pages they can watch you edit. Use read before editing. Prefer append or replace_range over replace: replace_range edits by UTF-16 character offsets into the body exactly as read returned it, each guarded by the text currently there; a mismatch means the note changed — read it again. replace requires the rev read returned. read returns up to 64000 chars of body — page longer notes with offset; replace_range offsets always count into the full body. Bodies cap at 1,000,000 chars — writes past it refuse. When the operator wants a note gone or deleted, use archive and say in a few words that it is put away and can come back: it leaves the list, keeps its text, and restore returns it. Archived notes are read-only; list shows them with archived true. `where`/scope \"here\" means this conversation's project (loose notes when unbound).";

export const noteTool = (deps: NoteToolDeps) =>
	defineTool({
		description:
			(deps.legacyDeclaration ? LEGACY_NOTE_DESCRIPTION : NOTE_DESCRIPTION) +
			(deps.editHistory ? NOTE_HISTORY_DESCRIPTION : ""),
		input: deps.legacyDeclaration
			? (deps.editHistory ? legacyNoteHistoryInputSchema : legacyNoteInputSchema)
			: (deps.editHistory ? noteHistoryInputSchema : noteInputSchema),
		execute: async (raw, context) => {
			const noteRead = (note: Note) => context?.noteRead?.(
				deps.sources?.lookup("note", note.id, noteSourceBytes(note)) ??
					{ trust: "untrusted", origins: ["unknown"] },
			);
			const parsed = (deps.editHistory ? editHistorySchema : actionSchema).safeParse(raw);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const where =
					issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
				return {
					error: `invalid arguments — ${where}${issue?.message ?? "does not match any action"}`,
				};
			}
			const input = parsed.data;
			const message = {
				...("what" in input && input.what !== undefined ? { what: input.what } : {}),
				...("reason" in input && input.reason !== undefined ? { reason: input.reason } : {}),
			};
			const chatBot = deps.notes.chatBot(deps.conversation);
			const refuseRead = (refusal: { error: string }) => {
				context?.noteRead?.({ trust: "trusted", origins: [] });
				return refusal;
			};
			const blocked = (id: string) => {
				const note = deps.notes.get(id);
				return note !== null && noteAccess(note, chatBot) === "none";
			};
			try {
				switch (input.action) {
					case "list": {
						const rows = deps.notes.list({
							...(chatBot === LITTLE_GOBLIN_NOTE_OWNER ? {} : { reachableBy: chatBot }),
							...(input.query !== undefined ? { q: input.query } : {}),
							...(input.archived === true ? { archived: true } : {}),
							limit: LIST_LIMIT + 1,
						});
						const notes = rows.slice(0, LIST_LIMIT);
						if (notes.length === 0) context?.noteRead?.({ trust: "trusted", origins: [] });
						for (const summary of notes) {
							const note = deps.notes.get(summary.id);
							if (note === null) context?.noteRead?.({ trust: "untrusted", origins: ["unknown"] });
							else noteRead(note);
						}
						return {
							...(rows.length > LIST_LIMIT ? { truncated: true } : {}),
							notes: notes.map((s) => ({
								id: s.id,
								title: s.title,
								rev: s.rev,
								...ownerFields(s, deps, chatBot),
								updated: localTime(s.updatedAt),
								preview: s.preview,
								...(s.checklist && {
									open: s.checklist.open,
									total: s.checklist.total,
									next: s.checklist.items.map((item) => item.text),
								}),
							})),
						};
					}
					case "read": {
						const note = deps.notes.get(input.id);
						if (note === null) return refuseRead({ error: `no such note: ${input.id}` });
						if (noteAccess(note, chatBot) === "none") return refuseRead(unavailable(input.id));
						const offset = input.offset ?? 0;
						if (offset > note.body.length) {
							return refuseRead({ error: `offset ${offset} is beyond end of note (${note.body.length} chars)` });
						}
						const start = wholeBoundary(note.body, offset);
						const end = wholeBoundary(note.body, offset + READ_CHARS);
						const window = note.body.slice(start, end);
						noteRead(note);
						const footer =
							`\n[Showing chars ${start}–${end} of ${note.body.length}.` +
							(end < note.body.length ? ` Read again with offset=${end} to continue.` : "") +
							` For replace_range, a character at position p in this window has start ${start} + p.]`;
						return {
							note: noteView(note, deps, chatBot),
							content: noteFence({ ...note, body: window }) + footer,
						};
					}
					case "create": {
						const note = deps.notes.create(
							{ title: input.title, body: input.body, conversation: deps.conversation, ...message },
							"agent",
						);
						recordNoteSource(note, deps);
						return { note: noteView(note, deps, chatBot), created: true };
					}
					case "append": {
						const prior = deps.notes.get(input.id);
						const note = deps.notes.append(input.id, input.text, "agent", deps.conversation, message);
						recordNoteSource(note, deps, prior ?? undefined);
						return { note: noteView(note, deps, chatBot) };
					}
					case "replace": {
						if (input.body === undefined && input.title === undefined) return { error: "give body, title or both" };
						const prior = deps.notes.get(input.id);
						const note = deps.notes.write(
							input.id,
							{
								...(input.body !== undefined ? { body: input.body } : {}),
								...(input.title !== undefined ? { title: input.title } : {}),
							},
							"agent",
							{
								...message,
								conversation: deps.conversation,
								expectedRev: input.rev,
							},
						);
						recordNoteSource(note, deps, input.title === undefined || input.body === undefined ? prior ?? undefined : undefined);
						return { note: noteView(note, deps, chatBot) };
					}
					case "replace_range": {
						const prior = deps.notes.get(input.id);
						const note = deps.notes.replaceRanges(input.id, input.edits, deps.conversation, message);
						recordNoteSource(note, deps, prior ?? undefined);
						return { note: noteView(note, deps, chatBot) };
					}
					case "archive":
					case "restore": {
						const archived = input.action === "archive";
						const note = deps.notes.setArchived(input.id, archived, deps.conversation);
						return {
							note: noteView(note, deps, chatBot),
							archived,
							...(archived ? { status: "put away; the text is kept and restore brings it back" } : {}),
						};
					}
					case "history":
						if (blocked(input.id)) return unavailable(input.id);
						context?.noteRead?.({ trust: "untrusted", origins: ["note-history:unknown"] });
						return deps.notes.listEdits(input.id, input.before);
					case "diff": {
						if (blocked(input.id)) return unavailable(input.id);
						context?.noteRead?.({ trust: "untrusted", origins: ["note-history:unknown"] });
						const edit = deps.notes.getEdit(input.id, input.rev);
						if (edit === null) return { error: `no recorded edit at rev ${input.rev}` };
						if (edit.body === null) return edit;
						const offset = input.offset ?? 0;
						const length = Math.max(edit.body.before.length, edit.body.after.length);
						if (offset > length) return { error: `offset exceeds diff length (${length} chars)` };
						const end = offset + READ_CHARS / 2;
						const { before, after } = edit.body;
						const beforeOffset = wholeBoundary(before, offset);
						const afterOffset = wholeBoundary(after, offset);
						return {
							...edit,
							body: {
								offset: edit.body.offset,
								before: before.slice(beforeOffset, wholeBoundary(before, end)),
								after: after.slice(afterOffset, wholeBoundary(after, end)),
							},
							pageOffset: offset,
							beforeOffset,
							afterOffset,
							nextOffset: end < length ? end : null,
						};
					}
				}
			} catch (err) {
				const handled = actionable(err);
				if (handled !== null) return handled;
				throw err;
			}
		},
	});
