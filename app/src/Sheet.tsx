import type { ReactNode } from "react";
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";

export function Sheet({
	onClose,
	className,
	initialFocus = "auto",
	children,
}: {
	onClose: () => void;
	className?: string;
	initialFocus?: string;
	children: ReactNode;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogBackdrop className="veil" />
			<DialogContent
				className={className === undefined ? "msheet" : `msheet ${className}`}
				initialFocus={initialFocus}
			>
				{children}
			</DialogContent>
		</Dialog>
	);
}

export function SheetTitle({ children }: { children: ReactNode }) {
	return <DialogTitle render={<h3 />}>{children}</DialogTitle>;
}
