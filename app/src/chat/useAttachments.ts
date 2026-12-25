import { useCallback, useEffect, useRef, useState } from "react";
import type { UIMessage } from "ai";
import { uploadAttachment } from "../api.ts";
import { holdReload } from "../holds.ts";
import { awaitNote, keepNote, noteSettled, useKeptNotes } from "./keptNotes.ts";
import type { KeptNote, NoteHome } from "./keptNotes.ts";
import { startUpload } from "./uploads.ts";
import type { Chip } from "./draft.ts";

export function useAttachments({
	token,
	busy,
	onSend,
	insertChips,
	keepElsewhere,
	dropTarget,
	scope = "",
}: {
	token: string | null;
	busy: boolean;
	onSend: (parts: UIMessage["parts"]) => void | boolean | Promise<boolean>;
	insertChips: (chips: Chip[]) => void;
	keepElsewhere?: ((scope: string, chips: Chip[]) => void) | undefined;
	dropTarget?: ((target: EventTarget | null) => boolean) | undefined;
	scope?: string;
}) {
	const fileInput = useRef<HTMLInputElement>(null);
	// The mic's failure mode is silent by browser default (a denied
	// permission throws) — surface it like every other composer failure.
	const [micError, setMicError] = useState<"denied" | "unavailable" | null>(null);
	const [uploadErrors, setUploadErrors] = useState<string[]>([]);
	const noteUploadError = useCallback((message: string) => {
		setUploadErrors((prior) => (prior.includes(message) ? prior : [...prior, message]));
	}, []);
	const clearUploadErrors = useCallback(() => setUploadErrors([]), []);

	const [recording, setRecording] = useState(false);
	const [recSec, setRecSec] = useState(0);
	const recorder = useRef<MediaRecorder | null>(null);
	const recEnd = useRef<"send" | "keep" | "discard">("send");
	const scopeRef = useRef(scope);
	scopeRef.current = scope;
	useEffect(() => {
		if (!recording) return;
		const t = setInterval(() => setRecSec(Math.floor((Date.now() - recStart.current) / 1000)), 250);
		return () => clearInterval(t);
	}, [recording]);
	const recStart = useRef(0);
	const recDead = useRef(false);
	const recAsking = useRef(false);
	const keepRecording = useCallback(() => {
		const r = recorder.current;
		if (r === null || r.state === "inactive") return;
		recEnd.current = "keep";
		r.stop();
	}, []);
	useEffect(() => {
		recDead.current = false;
		const onVisibility = () => {
			if (document.visibilityState === "hidden") keepRecording();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			recDead.current = true;
			keepRecording();
			recorder.current = null;
		};
	}, [keepRecording]);
	// The recorder's onstop runs after render — read the live busy flag
	// through a ref, not the prop captured when recording started.
	const busyRef = useRef(busy);
	busyRef.current = busy;
	const onSendRef = useRef(onSend);
	onSendRef.current = onSend;
	const insertChipsRef = useRef(insertChips);
	insertChipsRef.current = insertChips;
	const micSupported =
		typeof navigator !== "undefined" &&
		navigator.mediaDevices !== undefined &&
		typeof MediaRecorder !== "undefined";
	const upload = async (file: File, keep: boolean, home: NoteHome, startedIn: string) => {
		const release = holdReload();
		try {
			let ref: Awaited<ReturnType<typeof uploadAttachment>>["ref"];
			try {
				({ ref } = await uploadAttachment(token, file));
			} catch (e) {
				keepNote(home.scope, file, e instanceof Error ? e.message : String(e));
				return;
			}
			const chip: Chip = { kind: "file", state: "ready", ref: { ...ref, speech: true } };
			if (keep || busyRef.current || recDead.current) {
				if (home.scope !== startedIn && keepElsewhere !== undefined) keepElsewhere(home.scope, [chip]);
				else insertChipsRef.current([chip]);
				return;
			}
			const accepted = await onSendRef.current([{ type: "data-attachment", data: { ...ref, speech: true } }]);
			if (accepted === false) insertChipsRef.current([chip]);
		} finally {
			noteSettled(home);
			release();
		}
	};
	const startRecording = async () => {
		if (recording || recAsking.current || !micSupported) return;
		recAsking.current = true;
		setMicError(null);
		const release = holdReload();
		let started = false;
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (recDead.current || document.visibilityState === "hidden") {
				for (const t of stream.getTracks()) t.stop();
				return;
			}
			const mime = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"].find((m) =>
				MediaRecorder.isTypeSupported(m),
			);
			const r = new MediaRecorder(stream, mime === undefined ? undefined : { mimeType: mime });
			const chunks: Blob[] = [];
			r.ondataavailable = (e) => {
				if (e.data.size > 0) chunks.push(e.data);
			};
			const startedIn = scopeRef.current;
			const home = awaitNote(startedIn);
			r.onstop = () => {
				for (const t of stream.getTracks()) t.stop();
				recorder.current = null;
				setRecording(false);
				if (recEnd.current !== "discard" && chunks.length > 0) {
					const type = r.mimeType || "audio/webm";
					const ext = type.includes("ogg") ? "ogg" : type.includes("mp4") ? "m4a" : "webm";
					const file = new File(chunks, `voice-note.${ext}`, { type });
					void upload(file, recEnd.current === "keep", home, startedIn);
				} else noteSettled(home);
				release();
			};
			recEnd.current = "send";
			recStart.current = Date.now();
			setRecSec(0);
			r.start(250);
			recorder.current = r;
			setRecording(true);
			started = true;
		} catch (err) {
			// Permission denied or no device — say so; every other composer
			// failure surfaces, and a button that silently does nothing
			// reads as broken.
			setMicError(
				err instanceof Error && err.name === "NotAllowedError" ? "denied" : "unavailable",
			);
		} finally {
			recAsking.current = false;
			if (!started) release();
		}
	};
	const stopRecording = (cancel: boolean) => {
		recEnd.current = cancel ? "discard" : "send";
		recorder.current?.stop();
	};

	const pickFile = useCallback(
		(file: File) => {
			setUploadErrors([]);
			insertChipsRef.current([startUpload(token, file)]);
		},
		[token],
	);

	// Drop target: the whole window. Unhandled file drops trigger the
	// browser default — navigating the PWA to the file and losing the
	// page — so preventDefault runs even when nothing gets staged.
	// Non-file drags keep their native handling.
	useEffect(() => {
		const isFile = (e: DragEvent) => e.dataTransfer?.types.includes("Files") === true;
		const over = (e: DragEvent) => {
			if (isFile(e)) e.preventDefault();
		};
		const drop = (e: DragEvent) => {
			const node = e.target instanceof Node ? e.target : null;
			const element = node instanceof Element ? node : node?.parentElement;
			if (
				!isFile(e) ||
				(dropTarget === undefined &&
					element !== null &&
					element !== undefined &&
					element.closest("[data-message-edit]") !== null) ||
				(dropTarget !== undefined && !dropTarget(e.target))
			)
				return;
			e.preventDefault();
			for (const f of Array.from(e.dataTransfer?.files ?? [])) pickFile(f);
		};
		window.addEventListener("dragover", over);
		window.addEventListener("drop", drop);
		return () => {
			window.removeEventListener("dragover", over);
			window.removeEventListener("drop", drop);
		};
	}, [dropTarget, pickFile]);

	const keptNotes = useKeptNotes(scope);
	const retryNote = (note: KeptNote) => {
		note.drop();
		void upload(note.file, true, awaitNote(scope), scope);
	};

	return {
		keptNotes,
		retryNote,
		fileInput,
		micError,
		uploadErrors,
		noteUploadError,
		clearUploadErrors,
		micSupported,
		recording,
		recSec,
		startRecording,
		stopRecording,
		pickFile,
	};
}
