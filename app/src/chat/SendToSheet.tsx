"use client";

import { useEffect, useMemo, useState } from "react";
import {
	Drawer,
	DrawerBackdrop,
	DrawerContent,
	DrawerTitle,
} from "@ui-sdk/react/drawer";
import type { AppConversationList } from "../../../src/http/app-wire.ts";
import { flatTitle } from "../flatText.ts";
import { Switch } from "../settingsKit.tsx";
import type { PendingShare } from "../share.ts";

export type ShareTarget =
	| { kind: "rolling" }
	| { kind: "new" }
	| { kind: "conversation"; id: string };

export function SendToSheet({
	share,
	conversations,
	alwaysRolling,
	onAlwaysRollingChange,
	onPick,
	onClose,
}: {
	share: PendingShare;
	conversations: AppConversationList["conversations"];
	alwaysRolling: boolean;
	onAlwaysRollingChange: (value: boolean) => void;
	onPick: (target: ShareTarget) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [previewUrls, setPreviewUrls] = useState<string[]>([]);
	useEffect(() => {
		const urls = share.files
			.filter((file) => file.type.startsWith("image/"))
			.map((file) => URL.createObjectURL(file));
		setPreviewUrls(urls);
		return () => urls.forEach((url) => URL.revokeObjectURL(url));
	}, [share.files]);
	const recent = useMemo(() => {
		const needle = query.trim().toLocaleLowerCase();
		return [...conversations]
			.filter((conversation) => conversation.archivedAt === null)
			.filter((conversation) => (flatTitle(conversation.title) ?? "").toLocaleLowerCase().includes(needle))
			.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
	}, [conversations, query]);
	const itemCount = share.files.length;
	const noun = share.files.every((file) => file.type.startsWith("image/")) ? "photo" : "file";
	const countLabel = `${itemCount} ${itemCount === 1 ? noun : `${noun}s`}`;
	return (
		<Drawer open onOpenChange={(open) => {
			if (!open) onClose();
		}} modal side="bottom">
			<DrawerBackdrop className="row-sheet-backdrop" />
			<DrawerContent className="goblin-sheet send-to-sheet" initialFocus="content">
				<DrawerTitle className="goblin-sheet-title">Send to</DrawerTitle>
				<div className="send-to-content">
					<section className="send-to-preview" aria-label="Shared item">
						{previewUrls.length > 0 ? (
							<div className="send-to-photos">
								{previewUrls.map((url, index) => (
									<img key={url} src={url} alt={share.files.filter((file) => file.type.startsWith("image/"))[index]?.name ?? "Shared photo"} />
								))}
							</div>
						) : share.text !== null && share.text !== "" ? (
							<p>{share.text.split("\n").slice(0, 4).join("\n")}</p>
						) : share.subject !== null && share.subject !== "" ? (
							<p>{share.subject}</p>
						) : (
							<p>{share.files.map((file) => file.name).join(", ")}</p>
						)}
						<span>{itemCount === 0 ? "Text" : countLabel}</span>
					</section>
					<label className="send-to-search">
						<span className="sr-only">Search chats</span>
						<input
							type="search"
							aria-label="Search chats"
							placeholder="Search chats"
							value={query}
							onChange={(event) => setQuery(event.currentTarget.value)}
						/>
					</label>
					<div className="send-to-actions">
						<button type="button" onClick={() => onPick({ kind: "rolling" })}>Little Goblin</button>
						<button type="button" onClick={() => onPick({ kind: "new" })}>New side chat</button>
					</div>
					<div className="send-to-switch">
						<span>Always share to Little Goblin</span>
						<Switch
							on={alwaysRolling}
							onChange={onAlwaysRollingChange}
							ariaLabel="Always share to Little Goblin"
						/>
					</div>
					<section className="send-to-recent" aria-label="Recent side chats">
						<h3>Recent side chats</h3>
						{recent.map((conversation) => (
							<button
								key={conversation.id}
								type="button"
								onClick={() => onPick({ kind: "conversation", id: conversation.id })}
							>
								{flatTitle(conversation.title) ?? "new conversation"}
							</button>
						))}
						{recent.length === 0 && <p className="empty">{query.trim() === "" ? "No side chats yet." : "No matching chats."}</p>}
					</section>
				</div>
			</DrawerContent>
		</Drawer>
	);
}
