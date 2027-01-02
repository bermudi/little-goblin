import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { UIMessage } from "ai";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/react/menu";
import { Camera } from "lucide-react";
import {
	ApiError,
	getBotConfig,
	getConfig,
	getConversationConfig,
	getConversationMemory,
	patchConversationConfig,
	patchConversationMemory,
	previewConfig,
	toggleFavorite,
} from "../api.ts";
import { loadComposerDraft, saveComposerDraft } from "../composerDraft.ts";
import { nodeOf } from "../domTarget.ts";
import { draftFromMessages, emptyDraft, isEmptyDraft, joinDrafts, textDraft, unsentRemainder, uploadState } from './draft.ts';
import type { Chip, Draft } from './draft.ts';
import { ModelPicker } from "../ModelPicker.tsx";
import { SkillPickerSheet } from "../SkillPickerSheet.tsx";
import { ContextGauge } from "./ContextGauge.tsx";
import type { ComposerPlace } from "./composerPlace.ts";
import { NotesPanel, NotesPopover, NotesSheet, useNotePins } from './ComposerNotes.tsx';
import type { NotesTarget } from './ComposerNotes.tsx';
import type { QuoteSpeaker } from "./QuoteFab.tsx";
import { MessageBox } from './MessageBox.tsx';
import type { MessageBoxHandle } from './MessageBox.tsx';
import { fallbackLabel, fallbackSentence, lastFallback } from "./modelFallback.ts";
import { useAttachSources } from "./useAttachSources.tsx";
import { useAttachments } from "./useAttachments.ts";
import { useSkillStaging } from "./useSkillStaging.ts";
import { leaveFocus, useSubmit } from "./useSubmit.ts";
import { useKeyboard } from "./useKeyboard.ts";
import { describe } from "../opsShared.tsx";
import { noSubscribe, useLiveStoreOrNull } from "../useLive.tsx";
import { useMediaQuery } from "../useMediaQuery.ts";
import { usePhoneWidth } from "../usePhoneWidth.ts";
import type {
	AppConfigView,
	AppConversationMemoryView,
	AppLiveContext,
	AppModelSettings,
} from "../../../src/http/app-wire.ts";

const openBoxes = new Map<string, (chips: Chip[]) => void>();

function keepForLater(scope: string, chips: Chip[]): void {
	const open = openBoxes.get(scope);
	if (open !== undefined) {
		open(chips);
		return;
	}
	try {
		saveComposerDraft(scope, joinDrafts(loadComposerDraft(scope) ?? emptyDraft(), {
			items: chips.map((chip) => ({ type: "chip", chip })),
			shelf: [],
		}));
	} catch (error) {
		console.warn("Couldn't keep an attachment in the draft of a closed composer", error);
	}
}

// Always present — on an empty conversation too. The draft is local;
// staged attachments arrive from above so they outlive this instance.
// onSend's result says whether the send was accepted — `false` keeps
// everything the operator composed so a failed lazy create leaves a
// resendable draft.
export function Composer({
	token,
	conversationId,
	draftScope,
	busy,
	liveCtx,
	stagedMemory,
	onStagedMemoryToggle,
	onSend,
	onStop,
	onCompacted,
	onRoll,
	rollDisabled,
	onOpenNote,
	notes: notesTarget,
	onGoToQuote,
	quote,
	shared,
	onSharedApplied,
	focusSignal,
	stealFocus,
	draftRestore,
	onDraftRestored,
	place,
	newBotId,
	seed,
	onSeeded,
	messages,
}: {
	token: string | null;
	conversationId?: string;
	draftScope: string;
	messages?: UIMessage[] | undefined;
	place?: ComposerPlace | undefined;
	newBotId?: string | undefined;
	busy: boolean;
	// The in-flight turn's window occupancy, streamed over the chat
	// wire — the gauge's numbers while a turn runs.
	liveCtx?: AppLiveContext | null;
	stagedMemory?: { excluded: boolean; locked: boolean };
	onStagedMemoryToggle?: (excluded: boolean) => void;
	onSend: (
		parts: UIMessage["parts"],
		whenBusy?: "steer" | "followUp",
		initialModelSettings?: AppModelSettings,
	) => void | boolean | Promise<boolean>;
	// Present only where a live turn exists to interrupt (ChatView).
	onStop?: () => void;
	// A manual compact landed a pointer — the host re-reads history so
	// the transcript's fold marks update.
	onCompacted?: () => void;
	onRoll?: (() => Promise<string | null>) | undefined;
	rollDisabled?: boolean | undefined;
	onOpenNote?: ((id: string) => void) | undefined;
	notes?: NotesTarget | undefined;
	onGoToQuote?: ((messageId: string) => boolean) | undefined;
	quote?: { text: string; speaker: QuoteSpeaker | null; messageId?: string | null; n: number } | null;
	shared?: { text: string; subject: string | null; files: File[]; n: number } | null | undefined;
	onSharedApplied?: ((n: number) => void) | undefined;
	// Bumped by the caller when the composer should grab focus (the
	// "New conversation" click) — covers the already-mounted case that
	// an autoFocus attribute can't.
	focusSignal?: number;
	// The thread view's composer claims focus when it can: on mount and
	// whenever a turn settles (operator ask, 2026-11-07). One-way — the
	// conversation-less composers keep their explicit focusSignal only.
	stealFocus?: boolean;
	draftRestore?: { messages: UIMessage["parts"][]; source?: "pending-edit" } | null;
	onDraftRestored?: () => void;
	seed?: UIMessage["parts"] | null | undefined;
	onSeeded?: (() => void) | undefined;
}) {
	const placeId = useId();
	const [firstSend] = useState(() => (seed != null && seed.length > 0 ? seed : null));
	const [firstDraft] = useState(() => (firstSend === null ? null : draftFromMessages([firstSend])));
	const pendingSeed = useRef(firstDraft);
	const phoneWidth = usePhoneWidth();
	const coarsePointer = useMediaQuery("(pointer: coarse)");
	const [notesOpen, setNotesOpen] = useState(false);
	const [notesQuery, setNotesQuery] = useState("");
	const notes = useNotePins(token, notesTarget ?? null, notesOpen, notesQuery);
	const [notesUsed, setNotesUsed] = useState(false);
	const openNotes = (open: boolean) => {
		setNotesOpen(open);
		if (open) setNotesUsed(true);
		else setNotesQuery("");
	};
	const notesPanel = notesTarget !== undefined && (
		<NotesPanel
			notes={notes}
			query={notesQuery}
			onQueryChange={setNotesQuery}
			rolling={notesTarget.kind === "chat" && notesTarget.rolling}
			onOpenNote={(id) => onOpenNote?.(id)}
			onClose={() => openNotes(false)}
		/>
	);
	// The draft is durable per scope: restored at mount, stored on every
	// change. No debounce and no close guard — a tab close at any
	// instant (the Ctrl+W habit this exists for) finds the last
	// keystroke already persisted, so closing costs nothing and needs no
	// confirm dialog. A record that can't be read surfaces as an error
	// line and the composer starts empty; the first write replaces it —
	// prose that fails the record shape has no reader, and freezing it
	// would brick crash recovery over bytes nothing can parse.
	let draftLoadFailure: string | null = null;
	const [draft, setDraft] = useState<Draft>(() => {
		try {
			const saved = loadComposerDraft(draftScope) ?? emptyDraft();
			return firstDraft === null ? saved : unsentRemainder(saved, firstDraft);
		} catch (e) {
			draftLoadFailure = `A saved draft couldn't be read (${e instanceof Error ? e.message : String(e)}) — typing here replaces it.`;
			return emptyDraft();
		}
	});
	const [draftError, setDraftError] = useState<string | null>(draftLoadFailure);
	const draftRef = useRef(draft);
	draftRef.current = draft;
	// The mount run writes nothing: on restore it would rewrite the
	// value it just loaded, and after a corrupt load it would delete
	// the unreadable record before the operator ever sees why.
	const draftPersisted = useRef(false);
	useEffect(() => {
		if (!draftPersisted.current) {
			draftPersisted.current = true;
			if (firstSend === null) return;
		}
		try {
			saveComposerDraft(draftScope, pendingSeed.current === null ? draft : joinDrafts(pendingSeed.current, draft));
			setDraftError(null);
		} catch (e) {
			setDraftError(
				`Couldn't save the draft locally (${e instanceof Error ? e.message : String(e)}) — closing the tab loses it.`,
			);
		}
	}, [draft, draftScope, firstSend]);
	const [cfg, setCfg] = useState<AppConfigView | null>(null);
	const [configError, setConfigError] = useState<string | null>(null);
	const [configNote, setConfigNote] = useState<string | null>(null);
	const [configSaving, setConfigSaving] = useState(false);
	const [draftModelSelected, setDraftModelSelected] = useState(false);
	const configSave = useRef<{ seq: number; pending: { model?: string; thinking?: string } }>({ seq: 0, pending: {} });
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [modelSheetOpen, setModelSheetOpen] = useState(false);
	const modelKnobRef = useRef<HTMLSpanElement | null>(null);
	const modelBtnRef = useRef<HTMLButtonElement | null>(null);
	const liveStore = useLiveStoreOrNull();
	const list = useSyncExternalStore(
		liveStore?.subscribe ?? noSubscribe,
		() => liveStore?.topic("conversations").data ?? null,
	);
	const listed = useMemo(
		() => [...(list?.conversations ?? []), ...(list?.rolling.chain ?? [])].find((c) => c.id === conversationId),
		[list, conversationId],
	);
	const listedSettings = listed === undefined ? null : `${listed.model ?? ""} ${listed.thinking ?? ""}`;
	const settingsShown = useRef(listedSettings);
	const [modelStale, setModelStale] = useState(false);
	useEffect(() => {
		if (conversationId === undefined || configSaving || listedSettings === null) return;
		if (settingsShown.current === listedSettings) return;
		let live = true;
		void getConversationConfig(token, conversationId).then(
			(c) => {
				if (!live) return;
				settingsShown.current = listedSettings;
				setCfg(c);
				setModelStale(false);
			},
			(err: unknown) => {
				console.warn("Couldn't re-read the chat's model", err);
				if (live) setModelStale(true);
			},
		);
		return () => {
			live = false;
		};
	}, [token, conversationId, listedSettings, configSaving]);
	useEffect(() => {
		let live = true;
		const save = configSave.current;
		setCfg(null);
		setConfigError(null);
		setConfigNote(null);
		setConfigSaving(false);
		setDraftModelSelected(false);
		setModelMenuOpen(false);
		setModelSheetOpen(false);
		const load =
			conversationId === undefined
				? (newBotId === undefined ? getConfig(token) : getBotConfig(token, newBotId))
				: getConversationConfig(token, conversationId);
		load.then(
			(c) => live && setCfg(c),
			(err: unknown) => live && setConfigError(describe(err)),
		);
		return () => {
			live = false;
			save.seq++;
			save.pending = {};
		};
	}, [token, conversationId, draftScope, newBotId]);
	const setKnob = (change: { model?: string; thinking?: string }) => {
		if (cfg === null) return;
		const scope = configSave.current;
		const seq = ++scope.seq;
		const patch = { ...scope.pending, ...change };
		scope.pending = patch;
		setConfigSaving(true);
		setConfigError(null);
		setConfigNote(null);
		const save =
			conversationId === undefined
				? previewConfig(token, {
						model: patch.model ?? cfg.model,
						thinking: patch.thinking ?? cfg.thinking,
					})
				: patchConversationConfig(token, conversationId, patch);
		void save
			.then(
				(c) => {
					if (scope.seq !== seq) return;
					setCfg(c);
					if (conversationId === undefined) setDraftModelSelected(true);
					const notes: string[] = [];
					if (c.thinkingClamped !== undefined) {
						notes.push(
							`thinking clamped ${c.thinkingClamped.from} → ${c.thinkingClamped.to} — the model doesn't offer ${c.thinkingClamped.from}`,
						);
					}
					if (c.appliesFrom === "next-turn") {
						notes.push("the running turn keeps its model — the switch applies from the next turn");
					}
					setConfigNote(notes.length === 0 ? null : notes.join(" · "));
				},
				(err: unknown) => {
					if (scope.seq === seq) setConfigError(describe(err));
				},
			)
			.finally(() => {
				if (scope.seq !== seq) return;
				scope.pending = {};
				setConfigSaving(false);
			});
	};

	// Dismiss the model menu on any outside press or Escape — mirrors
	// the context gauge's popover; Escape hands focus back to the knob.
	useEffect(() => {
		if (!modelMenuOpen) return;
		const onPointer = (e: Event) => {
			if (modelKnobRef.current?.contains(nodeOf(e.target)) === true) return;
			setModelMenuOpen(false);
		};
		const items = () => [...(modelKnobRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
		const open = items();
		(open.find((item) => item.getAttribute("aria-checked") === "true") ?? open[0])?.focus();
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" || e.key === "Tab") {
				if (e.key === "Escape") e.preventDefault();
				setModelMenuOpen(false);
				modelBtnRef.current?.focus();
				return;
			}
			const all = items();
			const at = all.findIndex((item) => item === document.activeElement);
			const next = e.key === "ArrowDown" ? all[(at + 1) % all.length]
				: e.key === "ArrowUp" ? all[(at <= 0 ? all.length : at) - 1]
				: e.key === "Home" ? all[0]
				: e.key === "End" ? all.at(-1)
				: undefined;
			if (next === undefined) return;
			e.preventDefault();
			next.focus();
		};
		document.addEventListener("pointerdown", onPointer, true);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", onPointer, true);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [modelMenuOpen]);

	// ref → catalog display name; the fallbacks are the ref's last path
	// segment, then the ref itself for single-segment ids.
	const modelNames = useMemo(() => {
		const names = new Map<string, string>();
		for (const group of cfg?.catalog ?? [])
			for (const m of group.models)
				if (m.name != null) names.set(`${group.provider}/${m.id}`, m.name);
		return names;
	}, [cfg?.catalog]);
	const friendly = (ref: string) => modelNames.get(ref) ?? ref.split("/").pop() ?? ref;
	const fallback = useMemo(
		() => (messages === undefined || cfg === null ? null : lastFallback(messages, cfg.model)),
		[messages, cfg],
	);
	const servedFallback =
		fallback === null || cfg === null
			? null
			: {
					label: fallbackLabel(cfg.model, fallback.servedBy, friendly, phoneWidth),
					sentence: fallbackSentence(fallback, friendly),
				};

	// The star writes immediately — one POST, the response's list is
	// truth. A failure surfaces like every other knob error.
	const starModel = (ref: string, on: boolean) => {
		setConfigError(null);
		void toggleFavorite(token, ref, on).then(
			(res) => setCfg((c) => (c === null ? c : { ...c, favorites: res.favorites })),
			(err: unknown) => setConfigError(describe(err)),
		);
	};

	const [memory, setMemory] = useState<AppConversationMemoryView | null>(null);
	const [memorySaving, setMemorySaving] = useState(false);
	const [memoryError, setMemoryError] = useState<string | null>(null);
	const [memoryStale, setMemoryStale] = useState(false);
	useEffect(() => {
		let live = true;
		setMemory(null);
		setMemoryStale(false);
		setMemoryError(null);
		if (conversationId === undefined) return;
		void getConversationMemory(token, conversationId).then(
			(view) => live && setMemory(view),
			(err: unknown) => live && setMemoryError(describe(err)),
		);
		return () => {
			live = false;
		};
	}, [token, conversationId]);
	const memoryShown = memory?.memoryExcluded;
	useEffect(() => {
		if (conversationId === undefined || memorySaving || memoryShown === undefined) return;
		if (listed?.memoryExcluded === undefined || listed.memoryExcluded === memoryShown) return;
		let live = true;
		void getConversationMemory(token, conversationId).then(
			(view) => {
				if (!live) return;
				setMemory(view);
				setMemoryStale(false);
			},
			(err: unknown) => {
				console.warn("Couldn't re-read the chat's memory setting", err);
				if (!live) return;
				setMemory({ memoryExcluded: false });
				setMemoryStale(true);
			},
		);
		return () => {
			live = false;
		};
	}, [token, conversationId, listed, memorySaving, memoryShown]);
	const toggleMemory = () => {
		if (memorySaving || conversationId === undefined || memory === null) return;
		const exclude = !memory.memoryExcluded;
		setMemorySaving(true);
		setMemoryError(null);
		void patchConversationMemory(token, conversationId, exclude)
			.then(
				(view) => {
					setMemory(view);
					setMemoryStale(false);
				},
				(err: unknown) => {
					const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
					if (!exclude && !refused) setMemory({ memoryExcluded: false });
					setMemoryError(describe(err));
				},
			)
			.finally(() => setMemorySaving(false));
	};
	const sendWithModelSettings = (
		parts: UIMessage["parts"],
		whenBusy?: "steer" | "followUp",
	) =>
		onSend(
			parts,
			whenBusy,
			conversationId === undefined && draftModelSelected && cfg !== null
				? { model: cfg.model, thinking: cfg.thinking }
				: undefined,
		);

	const boxRef = useRef<MessageBoxHandle | null>(null);
	const programmatic = useRef(false);
	const mountSync = useRef(true);
	const runBox = (fn: () => void) => {
		programmatic.current = true;
		try {
			fn();
		} finally {
			programmatic.current = false;
		}
	};
	const insertChips = (chips: Chip[]) => {
		if (boxRef.current === null) {
			keepForLater(draftScope, chips);
			return;
		}
		runBox(() => boxRef.current?.insertChips(chips));
	};
	const insertChipsLatest = useRef(insertChips);
	insertChipsLatest.current = insertChips;
	useEffect(() => {
		const insert = (chips: Chip[]) => insertChipsLatest.current(chips);
		openBoxes.set(draftScope, insert);
		return () => {
			if (openBoxes.get(draftScope) === insert) openBoxes.delete(draftScope);
		};
	}, [draftScope]);
	const {
		micError,
		micSupported,
		recording,
		recSec,
		startRecording,
		stopRecording,
		pickFile,
		uploadErrors,
		noteUploadError,
		clearUploadErrors,
		keptNotes,
		retryNote,
	} = useAttachments({
		scope: draftScope,
		token,
		busy: busy || (conversationId === undefined && configSaving),
		onSend: sendWithModelSettings,
		insertChips,
		keepElsewhere: keepForLater,
	});
	const { inputs: attachInputs, refusal: cameraRefusal, sources: attachSources, reading: readingFiles } = useAttachSources(
		pickFile,
		noteUploadError,
	);
	const { send, sendSeed, awaitingSend, sendError, sendNote, clearSendNote, editedAfterSend } = useSubmit({
		busy,
		onStop,
		configSaving,
		draftScope,
		boxRef,
		setBoxDraft: (next) => runBox(() => boxRef.current?.setDraft(next)),
		onSend: sendWithModelSettings,
		onSent: clearUploadErrors,
		pendingSeed,
		readingFiles,
	});
	const firstSendStarted = useRef(false);
	const startFirstSend = useEffectEvent((parts: UIMessage["parts"]) => {
		onSeeded?.();
		sendSeed(parts);
	});
	useEffect(() => {
		if (firstSend === null || firstSendStarted.current) return;
		firstSendStarted.current = true;
		startFirstSend(firstSend);
	}, [firstSend]);
	const lastShared = useRef<number | null>(null);
	useEffect(() => {
		if (shared == null || shared.n === 0 || lastShared.current === shared.n) return;
		lastShared.current = shared.n;
		editedAfterSend.current = true;
		const text =
			shared.text !== "" && shared.subject !== null && shared.subject !== "" && shared.subject !== shared.text
				? `${shared.subject}\n${shared.text}`
				: shared.text || shared.subject || "";
		if (text !== "") {
			const current = boxRef.current?.getDraft();
			if (current !== undefined) {
				runBox(() => boxRef.current?.setDraft(joinDrafts(current, textDraft(text))));
			} else {
				runBox(() => boxRef.current?.appendText(text));
			}
		}
		for (const file of shared.files) pickFile(file);
		boxRef.current?.focus("end");
		onSharedApplied?.(shared.n);
	}, [shared, pickFile, onSharedApplied, editedAfterSend]);
	const currentUploadState = readingFiles ? "uploading" : uploadState(draft);
	useEffect(() => {
		if (sendNote !== null && currentUploadState !== sendNote) clearSendNote();
	}, [clearSendNote, currentUploadState, sendNote]);
	const formRef = useRef<HTMLFormElement | null>(null);
	const onBoxChange = (next: Draft) => {
		if (mountSync.current) {
			mountSync.current = false;
			return;
		}
		if (!programmatic.current) editedAfterSend.current = true;
		setDraft(next);
	};
	const { skillPickerOpen, setSkillPickerOpen, stageSkill } = useSkillStaging({ insertChips });
	const latestDraftRestoreBindings = useRef({
		editedAfterSend,
		onDraftRestored,
	});
	latestDraftRestoreBindings.current = {
		editedAfterSend,
		onDraftRestored,
	};
	useEffect(() => {
		if (quote == null || quote.n === 0) return;
		editedAfterSend.current = true;
		const bytes = new Uint8Array(16);
		crypto.getRandomValues(bytes);
		const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
		runBox(() => boxRef.current?.insertChips([{
			kind: "quote",
			id,
			text: quote.text.trim(),
			speaker: quote.speaker,
			...(quote.messageId == null ? {} : { messageId: quote.messageId }),
		}]));
		boxRef.current?.focus();
	}, [quote, editedAfterSend]);
	// The parent scopes this payload to its originating composer. Pending
	// edits always restore, ahead of any newer draft; cancelled-send restores
	// keep the edit guard so they never replace newer operator text.
	useEffect(() => {
		if (draftRestore == null) return;
		const { editedAfterSend, onDraftRestored } = latestDraftRestoreBindings.current;
		const incoming = draftFromMessages(draftRestore.messages);
		if (draftRestore.source === "pending-edit") {
			runBox(() => boxRef.current?.prepend(incoming));
		} else if (!editedAfterSend.current) {
			runBox(() => boxRef.current?.setDraft(incoming));
		}
		onDraftRestored?.();
		boxRef.current?.focus("end");
	}, [draftRestore]);
	useLayoutEffect(() => {
		const form = formRef.current;
		return () => {
			const focused = document.activeElement;
			if (focused?.classList.contains("message-box") === true && form?.contains(focused) === true) leaveFocus(draftScope);
		};
	}, [draftScope]);
	useKeyboard({
		focusRef: boxRef,
		focusSignal,
		stealFocus,
		busy,
		pickersOpen: skillPickerOpen || notesOpen || modelMenuOpen || modelSheetOpen,
	});
	return (
		<form
			ref={formRef}
			className={`composer${recording ? " recording" : ""}${place?.label === undefined ? "" : " composer-placed"}`}
			aria-labelledby={place?.label === undefined ? undefined : placeId}
			onSubmit={(e) => {
				e.preventDefault();
				send();
			}}
		>
			{place?.label !== undefined && (
				<span id={placeId} className="composer-place">
					{place.label}
				</span>
			)}
			{configError !== null && (
				<div className="error" role="alert">
					Model settings failed: {configError}
				</div>
			)}
			{modelStale && (
				<div className="error" role="alert">
					This chat's model changed and couldn't be read. Reload to see it.
				</div>
			)}
			{configNote !== null && (
				<div className="composer-note" role="status">
					{configNote}
				</div>
			)}
			{memoryStale && (
				<div className="error" role="alert">
					This chat's memory setting changed and couldn't be read. It may be on.
				</div>
			)}
			{memoryError !== null && (
				<div className="error" role="alert">
					Memory setting failed: {memoryError}
				</div>
			)}
			{micError !== null && (
				<div className="error" role="alert">
					Microphone {micError} —{" "}
					{window.Capacitor === undefined
						? "check the browser's permission for this page."
						: window.Capacitor.Plugins?.GoblinCamera === undefined
							? "install the newest app to record voice notes."
							: "allow it in Android Settings, under Apps, Goblin, Permissions."}
				</div>
			)}
			{attachInputs}
			{cameraRefusal}
			{keptNotes.map((note, index) => (
				<div key={index} className="error" role="alert">
					The voice note failed to upload: {note.error}{" "}
					<button type="button" className="link" onClick={() => retryNote(note)}>
						Try again
					</button>{" "}
					<button type="button" className="link" onClick={note.drop}>
						Discard
					</button>
				</div>
			))}
			{uploadErrors.map((message) => (
				<div key={message} className="error" role="alert">
					{message}
				</div>
			))}
			{sendNote !== null && (
				<div className="composer-note" role="status">
					Upload still running. Send when it finishes.
				</div>
			)}
			{recording && (
				<div className="rec-row">
					<span className="rec-dot" />
					<span className="rec-time">
						{Math.floor(recSec / 60)}:{String(recSec % 60).padStart(2, "0")}
					</span>
					<span className="rec-hint">recording — press the mic again to send</span>
					<button type="button" className="rec-cancel" onClick={() => stopRecording(true)}>
						Cancel
					</button>
				</div>
			)}
			<MessageBox
				ref={boxRef}
				initial={draft}
				onChange={onBoxChange}
				onEnter={(mode) => send(mode)}
				enterAction={phoneWidth || coarsePointer ? "newline" : "send"}
				onFiles={(files) => {
					for (const f of files) pickFile(f);
				}}
				onOpenNote={onOpenNote}
				onGoToQuote={onGoToQuote}
				onUploadFailed={noteUploadError}
				token={token}
				ariaLabel="Message draft"
				placeholder={place?.placeholder}
			/>
			<div className="composer-bar">
				<Menu
					onAction={(value) => {
						const source = attachSources.find((candidate) => candidate.id === value);
						if (source !== undefined) source.pick();
						else if (value === "skill") setSkillPickerOpen(true);
						else if (value === "notes") openNotes(true);
					}}
				>
					<MenuTrigger
						className={`icon-btn composer-add${phoneWidth && notesTarget !== undefined && notes.pins.length > 0 ? " has-pins" : ""}`}
						aria-label={phoneWidth && notesTarget !== undefined && notes.pins.length > 0
							? `Add, ${notes.pins.length} ${notes.pins.length === 1 ? "note" : "notes"} pinned`
							: "Add"}
						title="Add"
					>
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.75"
							strokeLinecap="round"
							width="16"
							height="16"
						>
							<line x1="12" y1="5" x2="12" y2="19" />
							<line x1="5" y1="12" x2="19" y2="12" />
						</svg>
					</MenuTrigger>
					<MenuContent className="title-menu">
						{attachSources.map((source) => (
							<MenuItem key={source.id} value={source.id}>
								{source.label}
							</MenuItem>
						))}
						{notesTarget !== undefined && (
							<MenuItem value="notes">
								{notes.pins.length === 0 ? "Notes" : `Notes · ${notes.pins.length} pinned`}
							</MenuItem>
						)}
						<MenuItem value="skill">Invoke a skill</MenuItem>
					</MenuContent>
				</Menu>
				{!phoneWidth && notesTarget !== undefined && (notes.pins.length > 0 || notesUsed) && (
					<NotesPopover notes={notes} open={notesOpen} onOpenChange={openNotes}>
						{notesPanel}
					</NotesPopover>
				)}
				{micSupported && (
					<button
						type="button"
						className={recording ? "icon-btn composer-mic rec-active" : "icon-btn composer-mic"}
						aria-label={recording ? "Stop and send" : "Record a voice note"}
						title={recording ? "Stop and send" : "Record a voice note"}
						onClick={() => (recording ? stopRecording(false) : void startRecording())}
					>
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.75"
							strokeLinecap="round"
							strokeLinejoin="round"
							width="16"
							height="16"
						>
							<rect x="9" y="2" width="6" height="12" rx="3" />
							<path d="M5 10a7 7 0 0 0 14 0" />
							<line x1="12" y1="17" x2="12" y2="22" />
						</svg>
					</button>
				)}
				{memory !== null ? (
					<button
						type="button"
						className="ctx-btn"
						aria-label={
							memory.memoryExcluded
								? "Enable memory for this conversation"
								: "Exclude this conversation from memory"
						}
						title={
							memory.memoryExcluded
								? "Memory is excluded — click to include this conversation"
								: "Memory is included — click to exclude this conversation"
						}
						disabled={busy}
						aria-disabled={memorySaving}
						onClick={toggleMemory}
					>
						memory {memory.memoryExcluded ? "off" : "on"}
					</button>
				) : (
					stagedMemory !== undefined && (
						<button
							type="button"
							className="ctx-btn"
							aria-label={
								stagedMemory.excluded
									? "Enable memory for this conversation"
									: "Exclude this conversation from memory"
							}
							title={
								stagedMemory.locked
									? "Memory settings are available after the chat starts"
									: stagedMemory.excluded
										? "Memory is excluded — click to include this conversation"
										: "Memory is included — click to exclude this conversation"
							}
							disabled={busy || stagedMemory.locked}
							onClick={() => onStagedMemoryToggle?.(!stagedMemory.excluded)}
						>
							memory {stagedMemory.excluded ? "off" : "on"}
						</button>
					)
				)}
				{cfg !== null && (
					<>
						<span className="knob model-knob" ref={modelKnobRef}>
							<button
								ref={modelBtnRef}
								type="button"
								className={servedFallback === null ? "knob-btn" : "knob-btn has-fallback"}
								aria-label={
									conversationId === undefined ? "Model for this chat" : "Conversation model"
								}
								title={
									servedFallback === null
										? cfg.model
										: `${cfg.model} — ${servedFallback.sentence}`
								}
								aria-haspopup="menu"
								aria-expanded={modelMenuOpen}
								disabled={busy}
								onClick={() => setModelMenuOpen((v) => !v)}
							>
								{servedFallback === null ? (
									friendly(cfg.model)
								) : (
									<>
										<span className="knob-from">{servedFallback.label.from}</span>
										<span className="knob-arrow">{" → "}</span>
										<span className="knob-to">{servedFallback.label.to}</span>
									</>
								)}
							</button>
							{modelMenuOpen && (
								<div className="note-pick composer-pick model-pop" role="menu">
									{servedFallback !== null && (
										<p className="model-fallback">{servedFallback.sentence}</p>
									)}
									{/* The model quick menu is a plain ul, not the command
										primitive — but it shares the note picker's list
										rules (no bullets, capped scroll, row buttons),
										which the widening renamed from `.note-pick ul` to
										this class. */}
									<ul className="note-pick-list" role="none">
										{(() => {
											// Curated membership gates the quick menu: stars
											// first (favorites order), then the enabled rest
											// in list order. Uncurated = today's favorites.
											// ?? null: an older backend's config view lacks
											// the key — read as never curated, not a crash.
											const list = cfg.pickerModels ?? null;
											const stars =
												list === null
													? cfg.favorites
													: cfg.favorites.filter((f) =>
															list.some((r) => r.toLowerCase() === f.toLowerCase()),
														);
											const rest =
												list === null
													? []
													: list.filter(
															(r) =>
																r !== cfg.model &&
																!cfg.favorites.some(
																	(f) => f.toLowerCase() === r.toLowerCase(),
																),
														);
											return [...new Set([cfg.model, ...stars, ...rest])].map((ref) => (
												<li key={ref} role="none">
													<button
														type="button"
														role="menuitemradio"
														aria-checked={ref === cfg.model}
														title={ref}
														onClick={() => {
															setModelMenuOpen(false);
															modelBtnRef.current?.focus();
															if (ref !== cfg.model) setKnob({ model: ref });
														}}
													>
														<span className="mi">
															<span>{friendly(ref)}</span>
															{friendly(ref) !== ref && <span className="mi-ref">{ref}</span>}
														</span>
														{ref === cfg.model && <span className="check">✓</span>}
													</button>
												</li>
											));
										})()}
										<li className="menu-div" aria-hidden="true" />
										<li role="none">
											<button
												type="button"
												role="menuitem"
												onClick={() => {
													setModelMenuOpen(false);
													setModelSheetOpen(true);
												}}
											>
												All models…
											</button>
										</li>
									</ul>
								</div>
							)}
						</span>
						<label
							className="knob"
							title={
								conversationId === undefined
									? "Thinking level for this chat"
									: "Thinking level for this conversation"
							}
						>
							<select
								aria-label={
									conversationId === undefined ? "New app chat thinking" : "Conversation thinking"
								}
								value={cfg.thinking}
								onChange={(e) => setKnob({ thinking: e.target.value })}
								disabled={busy}
							>
								{[...new Set([cfg.thinking, ...cfg.thinkingLevels])].map((l) => (
									<option key={l} value={l}>
										{l}
									</option>
								))}
							</select>
						</label>
						{modelSheetOpen && (
							<ModelPicker
								title={
									conversationId === undefined
										? "Model for this chat"
										: "Model for this conversation"
								}
								current={cfg.model}
								allowOff={false}
								favorites={cfg.favorites}
								pickerModels={cfg.pickerModels}
								catalog={cfg.catalog}
								provNames={cfg.catalog.map((g) => g.provider)}
								onPick={(ref) => {
									setModelSheetOpen(false);
									if (ref !== cfg.model) setKnob({ model: ref });
								}}
								onToggleFavorite={starModel}
								onClose={() => setModelSheetOpen(false)}
								openedBy={modelBtnRef.current}
							/>
						)}
					</>
				)}
				<ContextGauge
					token={token}
					conversationId={conversationId}
					busy={busy}
					live={liveCtx}
					model={cfg?.model}
					onCompacted={onCompacted}
					onRoll={onRoll}
					rollDisabled={rollDisabled}
				/>
				{busy && onStop !== undefined && isEmptyDraft(draft) ? (
					// Stop means stop: ask the runtime to abort the turn, then
					// let go of this client's stream. History keeps what was written.
					<button type="button" className="stop-btn" aria-label="Stop" onClick={onStop}>
						<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12">
							<rect x="7" y="7" width="10" height="10" rx="2" />
						</svg>
					</button>
				) : (
				<div className="composer-send">
				{busy && onStop !== undefined && (
					<button
						type="button"
						className="queue-btn"
						aria-label="Queue as follow-up"
						title="Queue as follow-up (Alt+Enter)"
						disabled={awaitingSend || configSaving || recording || isEmptyDraft(draft) || currentUploadState !== "ready"}
						onClick={() => send("followUp")}
					>
						Queue
					</button>
				)}
				<button
					type="submit"
					className="send-btn"
					aria-label="Send"
					title={busy && onStop !== undefined ? "Send — steers the running turn" : "Send"}
					disabled={
						awaitingSend ||
						(busy && onStop === undefined) ||
						configSaving ||
						recording ||
						isEmptyDraft(draft) ||
						currentUploadState !== "ready"
					}
				>
					<svg viewBox="0 0 16 16" fill="currentColor" width="14" height="14">
						<path
							fillRule="evenodd"
							d="M8 14a.75.75 0 0 1-.75-.75V4.56L4.03 7.78a.75.75 0 0 1-1.06-1.06l4.5-4.5a.75.75 0 0 1 1.06 0l4.5 4.5a.75.75 0 0 1-1.06 1.06L8.75 4.56v8.69A.75.75 0 0 1 8 14Z"
							clipRule="evenodd"
						/>
					</svg>
				</button>
				</div>
				)}
			</div>
			{sendError !== null && (
				<p className="error" role="alert">
					{sendError}
				</p>
			)}
			{draftError !== null && (
				<p className="error" role="alert">
					{draftError}
				</p>
			)}
			{skillPickerOpen && (
				<SkillPickerSheet
					token={token}
					onClose={() => setSkillPickerOpen(false)}
					onStage={stageSkill}
				/>
			)}
			{phoneWidth && notesTarget !== undefined && (
				<NotesSheet open={notesOpen} onOpenChange={openNotes}>
					{notesPanel}
				</NotesSheet>
			)}
		</form>
	);
}
