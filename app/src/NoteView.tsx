import { isComposing } from "@ui-sdk/core";
import { lazy, Suspense, useEffect, useImperativeHandle, useRef, useState, useLayoutEffect } from 'react';
import type { RefObject } from 'react';
import type {
	AppBot,
	AppNote,
	AppNoteVersion,
	AppNoteVersionMeta,
} from "../../src/http/app-wire.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "../../src/note-owner.ts";
import {
	ApiError,
	NoteConflictError,
	deleteNote,
	getNote,
	getNoteVersion,
	listNoteVersions,
	patchNote,
	restoreNoteVersion,
} from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { LoadFailed, ts, takeFocus } from "./opsShared.tsx";
import { useLiveVersion } from "./useLive.tsx";
import type { NoteEditorHandle } from "./NoteEditor.tsx";
import { discardNoteDraft, loadNoteDraft, rawNoteDraft } from './noteDraft.ts';
import type { NoteDraft } from './noteDraft.ts';
import NoteEdits from "./NoteEdits.tsx";
import { downloadInApp } from "./download.ts";

const Editor = lazy(() => import("./NoteEditor.tsx"));

// ---------- /app/n/<id> ----------

function VersionsPanel({
	token,
	note,
	canRestore,
	canRestoreNow,
	onRestored,
	onConflict,
}: {
	token: string | null;
	note: AppNote;
	// Restore swaps the doc wholesale — locked while local edits or a
	// conflict stand so it can't clobber an unsaved buffer.
	canRestore: boolean;
	// Click-time recheck — the rendered flag can lag a dirty flip
	// that landed between render and the tap.
	canRestoreNow: () => boolean;
	onRestored: (note: AppNote) => void;
	// A stale-panel 409 hands back the live note — route it into the
	// same conflict path a remote write would raise.
	onConflict: (theirs: AppNote) => void;
}) {
	const [versions, setVersions] = useState<AppNoteVersionMeta[] | null>(null);
	const [preview, setPreview] = useState<AppNoteVersion | null>(null);
	const [error, setError] = useState<string | null>(null);
	// One restore in flight — a double-tap must not launch two swaps.
	const [restoring, setRestoring] = useState(false);
	const panel = useRef<HTMLDivElement>(null);
	const previewed = useRef(false);
	useLayoutEffect(() => {
		if (preview === null && previewed.current) takeFocus(panel.current);
		previewed.current = preview !== null;
	}, [preview]);
	useEffect(() => {
		void listNoteVersions(token, note.id).then(
			(v) => setVersions(v.versions),
			(err: unknown) =>
				setError(`Couldn't list versions: ${err instanceof Error ? err.message : String(err)}`),
		);
	}, [token, note.id, note.rev]);
	const openVersion = (rev: number) => {
		void getNoteVersion(token, note.id, rev).then(
			(v) => setPreview(v),
			(err: unknown) =>
				setError(`Couldn't load the version: ${err instanceof Error ? err.message : String(err)}`),
		);
	};
	const restore = (rev: number) => {
		if (restoring || !canRestoreNow()) return;
		setRestoring(true);
		// If-Match = the rev the panel is looking at — the server
		// refuses to roll back over a newer write.
		void restoreNoteVersion(token, note.id, rev, note.rev).then(
			(n) => {
				setRestoring(false);
				setPreview(null);
				onRestored(n);
			},
			(err: unknown) => {
				setRestoring(false);
				if (err instanceof NoteConflictError) {
					onConflict(err.note);
					return;
				}
				setError(`Couldn't restore: ${err instanceof Error ? err.message : String(err)}`);
			},
		);
	};
	return (
		<div className="note-versions" role="dialog" aria-label="Versions" tabIndex={-1} ref={panel}>
			<NoteEdits key={note.id} token={token} id={note.id} rev={note.rev} formatTime={ts} />
			<strong>Restore versions</strong>
			{error !== null && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			{versions === null ? (
				<p className="loading">Loading versions…</p>
			) : versions.length === 0 ? (
				<p className="empty">No versions yet.</p>
			) : (
				<ul>
					{versions.map((v) => (
						<li key={v.rev}>
							<button type="button" className="link" onClick={() => openVersion(v.rev)}>
								rev {v.rev} — {v.source}
								{v.conversation !== null ? " (chat)" : ""}
							</button>
							<small>
								<time dateTime={v.at}>{ts(v.at)}</time> · {v.bytes} B
							</small>
						</li>
					))}
				</ul>
			)}
			{preview !== null && (
				<div className="note-version-preview">
					<div className="row">
						<strong>
							rev {preview.rev}: {preview.title}
						</strong>
						<button
							type="button"
							className="ghost-inline"
							disabled={!canRestore || restoring}
							onClick={() => restore(preview.rev)}
						>
							{restoring ? "Restoring…" : "Restore"}
						</button>
						{!canRestore && <small className="hint">Save or resolve edits before restoring</small>}
						<button type="button" className="ghost-inline" onClick={() => setPreview(null)}>
							Close
						</button>
					</div>
					<pre>{preview.body}</pre>
				</div>
			)}
		</div>
	);
}

// An archived note renders the server body read-only and never mounts
// the editor — without this disclosure a stored draft sits invisible
// until someone unarchives on faith. The bar names it and offers the
// explicit paths only: view/download the text, or discard the record.
// An unreadable record keeps the editor's hold-until-explicit rule —
// nothing here auto-deletes it.
function ArchivedDraft({ noteId }: { noteId: string }) {
	const [draft, setDraft] = useState<NoteDraft | "unreadable" | null>(null);
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		try {
			setDraft(loadNoteDraft(noteId)?.draft ?? null);
		} catch {
			setDraft("unreadable");
		}
	}, [noteId]);

	const discard = () => {
		try {
			discardNoteDraft(noteId);
		} catch (e) {
			setError(`Couldn't discard the draft: ${e instanceof Error ? e.message : String(e)}`);
			return;
		}
		setDraft(null);
		setOpen(false);
	};
	const download = (text: string, ext: string) => {
		if (typeof URL.createObjectURL !== "function") return;
		if (downloadInApp(`goblin-note-draft-${noteId}.${ext}`, () => Promise.resolve(new Blob([text], { type: "text/plain" })))) return;
		const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = `goblin-note-draft-${noteId}.${ext}`;
		a.click();
		URL.revokeObjectURL(url);
	};

	if (draft === null) {
		return error === null ? null : (
			<p className="error" role="alert">
				{error}
			</p>
		);
	}
	return (
		<div className="note-draft-error" role="alert">
			{draft === "unreadable" ? (
				<span>A stored draft for this note couldn't be read — it stays put until you act.</span>
			) : (
				<span>Unsaved local edits exist for this note — drafted against rev {draft.baseRev}.</span>
			)}
			<span className="row note-draft-actions">
				{draft !== "unreadable" && (
					<button type="button" className="ghost-inline" onClick={() => setOpen((v) => !v)}>
						{open ? "Hide draft" : "Show draft"}
					</button>
				)}
				<button
					type="button"
					className="ghost-inline"
					onClick={() => {
						try {
							const raw = draft === "unreadable" ? rawNoteDraft(noteId) : draft.body;
							if (raw !== null) download(raw, draft === "unreadable" ? "txt" : "md");
						} catch (e) {
							setError(`Couldn't read the draft: ${e instanceof Error ? e.message : String(e)}`);
						}
					}}
				>
					Download draft
				</button>
				<button type="button" className="ghost-inline" onClick={discard}>
					Discard draft
				</button>
			</span>
			{open && draft !== "unreadable" && <pre className="note-readonly">{draft.body}</pre>}
			{error !== null && <span className="error" role="alert">{error}</span>}
		</div>
	);
}

// The editor autosaves on a debounce with If-Match; this page owns the
// flags, the title, versions, and the conflict bar when the server-side
// rev moved under the editor.
export function NoteView({
	token,
	noteId,
	bots = [],
	stagedChatLocked = false,
	onChat,
	onDeleted,
	onDirtyChange,
	onChanged,
	discardRef,
}: {
	token: string | null;
	noteId: string;
	bots?: AppBot[];
	stagedChatLocked?: boolean;
	// Starts a conversation carrying this note as an attachment —
	onChat: (note: AppNote) => void | Promise<void | boolean>;
	onDeleted: () => void;
	onChanged?: () => void;
	// Reports the leave-guard state: unsaved body or title edits, or a
	// standing conflict — anything navigation would silently destroy.
	onDirtyChange?: ((dirty: boolean) => void) | undefined;
	discardRef?: RefObject<(() => void) | null> | undefined;
}) {
	const [note, setNote] = useState<AppNote | null>(null);
	const [loadError, setLoadError] = useState<{ gone: boolean; reason: string } | null>(null);
	const [loadAttempt, setLoadAttempt] = useState(0);
	// Errors from a loaded page's operations render inline — a fatal
	// return would unmount the editor and drop unsaved buffers.
	const [opError, setOpError] = useState<string | null>(null);
	const [titleDraft, setTitleDraft] = useState("");
	const [conflict, setConflict] = useState<AppNote | null>(null);
	// Mirrors dirtyRef for rendering (the versions restore button).
	const [dirty, setDirty] = useState(false);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [chatBusy, setChatBusy] = useState(false);
	// A selection rewrite locks the editor — title, flags, restore and
	// the chat action lock with it so nothing races the apply PATCH.
	const [rewriteBusy, setRewriteBusy] = useState(false);
	// The apply PATCH itself is held — Keep mine/Load theirs must not
	// launch an ordinary save that races it.
	const [rewriteApplying, setRewriteApplying] = useState(false);
	const editorRef = useRef<NoteEditorHandle>(null);
	const versionsPopRef = useRef<HTMLDivElement>(null);
	const confirm = useConfirm();
	const versionsBtnRef = useRef<HTMLButtonElement>(null);
	const dirtyRef = useRef(false);
	// Refs mirror what the focus check and the async restore guard
	// read outside render — including the title draft, itself an
	// unsaved local edit.
	const noteRef = useRef<AppNote | null>(null);
	const titleDraftRef = useRef("");
	const conflictRef = useRef<AppNote | null>(null);
	const rewriteBusyRef = useRef(false);
	const chatBusyRef = useRef(false);
	// One title PATCH at a time — Enter and blur both commit, and a
	// second write on the same stale If-Match rev lands after the
	// first and 409s into a false conflict that blocks body autosave.
	// A commit arriving mid-flight just re-arms: the settle re-runs it
	// against the landed rev.
	const titleSavingRef = useRef(false);
	const titlePendingRef = useRef(false);
	// The in-flight title PATCH — chat() joins it before flushing the
	// body, or the body's stale If-Match lands behind the rename and
	// 409s into a conflict over the operator's own edit.
	const titleFlightRef = useRef<Promise<void> | null>(null);
	// What the field held when the in-flight title write left — an
	// ack's server-trimmed echo may sync the draft only while the
	// field still carries exactly that; edits typed over the flight
	// (a retype, a revert) are dirty work, not whitespace.
	const titleSentFieldRef = useRef<string | null>(null);
	noteRef.current = note;
	titleDraftRef.current = titleDraft;
	conflictRef.current = conflict;
	rewriteBusyRef.current = rewriteBusy;

	useImperativeHandle(
		discardRef,
		() => () => {
			editorRef.current?.discard();
			titlePendingRef.current = false;
			const current = noteRef.current;
			if (current !== null) {
				titleDraftRef.current = current.title;
				setTitleDraft(current.title);
			}
		},
		[],
	);
	// A conflict note behind state the page already accepted — or
	// strictly older than the bar already standing — is a late reply,
	// not new information: it can neither raise nor move the bar. An
	// equal token is the same state (the editor's own conflict()
	// echoes the very note that just raised the bar here).
	const staleConflict = (theirs: AppNote): boolean => {
		const cur = noteRef.current;
		if (cur !== null && theirs.id === cur.id && theirs.stateRev < cur.stateRev) return true;
		const standing = conflictRef.current;
		return standing !== null && theirs.stateRev < standing.stateRev;
	};

	const takeUneditedTitle = (theirs: AppNote): void => {
		const draft = titleDraftRef.current;
		if (draft !== noteRef.current?.title && draft !== conflictRef.current?.title) return;
		titleDraftRef.current = theirs.title;
		setTitleDraft(theirs.title);
	};

	// Raise the conflict bar: the editor's own conflict() keeps its
	// autosave blocked and echoes through onConflict — which mirrors
	// conflict state/ref without re-entering the handle.
	const raiseConflict = (theirs: AppNote): void => {
		if (staleConflict(theirs)) return;
		conflictRef.current = theirs;
		const h = editorRef.current;
		if (h === null) setConflict(theirs);
		else h.conflict(theirs);
	};

	// Forward-only adoption of a server note — the single reconcile
	// path for focus refreshes, flag acks, restore acks, and own-save
	// acks (own = true: our own write's answer never reads as a remote
	// conflict). Equal-state own acks may resolve a conflict raised by
	// a refresh that observed the write before its response arrived.
	// Before the row moves, the title draft reconciles: a clean draft
	// takes the landed title, a dirty draft meeting a remote rename
	// keeps its text behind the conflict bar, and a dirty draft that
	// trim-matches the acked title syncs — leftover whitespace isn't
	// an unsaved edit.
	const adoptRemote = (data: AppNote, own = false, keepTitle = false): void => {
		const cur = noteRef.current;
		if (cur !== null && data.id === cur.id) {
			if (data.stateRev < cur.stateRev) return;
			if (data.stateRev === cur.stateRev) {
				if (own && conflictRef.current !== null && data.stateRev >= conflictRef.current.stateRev) {
					conflictRef.current = null;
					setConflict(null);
				}
				return;
			}
		}
		const standing = conflictRef.current;
		if (standing !== null && data.id === standing.id && data.stateRev < standing.stateRev) return;
		const draft = titleDraftRef.current;
		const titleDirty = cur !== null && draft !== cur.title;
		// While a title write is in flight, "untouched" is judged
		// against what the field held at dispatch — an edit typed over
		// the flight (retype or revert) must not be stamped over by the
		// ack's trimmed echo.
		const flightEdited = titleSentFieldRef.current !== null && draft !== titleSentFieldRef.current;
		const bodyDirty = dirtyRef.current || (editorRef.current?.dirty() ?? false);
		// Moves a local buffer must answer for: a content write, an
		// archive flip, or a rename while the title draft is dirty.
		const diverged =
			cur !== null &&
			(data.rev !== cur.rev ||
				data.archivedAt !== cur.archivedAt ||
				(titleDirty && data.title !== cur.title && draft.trim() !== data.title));
		const ours = own || (standing === null && editorRef.current?.isOwnWrite(data) === true);
		if (!ours && diverged && (bodyDirty || titleDirty)) {
			if (!keepTitle) takeUneditedTitle(data);
			noteRef.current = data;
			setNote(data);
			raiseConflict(data);
			return;
		}
		if (
			cur === null ||
			(data.title !== draft && (draft.trim() === data.title || (!titleDirty && !flightEdited)))
		) {
			// A clean draft adopts a remote rename; an acked own title
			// syncs the draft to the server's trimmed store. The ref
			// moves now — the state mirror lands next render, and the
			// same-tick focus/title checks must already see it.
			titleDraftRef.current = data.title;
			setTitleDraft(data.title);
		}
		noteRef.current = data;
		setNote(data);
		if (standing !== null) {
			if (own && data.stateRev >= standing.stateRev) {
				// Our write landed on (or past) the conflicted state —
				// Keep mine's forced save resolves the bar.
				conflictRef.current = null;
				setConflict(null);
			} else if (data.stateRev > standing.stateRev) {
				// The bar stands, but "theirs" names the newest remote.
				conflictRef.current = data;
				setConflict(data);
			}
		}
		const h = editorRef.current;
		if (h !== null && !h.dirty()) h.adoptRev(data);
	};

	// The leave guard's truth: a dirty body, a dirty title, or a
	// standing conflict bar — all die silently with the component.
	const guardedDirty = note !== null && (conflict !== null || dirty || titleDraft !== note.title);
	useEffect(() => {
		onDirtyChange?.(guardedDirty);
	}, [onDirtyChange, guardedDirty]);
	// Unmount clears the parent's guard — a destroyed editor must not
	// leave the app refusing navigation forever.
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

	useEffect(() => {
		let live = true;
		void getNote(token, noteId).then(
			({ data }) => {
				if (!live) return;
				adoptRemote(data);
			},
			(err: unknown) => {
				if (!live) return;
				setLoadError({
					gone: err instanceof ApiError && err.status === 404,
					reason: err instanceof Error ? err.message : String(err),
				});
			},
		);
		return () => {
			live = false;
		};
	}, [token, noteId, loadAttempt]);

	// Refetch on window focus — refresh without push. stateRev orders
	// the check: a flag flip moves it without touching rev/updatedAt, so
	// an archive arriving under a dirty buffer raises the same conflict
	// a remote write does, and a clean page swaps to the readonly view —
	// while a delayed same-state response is ignored entirely.
	useEffect(() => {
		let live = true;
		const check = () => {
			void getNote(token, noteId).then(
				({ data }) => {
					if (!live) return;
					setOpError((shown) => (shown?.startsWith("Couldn't refresh:") === true ? null : shown));
					adoptRemote(data);
				},
				(err: unknown) => {
					if (!live) return;
					setOpError(`Couldn't refresh: ${err instanceof Error ? err.message : String(err)}`);
				},
			);
		};
		window.addEventListener("focus", check);
		return () => {
			live = false;
			window.removeEventListener("focus", check);
		};
	}, [token, noteId]);

	// The Versions popover closes on an outside press or Escape; Escape
	// hands focus back to the button that opened it.
	useEffect(() => {
		if (!versionsOpen) return;
		const onDown = (e: PointerEvent) => {
			if (e.target instanceof Node && versionsPopRef.current?.contains(e.target)) return;
			setVersionsOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			setVersionsOpen(false);
			versionsBtnRef.current?.focus();
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [versionsOpen]);

	if (loadError !== null) {
		if (loadError.gone) return <div className="error" role="alert">That note doesn't exist.</div>;
		return <LoadFailed what="the note" reason={loadError.reason} onRetry={() => {
			setLoadError(null);
			setLoadAttempt((n) => n + 1);
		}} />;
	}
	if (note === null) return <div className="loading">Loading note…</div>;

	const flag = (
		patch: { pinned?: boolean; archived?: boolean },
		verb: string,
	) => {
		setBusy(true);
		setOpError(null);
		void patchNote(token, note.id, patch).then(
			({ data }) => {
				setBusy(false);
				adoptRemote(data);
				onChanged?.();
			},
			(err: unknown) => {
				setBusy(false);
				setOpError(`Couldn't ${verb}: ${err instanceof Error ? err.message : String(err)}`);
			},
		);
	};

	const archive = async (): Promise<void> => {
		setBusy(true);
		setOpError(null);
		while (titleSavingRef.current && titleFlightRef.current !== null) {
			await titleFlightRef.current;
		}
		const h = editorRef.current;
		if (h !== null && conflictRef.current === null && h.dirty() && !(await h.flushAndWait())) {
			setBusy(false);
			setOpError("Couldn't save pending edits — resolve or retry before archiving.");
			return;
		}
		flag({ archived: true }, "archive the note");
	};

	const saveTitle = () => {
		const cur = noteRef.current;
		// A standing conflict needs an explicit Keep mine — a blur must
		// not send the local title over the adopted remote rev.
		if (cur === null || conflictRef.current !== null) return;
		if (titleSavingRef.current) {
			titlePendingRef.current = true;
			return;
		}
		const t = titleDraftRef.current.trim();
		if (t === "" || t === cur.title) {
			titleDraftRef.current = cur.title;
			setTitleDraft(cur.title);
			return;
		}
		const h = editorRef.current;
		if (h === null) {
			// The editor is still creating — the draft stays in the
			// field and the failure is visible, never a silent drop.
			setOpError("The editor isn't ready yet — your title edit is still in the field.");
			return;
		}
		// Title writes ride the editor's own save loop — one lane for
		// title AND body, so a title PATCH can never overtake or land
		// under an in-flight body write on the same rev.
		setOpError(null);
		titleSavingRef.current = true;
		titleSentFieldRef.current = titleDraftRef.current;
		const settle = (ok: boolean, err?: unknown) => {
			titleSavingRef.current = false;
			titleSentFieldRef.current = null;
			titleFlightRef.current = null;
			if (!ok && conflictRef.current === null) {
				// A thrown save carries its cause; a false verdict is
				// only "the write didn't land" — either way the draft
				// stays in the field.
				setOpError(
					err !== undefined
						? `Couldn't save the title: ${err instanceof Error ? err.message : String(err)}`
						: "Couldn't save the title — your edit is still in the field.",
				);
			}
			if (titlePendingRef.current) {
				titlePendingRef.current = false;
				saveTitle();
			}
		};
		titleFlightRef.current = h.saveTitle(t).then(settle, (err: unknown) => settle(false, err));
	};

	const remove = async () => {
		if (
			!(await confirm.ask({
				message: `Delete "${note.title}"? This removes the note and all its versions.`,
				confirmLabel: "Delete",
				danger: true,
			}))
		)
			return;
		setOpError(null);
		void deleteNote(token, note.id).then(
			() => {
				onChanged?.();
				onDeleted();
			},
			(err: unknown) => setOpError(`Couldn't delete: ${err instanceof Error ? err.message : String(err)}`),
		);
	};

	const chat = async (): Promise<void> => {
		const cur = noteRef.current;
		if (
			cur === null ||
			cur.archivedAt !== null ||
			busy ||
			chatBusyRef.current ||
			conflictRef.current !== null ||
			rewriteBusyRef.current
		) {
			return;
		}
		chatBusyRef.current = true;
		setChatBusy(true);
		setOpError(null);
		try {
			const h = editorRef.current;
			if (h === null) {
				setOpError("The editor isn't ready yet — try again in a moment.");
				return;
			}
			// The click's blur may have committed a title PATCH that's
			// still in flight — it bumps the rev, so a body flush on the
			// stale If-Match 409s over the operator's own rename. Join it
			// (and any pending re-run it chains) before flushing.
			while (titleSavingRef.current && titleFlightRef.current !== null) {
				await titleFlightRef.current;
			}
			if (conflictRef.current !== null) return;
			const ok = await h.flushAndWait();
			if (!ok) {
				setOpError("Couldn't save pending edits — resolve or retry before starting the chat.");
				return;
			}
			const now = noteRef.current;
			if (
				now === null ||
				now.archivedAt !== null ||
				conflictRef.current !== null ||
				rewriteBusyRef.current
			) {
				return;
			}
			// The flush can settle before React commits the dirty-report effect.
			// Give navigation the live truth, not the last painted dirty bit.
			onDirtyChange?.(h.dirty() || titleDraftRef.current !== now.title);
			await onChat(now);
		} catch (err) {
			setOpError(
				`Couldn't prepare this note for chat: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			chatBusyRef.current = false;
			setChatBusy(false);
		}
	};

	const archived = note.archivedAt !== null;
	return (
		<div className="ops notepage" tabIndex={-1} ref={takeFocus}>
			{confirm.view}
			{opError !== null && (
				<p className="error" role="alert">
					{opError}
				</p>
			)}
			{conflict !== null && (
				<div className="note-conflict" role="alert">
					<span>This note changed elsewhere (rev {conflict.rev}) — your edits are unsaved.</span>
					<button
						type="button"
						className="ghost-inline"
						disabled={rewriteApplying}
						onClick={() => {
							editorRef.current?.resolve("theirs", conflict);
							noteRef.current = conflict;
							setNote(conflict);
							titleDraftRef.current = conflict.title;
							setTitleDraft(conflict.title);
							conflictRef.current = null;
							setConflict(null);
						}}
					>
						Load theirs
					</button>
					<button
						type="button"
						className="ghost-inline"
						disabled={rewriteApplying}
						onClick={() => {
							const t = titleDraft.trim();
							editorRef.current?.resolve("mine", conflict, t === "" ? conflict.title : t);
						}}
					>
						Keep mine
					</button>
				</div>
			)}
			<div className="row note-head">
				<input
					className="note-title"
					value={titleDraft}
					placeholder="Note title"
					maxLength={200}
					onChange={(e) => setTitleDraft(e.target.value)}
					onFocus={(e) => {
						// A fresh note's placeholder title is meant to be typed over.
						if (note.title === "Untitled note" && titleDraft === note.title) {
							e.currentTarget.select();
						}
					}}
					onBlur={saveTitle}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !isComposing(e)) saveTitle();
					}}
					aria-label="Note title"
					disabled={archived || rewriteBusy}
				/>
				{note.pinnedAt !== null && <span className="pill">pinned</span>}
				{archived && <span className="pill">archived</span>}
			</div>
			<div className="row note-flags">
				<span className="note-proj">
					Owner: {note.botId === null ? "Global"
						: note.botId === undefined || note.botId === LITTLE_GOBLIN_NOTE_OWNER
							? "Little Goblin" : (bots.find((bot) => bot.id === note.botId)?.name ?? "Bot")}
				</span>
				<button
					type="button"
					className="ghost"
					disabled={busy || rewriteBusy || chatBusy}
					onClick={() => flag({ pinned: note.pinnedAt === null }, "pin the note")}
				>
					{note.pinnedAt === null ? "Pin" : "Unpin"}
				</button>
				<button
					type="button"
					className="ghost"
					disabled={busy || rewriteBusy || chatBusy}
					onClick={() => {
						if (archived) flag({ archived: false }, "unarchive the note");
						else void archive();
					}}
				>
					{archived ? "Unarchive" : "Archive"}
				</button>
				{archived && (
					<button
						type="button"
						className="ghost"
						disabled={busy || rewriteBusy || chatBusy}
						onClick={() => void remove()}
					>
						Delete
					</button>
				)}
				<div className="note-pop" ref={versionsPopRef}>
					<button
						ref={versionsBtnRef}
						type="button"
						className="ghost"
						aria-expanded={versionsOpen}
						aria-haspopup="dialog"
						onClick={() => setVersionsOpen((v) => !v)}
					>
						Versions
					</button>
					{versionsOpen && (
						<VersionsPanel
							token={token}
							note={note}
							canRestore={conflict === null && !dirty && !rewriteBusy && titleDraft === note.title}
							canRestoreNow={() => {
								const cur = noteRef.current;
								return (
									cur !== null &&
									conflictRef.current === null &&
									!rewriteBusyRef.current &&
									titleDraftRef.current === cur.title &&
									!(dirtyRef.current || (editorRef.current?.dirty() ?? false))
								);
							}}
							// A landed restore rides the same forward guard as a
							// focus refresh — a delayed or already-adopted ack is
							// ignored, edits that landed mid-flight get the bar.
							onRestored={(n) => {
								adoptRemote(n, false, true);
								onChanged?.();
							}}
							// The restore 409 carries the live note — the same
							// conflict path as a remote write.
							onConflict={raiseConflict}
						/>
					)}
				</div>
				<button
					type="button"
					className="ghost note-chat"
					disabled={busy || rewriteBusy || chatBusy || archived || conflict !== null || (stagedChatLocked && !bots.some((bot) => bot.id === note?.botId))}
					title={archived ? "Unarchive this note to chat with it." : undefined}
					onClick={() => void chat()}
				>
					Chat with this note
				</button>
			</div>
			{/* While a conflict stands the editor stays mounted even on
			    an archived note — unmounting would drop the dirty buffer
			    the bar is asking about, and Keep mine needs the handle. */}
			{archived && conflict === null ? (
				<>
					<ArchivedDraft noteId={note.id} />
					<pre className="note-readonly">{note.body}</pre>
				</>
			) : (
				<Suspense fallback={<p className="loading">Loading editor…</p>}>
					<Editor
						ref={editorRef}
						token={token}
						noteId={note.id}
						initialNote={note}
						// Own save acks reconcile through the same forward
						// guard — they can resolve the bar (Keep mine's write
						// landing on the conflicted state) but can never read
						// as a fresh remote conflict.
						onSaved={(n) => {
							adoptRemote(n, true);
							onChanged?.();
						}}
						onConflict={(theirs) => {
							// Same fence as raiseConflict — a late 409 must
							// not roll a newer bar (or accepted state) back.
							if (staleConflict(theirs)) return;
							takeUneditedTitle(theirs);
							conflictRef.current = theirs;
							setConflict(theirs);
						}}
						onDirty={(d) => {
							dirtyRef.current = d;
							setDirty(d);
						}}
						onRewriteBusy={setRewriteBusy}
						onRewriteApplying={setRewriteApplying}
					/>
				</Suspense>
			)}
		</div>
	);
}
