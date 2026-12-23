"use client";

import { createParts } from "@ui-sdk/react/primitive";
import { bindHold } from "@ui-sdk/core";
import { useEffect, useRef, useState } from "react";
import {
	Drawer,
	DrawerBackdrop,
	DrawerContent,
	DrawerTitle,
} from "@ui-sdk/react/drawer";
import { Toolbar, ToolbarButton } from "@ui-sdk/react/toolbar";
import type { AppConversationList } from "../../src/http/app-wire.ts";
import { ConversationTitleEditor } from "./ConversationTitleEditor.tsx";
import { conversationActions } from "./conversationActions.ts";
import { flatLine, flatTitle } from "./flatText.ts";
import { relTime } from "./opsShared.tsx";
import {
	ArchiveGlyph,
	PencilGlyph,
	PinActionGlyph,
	PinGlyph,
	TrashGlyph,
	UnarchiveGlyph,
	UnpinGlyph,
} from "./glyphs.tsx";
import { conversationNavigationPrimitive } from "./conversationNavigation.ts";
import { ChatMark } from "./ChatMark.tsx";
import { GoblinAvatar } from "./GoblinAvatar.tsx";
import type { Mark } from "./homeList.ts";

const navigationParts = createParts(conversationNavigationPrimitive, { root: "ul", link: "a" });
export const ConversationNav = navigationParts.Root;
export const ConversationNavLink = navigationParts.Link;

export function RollingRow({
	current,
	line,
	updatedAt,
	mark,
	sideChatsOpen,
	onToggleSideChats,
	onOpen,
}: {
	current: boolean;
	line: string;
	updatedAt: string | null;
	mark: Mark | null;
	sideChatsOpen: boolean;
	onToggleSideChats: () => void;
	onOpen: () => void;
}) {
	return (
		<li className="rolling-row-item" data-flip="rolling">
			<div
				className={`conv rolling-row${current ? " current" : ""}`}
				data-mark={mark ?? undefined}
			>
				<a
					className="conv-main"
					href="/app/rolling"
					aria-current={current ? "page" : undefined}
					onClick={(event) => {
						if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
							return;
						event.preventDefault();
						onOpen();
					}}
				>
					<span className="rolling-avatar"><GoblinAvatar size="sm" working={false} /></span>
					<span className="conv-copy">
						<span className="conv-head">
							<span className="conv-title">Little Goblin</span>
							{mark !== null && <span className="conv-mark"><ChatMark mark={mark} /></span>}
							{updatedAt !== null && (
								<span className="conv-time">{relTime(updatedAt)}</span>
							)}
						</span>
						<span className="conv-preview">{flatLine(line) || "Always here"}</span>
					</span>
				</a>
				<button
					type="button"
					className={`rolling-disclosure${sideChatsOpen ? " open" : ""}`}
					aria-expanded={sideChatsOpen}
					aria-label="Side chats"
					onClick={onToggleSideChats}
				>
					<svg className="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" width="12" height="12" aria-hidden="true">
						<path d="M9 6l6 6-6 6" />
					</svg>
				</button>
			</div>
		</li>
	);
}

// Archive and delete both skip the confirm: each raises an Undo toast
// instead (delete is held back for that window — see the App's
// deleteConversationHeld).
export function ConversationRow({
	conv,
	current,
	onOpen,
	onRenamed,
	onToggleArchived,
	onTogglePinned,
	onDelete,
	onError,
	token,
	mark = null,
	line,
}: {
	conv: AppConversationList["conversations"][number];
	current: string | null;
	onOpen: (id: string) => void;
	onRenamed: () => void;
	onToggleArchived: (id: string, archived: boolean) => void;
	onTogglePinned: (id: string, pinned: boolean) => void;
	onDelete: (conv: AppConversationList["conversations"][number]) => void;
	onError: (message: string) => void;
	token: string | null;
	mark?: Mark | null;
	line?: string;
}) {
	const title = flatTitle(conv.title);
	const preview = flatLine(conv.preview);
	const displayLine = line === undefined
		? title === null ? "" : preview
		: flatLine(line);
	const archived = conv.archivedAt !== null;
	const pinned = conv.pinnedAt !== null;
	const [editing, setEditing] = useState(false);
	const [sheetOpen, setSheetOpen] = useState(false);
	const firstSheetActionRef = useRef<HTMLButtonElement>(null);
	const linkRef = useRef<HTMLAnchorElement>(null);
	const refocus = useRef(false);
	useEffect(() => {
		if (editing || !refocus.current) return;
		refocus.current = false;
		linkRef.current?.focus();
	}, [editing]);
	useEffect(() => {
		if (sheetOpen) firstSheetActionRef.current?.focus();
	}, [sheetOpen]);
	useEffect(() => {
		const link = linkRef.current;
		if (link === null) return;
		return bindHold(link, {
			keys: [],
			onPress: ({ input }) => input === "touch",
			onHold: () => setSheetOpen(true),
		});
	}, [editing]);
	const actions = conversationActions(conv, {
		token,
		onToggleArchived,
		onTogglePinned,
		onDelete,
		onError,
	});
	const startRename = () => setEditing(true);
	const focusNeighbour = () => {
		const link = linkRef.current;
		const links = [...(link?.closest("nav")?.querySelectorAll<HTMLAnchorElement>("a.conv-main") ?? [])];
		const at = link === null ? -1 : links.indexOf(link);
		if (at >= 0) (links[at + 1] ?? links[at - 1])?.focus();
	};
	const name = title ?? (preview || "new conversation");

	if (editing) {
		return (
			<div className="conv editing">
				<ConversationTitleEditor
					conv={conv}
					token={token}
					onRenamed={onRenamed}
					onError={onError}
					onClose={(byKeyboard) => {
						refocus.current = byKeyboard;
						setEditing(false);
					}}
				/>
			</div>
		);
	}
	const items = archived
		? [
				{ label: "Rename", icon: <PencilGlyph />, run: startRename },
				{ label: "Unarchive", icon: <UnarchiveGlyph />, run: () => void actions.toggleArchived() },
				{ label: "Delete", icon: <TrashGlyph />, run: actions.remove },
			]
		: [
				{
					label: pinned ? "Unpin" : "Pin",
					icon: pinned ? <UnpinGlyph /> : <PinActionGlyph />,
					run: () => void actions.togglePinned(),
				},
				{ label: "Rename", icon: <PencilGlyph />, run: startRename },
				{ label: "Archive", icon: <ArchiveGlyph />, run: () => void actions.toggleArchived() },
			];
	const hasLine = displayLine !== "";
	const rowClass = [
		"conv",
		conv.id === current ? "current" : null,
		hasLine ? null : "bare",
	]
		.filter((c): c is string => c !== null)
		.join(" ");
	return (
		<div className={rowClass} data-mark={mark ?? undefined}>
			<ConversationNavLink
				ref={linkRef}
				id={conv.id}
				className="conv-main"
				href={`/app/c/${conv.id.slice("app/".length)}`}
				onClick={(e) => {
					if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
					e.preventDefault();
					onOpen(conv.id);
				}}
			>
				<span className="conv-copy">
					<span className="conv-head">
						<span className="conv-title">
							{title ?? (preview === "" ? "new conversation" : preview)}
						</span>
						{(mark !== null || pinned) && <span className="conv-mark">{mark !== null ? <ChatMark mark={mark} /> : <PinGlyph />}</span>}
						<span className="conv-time">{relTime(conv.updatedAt)}</span>
					</span>
					{hasLine && (
						<span className="conv-preview">{displayLine}</span>
					)}
				</span>
			</ConversationNavLink>
			<Toolbar className="conv-actions" aria-label={`Actions for ${name}`}>
				{items.map((item) => (
					<ToolbarButton
						key={item.label}
						title={item.label}
						aria-label={item.label}
						onClick={(event) => {
							if (item.label === "Archive" && event.detail === 0) focusNeighbour();
							item.run();
						}}
					>
						{item.icon}
					</ToolbarButton>
				))}
			</Toolbar>
			{sheetOpen && (
				<Drawer open={sheetOpen} onOpenChange={setSheetOpen} modal side="bottom">
					<DrawerBackdrop className="row-sheet-backdrop" />
					<DrawerContent className="row-sheet">
						<div className="row-sheet-grip" aria-hidden="true" />
						<DrawerTitle className="row-sheet-title">{name}</DrawerTitle>
						{items.map((item, index) => (
							<button
								key={item.label}
								ref={index === 0 ? firstSheetActionRef : undefined}
								type="button"
								className="row-sheet-action"
								onClick={() => {
									setSheetOpen(false);
									item.run();
								}}
							>
								{item.icon}<span>{item.label}</span>
							</button>
						))}
					</DrawerContent>
				</Drawer>
			)}
		</div>
	);
}
