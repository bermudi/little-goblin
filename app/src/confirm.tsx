// window.confirm's in-app replacement: a question rendered in the app's
// own sheet chrome, answered by a promise instead of a blocked thread.
// The caller keeps `ask`, mounts `view` once — same shape as
// useUndoToast.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useSheet } from "./useSheet.ts";

export type ConfirmRequest = {
	message: string;
	// The affirmative button's verb — "Delete", "Discard", "Forget".
	// Unset reads as the native box's OK.
	confirmLabel?: string;
	cancelLabel?: string;
	// Destructive asks put the confirm in .danger red.
	danger?: boolean;
};

type Shown = { id: number; req: ConfirmRequest; opener: Element | null };

export function useConfirm(): {
	ask: (req: ConfirmRequest) => Promise<boolean>;
	view: ReactNode;
} {
	const [shown, setShown] = useState<Shown | null>(null);
	const pending = useRef<((ok: boolean) => void) | null>(null);
	const seq = useRef(0);

	const answer = useCallback((ok: boolean) => {
		const resolve = pending.current;
		pending.current = null;
		setShown(null);
		resolve?.(ok);
	}, []);

	const ask = useCallback((req: ConfirmRequest) => {
		// One question at a time: a newer ask declines the one showing.
		pending.current?.(false);
		seq.current += 1;
		setShown({ id: seq.current, req, opener: document.activeElement });
		return new Promise<boolean>((resolve) => {
			pending.current = resolve;
		});
	}, []);


	// A host unmounting with a question open must not hang its caller —
	// every call site treats unresolved as a decline.
	useEffect(() => () => pending.current?.(false), []);

	const view =
		shown === null ? null : (
			<ConfirmSheet key={shown.id} opener={shown.opener} onDismiss={() => answer(false)}>
				<div
					className="msheet confirm-sheet"
					role="alertdialog"
					aria-label="Confirm"
					onClick={(e) => e.stopPropagation()}
				>
					<div className="confirm-body">
						<p className="confirm-msg">{shown.req.message}</p>
						<div className="confirm-actions">
							<button
								type="button"
								className="ghost confirm-cancel"
								onClick={() => answer(false)}
							>
								{shown.req.cancelLabel ?? "Cancel"}
							</button>
							<button
								type="button"
								className={shown.req.danger === true ? "danger confirm-ok" : "confirm-ok"}
								autoFocus
								onClick={() => answer(true)}
							>
								{shown.req.confirmLabel ?? "OK"}
							</button>
						</div>
					</div>
				</div>
			</ConfirmSheet>
		);
	return { ask, view };
}

function ConfirmSheet({ opener, onDismiss, children }: {
	opener: Element | null;
	onDismiss: () => void;
	children: ReactNode;
}) {
	useSheet(onDismiss, opener);
	return <div className="veil confirm-veil" onClick={onDismiss}>{children}</div>;
}
