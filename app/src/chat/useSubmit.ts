import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { UIMessage } from "ai";
import { loadComposerDraft, mergeComposerDraft, saveComposerDraft } from "../composerDraft.ts";
import { draftToParts, emptyDraft, joinDrafts, unsentRemainder, uploadState } from './draft.ts';
import type { Draft } from './draft.ts';
import type { MessageBoxHandle } from "./MessageBox.tsx";

type PendingSend = { scope: string; onReturn?: (accepted: Draft | null) => void };

const inFlight = new Map<string, PendingSend>();

let focusLeftIn: string | null = null;

export function leaveFocus(scope: string): void {
	focusLeftIn = scope;
	queueMicrotask(() => {
		focusLeftIn = null;
	});
}

export function takeFocus(scope: string): boolean {
	if (focusLeftIn !== scope) return false;
	focusLeftIn = null;
	return true;
}

export function handOffComposerDraft(from: string, to: string): void {
	mergeComposerDraft(from, to);
	const pending = inFlight.get(from);
	if (pending === undefined || inFlight.has(to)) return;
	inFlight.delete(from);
	pending.scope = to;
	inFlight.set(to, pending);
}

export function useSubmit({
	busy,
	onStop,
	configSaving,
	draftScope,
	boxRef,
	setBoxDraft,
	onSend,
	onSent,
	pendingSeed,
	readingFiles,
}: {
	busy: boolean;
	onStop?: (() => void) | undefined;
	configSaving: boolean;
	draftScope: string;
	boxRef: RefObject<MessageBoxHandle | null>;
	setBoxDraft: (draft: Draft) => void;
	onSend: (
		parts: UIMessage["parts"],
		whenBusy?: "steer" | "followUp",
	) => void | boolean | Promise<boolean>;
	onSent?: (() => void) | undefined;
	pendingSeed: RefObject<Draft | null>;
	readingFiles: boolean;
}) {
	const [awaitingSend, setAwaitingSend] = useState(() => inFlight.has(draftScope));
	const reconcile = useEffectEvent((accepted: Draft | null) => {
		setAwaitingSend(false);
		const current = boxRef.current?.getDraft();
		if (accepted && current) setBoxDraft(unsentRemainder(current, accepted));
	});
	useLayoutEffect(() => {
		const pending = inFlight.get(draftScope);
		if (!pending) return;
		pending.onReturn = (accepted) => reconcile(accepted);
		return () => {
			delete pending.onReturn;
		};
	}, [draftScope]);
	const [sendError, setSendError] = useState<string | null>(null);
	const [sendNote, setSendNote] = useState<"uploading" | null>(null);
	const clearSendNote = useCallback(() => setSendNote(null), []);
	const editedAfterSend = useRef(false);

	const send = (whenBusy: "steer" | "followUp" = "steer") => {
		// A send while a turn runs steers it (onSend drops the stale
		// reader first) — but without a stop path there is no steer
		// lane, so a lazy create still refuses mid-flight: a second
		// send must not fork a second conversation.
		if ((busy && onStop === undefined) || configSaving || inFlight.has(draftScope)) return;
		const box = boxRef.current;
		if (box === null) return;
		const draft = box.getDraft();
		const uploads = readingFiles ? "uploading" : uploadState(draft);
		if (uploads === "uploading") {
			setSendNote("uploading");
			return;
		}
		const parts = draftToParts(draft);
		if (parts.length === 0) return;
		editedAfterSend.current = false;
		deliver(parts, draft, whenBusy);
	};

	const sendSeed = (parts: UIMessage["parts"]) => {
		const seed = pendingSeed.current;
		if (seed !== null && !inFlight.has(draftScope)) deliver(parts, seed, "steer");
	};

	const deliver = (parts: UIMessage["parts"], draft: Draft, whenBusy: "steer" | "followUp") => {
		const seeded = pendingSeed.current === draft;
		const restoreSeed = () => {
			if (!seeded || pendingSeed.current === null) return;
			pendingSeed.current = null;
			setBoxDraft(joinDrafts(draft, boxRef.current?.getDraft() ?? emptyDraft()));
		};
		const pending: PendingSend = { scope: draftScope };
		inFlight.set(draftScope, pending);
		let delivered = false;
		setSendError(null);
		setSendNote(null);
		void Promise.resolve()
			.then(() => onSend(parts, whenBusy) ?? true)
			.then((accepted) => {
				if (accepted === false) {
					restoreSeed();
					return;
				}
				delivered = true;
				if (seeded) pendingSeed.current = null;
				const current = boxRef.current?.getDraft() ?? draft;
				try {
					const stored = loadComposerDraft(pending.scope) ?? emptyDraft();
					saveComposerDraft(pending.scope, unsentRemainder(stored, draft));
				} catch (e) {
					setSendError(
						`Sent, but the saved draft could not be updated: ${e instanceof Error ? e.message : String(e)}`,
					);
				}
				if (!seeded) setBoxDraft(unsentRemainder(current, draft));
				onSent?.();
			})
			.catch((err: unknown) => {
				restoreSeed();
				setSendError(`Could not send: ${err instanceof Error ? err.message : String(err)}`);
			})
			.finally(() => {
				inFlight.delete(pending.scope);
				pending.onReturn?.(delivered ? draft : null);
			});
	};

	return { send, sendSeed, awaitingSend, sendError, sendNote, clearSendNote, editedAfterSend };
}
