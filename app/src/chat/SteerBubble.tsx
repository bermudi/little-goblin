import { CornerDownRight } from "lucide-react";
import type { ReactNode } from "react";
import type { UIMessage } from "ai";
import type { Draft } from "./draft.ts";
import { UserRow } from "./UserRow.tsx";
import type { EditingMessage } from "./UserRow.tsx";

export function SteerLabel({ waiting }: { waiting: boolean }) {
	return (
		<div className="steer-label">
			<CornerDownRight size={12} strokeWidth={1.75} aria-hidden="true" />
			<span>{waiting ? "Steer · waiting to be read" : "Steer"}</span>
		</div>
	);
}

export function SteerBubble({
	message,
	token,
	conversationId,
	busy,
	editing,
	showLabel,
	waiting,
	actions,
	outlineAnchor,
	onOpenNote,
	onDraftChange,
	onSave,
	onCancel,
	onEdit,
	className,
}: {
	message: UIMessage;
	token: string | null;
	conversationId: string;
	busy: boolean;
	editing: EditingMessage | null;
	showLabel: boolean;
	waiting: boolean;
	actions?: ReactNode;
	outlineAnchor: boolean;
	onOpenNote?: ((id: string) => void) | undefined;
	onDraftChange: (draft: Draft) => void;
	onSave: () => void;
	onCancel: () => void;
	onEdit?: (() => void) | undefined;
	className?: string | undefined;
}) {
	return (
		<div className={className === undefined ? "steer-row" : `steer-row ${className}`}>
			{showLabel && <SteerLabel waiting={waiting} />}
			<UserRow
				message={message}
				token={token}
				conversationId={conversationId}
				busy={busy}
				editing={editing}
				onOpenNote={onOpenNote}
				onDraftChange={onDraftChange}
				onSave={onSave}
				onCancel={onCancel}
				onEdit={onEdit}
				actions={actions}
				outlineAnchor={outlineAnchor}
				className="steer-bubble"
			/>
		</div>
	);
}

export function PendingSteerActions({
	onEdit,
	onRemove,
}: {
	onEdit: () => void;
	onRemove: () => void;
}) {
	return (
		<div className="steer-pending-actions">
			<button
				type="button"
				className="pending-input-edit"
				aria-label="Edit steer input"
				onClick={onEdit}
			>
				Edit
			</button>
			<button
				type="button"
				className="pending-input-remove"
				aria-label="Remove pending input"
				onClick={onRemove}
			>
				×
			</button>
		</div>
	);
}
