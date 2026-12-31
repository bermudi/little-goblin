import { isComposing } from "@ui-sdk/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import type { UIMessage } from "ai";
import { copyInlineSelection, MessageParts } from "./MessageParts.tsx";
import { UserActions } from "./MetaLine.tsx";
import { MessageBox } from "./MessageBox.tsx";
import type { MessageBoxHandle } from "./MessageBox.tsx";
import { useAttachments } from "./useAttachments.ts";
import { useCamera } from "./useCamera.tsx";
import { useSkillStaging } from "./useSkillStaging.ts";
import { SkillPickerSheet } from "../SkillPickerSheet.tsx";
import { isEmptyDraft, uploadState } from "./draft.ts";
import type { Chip, Draft } from "./draft.ts";
import { nodeOf } from "../domTarget.ts";

export interface EditingMessage {
	id: string;
	draft: Draft;
	kept: UIMessage["parts"];
}

export function EditMessageBox({
	editing,
	token,
	busy,
	onDraftChange,
	onSave,
	onCancel,
	onOpenNote,
}: {
	editing: EditingMessage;
	token: string | null;
	busy: boolean;
	onDraftChange: (draft: Draft) => void;
	onSave: () => void;
	onCancel: () => void;
	onOpenNote?: ((id: string) => void) | undefined;
}) {
	const editRef = useRef<HTMLDivElement | null>(null);
	const boxRef = useRef<MessageBoxHandle | null>(null);
	useEffect(() => {
		boxRef.current?.focus("end");
	}, []);
	const insertChips = useCallback((chips: Chip[]) => {
		boxRef.current?.insertChips(chips);
	}, []);
	const dropTarget = useCallback((target: EventTarget | null) => {
		const root = editRef.current;
		return root !== null && root.contains(nodeOf(target));
	}, []);
	const { fileInput, pickFile, uploadErrors, noteUploadError } = useAttachments({
		token,
		busy: false,
		onSend: () => false,
		insertChips,
		dropTarget,
	});
	const camera = useCamera(pickFile);
	const { skillPickerOpen, setSkillPickerOpen, stageSkill } = useSkillStaging({ insertChips });
	const currentUploadState = uploadState(editing.draft);
	const cancel = () => {
		const row = editRef.current?.parentElement;
		flushSync(onCancel);
		row?.querySelector<HTMLElement>('button[aria-label="Edit message"]')?.focus();
	};
	return (
		<div
			className="msg-edit"
			data-message-edit
			ref={editRef}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !isComposing(event)) {
					event.preventDefault();
					cancel();
				}
			}}
		>
			<input
				ref={fileInput}
				type="file"
				hidden
				multiple
				onChange={(event) => {
					for (const file of Array.from(event.target.files ?? [])) void pickFile(file);
					event.target.value = "";
				}}
			/>
			{camera.input}
			{camera.refusal}
			<MessageBox
				ref={boxRef}
				initial={editing.draft}
				onChange={onDraftChange}
				onFiles={(files) => files.forEach((file) => void pickFile(file))}
				onOpenNote={onOpenNote}
				onUploadFailed={noteUploadError}
				token={token}
				ariaLabel="Edit message"
				placeholder="Edit message"
			/>
			<div className="msg-edit-tools">
				<button type="button" aria-label="Attach a file" onClick={() => fileInput.current?.click()}>
					File
				</button>
				{camera.available && (
					<button type="button" aria-label="Take a photo" onClick={camera.take}>
						Photo
					</button>
				)}
				<button type="button" aria-label="Add a skill" onClick={() => setSkillPickerOpen(true)}>
					Skill
				</button>
			</div>
			{uploadErrors.map((message) => (
				<div key={message} className="error" role="alert">
					{message}
				</div>
			))}
			{currentUploadState !== "ready" && (
				<div className="composer-note" role="status">
					Upload still running. Save when it finishes.
				</div>
			)}
			<div className="msg-edit-actions">
				<button type="button" onClick={cancel}>Cancel</button>
				<button
					type="button"
					className="primary"
					onClick={onSave}
					disabled={
						busy ||
						(isEmptyDraft(editing.draft) && editing.kept.length === 0) ||
						currentUploadState !== "ready"
					}
				>
					Save and resend
				</button>
			</div>
			{skillPickerOpen && (
				<SkillPickerSheet
					token={token}
					onClose={() => setSkillPickerOpen(false)}
					onStage={stageSkill}
				/>
			)}
		</div>
	);
}

export function UserFold({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const [overflows, setOverflows] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = box.current;
		if (el === null || open) return;
		const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
		measure();
		const ro = new window.ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [open]);
	return (
		<>
			<div ref={box} className={open ? "user-fold" : overflows ? "user-fold folded clipped" : "user-fold folded"}>
				{children}
			</div>
			{(open || overflows) && (
				<button
					type="button"
					className="user-fold-toggle"
					aria-expanded={open}
					onClick={() => setOpen((o) => !o)}
				>
					{open ? "Show less" : "Show more"}
				</button>
			)}
		</>
	);
}

export function UserRow({
	message,
	token,
	conversationId,
	busy,
	editing,
	prevUser = false,
	nextUser = false,
	onOpenNote,
	onDraftChange,
	onSave,
	onCancel,
	onEdit,
	actions,
	outlineAnchor = true,
	className,
}: {
	message: UIMessage;
	token: string | null;
	conversationId: string;
	busy: boolean;
	editing: EditingMessage | null;
	prevUser?: boolean;
	nextUser?: boolean;
	onOpenNote?: ((id: string) => void) | undefined;
	onDraftChange?: (draft: Draft) => void;
	onSave?: () => void;
	onCancel?: () => void;
	onEdit?: (() => void) | undefined;
	actions?: ReactNode;
	outlineAnchor?: boolean;
	className?: string | undefined;
}) {
	const isEditing = editing !== null && editing.id === message.id;
	return (
		<div
			className={`msg user${prevUser ? " after-user" : ""}${nextUser ? " before-user" : ""}${className === undefined ? "" : ` ${className}`}`}
			{...(outlineAnchor ? { "data-outline-anchor": message.id } : {})}
			data-message-id={message.id}
			onCopy={copyInlineSelection}
		>
			{isEditing && editing !== null ? (
				<EditMessageBox
					editing={editing}
					token={token}
					busy={busy}
					onDraftChange={onDraftChange ?? (() => {})}
					onSave={onSave ?? (() => {})}
					onCancel={onCancel ?? (() => {})}
					onOpenNote={onOpenNote}
				/>
			) : (
				<>
					<UserFold>
						<MessageParts
							parts={message.parts}
							token={token}
							conversationId={conversationId}
							onOpenNote={onOpenNote}
							clipFences
						/>
					</UserFold>
					{actions === undefined ? (
						<UserActions message={message} disabled={busy} onEdit={onEdit} />
					) : actions}
				</>
			)}
		</div>
	);
}
