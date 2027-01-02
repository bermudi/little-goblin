import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
	AlertDialog,
	AlertDialogBackdrop,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";

export type ConfirmRequest = {
	message: string;
	detail?: string;
	confirmLabel?: string;
	cancelLabel?: string;
	danger?: boolean;
};

type Shown = { id: number; req: ConfirmRequest };

export function useConfirm(): {
	ask: (req: ConfirmRequest) => Promise<boolean>;
	asking: () => boolean;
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
		pending.current?.(false);
		seq.current += 1;
		setShown({ id: seq.current, req });
		return new Promise<boolean>((resolve) => {
			pending.current = resolve;
		});
	}, []);

	useEffect(() => () => pending.current?.(false), []);
	const asking = useCallback(() => pending.current !== null, []);

	const view =
		shown === null ? null : (
			<AlertDialog
				key={shown.id}
				open
				onOpenChange={(open, details) => {
					if (!open) answer(details.returnValue === "confirm");
				}}
			>
				<AlertDialogBackdrop className="veil" />
				<AlertDialogContent className="msheet confirm-sheet confirm-ask">
					<div className="confirm-body">
						<AlertDialogTitle className="confirm-msg">{shown.req.message}</AlertDialogTitle>
						{shown.req.detail !== undefined && (
							<div className="confirm-detail" tabIndex={0} role="group" aria-label="Full link">
								{shown.req.detail}
							</div>
						)}
						<div className="confirm-actions">
							<AlertDialogClose className="ghost confirm-cancel">
								{shown.req.cancelLabel ?? "Cancel"}
							</AlertDialogClose>
							<AlertDialogClose
								value="confirm"
								className={shown.req.danger === true ? "danger confirm-ok" : "confirm-ok"}
							>
								{shown.req.confirmLabel ?? "OK"}
							</AlertDialogClose>
						</div>
					</div>
				</AlertDialogContent>
			</AlertDialog>
		);
	return { ask, asking, view };
}
