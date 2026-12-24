import { useCallback, useEffect, useRef, useState } from "react";
import { Toast, ToastAction, ToastClose, ToastRegion, ToastTitle, createToaster } from "@ui-sdk/react/toast";

// How long Undo stays on screen. A delete is held back for the same
// window (design/app.md → Undo), so this is also the delete's grace.
export const UNDO_MS = 6000;

export type UndoAction = {
	message: string;
	// Reverses the action. Runs only from the Undo button.
	undo: () => void;
	// Makes the action final. Runs when the toast times out, is closed,
	// is replaced by a newer one, or the page is hidden — never after undo.
	settle?: () => void;
};

// One toast at a time: a newer action settles the older one, so only the
// latest action is undoable.
export function useUndoToast(): {
	show: (action: UndoAction) => void;
	view: React.ReactNode;
} {
	const [toaster] = useState(() => createToaster());
	const current = useRef<{ id: string; action: UndoAction } | null>(null);
	const seq = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const stopClock = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
	}, []);

	const take = useCallback((id?: string): UndoAction | null => {
		const held = current.current;
		if (held === null || (id !== undefined && held.id !== id)) return null;
		current.current = null;
		stopClock();
		toaster.dismiss(held.id);
		return held.action;
	}, [stopClock, toaster]);
	const settle = useCallback(() => take()?.settle?.(), [take]);

	const show = useCallback(
		(action: UndoAction) => {
			settle();
			seq.current += 1;
			const id = `undo-${seq.current}`;
			current.current = { id, action };
			toaster.dismiss();
			toaster(action.message, {
				id,
				duration: Infinity,
				action: {
					label: "Undo",
					onAction: () => take(id)?.undo(),
				},
				onDismiss: () => take(id)?.settle?.(),
			});
			timer.current = setTimeout(() => take(id)?.settle?.(), UNDO_MS);
		},
		[settle, take, toaster],
	);

	// Best effort: a request fired as the page unloads may not land, in
	// which case a held delete simply didn't happen.
	useEffect(() => {
		window.addEventListener("pagehide", settle);
		return () => {
			window.removeEventListener("pagehide", settle);
			current.current = null;
			stopClock();
			toaster.dismiss();
		};
	}, [settle, stopClock, toaster]);

	const view = (
		<ToastRegion toaster={toaster} maxVisible={1} className="undo-region" aria-label="Notifications">
			{() => (
				<Toast className="undo-toast">
					<ToastTitle className="undo-message" />
					<ToastAction className="undo-action" />
					<ToastClose className="undo-close" aria-label="Dismiss">
						×
					</ToastClose>
				</Toast>
			)}
		</ToastRegion>
	);
	return { show, view };
}
