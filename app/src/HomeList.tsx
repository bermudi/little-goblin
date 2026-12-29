import { useId, useRef, useState } from 'react';
import { Archive, Plus } from "lucide-react";
import type { ReactNode, Ref } from 'react';
import {
	Dialog,
	DialogBackdrop,
	DialogClose,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "@ui-sdk/react/dialog";
import type { AppAttentionTarget, AppConversationList, AppShapeItem } from "../../src/http/app-wire.ts";
import { ChatMark } from "./ChatMark.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { ConversationNav, ConversationNavLink, RollingRow } from "./ConversationList.tsx";
import { relTime } from "./opsShared.tsx";
import { buildHome, mostUrgentChat, rankOf } from './homeList.ts';
import type { ChatRow, HomeInput, HomeList as HomeListModel, Hold, Mark } from './homeList.ts';
import { flatLine, flatTitle } from "./flatText.ts";
import { pathOfRoute } from "./routing.ts";
import { ShapeLink } from "./ShapeLink.tsx";

export interface RowOptions {
	mark?: Mark | null;
	line?: string;
}

export type RenderRow = (
	conv: AppConversationList["conversations"][number],
	options?: RowOptions,
) => ReactNode;

const SIDE_CHAT_PAGE_ROWS = 5;

interface SideChatPage {
	rows: ChatRow[];
	hidden: number;
	showMore: () => void;
}

interface BotRequest {
	draft: string;
	setDraft: (text: string) => void;
	submit: (text: string) => Promise<boolean>;
}

export interface Home {
	list: HomeListModel;
	orderSignature: string;
	sidePage: SideChatPage;
	botPages: ReadonlyMap<string, SideChatPage>;
}

export function useHomeList(
	input: HomeInput,
	expandedBotId: string | null,
): Home {
	const [hold, setHold] = useState<Hold | null>(null);
	const [revealedHiddenRows, setRevealedHiddenRows] = useState(0);
	const [revealedByBot, setRevealedByBot] = useState<Record<string, number>>({});
	const built = buildHome(input, hold);
	if (built.hold !== hold) setHold(built.hold);

	const { active, side, bots } = built.list;
	const pagedSide = pageSideChats(side, revealedHiddenRows, built.list.openRow);
	const botPages = new Map(bots.map(({ bot, side }) => [bot.id, {
		...pageSideChats(side, revealedByBot[bot.id] ?? 0, built.list.openRow),
		showMore: () => setRevealedByBot((prev) => ({ ...prev, [bot.id]: (prev[bot.id] ?? 0) + SIDE_CHAT_PAGE_ROWS })),
	}]));
	const orderSignature = JSON.stringify([
		active.map((row) => row.id),
		input.sideChatsOpen ? pagedSide.rows.map((row) => row.id) : [],
		// oxlint-disable-next-line typescript/no-non-null-assertion -- botPages is built above from this same bots list
		bots.map(({ bot }) => [bot.id, ...(bot.id === expandedBotId ? botPages.get(bot.id)!.rows.map((row) => row.id) : [])]),
	]);

	return {
		list: built.list,
		orderSignature,
		botPages,
		sidePage: {
			...pagedSide,
			showMore: () => setRevealedHiddenRows((count) => count + SIDE_CHAT_PAGE_ROWS),
		},
	};
}

function pageSideChats(
	rows: readonly ChatRow[],
	revealedHidden: number,
	open: string | null,
): { rows: ChatRow[]; hidden: number } {
	const base = new Set(rows.slice(0, SIDE_CHAT_PAGE_ROWS).map((row) => row.id));
	let admitted = 0;
	const visible = rows.filter((row) => {
		const forced = row.mark !== null || row.conv.pinnedAt !== null || row.id === open;
		if (base.has(row.id) || forced) return true;
		if (admitted >= revealedHidden) return false;
		admitted++;
		return true;
	});
	return { rows: visible, hidden: rows.length - visible.length };
}

export function HomeList({
	home,
	currentConversationId,
	expandedBotId,
	rollingCurrent,
	sideChatsOpen,
	onToggleSideChats,
	onNewSideChat,
	botRequest,
	onOpenTarget,
	onOpenRolling,
	onOpenConversation,
	onToggleBotSideChats,
	renderRow,
	navRef,
	rail,
	shapes = [],
}: {
	home: Home;
	currentConversationId: string | null;
	expandedBotId: string | null;
	rollingCurrent: boolean;
	sideChatsOpen: boolean;
	onToggleSideChats: () => void;
	onNewSideChat: (botId?: string) => void;
	botRequest?: BotRequest;
	onOpenTarget: (target: AppAttentionTarget) => void;
	onOpenRolling: () => void;
	onOpenConversation: (id: string) => void;
	onToggleBotSideChats: (id: string) => void;
	renderRow: RenderRow;
	navRef?: Ref<HTMLUListElement>;
	shapes?: AppShapeItem[] | undefined;
	rail?: { archived: number; archiveOpen: boolean; onOpenArchive: () => void };
}) {
	const { rolling, active, bots } = home.list;
	const { sidePage } = home;
	const shapeRows = shapes.length > 0 && (
		<>
			<li className="rail-chats-label">Shapes</li>
			{shapes.map((shape) => (
				<li key={`shape:${shape.id}`} className="shape-row">
					<div className="conv">
						<ShapeLink id={shape.id} className="conv-main">
							<span className="conv-copy">
								<span className="conv-head">
									<span className="conv-title">{shape.name}</span>
									<span className="conv-time">{relTime(shape.updatedAt)}</span>
								</span>
							</span>
						</ShapeLink>
					</div>
				</li>
			))}
		</>
	);
	return (
		<ConversationNav ref={navRef} loop={false}>
			<RollingRow
				current={rollingCurrent}
				line={rolling.line}
				updatedAt={rolling.updatedAt}
				mark={rolling.mark}
				sideChatsOpen={sideChatsOpen}
				onToggleSideChats={onToggleSideChats}
				onOpen={onOpenRolling}
				inRail={rail !== undefined}
			/>
			{rail !== undefined && shapeRows}
			{rail !== undefined && (
				<li className="rail-chats-label rail-side-label">
					<button type="button" className="rail-side-toggle" aria-label="Side chats" aria-expanded={sideChatsOpen} onClick={onToggleSideChats}>
						Side chats
					</button>
					<button
						type="button"
						className="rail-icon rail-archived"
						aria-label={rail.archived > 0 ? `Archived chats, ${rail.archived}` : "Archived chats"}
						title={rail.archived > 0 ? `Archived chats (${rail.archived})` : "Archived chats"}
						aria-current={rail.archiveOpen ? "page" : undefined}
						onClick={rail.onOpenArchive}
					>
						<Archive size={15} strokeWidth={1.75} aria-hidden="true" />
					</button>
					<button type="button" className="rail-icon" aria-label="New side chat" title="New side chat" onClick={() => onNewSideChat()}>
						<Plus size={15} strokeWidth={1.75} aria-hidden="true" />
					</button>
				</li>
			)}
			{sideChatsOpen && sidePage.rows.map((row) => (
				<li key={row.id} data-flip={row.id} className="side-chat">
					{renderRow(row.conv, { mark: row.mark, line: row.line })}
				</li>
			))}
			{sideChatsOpen && <MoreSideChats page={sidePage} />}
			{rail === undefined && (
				<li className="side-chat new-side-chat">
					<button type="button" aria-label="New side chat" onClick={() => onNewSideChat()}>New side chat</button>
				</li>
			)}
			{rail === undefined && shapeRows}
			<li className="rail-chats-label rail-bots-label">
				Bots
				{botRequest !== undefined && <AskBotDialog {...botRequest} />}
			</li>
			{bots.map(({ bot, main, markedMain, side }) => {
				const open = bot.id === expandedBotId;
				const markedSide = open ? undefined : mostUrgentChat(side);
				const display = markedSide?.mark != null &&
					(markedMain.mark === null || rankOf(markedSide.mark) < rankOf(markedMain.mark))
					? markedSide : markedMain;
				const current = currentConversationId === main.id ||
					(currentConversationId !== null && bot.previousMainConversationIds?.includes(currentConversationId) === true);
				// oxlint-disable-next-line typescript/no-non-null-assertion -- botPages is built in useHomeList from this same bots list
				const sidePage = home.botPages.get(bot.id)!;
				return (
					<BotListRows
						key={bot.id}
						name={bot.name}
						main={main}
						destination={markedMain.id}
						mark={display.mark}
						line={display.line}
						current={current}
						sidePage={sidePage}
						expanded={open}
						onToggleSideChats={() => onToggleBotSideChats(bot.id)}
						onOpen={onOpenConversation}
						onNewSideChat={() => onNewSideChat(bot.id)}
						renderRow={renderRow}
					/>
				);
			})}
			{active.length > 0 && <li className="rail-chats-label">Active</li>}
			{active.map((row) => <LooseListItem key={row.id} row={row} onOpenTarget={onOpenTarget} />)}
		</ConversationNav>
	);
}

function AskBotDialog(request: BotRequest) {
	const [open, setOpen] = useState(false);
	return <Dialog open={open} onOpenChange={setOpen}>
		<DialogTrigger className="header-action" aria-label="New bot">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" width="16" height="16">
				<path d="M12 5v14M5 12h14" />
			</svg>
		</DialogTrigger>
		<DialogBackdrop className="veil" />
		<DialogContent className="note-batch-dialog">
			<DialogTitle>New bot</DialogTitle>
			<p>Describe the bot. Little Goblin proposes it, and you approve it before it starts.</p>
			<AskBotBox {...request} onSent={() => setOpen(false)} cancel={<DialogClose className="addbtn bot-ask-cancel">Cancel</DialogClose>} />
		</DialogContent>
	</Dialog>;
}

function AskBotBox({ draft, setDraft, submit: send, onSent, cancel }: BotRequest & { onSent: () => void; cancel: ReactNode }) {
	const input = useId();
	const [error, setError] = useState<string | null>(null);
	const submitting = useRef(false);
	const [pending, setPending] = useState(false);
	const submit = async () => {
		const value = draft.trim();
		if (value === "" || submitting.current) return;
		submitting.current = true;
		setPending(true);
		setError(null);
		try {
			if (await send(value)) onSent();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Couldn't send. Try again.");
		} finally {
			submitting.current = false;
			setPending(false);
		}
	};
	return <form className="bot-ask-box" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
		<label htmlFor={input}>Its job</label>
		<input id={input} placeholder="Track the stockroom" value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
		{error !== null && <span className="error" role="alert">{error}</span>}
		<div className="confirm-actions">
			{cancel}
			<button type="submit" className="addbtn" disabled={pending || draft.trim() === ""}>
				{pending ? "Sending…" : "Send request"}
			</button>
		</div>
	</form>;
}

function MoreSideChats({ page }: { page: SideChatPage }) {
	if (page.hidden === 0) return null;
	return <li className="side-chat side-chat-more">
		<button type="button" onClick={(event) => {
			page.showMore();
			if (page.hidden <= SIDE_CHAT_PAGE_ROWS) {
				event.currentTarget.closest("li")?.nextElementSibling?.querySelector<HTMLButtonElement>("button")?.focus();
			}
		}}>Show more ({page.hidden} left)</button>
	</li>;
}

function BotListRows({ name, main, destination, mark, line, current, sidePage, expanded, onToggleSideChats, onOpen, onNewSideChat, renderRow }: {
	name: string;
	main: ChatRow;
	destination: string;
	mark: Mark | null;
	line: string;
	current: boolean;
	sidePage: SideChatPage;
	expanded: boolean;
	onToggleSideChats: () => void;
	onOpen: (id: string) => void;
	onNewSideChat: () => void;
	renderRow: RenderRow;
}) {
	return (
		<>
			<li data-flip={main.id}>
				<div className={`conv bot-row${current ? " current" : ""}`} data-mark={mark ?? undefined}>
					<ConversationNavLink
						id={main.id}
						className="conv-main"
						href={pathOfRoute({ kind: "conversation", id: destination })}
						aria-current={current ? "page" : undefined}
						onClick={(event) => {
							if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
								return;
							event.preventDefault();
							onOpen(destination);
						}}
					>
						<BotAvatar name={name} />
						<span className="conv-copy">
							<span className="conv-head">
								<span className="conv-title">{name}</span>
								{mark !== null && <span className="conv-mark"><ChatMark mark={mark} /></span>}
								<span className="conv-time">{relTime(main.conv.updatedAt)}</span>
							</span>
							{line !== "" && <span className="conv-preview">{flatLine(line)}</span>}
						</span>
					</ConversationNavLink>
					<button
							type="button"
							className={`rolling-disclosure${expanded ? " open" : ""}`}
							aria-expanded={expanded}
							aria-label={`Side chats for ${name}`}
							onClick={onToggleSideChats}
						>
							<ChevronGlyph />
					</button>
				</div>
			</li>
			{expanded && sidePage.rows.map((row) => (
				<li key={row.id} data-flip={row.id} className="side-chat">
					{renderRow(row.conv, { mark: row.mark, line: row.line })}
				</li>
			))}
			{expanded && <MoreSideChats page={sidePage} />}
			{expanded && <li className="side-chat new-side-chat"><button type="button" aria-label={`New side chat for ${name}`} onClick={onNewSideChat}>New side chat</button></li>}
		</>
	);
}

function LooseListItem({
	row,
	onOpenTarget,
}: {
	row: Extract<HomeListModel["active"][number], { kind: "loose" }>;
	onOpenTarget: (target: AppAttentionTarget) => void;
}) {
	const title = flatTitle(row.item.title) ?? "Approval";
	const line = flatLine(row.line);
	const target = row.item.target;
	const href = pathOfRoute(
		target.kind === "page"
			? { kind: "page", page: target.page }
			: { kind: "conversation", id: target.conversationId },
	);
	return (
		<li data-flip={row.id} className="rail-active">
			<div className={`conv${line === "" ? " bare" : ""}`} data-mark="needs">
				<a
					className="conv-main"
					href={href}
					onClick={(event) => {
						if (
							event.metaKey ||
							event.ctrlKey ||
							event.shiftKey ||
							event.altKey ||
							event.button !== 0
						) return;
						event.preventDefault();
						onOpenTarget(target);
					}}
				>
					<span className="conv-copy">
						<span className="conv-head">
							<span className="conv-title">{title}</span>
							<span className="conv-mark"><ChatMark mark="needs" /></span>
						</span>
						{line !== "" && <span className="conv-preview">{line}</span>}
					</span>
				</a>
			</div>
		</li>
	);
}

function ChevronGlyph() {
	return (
		<svg
			className="chev"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			width="12"
			height="12"
			aria-hidden="true"
		>
			<path d="M9 6l6 6-6 6" />
		</svg>
	);
}
