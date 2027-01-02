import { isComposing } from "@ui-sdk/core";
import type { UIMessage } from "ai";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Drawer, DrawerBackdrop, DrawerContent, DrawerTitle } from "@ui-sdk/react/drawer";
import { Dialog, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import {
	Menu,
	MenuContent,
	MenuItem,
	MenuCheckboxItem,
	MenuTrigger,
} from "@ui-sdk/react/menu";
import type { AppPageKey } from "../../src/http/app-routes.ts";
import { DesktopPane, DesktopPaneProvider, useDesktopPaneState } from "./DesktopPane.tsx";
import type {
	AppConversationItem,
	AppConversationList,
	AppChatResponse,
	AppModelSettings,
	AppNote,
	AppNoteSummary,
	AppAttentionTarget,
	AppSearchHit,
} from "../../src/http/app-wire.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "../../src/note-owner.ts";
import { ArchiveView } from "./ArchiveView.tsx";
import { androidPushBridge, startAndroidPushSync } from "./androidPush.ts";
import { syncWebPush } from "./webPush.ts";
import { ActivityView } from "./ActivityView.tsx";
import { startAndroidBack } from "./androidBack.ts";
import { NoticeRegion } from "./notice.tsx";
import { PhotoViewer, dismissPhoto, photoTookPop } from "./photoViewer.tsx";
import { PlayerBar, stopPlayer } from "./player.tsx";
import { startOpenLinks } from "./openLink.ts";
import { AttentionView } from "./AttentionView.tsx";
import { BotConversionDialog } from "./BotConversionDialog.tsx";
import { BotPage, LittleGoblinSettings } from "./BotPage.tsx";
import {
	ApiError,
	clearToken,
	parseAppChatResponse,
	requestBot,
	createConversation,
	deleteConversation,
	getConversation,
	listConversations,
	loadToken,
	patchConversation,
	rollRollingChat,
	setChatNotePin,
	statusFailure,
	telegramDoor,
	UNREADABLE_AFTER_CHANGE,
} from "./api.ts";
import { describe, LoadFailed, relTime } from "./opsShared.tsx";
import { useClearClosedAnswers } from "./askAnswer.ts";
import { holdReload } from "./holds.ts";
import { composerDraftStorageKey, loadStagedPins, moveComposerDraft, saveComposerDraft, saveStagedPins } from "./composerDraft.ts";
import { draftFromMessages } from "./chat/draft.ts";
import { handOffComposerDraft, takeFocus } from "./chat/useSubmit.ts";
import { moveVoiceNotes } from "./chat/keptNotes.ts";
import { LiveStore } from "./live.ts";
import { LiveProvider, useLive, useLiveStatus, useLiveStore } from "./useLive.tsx";
import { ChatView, DELIVERY_UNCONFIRMED } from "./ChatView.tsx";
import type { JumpTarget } from "./ChatView.tsx";
import { GoblinAvatar } from "./GoblinAvatar.tsx";
import { Settings } from "lucide-react";
import { GoblinPanel, GoblinProfileHeader, loadPanelOpen, savePanelOpen } from "./GoblinPanel.tsx";
import type { TaskDetailReplyInput } from "./TaskDetail.tsx";
import { useGoblinActivity, workingCount } from "./useGoblinActivity.ts";
import { Composer } from "./chat/Composer.tsx";
import { composerPlace } from "./chat/composerPlace.ts";
import { ConversationTitleEditor } from "./ConversationTitleEditor.tsx";
import { conversationActions } from "./conversationActions.ts";
import { loadChatWidth, saveChatWidth } from './chatWidth.ts';
import type { ChatWidth } from './chatWidth.ts';
import { loadSideChatsOpen, saveSideChatsOpen } from "./railFolders.ts";
import { ConversationRow } from "./ConversationList.tsx";
import { HomeList, useHomeList } from './HomeList.tsx';
import type { RenderRow } from './HomeList.tsx';
import { useMarkRead } from "./useMarkRead.ts";
import type { ShownHistory } from "./useMarkRead.ts";
import { useFlip } from "./useFlip.ts";
import { GoblinFace } from "./GoblinFace.tsx";
import { flatLine, flatTitle } from "./flatText.ts";
import { flatTaskLine } from "../../src/note-checklist.ts";
import { headOf } from "../../src/text-head.ts";
import { DelegationsView } from "./DelegationsView.tsx";
import {
	ChevronDownGlyph,
} from "./glyphs.tsx";
import { LogView } from "./LogView.tsx";
import { MemoryView } from "./MemoryView.tsx";
import { NoteView } from "./NoteView.tsx";
import { NotesIndex } from "./NotesIndex.tsx";
import type { NotesTarget, StagedPin } from "./chat/ComposerNotes.tsx";
import { ProgramsView } from "./ProgramsView.tsx";
import { PAGES, browserNavigation, historyPosition, newHistorySegment, openingRoute, pathOfRoute, routeFromPath, sameRoute } from './routing.ts';
import type { Page, Route } from './routing.ts';
import { SettingsView } from "./SettingsView.tsx";
import { SkillsView } from "./SkillsView.tsx";
import { FilesView } from "./StateViews.tsx";
import { StatusView } from "./StatusView.tsx";
import { TelegramDoor } from "./TelegramDoor.tsx";
import { HookUrlReveals } from "./hookReveals.tsx";
import { ThreadSourcesSheet } from "./ThreadSourcesSheet.tsx";
import { TokenGate } from "./TokenGate.tsx";
import { useUndoToast } from "./undoToast.tsx";
import { useConfirm } from "./confirm.tsx";
import { useLeaveAsk } from './leaveAsk.ts';
import type { LeaveAnswer } from './leaveAsk.ts';
import { usePhoneWidth } from "./usePhoneWidth.ts";
import { useConversationSearch } from "./useConversationSearch.ts";
import { WindowView } from "./WindowView.tsx";
import { SendToSheet } from './chat/SendToSheet.tsx';
import type { ShareTarget } from './chat/SendToSheet.tsx';
import { goblinSharePlugin, loadAlwaysRollingShare, saveAlwaysRollingShare, usePendingShare } from './share.ts';
import type { PendingShare } from './share.ts';
// One bundle, two doors: /t/ the Telegram mini app, everything else the
// PWA's app channel.
export function App() {
	return (
		<>
			{telegramDoor() ? <TelegramDoor /> : <AppShell />}
			<HookUrlReveals />
			<NoticeRegion />
			<PhotoViewer />
		</>
	);
}

const CRAMPED_COLUMN_PX = 400;
const NARROW_COLUMN_PX = 560;
const STORED_PIN_SCOPES = [["chat", "new"], ["rolling", "rolling"]] as const;
const PIN_READ_ERROR = "Saved note selections couldn't be read. Check the saved draft before replacing it.";

function refusedNoteIds(body: unknown): string[] | null {
	if (typeof body !== "object" || body === null || !("noteIds" in body)) return null;
	const ids: unknown = body.noteIds;
	return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : null;
}

function startFailureText(err: unknown): string {
	if (err instanceof ApiError && err.status === 0)
		return "Couldn't start a conversation — can't reach goblin. Check the connection, then resend.";
	const why = (err instanceof Error ? err.message : String(err)).replace(/\.$/, "");
	return `Couldn't start a conversation: ${why}. Your message is still here.`;
}

function observeColumnWidth(column: HTMLElement | null, setCramped: (value: boolean) => void) {
	if (column === null || typeof window.ResizeObserver !== "function") return;
	const observer = new window.ResizeObserver((entries) => {
		const width = entries[0]?.contentRect.width;
		if (width !== undefined) {
			const cramped = width < CRAMPED_COLUMN_PX;
			column.toggleAttribute("data-cramped", cramped);
			column.toggleAttribute("data-narrow", width < NARROW_COLUMN_PX);
			setCramped(cramped);
		}
	});
	observer.observe(column);
	return () => observer.disconnect();
}

function AppShell() {
	const [token, setToken] = useState<string | null>(loadToken);
	// Trust mode (appToken unset — the tailnet is the only lock) means a
	// bare request just works and the gate must never show. With no
	// stored token, probe unauthenticated: 200 = trust mode, 401 = the
	// gate.
	const [gate, setGate] = useState<"probing" | "shown" | "passed">(
		token === null ? "probing" : "passed",
	);
	const [probeHint, setProbeHint] = useState<string | null>(null);
	const store = useMemo(() => new LiveStore(token), [token]);
	useEffect(() => {
		if (gate !== "passed") return;
		return store.start();
	}, [store, gate]);
	useEffect(() => {
		if (gate !== "passed") return;
		return startAndroidPushSync(token);
	}, [gate, token]);
	useEffect(() => {
		if (gate !== "passed" || androidPushBridge() !== undefined) return;
		syncWebPush(token).catch(() => console.warn("Could not refresh the browser push subscription."));
	}, [gate, token]);
	useEffect(() => {
		if (gate !== "probing") return;
		let live = true;
		listConversations(null).then(
			() => live && setGate("passed"),
			(err: unknown) => {
				if (!live) return;
				if (!(err instanceof ApiError) || err.status !== 401) {
					setProbeHint(
						err instanceof ApiError
							? err.status === 0
								? err.message
								: `Goblin had a problem (error ${err.status}). Check its log.`
							: describe(err),
					);
				}
				setGate("shown");
			},
		);
		return () => {
			live = false;
		};
	}, [gate]);

	if (gate === "probing") {
		return (
			<div className="gate">
				<h1>goblin</h1>
				<p className="gate-hint">Connecting…</p>
			</div>
		);
	}

	if (gate === "shown") {
		return (
			<TokenGate
				hint={probeHint}
				onRetry={() => {
					setProbeHint(null);
					setGate("probing");
				}}
				onToken={(t) => {
					setToken(t);
					setGate("passed");
				}}
			/>
		);
	}

	return (
		<LiveProvider store={store}>
			<AppBody
				token={token}
				onDeadToken={() => {
					clearToken();
					setToken(null);
					setProbeHint(null);
					setGate("shown");
				}}
			/>
		</LiveProvider>
	);
}

const EMPTY_CHAIN: AppConversationList["rolling"]["chain"] = [];

function LiveLost() {
	const status = useLiveStatus();
	if (status !== "lost") return null;
	return (
		<p className="live-lost" role="status">
			Reconnecting. Marks may be old.
		</p>
	);
}

function MainChatHistory({ onPrevious, onLatest }: {
	onPrevious: (() => void) | undefined;
	onLatest: (() => void) | undefined;
}) {
	return (
		<div className="rolling-history-bar">
			{onLatest !== undefined && <>
				<span>Earlier conversation</span>
				<button type="button" onClick={onLatest}>Back to latest</button>
			</>}
			{onPrevious !== undefined && <>
				<span>— new conversation —</span>
				<button type="button" onClick={onPrevious}>↑ Previous conversation</button>
			</>}
		</div>
	);
}

function AppBody({ token, onDeadToken }: { token: string | null; onDeadToken: () => void }) {
	useEffect(() => () => stopPlayer(), []);
	const pendingShare = usePendingShare();
	const phone = usePhoneWidth();
	const [columnCramped, setColumnCramped] = useState(false);
	const observeMain = useCallback(
		(column: HTMLElement | null) => observeColumnWidth(column, setColumnCramped),
		[],
	);
	const live = useLiveStore();
	const liveStatus = useLiveStatus();
	const goblin = useGoblinActivity();
	const [panelOpen, setPanelOpen] = useState(loadPanelOpen);
	const { control: desktopPane, show: showDesktop } = useDesktopPaneState(token);
	const desktopView = desktopPane.current;
	const [sendToShare, setSendToShare] = useState<PendingShare | null>(null);
	const [alwaysRollingShare, setAlwaysRollingShare] = useState(loadAlwaysRollingShare);
	const [shareDraft, setShareDraft] = useState<{
		share: PendingShare;
		target: ShareTarget;
		n: number;
		deferred: boolean;
		task: boolean;
		rollingHead?: string;
	} | null>(null);
	const shareWaits = pendingShare.share !== null || sendToShare !== null || shareDraft !== null;
	useEffect(() => (shareWaits ? holdReload() : undefined), [shareWaits]);
	useClearClosedAnswers();
	const shareSequence = useRef(0);
	const replyPendingRef = useRef(false);
	const conversationsLive = useLive("conversations");
	const notesLive = useLive("notes");
	const conversations = conversationsLive.data?.conversations ?? null;
	const bots = conversationsLive.data?.bots ?? [];
	const rollingChain = conversationsLive.data?.rolling.chain ?? EMPTY_CHAIN;
	const notes = notesLive.data?.notes ?? null;
	const notesError = notesLive.error !== null;
	const convError = conversationsLive.error;
	const listError =
		convError instanceof ApiError && convError.status === 401
			? "unauthorized"
			: convError !== null
				? "list failed"
				: null;
	const [rollingViewing, setRollingViewing] = useState<string | null>(null);
	const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
	const [rollingRouted, setRollingRouted] = useState<string | null>(null);
	const [rollingFollow, setRollingFollow] = useState<{
		conversationId: string;
		messageId: string;
	} | null>(null);
	const [rollFocus, setRollFocus] = useState(0);
	const [botRollLanding, setBotRollLanding] = useState<{
		conversationId: string;
		messageId?: string;
		focus?: boolean;
	} | null>(null);
	const [sourcesOpen, setSourcesOpen] = useState(false);
	// Chat column width — a header selector on the chat page, persisted
	// per device (chatWidth.ts).
	const [chatWidth, setChatWidthState] = useState<ChatWidth>(loadChatWidth);
	const [sideChatsOpen, setSideChatsOpenState] = useState(loadSideChatsOpen);
	const setSideChatsOpen = (open: boolean) => {
		setSideChatsOpenState(open);
		saveSideChatsOpen(open);
	};
	const setChatWidth = (width: ChatWidth) => {
		setChatWidthState(width);
		saveChatWidth(width);
	};
	const [rowError, setRowError] = useState<string | null>(null);
	const acted = (...topics: Parameters<typeof live.refresh>) => {
		setRowError(null);
		return live.refresh(...topics);
	};
	const [headerRenaming, setHeaderRenaming] = useState(false);
	const titleRefocus = useRef(false);
	useEffect(() => {
		if (headerRenaming || !titleRefocus.current) return;
		titleRefocus.current = false;
		document.querySelector<HTMLElement>("header .title-trigger")?.focus();
	}, [headerRenaming]);
	const [convertSource, setConvertSource] = useState<string | null>(null);
	const [railHidden, setRailHidden] = useState(false);
	// A pending rail create may navigate only while its original route
	// still owns the screen, even if the operator later returns there.
	const navigationSeq = useRef(0);
	const [goblinSheetOpen, setGoblinSheetOpen] = useState(false);
	const { query, setQuery, hits, searchError } = useConversationSearch(token);
	const [jump, setJump] = useState<(JumpTarget & { conversationId: string }) | null>(null);
	const jumps = useRef(0);
	// The empty state has the composer too — its send creates the
	// conversation, then ChatView delivers the parked message as `seed`.
	const [seed, setSeed] = useState<{
		id: string;
		parts: UIMessage["parts"];
	} | null>(null);
	const [stagedMemoryExcluded, setStagedMemoryExcluded] = useState(false);
	// Bump on "New conversation" — the composer focuses itself, mounted
	// or not (a remount sees the non-zero signal on first effect).
	const [composerFocus, setComposerFocus] = useState(0);
	const [botRequestDraft, setBotRequestDraft] = useState("");
	const [initialPins] = useState(() => {
		const pins: Record<string, StagedPin[]> = {};
		let error = false;
		for (const [scope, storageScope] of STORED_PIN_SCOPES) {
			try {
				pins[scope] = loadStagedPins(storageScope);
			} catch {
				pins[scope] = [];
				error = true;
			}
		}
		return { pins, error };
	});
	const [pinRefusal, setPinRefusal] = useState<string | null>(initialPins.error ? PIN_READ_ERROR : null);
	const [stagedPins, setStagedPins] = useState<Record<string, StagedPin[]>>(initialPins.pins);
	const stagedPinsRef = useRef(stagedPins);
	const lockedPinsRef = useRef(new Set<string>());
	const deferredPinReads = useRef(new Set<string>());
	const [lockedPins, setLockedPins] = useState<Set<string>>(() => new Set());
	const cacheStagedPins = useCallback((scope: string, pins: StagedPin[]) => {
		const previous = stagedPinsRef.current[scope] ?? [];
		if (previous.length === pins.length && pins.every((pin, index) => {
			const other = previous[index];
			return pin.id === other?.id && pin.title === other.title && pin.owner === other.owner;
		})) return;
		const next = { ...stagedPinsRef.current, [scope]: pins };
		stagedPinsRef.current = next;
		setStagedPins(next);
	}, []);
	const refreshStagedPins = useCallback((scope: string, storageScope: "new" | "rolling") => {
		try {
			cacheStagedPins(scope, loadStagedPins(storageScope));
		} catch {
			setPinRefusal(PIN_READ_ERROR);
		}
	}, [cacheStagedPins]);
	useEffect(() => {
		const onStorage = (event: StorageEvent) => {
			if (event.storageArea !== window.localStorage) return;
			for (const [scope, storageScope] of STORED_PIN_SCOPES) {
				if (event.key !== null && event.key !== composerDraftStorageKey(storageScope)) continue;
				if (lockedPinsRef.current.has(scope)) deferredPinReads.current.add(scope);
				else refreshStagedPins(scope, storageScope);
			}
		};
		window.addEventListener("storage", onStorage);
		for (const [scope, storageScope] of STORED_PIN_SCOPES) refreshStagedPins(scope, storageScope);
		return () => window.removeEventListener("storage", onStorage);
	}, [refreshStagedPins]);
	const setPinLock = (scope: string, locked: boolean) => {
		if (locked) lockedPinsRef.current.add(scope);
		else {
			lockedPinsRef.current.delete(scope);
			const storageScope = STORED_PIN_SCOPES.find(([appScope]) => appScope === scope)?.[1];
			if (deferredPinReads.current.delete(scope) && storageScope !== undefined) refreshStagedPins(scope, storageScope);
		}
		setLockedPins(new Set(lockedPinsRef.current));
	};
	const setStagedPinsFor = (scope: string, change: StagedPin[] | ((stored: StagedPin[]) => StagedPin[])) => {
		if (typeof change !== "function" && lockedPinsRef.current.has(scope)) return false;
		const storageScope = STORED_PIN_SCOPES.find(([appScope]) => appScope === scope)?.[1];
		let pins = typeof change === "function" ? change(stagedPinsRef.current[scope] ?? []) : change;
		let saved = true;
		if (storageScope !== undefined) {
			deferredPinReads.current.delete(scope);
			try {
				pins = saveStagedPins(storageScope, change);
			} catch {
				saved = false;
				setPinRefusal("Couldn't save selected notes locally. Keep this page open and retry.");
				setRowError("Couldn't save selected notes locally. Keep this page open and retry.");
			}
		}
		cacheStagedPins(scope, pins);
		return saved;
	};
	const removeStagedPins = (scope: string, ids: string[]) => setStagedPinsFor(scope, (stored) =>
		stored.some((pin) => ids.includes(pin.id)) ? stored.filter((pin) => !ids.includes(pin.id)) : stored,
	);
	const stagedNotes = (scope: string): NotesTarget => ({
		kind: "staged",
		pins: stagedPins[scope] ?? [],
		locked: lockedPins.has(scope),
		onPinsChange: (pins) => setStagedPinsFor(scope, pins),
	});
	const unpinRefused = (scope: string, pinned: StagedPin[], refused: string[]) => {
		const titles = pinned.filter((pin) => refused.includes(pin.id)).map((pin) => pin.title);
		removeStagedPins(scope, refused);
		setPinRefusal(`This chat can't use ${titles.join(", ")}, so ${titles.length === 1 ? "it was" : "they were"} unpinned. Send again to start without ${titles.length === 1 ? "it" : "them"}.`);
	};
	const [rollingUnconfirmed, setRollingUnconfirmed] = useState(false);
	const [startFailure, setStartFailure] = useState<string | null>(null);
	// A cancelled send belongs only to the composer that dispatched it.
	const [draftRestores, setDraftRestores] = useState<
		Record<string, { messages: UIMessage["parts"][] }>
	>({});
	const consumeRestore = (scope: string) =>
		setDraftRestores((prev) => {
			const next = { ...prev };
			delete next[scope];
			return next;
		});
	// Navigation (or a newer start) fences off a stale failure — the
	// alert belongs to the page that saw the failed send, nowhere else.
	const startSeq = useRef(0);
	// Guard before the sequence bump: a duplicate start must not fence
	// the first continuation or mint an empty conversation.
	const startBusyRef = useRef(false);
	const clearStartFailure = () => {
		startSeq.current += 1;
		setStartFailure(null);
	};
	const undoToast = useUndoToast();
	const confirm = useConfirm();
	// Deleted rows stay out of the lists while their DELETE is held back
	// for the undo window.
	const [heldDeletes, setHeldDeletes] = useState<ReadonlySet<string>>(new Set());
	const rowRemovedLatest = useRef<(id: string) => void>(() => {});
	// The deep link applies once — after the first list load — so an
	// operator's own navigation is never overridden later.
	const deepApplied = useRef(false);
	const [startedChat, setStartedChat] = useState<{ id: string; botId: string | undefined } | null>(null);
	const [fetchedConversation, setFetchedConversation] = useState<AppConversationItem | null>(null);
	const [deletedChat, setDeletedChat] = useState<string | null>(null);
	const [skillFocus, setSkillFocus] = useState<{ name: string } | null>(null);
	const [route, setRoute] = useState<Route>(() =>
		openingRoute(window.location.pathname, window.history.state)
	);
	// Async completions and dirty guards must read the mounted route, not
	// the route where their callback was created.
	const routeRef = useRef(route);
	routeRef.current = route;
	const current = route.kind === "conversation" ? route.id : null;
	const rollingCurrent = rollingChain[0] ?? null;
	const newestRoll = rollingCurrent?.id ?? null;
	const rollingRoutedSeen = rollingRouted !== null && rollingChain.some((roll) => roll.id === rollingRouted);
	const rollHead = rollingRouted !== null && !rollingRoutedSeen ? rollingRouted : newestRoll;
	const rollingId = rollingViewing ?? rollHead;
	const rollingDraftTarget = route.kind === "page" && route.page === "rolling" ? rollHead : null;
	const rollHeadRef = useRef<string | undefined>(undefined);
	rollHeadRef.current = rollHead ?? undefined;
	const notedRoll = useRef(newestRoll);
	useLayoutEffect(() => {
		if (newestRoll === null) return;
		if (notedRoll.current !== null) moveVoiceNotes(notedRoll.current, newestRoll);
		notedRoll.current = newestRoll;
	}, [newestRoll]);
	const handOffDraft = useCallback((from: string, to: string) => {
		try {
			handOffComposerDraft(from, to);
		} catch (err) {
			setRowError(`Couldn't move your draft into the new chat: ${err instanceof Error ? err.message : String(err)}`);
		}
	}, []);
	const [starterDraftMoved, setStarterDraftMoved] = useState(false);
	useLayoutEffect(() => {
		if (rollingDraftTarget === null) {
			setStarterDraftMoved(false);
			return;
		}
		if (starterDraftMoved) return;
		handOffDraft("rolling", rollingDraftTarget);
		setStarterDraftMoved(true);
	}, [rollingDraftTarget, starterDraftMoved, handOffDraft]);
	const shareOnDestination = (target: ShareTarget, rollingHead?: string): boolean => {
		if (target.kind === "conversation") return route.kind === "conversation" && route.id === target.id;
		if (target.kind === "new") return route.kind === "home" && route.composing;
		return route.kind === "page" && route.page === "rolling" &&
			rollingViewing === null &&
			(rollingHead === undefined || rollHead === rollingHead);
	};
	const [draftRoll, setDraftRoll] = useState(rollHead);
	const olderRollByHand = useRef(false);
	const listBehind = rollingChain.some((roll) => roll.id === rollHead) && !rollingChain.some((roll) => roll.id === draftRoll);
	useLayoutEffect(() => {
		if (rollHead === null || draftRoll === rollHead) return;
		if (draftRoll !== null && !listBehind && !olderRollByHand.current) {
			handOffDraft(draftRoll, rollHead);
			if (takeFocus(draftRoll)) setRollFocus((n) => n + 1);
		}
		setDraftRoll(rollHead);
	}, [rollHead, draftRoll, listBehind, handOffDraft]);
	const [botDraftMove, setBotDraftMove] = useState<{ from: string; to: string } | null>(null);
	useLayoutEffect(() => {
		if (botDraftMove === null) return;
		handOffDraft(botDraftMove.from, botDraftMove.to);
		if (takeFocus(botDraftMove.from)) setBotRollLanding((landing) => landing && { ...landing, focus: true });
		setBotDraftMove(null);
	}, [botDraftMove, handOffDraft]);
	useEffect(() => {
		if (!(route.kind === "page" && route.page === "rolling")) {
			setRollingViewing(null);
			setRollingRouted(null);
			setRollingFollow(null);
		}
	}, [route]);
	useEffect(() => {
		if (!(route.kind === "page" && route.page === "skills")) setSkillFocus(null);
	}, [route]);
	useEffect(() => setHeaderRenaming(false), [current]);
	const noteId = route.kind === "note" ? route.id : null;
	const settingsBot = route.kind === "bot" ? bots.find((bot) => bot.id === route.id) : undefined;
	const stagedBotId = route.kind === "home" ? route.botId : undefined;
	const stagedBot = bots.find((bot) => bot.id === stagedBotId);
	const stagedChatScope = stagedBotId === undefined ? "chat" : `bot-chat:${stagedBotId}`;
	const windowConv = route.kind === "window" ? route.id : null;
	const composeStaged = route.kind === "home" && route.composing;
	const railCurrent = route.kind === "conversation" || route.kind === "window" ? route.id : null;
	const openRoll = route.kind === "page" && route.page === "rolling" ? rollingId : null;
	const [shownHistory, setShownHistory] = useState<ShownHistory | null>(null);
	const historyShown = useCallback((id: string, throughSeq: number, noticeSeq: number | null) => setShownHistory({ id, throughSeq, noticeSeq }), []);
	const seen = useMarkRead(token, current ?? openRoll, shownHistory);
	const desktopScope = current ?? openRoll;
	const page: Page = route.kind === "home" || route.kind === "conversation"
		? "chat"
		: route.kind === "page" ? route.page : route.kind;
	useEffect(() => setSourcesOpen(false), [route]);
	// The settings editor's dirty bit — navigation asks before
	// discarding unsaved edits.
	const settingsDirty = useRef(false);
	// Tells the settings editor a leave ask is open and how it was
	// answered, so its autosave can't write under the sheet.
	const settingsLeave = useRef<((answer: LeaveAnswer) => void) | null>(null);
	// The note editor's unsaved body/title edits or standing 409 conflict
	// are also guarded; its draft lives only in that component.
	const noteDirty = useRef(false);
	// Confirmed discards must reach the editor before its unmount drain.
	const noteDiscard = useRef<(() => void) | null>(null);
	const botDirty = useRef(false);
	const onBotDirty = useCallback((dirty: boolean) => { botDirty.current = dirty; }, []);
	const [navigationError, setNavigationError] = useState<string | null>(null);
	const navigation = browserNavigation();
	const position = historyPosition(window.history.state);
	const historyRoute = useRef({
		index: position?.index ?? 0,
		segment: position?.segment ?? newHistorySegment(),
		key: navigation?.currentEntry.key ?? null,
	});
	// The traversal a pop already performed, parked while the leave-guard
	// ask is open — its answer replays or reverts this entry. A second
	// pop re-parks: the newest target is the only one that can land.
	const pendingPop = useRef<{
		p: Route;
		position: { index: number; segment: string } | null;
	} | null>(null);
	const popAskOpen = useRef(false);
	const askLeave = useLeaveAsk(confirm.ask);
	// Leaving a dirty page asks once, with the page's own wording. The
	// ask is a sheet now, not a blocking window.confirm, so the guard
	// splits in two: what to ask (dirtyGuard) and the answer's await.
	// The page hears "asking" when the sheet opens and the answer when
	// it closes. popstate uses the same pair — a traversal can't be
	// vetoed, so it restores-or-applies around the answer instead.
	const dirtyGuard = (next?: Route): { message: string; answer: (a: LeaveAnswer) => void } | null => {
		if (routeRef.current.kind === "page" && routeRef.current.page === "settings" && settingsDirty.current)
			return {
				message: "Discard unsaved settings changes?",
				answer: (a) => {
					if (a === "discard") settingsDirty.current = false;
					settingsLeave.current?.(a);
				},
			};
		if (routeRef.current.kind === "note" && noteDirty.current)
			return {
				message: "Discard unsaved note edits and any conflict?",
				answer: (a) => {
					if (a === "discard") noteDiscard.current?.();
				},
			};
		const current = routeRef.current;
		if (current.kind === "bot" && botDirty.current && (next?.kind !== "bot" || next.id !== current.id))
			return { message: "Discard unsaved bot settings changes?", answer: () => {} };
		return null;
	};
	const leaveDirty = async (next?: Route): Promise<boolean> => {
		const guard = dirtyGuard(next);
		if (guard === null) return true;
		return (await askLeave(guard.message, guard.answer)) === true;
	};
	const pushRoute = (path: string) => {
		const actual = historyPosition(window.history.state);
		// A declined legacy traversal can leave the browser at a different
		// entry while the editor stays open. Never extend its saved indices.
		const base =
			actual?.segment === historyRoute.current.segment && actual.index === historyRoute.current.index
				? actual
				: { index: 0, segment: newHistorySegment() };
		window.history.pushState(
			{ goblinIndex: base.index + 1, goblinSegment: base.segment },
			"",
			path,
		);
		historyRoute.current = {
			index: base.index + 1,
			segment: base.segment,
			key: navigation?.currentEntry.key ?? null,
		};
		setNavigationError(null);
	};
	const navigate = async (next: Route, opts?: { skipDirtyGuard?: boolean; replace?: boolean }) => {
		if (sameRoute(routeRef.current, next)) return;
		if (opts?.skipDirtyGuard !== true && !(await leaveDirty(next))) return;
		if (sameRoute(routeRef.current, next)) return;
		clearStartFailure();
		const path = pathOfRoute(next);
		const mountedPath = pathOfRoute(routeRef.current);
		navigationSeq.current += 1;
		routeRef.current = next;
		setRoute(next);
		if (path === mountedPath) return;
		if (opts?.replace !== true) return pushRoute(path);
		const { index, segment } = historyRoute.current;
		window.history.replaceState({ goblinIndex: index, goblinSegment: segment }, "", path);
	};

	useEffect(() => {
		if (
			routeRef.current.kind === "page" &&
			routeFromPath(window.location.pathname).kind === "home"
		)
			window.history.replaceState(window.history.state, "", pathOfRoute(routeRef.current));
	}, []);

	useEffect(() => {
		if (navigation !== null) return;
		const state: unknown = window.history.state;
		window.history.replaceState(
			{
				...(typeof state === "object" && state !== null ? state : {}),
				goblinIndex: historyRoute.current.index,
				goblinSegment: historyRoute.current.segment,
			},
			"",
		);
	}, [navigation]);

	useEffect(() => {
		if (rollingRoutedSeen) setRollingRouted(null);
	}, [rollingRoutedSeen]);
	const sharedApplied = useCallback((n: number) => {
		if (shareSequence.current !== n) return;
		replyPendingRef.current = false;
		setShareDraft((current) => current?.n === n ? null : current);
	}, []);
	const abandonedReply = shareDraft?.task && !shareOnDestination(shareDraft.target, shareDraft.rollingHead)
		? shareDraft.n
		: null;
	useEffect(() => {
		if (abandonedReply !== null) sharedApplied(abandonedReply);
	}, [abandonedReply, sharedApplied]);
	useEffect(() => {
		if (rollFocus !== 0) setRollFocus(0);
	}, [rollingId, rollFocus]);
	useEffect(() => {
		if (botRollLanding !== null && (botRollLanding.conversationId !== current || botRollLanding.messageId === undefined))
			setBotRollLanding(null);
	}, [current, botRollLanding]);

	// A /app/c/<id> load selects that conversation once the list
	// arrives.
	useEffect(() => {
		if (conversations === null || deepApplied.current) return;
		deepApplied.current = true;
		const initial = routeFromPath(window.location.pathname);
		if (initial.kind !== "conversation") return;
		if (conversations.some((c) => c.id === initial.id)) {
			routeRef.current = initial;
			setRoute(initial);
		} else if (rollingChain.some((c) => c.id === initial.id)) {
			const next: Route = { kind: "page", page: "rolling" };
			routeRef.current = next;
			setRoute(next);
			setRollingViewing(rollingChain[0]?.id === initial.id ? null : initial.id);
			window.history.replaceState(window.history.state, "", "/app/rolling");
		} else {
			// A dead link must not masquerade — normalize to the root.
			const stillHome = () =>
				routeRef.current.kind === "home" && !routeRef.current.composing;
			void getConversation(token, initial.id).then(
				(conv) => {
					if (!stillHome()) return;
					setFetchedConversation(conv);
					routeRef.current = initial;
					setRoute(initial);
				},
				(err: unknown) => {
					if (!stillHome()) return;
					if (!(err instanceof ApiError) || err.status !== 404) return;
					window.history.replaceState(window.history.state, "", "/app/");
					const home: Route = { kind: "home", composing: false };
					routeRef.current = home;
					setRoute(home);
				},
			);
		}
	}, [conversations, rollingChain, token]);

	useEffect(() => {
		if (current === null || conversations === null) return;
		if (conversations.some((c) => c.id === current)) return;
		if (rollingChain.some((c) => c.id === current)) return;
		let live = true;
		void getConversation(token, current).then(
			(conv) => {
				if (live) setFetchedConversation(conv);
			},
			(err: unknown) => {
				if (live && err instanceof ApiError && err.status === 404) setDeletedChat(current);
			},
		);
		return () => {
			live = false;
		};
	}, [current, conversations, rollingChain, token]);

	useEffect(() => {
		const applyPop = (next: Route, nextPosition: { index: number; segment: string } | null) => {
			navigationSeq.current += 1;
			historyRoute.current = {
				// A legacy gap breaks index continuity. New entries get a new
				// segment so we never compute a distance across that gap.
				index: nextPosition?.index ?? 0,
				segment: nextPosition?.segment ?? newHistorySegment(),
				key: navigation?.currentEntry.key ?? null,
			};
			setNavigationError(null);
			clearStartFailure();
			routeRef.current = next;
			setRoute(next);
		};
		// popstate arrives after traversal. Undo it rather than push a
		// replacement entry, which would erase the forward history.
		const restoreEntry = (nextPosition: { index: number; segment: string } | null) => {
			if (navigation !== null && historyRoute.current.key !== null) {
				const failed = (err: unknown) =>
					setNavigationError(
						`Couldn't restore history: ${err instanceof Error ? err.message : String(err)}`,
					);
				try {
					const { committed, finished } = navigation.traverseTo(historyRoute.current.key);
					void Promise.all([committed, finished]).catch(failed);
				} catch (err) {
					failed(err);
				}
			} else if (
				nextPosition !== null &&
				nextPosition.segment === historyRoute.current.segment &&
				nextPosition.index !== historyRoute.current.index
			) {
				window.history.go(historyRoute.current.index - nextPosition.index);
			} else {
				setNavigationError(
					"Your unsaved edits are still here. This browser cannot restore an older history entry; save or discard your changes before navigating again.",
				);
			}
		};
		const onPop = () => {
			if (photoTookPop()) return;
			const next = routeFromPath(window.location.pathname);
			const nextPosition = historyPosition(window.history.state);
			// Only a pop that actually leaves the dirty page asks — the
			// restore lands right back on it, and an ask there would double
			// every decline.
			const stillHome =
				(route.kind === "page" && route.page === "settings" && next.kind === "page" && next.page === "settings") ||
				(route.kind === "note" && next.kind === "note" && next.id === route.id);
			const guard = stillHome ? null : dirtyGuard(next);
			if (guard === null) {
				// A pending ask's target dies here: this pop applied under
				// the open sheet, so the page it guarded no longer stands —
				// the late answer must neither restore nor replay.
				pendingPop.current = null;
				applyPop(next, nextPosition);
				return;
			}
			// The traversal already happened and can't be vetoed — park it
			// and ask. A decline undoes the traversal; an approval applies
			// it as if the guard had passed. A second pop re-parks: the
			// newest target is the only one that can land.
			pendingPop.current = { p: next, position: nextPosition };
			if (popAskOpen.current) return;
			popAskOpen.current = true;
			void askLeave(guard.message, guard.answer, () => pendingPop.current !== null).then((ok) => {
				popAskOpen.current = false;
				const target = pendingPop.current;
				pendingPop.current = null;
				if (target === null) return;
				if (ok === true) {
					applyPop(target.p, target.position);
				} else {
					restoreEntry(target.position);
				}
			});
		};
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, [route, askLeave, confirm, navigation, navigation?.currentEntry.key]);

	const openLinkedRoute = async (next: Route, historicalRolling = false) => {
		await dismissPhoto();
		if (
			next.kind !== "conversation" ||
			(!historicalRolling && !rollingChain.some((chat) => chat.id === next.id))
		)
			return navigate(next);
		await navigate({ kind: "page", page: "rolling" });
		setRollingViewing(rollingChain[0]?.id === next.id ? null : next.id);
		setRollingRouted(null);
	};
	useEffect(() =>
		startOpenLinks((next) => {
			void openLinkedRoute(next).catch((err: unknown) => console.error("open link failed", err));
		}));

	useEffect(() =>
		startAndroidBack(() => {
			const chats: Route = { kind: "home", composing: false };
			if (sameRoute(routeRef.current, chats)) return false;
			void navigate(chats, { replace: true });
			return true;
		}));

	useEffect(() => {
		const onUnload = (event: BeforeUnloadEvent) => {
			const dirty =
				(route.kind === "page" && route.page === "settings" && settingsDirty.current) ||
				(route.kind === "note" && noteDirty.current) ||
				(route.kind === "bot" && botDirty.current);
			if (!dirty) return;
			event.preventDefault();
			event.returnValue = "Unsaved edits";
		};
		window.addEventListener("beforeunload", onUnload);
		return () => window.removeEventListener("beforeunload", onUnload);
	}, [route]);

	const all = (conversations ?? []).filter((c) => !heldDeletes.has(c.id));
	const home = useHomeList({
		conversations: all,
		chain: rollingChain,
		bots,
		attention: goblin.attention ?? [],
		delegations: (goblin.delegations ?? []).map(({ appConversation, status }) => ({ appConversation, status })),
		open: railCurrent ?? settingsBot?.mainConversationId ?? stagedBot?.mainConversationId ?? null,
		seen,
		sideChatsOpen,
	}, expandedBotId);
	const currentBot = settingsBot ?? stagedBot ?? (railCurrent === null ? undefined : home.list.botByChatId.get(railCurrent));
	const currentBotId = currentBot?.id;
	const botMainId = currentBot?.mainConversationId;
	const botPreviousIds = currentBot?.previousMainConversationIds ?? [];
	const currentMainBot = current === botMainId || (current !== null && botPreviousIds.includes(current))
		? currentBot : undefined;
	const botMainChain = botMainId === undefined ? [] : [botMainId, ...botPreviousIds];
	const previousBotMain = currentMainBot !== undefined && current !== null
		? botMainChain[botMainChain.indexOf(current) + 1] : undefined;
	const panelName = currentBot?.name ?? "Little Goblin";
	const littleGoblinProfile = page === "status" || page === "memory" || page === "skills" || page === "log";
	const showPanel = page === "chat" || page === "rolling" || page === "bot" || littleGoblinProfile;
	const desktopAllowed = page === "chat" || page === "rolling" || page === "bot";
	const shownDesktop = desktopAllowed ? desktopView : null;
	useEffect(() => showDesktop(null), [desktopScope, desktopAllowed, showDesktop]);
	const isBotChat = (id: string | null) => id !== null && home.list.botByChatId.get(id) === currentBot;
	const panelConversations = currentBot === undefined
		? [...all.filter((chat) => isBotChat(chat.id)), ...rollingChain] : all.filter((chat) => isBotChat(chat.id));
	const panelRolls = currentBot === undefined ? rollingChain.map((chat) => chat.id) : [];
	const panelNoteVisible = (note: AppNoteSummary) => currentBot === undefined
		? (note.botId ?? LITTLE_GOBLIN_NOTE_OWNER) === LITTLE_GOBLIN_NOTE_OWNER
		: note.botId === currentBot.id || note.botId === null;
	const panelNotes = notes?.filter(panelNoteVisible) ?? null;
	const panelAdditionalChecklists = notesLive.data?.additionalChecklists?.filter(panelNoteVisible) ?? [];
	const panelDelegations = goblin.delegations?.filter((job) =>
		job.appConversation === null ? currentBot === undefined : isBotChat(job.appConversation)) ?? null;
	const panelActivity = goblin.activity === null ? null : {
		busy: goblin.activity.busy.filter((chat) => isBotChat(chat.id)),
		otherBusy: currentBot === undefined ? goblin.activity.otherBusy : 0,
		posts: goblin.activity.posts.filter((post) => post.conversation === null ? currentBot === undefined : isBotChat(post.conversation.id)),
	};
	const panelData = {
		...goblin,
		activity: panelActivity,
		delegations: panelDelegations,
		programs: goblin.programs?.filter((program) => isBotChat(program.target)) ?? null,
		reminders: goblin.reminders?.filter((reminder) => isBotChat(reminder.conversationId)) ?? null,
		working: workingCount(panelActivity, panelDelegations),
	};
	const inGoblin = page === "rolling" || home.list.openInGoblin;
	const inBot = currentBot !== undefined;
	useEffect(() => {
		if (!inGoblin && !inBot) return;
		setSideChatsOpenState(inGoblin);
		saveSideChatsOpen(inGoblin);
		setExpandedBotId(currentBotId ?? null);
	}, [inGoblin, inBot, railCurrent, currentBotId]);
	const desktopFlipRef = useFlip(home.orderSignature);
	const phoneFlipRef = useFlip(home.orderSignature);

	const applyShare = async (
		target: ShareTarget,
		share: PendingShare,
		opts: { deferred?: boolean; task?: boolean } = {},
	): Promise<boolean> => {
		const next: Route = target.kind === "rolling"
			? { kind: "page", page: "rolling" }
			: target.kind === "conversation"
				? { kind: "conversation", id: target.id }
				: { kind: "home", composing: true };
		if (!(await leaveDirty(next))) return false;
		if (target.kind === "rolling") {
			setRollingViewing(null);
			if (opts.task !== true) setRollingRouted(null);
		}
		if (target.kind === "new") setComposerFocus((value) => value + 1);
		await navigate(next, { skipDirtyGuard: true });
		if (!sameRoute(routeRef.current, next)) return false;
		const n = ++shareSequence.current;
		const rollingHead = target.kind === "rolling" && opts.task === true ? rollHeadRef.current : undefined;
		setShareDraft({
			share,
			target,
			n,
			deferred: opts.deferred === true,
			task: opts.task === true,
			...(rollingHead === undefined ? {} : { rollingHead }),
		});
		return true;
	};
	const replyToTask = async (input: TaskDetailReplyInput): Promise<boolean> => {
		if (replyPendingRef.current || shareWaits) {
			return false;
		}
		const title = headOf(flatLine(input.title) || input.title.replace(/\s+/g, " ").trim(), 120).trim();
		const stepText = input.stepText === null
			? ""
			: headOf(flatTaskLine(input.stepText) || input.stepText.replace(/\s+/g, " ").trim(), 160).trim();
		const text = `Re: ${title}${stepText === "" ? "" : ` — ${stepText}`}\n`;
		const linked = input.linkedChat === null
			? undefined
			: panelConversations.find((chat) => chat.id === input.linkedChat && chat.archivedAt === null);
		const replyChat = linked === undefined || botPreviousIds.includes(linked.id)
			? currentBot?.mainConversationId
			: linked.id;
		const target: ShareTarget = replyChat === undefined || panelRolls.includes(replyChat)
			? { kind: "rolling" }
			: { kind: "conversation", id: replyChat };
		const fromSheet = phone && goblinSheetOpen;
		replyPendingRef.current = true;
		let applied = false;
		try {
			applied = await applyShare(
				target,
				{ text, subject: null, files: [] },
				{ deferred: fromSheet, task: true },
			);
			return applied;
		} finally {
			if (!applied) replyPendingRef.current = false;
			else if (fromSheet) setGoblinSheetOpen(false);
		}
	};
	const sheetFinalFocus = () =>
		document.querySelector<HTMLElement>("main > header .goblin-panel-toggle, .chatlist-bar .goblin-panel-toggle") ?? undefined;
	useEffect(() => {
		if (goblinSheetOpen || !shareDraft?.deferred) return;
		const frame = requestAnimationFrame(() => {
			setShareDraft((current) =>
				current === shareDraft
					? { ...current, deferred: false }
					: current,
			);
		});
		return () => cancelAnimationFrame(frame);
	}, [goblinSheetOpen, shareDraft]);
	const pickShareTarget = async (target: ShareTarget) => {
		if (sendToShare === null || !(await applyShare(target, sendToShare))) return;
		setSendToShare(null);
		pendingShare.clear();
	};
	const sharedFor = (target: ShareTarget) =>
		shareDraft !== null &&
		!shareDraft.deferred &&
		abandonedReply === null &&
		shareDraft.target.kind === target.kind &&
		(target.kind !== "conversation" ||
			(shareDraft.target.kind === "conversation" && shareDraft.target.id === target.id))
			? {
					text: shareDraft.share.text ?? "",
					subject: shareDraft.share.subject,
					files: shareDraft.share.files,
					n: shareDraft.n,
				}
			: null;
	const onPendingShare = useEffectEvent((share: PendingShare) => {
		setAlwaysRollingShare(loadAlwaysRollingShare());
		if (loadAlwaysRollingShare() && goblinSharePlugin() !== undefined) {
			void applyShare({ kind: "rolling" }, share).then((applied) => {
				if (applied) pendingShare.clear();
				else setSendToShare(share);
			});
		} else {
			setSendToShare(share);
		}
	});
	useEffect(() => {
		if (pendingShare.share !== null) onPendingShare(pendingShare.share);
	}, [pendingShare.share]);
	// A dead token means 401s forever — offer a way back to the gate.
	if (listError === "unauthorized") {
		return (
			<div className="gate">
				<h1>goblin</h1>
				<p className="error" role="alert">The stored token stopped working.</p>
				<button type="button" onClick={onDeadToken}>
					Paste a new token
				</button>
			</div>
		);
	}

	// Selection owns the URL — /app/c/<id> for a conversation, /app/
	// for the list/empty state, matching the deep link the pings carry.
	const select = async (id: string | null, opts?: { skipDirtyGuard?: boolean }) => {
		await navigate(
			id === null ? { kind: "home", composing: false }
				: { kind: "conversation", id },
			opts,
		);
	};

	const openPanelProfile = () => {
		void navigate({ kind: "bot", id: currentBot?.id ?? "little-goblin", tab: "settings" }).catch((err: unknown) =>
			console.error("open bot settings failed", err));
	};
	const openLittleGoblinSettings = () => {
		void navigate({ kind: "bot", id: "little-goblin", tab: "settings" }).catch((err: unknown) =>
			console.error("open little goblin settings failed", err));
	};
	const openArchive = () => {
		void navigate({ kind: "page", page: "archive" }).catch((err: unknown) =>
			console.error("open archive failed", err));
	};
	const openNotesIndex = () => {
		void navigate({ kind: "page", page: "notes" }).catch((err: unknown) =>
			console.error("open notes failed", err));
	};
	const openNote = (id: string) => {
		void navigate({ kind: "note", id }).catch((err: unknown) =>
			console.error("open note failed", err));
	};

	// The context-window view of one conversation — read-only, so the
	// dirty guard has nothing to protect here.
	const openWindow = (id: string) => {
		void navigate({ kind: "window", id }, { skipDirtyGuard: true });
	};

	const rowRemoved = (id: string) => {
		if (routeRef.current.kind === "conversation" && routeRef.current.id === id)
			void navigate({ kind: "home", composing: false });
	};

	const rowLabel = (c: AppConversationList["conversations"][number]) => {
		const title = flatTitle(c.title);
		const preview = flatLine(c.preview);
		return title ?? (preview === "" ? "new conversation" : preview);
	};
	const unarchive = (c: AppConversationList["conversations"][number]) => {
		void patchConversation(token, c.id, { archived: false }).then(
			() => {
				void acted("conversations");
			},
			(err: unknown) =>
				setRowError(
					`Couldn't unarchive "${rowLabel(c)}": ` +
						(err instanceof Error ? err.message : String(err)),
				),
		);
	};
	const archivedWithUndo = (c: AppConversationList["conversations"][number]) => {
		undoToast.show({
			message: `Archived "${rowLabel(c)}"`,
			undo: () => unarchive(c),
		});
	};
	// The settle callback runs seconds later: it must see the selection and
	// page of that moment, not of the click.
	rowRemovedLatest.current = rowRemoved;
	// The server delete is irreversible: it keeps its confirm, then waits
	// out the undo window. The row hides now, the DELETE fires when the
	// toast settles, and Undo just un-hides it. Closing the page inside the
	// window cancels it.
	const deleteConversationHeld = async (c: AppConversationList["conversations"][number]) => {
		if (
			!(await confirm.ask({
				message: `Delete "${rowLabel(c)}"?`,
				confirmLabel: "Delete",
				danger: true,
			}))
		)
			return;
		const release = () =>
			setHeldDeletes((prev) => {
				const next = new Set(prev);
				next.delete(c.id);
				return next;
			});
		setRowError(null);
		flushSync(() => setHeldDeletes((prev) => new Set(prev).add(c.id)));
		rowRemoved(c.id);
		undoToast.show({
			message: `Deleted "${rowLabel(c)}"`,
			undo: release,
			settle: () => {
				void deleteConversation(token, c.id).then(
					() => {
						// Drop the row before releasing the hold, so it can't
						// reappear while (or if) the refresh is pending or fails.
						live.update("conversations", (d) =>
							d === null
								? d
								: { ...d, conversations: d.conversations.filter((x) => x.id !== c.id) },
						);
						release();
						// It may have been reopened (search, history) during the window.
						rowRemovedLatest.current(c.id);
						void acted("conversations");
					},
					(err: unknown) => {
						release();
						setRowError(
							`Couldn't delete "${rowLabel(c)}": ` +
								(err instanceof Error ? err.message : String(err)),
						);
					},
				);
			},
		});
	};

	const openPage = (p: AppPageKey) => {
		void navigate({ kind: "page", page: p }).catch((err: unknown) =>
			console.error("open page failed", err));
	};

	// "New conversation" opens the empty state; the conversation itself is
	// created lazily, on the first send — an untouched composer never
	// leaves an empty row in the store. On phone widths "+" is tapped from
	// the chats list, so staging the composer is the mobile bit.
	const newConversation = (botId?: string) => {
		setComposerFocus((t) => t + 1);
		void navigate({ kind: "home", composing: true, ...(botId === undefined ? {} : { botId }) });
	};

	const openConversation = (id: string) => {
		void select(id).catch((err: unknown) => console.error("open conversation failed", err));
	};
	const openBranch = (id: string) => {
		const inBot = currentMainBot !== undefined || (current !== null && currentBot?.sideConversationIds.includes(current) === true);
		setStartedChat({ id, botId: inBot ? currentBotId : undefined });
		void acted("conversations");
		openConversation(id);
	};
	const openFound = (hit: Pick<AppSearchHit, "conversationId" | "messageId">) => {
		void openLinkedRoute({ kind: "conversation", id: hit.conversationId })
			.then(() => {
				const route = routeRef.current;
				const conversation = route.kind === "conversation" && route.id === hit.conversationId;
				const rolling = route.kind === "page" && route.page === "rolling" &&
					rollingChain.some((chat) => chat.id === hit.conversationId);
				if (!conversation && !rolling) return;
				setJump({ conversationId: hit.conversationId, messageId: hit.messageId, n: ++jumps.current });
			})
			.catch((err: unknown) => console.error("open found message failed", err));
	};
	const openMessage = (conversationId: string, messageId: string) => {
		openFound({ conversationId, messageId });
	};
	const openAttentionTarget = async (target: AppAttentionTarget) => {
		if (target.kind === "page") {
			await navigate({ kind: "page", page: target.page });
			if (
				target.skill !== undefined &&
				routeRef.current.kind === "page" &&
				routeRef.current.page === "skills"
			)
				setSkillFocus({ name: target.skill });
		} else openConversation(target.conversationId);
	};

	const startChat = async (
		parts: UIMessage["parts"],
		composerScope: string,
		initialModelSettings?: AppModelSettings,
		botId?: string,
	): Promise<boolean> => {
		if (!(await leaveDirty())) return false;
		if (startBusyRef.current) {
			setDraftRestores((prev) => ({ ...prev, [composerScope]: { messages: [parts] } }));
			throw new Error("a conversation is still starting — resend once it finishes");
		}
		startBusyRef.current = true;
		const seq = ++startSeq.current;
		setStartFailure(null);
		setPinRefusal(null);
		const pinned = [...(stagedPinsRef.current[composerScope] ?? [])];
		setPinLock(composerScope, true);
		let pinLockHeld = true;
		try {
			const created = await createConversation(token, {
					...(botId === undefined ? {} : { botId }),
				memoryExcluded: stagedMemoryExcluded,
				...(initialModelSettings === undefined ? {} : { initialModelSettings }),
				...(pinned.length === 0 ? {} : { pinnedNoteIds: pinned.map((pin) => pin.id) }),
			});
			// A navigation while the create was in flight bumped the
			// sequence — this continuation closes over the old page, so
			// its select would skip the dirty-settings guard entirely.
			if (seq !== startSeq.current) {
				setDraftRestores((prev) => ({ ...prev, [composerScope]: { messages: [parts] } }));
				try {
					await deleteConversation(token, created.id);
					await acted("conversations");
				} catch (err) {
					setRowError(
						`Couldn't remove the cancelled conversation: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
				return false;
			}
			const pinsSaved = removeStagedPins(composerScope, pinned.map((pin) => pin.id));
			try {
				saveComposerDraft(created.id, draftFromMessages([parts]));
			} catch (err) {
				console.error("Couldn't save the first message as a draft", err);
			}
			setSeed({ id: created.id, parts });
			setStartedChat({ id: created.id, botId });
			// The guard above already asked — select's own check would
			// confirm the still-dirty page a second time.
			void select(created.id, { skipDirtyGuard: true });
			setPinLock(composerScope, false);
			pinLockHeld = false;
			await acted("conversations").catch(() => setRowError("The chat started, but the conversation list couldn't refresh."));
			if (!pinsSaved) setRowError("The chat started, but its saved note selection could not be cleared locally.");
			return true;
		} catch (err) {
			if (seq !== startSeq.current) return false;
			const refused = err instanceof ApiError && err.status === 409 ? refusedNoteIds(err.data) : null;
			if (refused !== null) {
				unpinRefused(composerScope, pinned, refused);
			} else {
				setStartFailure(startFailureText(err));
			}
			return false;
		} finally {
			if (pinLockHeld) setPinLock(composerScope, false);
			startBusyRef.current = false;
		}
	};

	// Composer sends are fire-and-forget — the only rejection startChat
	// produces is the deliberate busy refusal, so it surfaces on the
	// rail rather than dying as an unhandled rejection.
	const reportStartRefusal = (err: unknown) =>
		setRowError(err instanceof Error ? err.message : String(err));

	const currentTitle =
		currentMainBot?.name ??
		conversations?.find((c) => c.id === current)?.title ??
		(fetchedConversation?.id === current ? fetchedConversation.title : null);

	const archived = all
		.flatMap((c) =>
			c.archivedAt !== null && c.parentId == null ? [{ ...c, archivedAt: c.archivedAt }] : [],
		)
		.sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt));

	const currentConv = all.find((c) => c.id === current);
	const started = startedChat !== null && startedChat.id === current ? startedChat : null;
	const chatPlace = currentMainBot !== undefined
		? composerPlace({ kind: "main" }, currentMainBot)
		: currentConv !== undefined
			? composerPlace({ kind: "listed", conv: currentConv }, currentBot)
			: started !== null
				? composerPlace(
					{ kind: "listed", conv: { title: null, parentId: null, archivedAt: null } },
					bots.find((bot) => bot.id === started.botId),
				)
				: composerPlace({ kind: "unknown" }, currentBot);
	const linkOpening = !composeStaged && routeFromPath(window.location.pathname).kind === "conversation";
	const homePlace = linkOpening
		? composerPlace({ kind: "unknown" }, undefined)
		: stagedBotId !== undefined && stagedBot === undefined
			? { label: "New side chat", placeholder: "Message bot" }
			: composerPlace({ kind: "new" }, stagedBot);
	const rowActionCallbacks = (c: AppConversationList["conversations"][number]) => ({
		onToggleArchived: (id: string, isArchived: boolean) => {
			if (isArchived) {
				rowRemoved(id);
				archivedWithUndo(c);
			}
			void acted("conversations");
		},
		onTogglePinned: () => {
			void acted("conversations");
		},
		onDelete: deleteConversationHeld,
		onError: setRowError,
	});
	const widthChoice = !phone && !columnCramped;
	const notesChat = page === "rolling" && rollingId === rollingCurrent?.id
		? rollingId
		: page === "chat" && !currentConv?.archivedAt && (currentMainBot === undefined || current === botMainId)
			? current : null;
	const chatToolsId = page === "rolling" ? notesChat : page === "chat" ? current : null;
	const chatTools = chatToolsId !== null || (page === "chat" && widthChoice);
	const headerActions =
		currentConv === undefined
			? null
			: conversationActions(currentConv, {
					token,
					...rowActionCallbacks(currentConv),
				});
	const parentConv =
		currentConv?.parentId == null ? undefined : all.find((c) => c.id === currentConv.parentId);
	const chatListMode = phone && page === "chat" && current === null && !composeStaged;

	const renderRow: RenderRow = (conv, options) => {
		const callbacks = rowActionCallbacks(conv);
		return (
			<ConversationRow
				conv={conv}
				{...options}
				current={railCurrent}
				token={token}
				onOpen={openConversation}
				onRenamed={() => {
					void acted("conversations");
				}}
				{...callbacks}
			/>
		);
	};
	const openRollingFromList = () => {
		const { sideTarget, target } = home.list.rolling;
		if (sideTarget !== null) {
			openConversation(sideTarget);
			return;
		}
		setRollingViewing(target === rollingChain[0]?.id ? null : target);
		setRollingRouted(null);
		void openPage("rolling");
	};
	const rollChat = async (botId?: string): Promise<string | null> => {
		const from = botId === undefined ? rollingId : current;
		const routeAt = routeRef.current;
		olderRollByHand.current = botId === undefined && from !== draftRoll;
		try {
			const result = await rollRollingChat(token, botId);
			if (from !== null && from !== result.conversationId)
				moveComposerDraft(from, result.conversationId);
			if (botId === undefined) setDraftRoll(result.conversationId);
			if (routeRef.current === routeAt) {
				if (botId !== undefined && routeAt.kind === "conversation") {
					setBotRollLanding({ conversationId: result.conversationId });
					void select(result.conversationId, { skipDirtyGuard: true });
				} else if (routeAt.kind === "page" && routeAt.page === "rolling") {
					setRollingViewing(null);
					setRollingRouted(result.conversationId);
					setRollingFollow(null);
					setRollFocus((n) => n + 1);
				}
			}
			await acted("conversations");
			return null;
		} catch (err) {
			return err instanceof Error ? err.message : String(err);
		} finally {
			olderRollByHand.current = false;
		}
	};
	const askForBot = async (text: string): Promise<boolean> => {
		if (!(await leaveDirty())) return false;
		const seq = navigationSeq.current;
		const messageId = crypto.randomUUID();
		const result = await requestBot(token, messageId, text);
		if (!("conversationId" in result)) throw new Error(UNREADABLE_AFTER_CHANGE);
		setBotRequestDraft((draft) => draft.trim() === text ? "" : draft);
		if (seq === navigationSeq.current) {
			setRollingViewing(null);
			setRollingRouted(result.conversationId);
			setRollingFollow({ conversationId: result.conversationId, messageId });
			void navigate({ kind: "page", page: "rolling" }, { skipDirtyGuard: true });
		}
		void acted("conversations");
		return true;
	};
	const renderHomeList = (navRef: (node: HTMLElement | null) => void, inRail = false) => (
		<HomeList
			{...(inRail ? { rail: { archived: archived.length, archiveOpen: page === "archive", onOpenArchive: () => void openArchive() } } : {})}
			home={home}
			currentConversationId={railCurrent}
			expandedBotId={expandedBotId}
			rollingCurrent={page === "rolling"}
			sideChatsOpen={sideChatsOpen}
			onToggleSideChats={() => setSideChatsOpen(!sideChatsOpen)}
			onNewSideChat={newConversation}
			botRequest={{ draft: botRequestDraft, setDraft: setBotRequestDraft, submit: askForBot }}
			onOpenTarget={(target) => {
				void openAttentionTarget(target).catch((err: unknown) =>
					console.error("open attention target failed", err));
			}}
			onOpenRolling={openRollingFromList}
			onOpenConversation={openConversation}
			onToggleBotSideChats={(id) => setExpandedBotId((open) => open === id ? null : id)}
			renderRow={renderRow}
			navRef={navRef}
		/>
	);
	const renderGoblinFace = (destination: "panel" | "sheet") => (
		<GoblinFace
			botName={currentBot?.name}
			working={panelData.working}
			needs={goblin.attention?.length ?? null}
			failed={goblin.attentionError}
			{...(destination === "panel" ? { expanded: panelOpen, asPanelToggle: panelOpen && shownDesktop === null } : {})}
			onClick={() => {
				if (destination === "sheet") {
					setGoblinSheetOpen(true);
					return;
				}
				setPanelOpen(!panelOpen);
				savePanelOpen(!panelOpen);
			}}
		/>
	);

	// The search hits and the archived disclosure serve two hosts — the
	// desktop rail and the mobile chats screen render the same rows off
	// the same state.
	const searchBody = hits !== null && (
		<>
			<ul className="search-results">
				{hits.map((h) => (
					<li key={`${h.conversationId}:${h.seq}`}>
						<button
							type="button"
							className="hit"
							onClick={() => {
								openFound(h);
								setQuery("");
							}}
						>
							<span className="hit-role">{h.role === "user" ? "you" : "goblin"}</span>
							<span className="hit-text">{flatLine(h.text)}</span>
							<span className="hit-conv">
								{home.list.botByChatId.get(h.conversationId)?.name ?? flatTitle(h.title) ?? h.conversationId.slice(4)}
								{" · "}
								{relTime(h.createdAt)}
							</span>
						</button>
					</li>
				))}
			</ul>
			{searchError !== null && (
				<p className="error" role="alert">
					Search failed: {searchError}
				</p>
			)}
			{searchError === null && hits.length === 0 && <p className="empty">No matches.</p>}
		</>
	);
	// The archive is a page, not a rail section — the rail only links to
	// it, so a long archive never crowds the list.
	const archivedRows = archived.length > 0 && (
		<button
			type="button"
			className="rail-archived"
			aria-current={page === "archive" ? "page" : undefined}
			onClick={openArchive}
		>
			Archived <span className="count">{archived.length}</span>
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
		</button>
	);

	const backFromWindow = () => {
		if (windowConv === null) return;
		void leaveDirty().then((ok) => {
			if (!ok) return;
			void select(windowConv);
		});
	};
	const youMenu = (
		<Menu
			onAction={(value) => {
				if (value === "settings") void openPage("settings");
				if (value === "archive") void openArchive();
			}}
		>
			<MenuTrigger className="rail-you" aria-label="You">You</MenuTrigger>
			<MenuContent className="title-menu">
				<MenuItem value="settings">Settings</MenuItem>
				<MenuItem value="archive">Archive</MenuItem>
			</MenuContent>
		</Menu>
	);

	return (
		<DesktopPaneProvider value={desktopPane}>
		<div className="shell" data-live={liveStatus === "lost" ? "lost" : undefined}>
			{!railHidden && (
				<nav className="rail app-rail" aria-label="Sidebar">
					<div className="rail-top">
						<input
							className="rail-search"
							type="search"
							placeholder="Search"
							aria-label="Search history"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape" && !isComposing(e)) setQuery("");
							}}
						/>
						<button
							type="button"
							className="rail-icon rail-settings"
							aria-label="Settings"
							title="Settings"
							aria-current={page === "settings" ? "page" : undefined}
							onClick={() => void openPage("settings")}
						>
							<Settings size={19} strokeWidth={1.75} aria-hidden="true" />
						</button>
					</div>
					<LiveLost />
					<div className="rail-body">
						{query.trim() !== "" ? (
							searchBody
						) : (
							<>
								{renderHomeList(desktopFlipRef, true)}
							</>
						)}
					</div>
					{listError !== null && <LoadFailed what="the chat list" reason={convError === null ? null : describe(convError)} onRetry={conversationsLive.refresh} />}
					{rowError !== null && <p className="error" role="alert">{rowError}</p>}
				</nav>
			)}
			<main
				ref={observeMain}
				className={
					[chatWidth === "wide" ? "chat-wide" : "", chatListMode ? "list-mode" : ""]
						.filter(Boolean)
						.join(" ") || undefined
				}
			>
				<header>
					{!phone && (
						<button
							type="button"
							className="nav-toggle rail-toggle"
							aria-label="Sidebar"
							aria-expanded={!railHidden}
							title="Sidebar"
							onClick={() => setRailHidden((v) => !v)}
						>
							<svg
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.75"
								strokeLinecap="round"
								width="18"
								height="18"
								aria-hidden="true"
							>
								<rect x="3" y="4" width="18" height="16" rx="3" />
								<line x1="9.5" y1="4" x2="9.5" y2="20" />
							</svg>
						</button>
					)}
					{phone && !chatListMode && (
						<button
							type="button"
							className="mobile-back"
							aria-label={
								page === "note"
									? "Back to notes"
									: page === "window" || settingsBot !== undefined
										? "Back to conversation"
										: "Back to chats"
							}
							onClick={() => {
								if (page === "note") void openNotesIndex();
								else if (page === "window") backFromWindow();
								else if (settingsBot !== undefined) openConversation(settingsBot.mainConversationId);
								else void navigate({ kind: "home", composing: false });
							}}
						>
							<svg
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.75"
								strokeLinecap="round"
								strokeLinejoin="round"
								width="19"
								height="19"
								aria-hidden="true"
							>
								<path d="M14.5 5 7.5 12l7 7" />
							</svg>
						</button>
					)}
					<h1 className={page === "chat" || page === "rolling" ? "sr-only" : undefined}>goblin</h1>
					{composeStaged && (
						<span className="header-title main-title">
							{stagedBot === undefined ? "New side chat" : `New side chat with ${stagedBot.name}`}
						</span>
					)}
					{page === "chat" && current !== null && (
						headerRenaming && currentConv !== undefined ? (
							<div className="header-title-editor">
								<ConversationTitleEditor
									conv={currentConv}
									token={token}
									onRenamed={() => {
										void acted("conversations");
									}}
									onError={setRowError}
									onClose={(byKeyboard) => {
										titleRefocus.current = byKeyboard;
										setHeaderRenaming(false);
									}}
								/>
							</div>
						) : currentConv === undefined || headerActions === null ? (
							<span className={`header-title${page === "chat" ? " main-title" : ""}`}>{flatTitle(currentTitle)}</span>
						) : (
							<Menu
								onAction={(value) => {
									if (value === "pin") void headerActions.togglePinned();
									else if (value === "rename") setHeaderRenaming(true);
									else if (value === "convert-to-bot") setConvertSource(currentConv.id);
									else if (value === "archive" || value === "unarchive")
										void headerActions.toggleArchived();
									else if (value === "delete") headerActions.remove();
								}}
							>
								<MenuTrigger className={`header-title title-trigger${page === "chat" ? " main-title" : ""}`}>
									<span className="title-label">{currentMainBot?.name ?? rowLabel(currentConv)}</span>
									<ChevronDownGlyph />
								</MenuTrigger>
								<MenuContent className="title-menu">
									{currentConv.archivedAt === null ? (
										<>
											<MenuItem value="pin">
												{currentConv.pinnedAt === null ? "Pin" : "Unpin"}
											</MenuItem>
											{currentMainBot === undefined && <MenuItem value="rename">Rename</MenuItem>}
											{currentBot === undefined && currentConv.parentId === null && (
												<MenuItem value="convert-to-bot">Convert to bot…</MenuItem>
											)}
											{currentMainBot === undefined && <MenuItem value="archive">Archive</MenuItem>}
										</>
									) : (
										<>
											<MenuItem value="rename">Rename</MenuItem>
											<MenuItem value="unarchive">Unarchive</MenuItem>
											<MenuItem value="delete">Delete</MenuItem>
										</>
									)}
								</MenuContent>
							</Menu>
						)
					)}
					{page === "chat" && parentConv !== undefined && (
						<a
							className="header-parent"
							href={`/app/c/${parentConv.id.slice("app/".length)}`}
							onClick={(event) => {
								if (
									event.metaKey ||
									event.ctrlKey ||
									event.shiftKey ||
									event.altKey ||
									event.button !== 0
								)
									return;
								event.preventDefault();
								openConversation(parentConv.id);
							}}
						>
							↑ {flatTitle(parentConv.title) ?? "parent conversation"}
						</a>
					)}
					{page === "window" && <span className="header-title">Context window</span>}
					{page === "archive" && <span className="header-title">Archive</span>}
									{page === "rolling" && <span className={`header-title main-title${panelOpen && shownDesktop === null ? " panel-titled" : ""}`}>Little Goblin</span>}
									{page === "bot" && <span className="header-title phone-title">{panelName}</span>}
					{page === "notes" && <span className="header-title">Notes</span>}
					{page === "note" && <span className="header-title">Note</span>}
					{PAGES.some((p) => p.key === page) && (
						<span className="header-title">{PAGES.find((p) => p.key === page)?.label}</span>
					)}
					<div className="header-tools">
					{(page === "rolling" || page === "chat") && !(!phone && panelOpen && shownDesktop === null) && (
						<button type="button" className="header-action bot-page-link" onClick={() => void openPanelProfile()}>Bot page</button>
					)}
					{chatTools && (
						<Menu onAction={(value) => {
							if (chatToolsId === null) return;
							if (value === "context") openWindow(chatToolsId);
							else if (value === "sources") setSourcesOpen(true);
						}}>
							<MenuTrigger className="header-action" aria-label="Chat tools" title="Chat tools"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg></MenuTrigger>
							<MenuContent className="title-menu">
								{chatToolsId !== null && <MenuItem value="context">Context window</MenuItem>}
								{chatToolsId !== null && <MenuItem value="sources">From this thread</MenuItem>}
								{page === "chat" && widthChoice && <MenuCheckboxItem value="wide" checked={chatWidth === "wide"} onCheckedChange={(checked) => setChatWidth(checked ? "wide" : "narrow")}>Wide column</MenuCheckboxItem>}
							</MenuContent>
						</Menu>
					)}
					{!phone && showPanel && (
						<>
						{chatTools && <span className="header-tools-divider" aria-hidden="true" />}
						{renderGoblinFace("panel")}
						</>
					)}
					{phone && !chatListMode && showPanel && (
						<>
						{chatTools && <span className="header-tools-divider" aria-hidden="true" />}
						{renderGoblinFace("sheet")}
						</>
					)}
					</div>
				</header>
				<PlayerBar />
				{/* Mobile (M): the chats surface is a screen. Desktop never sees
					it — the rail is the list there; CSS shows this on phone
					widths only, hiding the header and the empty-state composer
					beneath it. */}
				{chatListMode && (
					<div className="chatlist-screen">
						<div className="chatlist-bar">
							<h1>Chats</h1>
							<button
								type="button"
								className="header-action"
								title="New side chat"
								aria-label="New side chat"
								onClick={() => newConversation()}
							>
								<svg
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.75"
									strokeLinecap="round"
									width="18"
									height="18"
								>
									<path d="M12 5v14M5 12h14" />
								</svg>
							</button>
							{renderGoblinFace("sheet")}
						</div>
						<input
							className="rail-search chatlist-search"
							type="search"
							placeholder="Search history"
							aria-label="Search history"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape" && !isComposing(e)) setQuery("");
							}}
						/>
						<LiveLost />
						{searchBody}
						{hits === null && (
							<>
								{renderHomeList(phoneFlipRef)}
								{archivedRows}
								{conversations !== null && home.list.active.length === 0 && home.list.side.length === 0 &&
									home.list.bots.length === 0 && archived.length === 0 && rollingChain.every((chat) => chat.preview === null) && (
									<p className="empty">Nothing here yet — start a conversation.</p>
								)}
								{listError !== null && <LoadFailed what="the chat list" reason={convError === null ? null : describe(convError)} onRetry={conversationsLive.refresh} />}
								{rowError !== null && (
									<p className="error" role="alert">
										{rowError}
									</p>
								)}
							</>
						)}
						{youMenu}
					</div>
				)}
				{navigationError !== null && (
					<p className="error" role="alert">
						{navigationError}
					</p>
				)}
				{page === "attention" && (
					<AttentionView token={token} onPage={openPage} onConversation={openConversation} />
				)}
				{page === "activity" && (
					<ActivityView
						token={token}
						data={goblin}
						conversations={[...all, ...rollingChain]}
						rollingConversationIds={rollingChain.map((conversation) => conversation.id)}
						onOpenConversation={openConversation}
						onOpenMessage={openMessage}
						onOpenPage={(p) => void openPage(p)}
					/>
				)}
				{page === "settings" && (
					<SettingsView
						token={token}
						onDirtyChange={(d) => {
							settingsDirty.current = d;
						}}
						leaveRef={settingsLeave}
						onOpenNotes={() => void openNotesIndex()}
					/>
				)}
				{littleGoblinProfile && (
					<GoblinProfileHeader page={page} working={panelData.working} onPage={openPage} onSettings={openLittleGoblinSettings} onMain={() => openPage("rolling")} />
				)}
				{page === "memory" && <MemoryView token={token} onConversation={openConversation} />}
				{page === "delegations" && (
					<DelegationsView token={token} onOpenConversation={openConversation} />
				)}
				{page === "programs" && (
					<ProgramsView token={token} onOpenConversation={openConversation} />
				)}
				{page === "status" && <StatusView token={token} onPage={openPage} />}
				{page === "skills" && <SkillsView token={token} focus={skillFocus} />}
				{page === "files" && <FilesView token={token} />}
				{page === "log" && <LogView token={token} />}
				{page === "window" && windowConv !== null && (
					<WindowView
						key={windowConv}
						token={token}
						conversationId={windowConv}
						title={flatTitle(conversations?.find((c) => c.id === windowConv)?.title ?? null)}
						onBack={backFromWindow}
					/>
				)}
				{page === "archive" && (
					<ArchiveView
						rows={archived.map((c) => ({
							id: c.id,
							label: rowLabel(c),
							preview:
								flatTitle(c.title) !== null && flatLine(c.preview) !== ""
									? flatLine(c.preview)
									: null,
							archivedAt: c.archivedAt,
							updatedAt: c.updatedAt,
						}))}
						error={rowError}
						loaded={conversations !== null}
						loadFailed={convError !== null}
						onRetry={conversationsLive.refresh}
						onOpen={openConversation}
						onUnarchive={(id) => {
							const c = archived.find((x) => x.id === id);
							if (c !== undefined) unarchive(c);
						}}
						onDelete={(id) => {
							const c = archived.find((x) => x.id === id);
							if (c !== undefined) void deleteConversationHeld(c);
						}}
					/>
				)}
				{page === "notes" && (
					<NotesIndex
						token={token}
						bots={bots}
						onOpen={openNote}
						onSettings={() => void openPage("settings")}
						onChanged={() => void acted("notes")}
					/>
				)}
				{page === "note" && (
					<div className="chat">
						{noteId === null ? (
							<p className="empty">No such note.</p>
						) : (
							<>
								<NoteView
									key={noteId}
									token={token}
									noteId={noteId}
									bots={bots}
									stagedChatLocked={lockedPins.has("chat")}
									discardRef={noteDiscard}
									onChanged={() => void acted("notes")}
									onChat={(note: AppNote) => {
										const ownerBot = bots.find((bot) => bot.id === note.botId);
										if (ownerBot !== undefined) {
											setPinRefusal(null);
											void setChatNotePin(token, ownerBot.mainConversationId, note.id, true).then(
												() => openConversation(ownerBot.mainConversationId),
												() => setPinRefusal(`Couldn't pin ${note.title} to ${ownerBot.name}'s chat.`),
											);
											return;
										}
										const scope = "chat";
										if (lockedPinsRef.current.has(scope)) return;
										const owner = note.botId === null ? "Global" : "Little Goblin";
										setPinRefusal(null);
										setStagedPinsFor(scope, [
											...(stagedPinsRef.current[scope] ?? []).filter((pin) => pin.id !== note.id),
											{ id: note.id, title: note.title, owner },
										]);
										newConversation();
									}}
									// A deleted note has no draft left to guard — clear
									// the bit before the index navigation runs the check.
									onDeleted={() => {
										noteDirty.current = false;
										void openNotesIndex();
									}}
									onDirtyChange={(d) => {
										noteDirty.current = d;
									}}
								/>
								{startFailure && (
									<p className="error" role="alert">
										{startFailure}
									</p>
								)}
								{pinRefusal !== null && <p className="error" role="alert">{pinRefusal}</p>}
							</>
						)}
					</div>
				)}
				{page === "bot" && (
					settingsBot !== undefined ? (
						<BotPage
							key={settingsBot.id}
							token={token}
							bot={settingsBot}
							working={panelData.working}
							onOpenMain={() => openConversation(settingsBot.mainConversationId)}
							tab={route.kind === "bot" ? route.tab : "settings"}
							onTab={(tab) => void navigate({ kind: "bot", id: settingsBot.id, tab })}
							onChanged={() => acted("conversations")}
							onDirtyChange={onBotDirty}
							onBeforeMoveBack={leaveDirty}
							onMovedBack={(id) => {
								if (routeRef.current === route) void select(id, { skipDirtyGuard: true });
								void acted("conversations");
							}}
						/>
					) : route.kind === "bot" && route.id === "little-goblin" ? (
						<div className="ops">
							<GoblinProfileHeader page={route.tab} working={panelData.working} onPage={openPage} onSettings={openLittleGoblinSettings} onMain={() => openPage("rolling")} />
							{route.tab === "settings"
								? <LittleGoblinSettings token={token} openSettings={() => openPage("settings")} openFiles={() => openPage("files")} />
								: <MemoryView token={token} onConversation={openConversation} />}
						</div>
					) : (
						<div className="ops">
							{convError !== null
								? <LoadFailed what="bot settings" onRetry={conversationsLive.refresh} />
								: <p className="empty">{conversations === null ? "Loading bot…" : "No such bot."}</p>}
						</div>
					)
				)}
				{page === "chat" &&
					(current === null ? (
						<div className="chat">
							<div className="transcript">
								<div className="transcript-inner">
									<p className="empty">
										Pick a conversation, or say something — a new one starts here.
									</p>
									{startFailure && (
										<p className="error" role="alert">
											{startFailure}
										</p>
									)}
									{pinRefusal !== null && <p className="error" role="alert">{pinRefusal}</p>}
								</div>
							</div>
							<Composer
								key={`home-composer:${stagedChatScope}:${composerFocus}`}
								token={token}
								shared={sharedFor({ kind: "new" })}
								onSharedApplied={sharedApplied}
											place={homePlace}
											draftScope={stagedBotId === undefined ? "new" : stagedChatScope}
											newBotId={stagedBotId}
											notes={stagedBotId === undefined ? stagedNotes("chat") : undefined}
								onOpenNote={openNote}
								busy={lockedPins.has(stagedChatScope)}
								stagedMemory={{ excluded: stagedMemoryExcluded, locked: false }}
								onStagedMemoryToggle={setStagedMemoryExcluded}
								focusSignal={composerFocus}
								draftRestore={draftRestores[stagedChatScope] ?? null}
								onDraftRestored={() => consumeRestore(stagedChatScope)}
								onSend={(parts, _whenBusy, initialModelSettings) =>
													startChat(parts, stagedChatScope, initialModelSettings, stagedBotId).catch((err: unknown) => {
										reportStartRefusal(err);
										return false;
									})
								}
							/>
						</div>
					) : botDraftMove?.to === current ? null : (
							<ChatView
								key={current}
								onHistoryShown={historyShown}
								token={token}
								conversationId={current}
								deleted={deletedChat === current}
								jumpTo={jump?.conversationId === current ? jump : undefined}
								onJumped={() => setJump(null)}
								shared={sharedFor({ kind: "conversation", id: current })}
								onSharedApplied={sharedApplied}
								title={flatTitle(currentTitle)}
								place={chatPlace}
								seed={seed !== null && seed.id === current ? seed.parts : null}
								onSeeded={() => setSeed(null)}
								onSendAccepted={() => void acted("conversations")}
								onRollingAccepted={(id, _rolled, messageId) => {
									if (id === current) return;
									if (!sameRoute(routeRef.current, route) || routeRef.current === route)
										setBotDraftMove({ from: current, to: id });
									if (routeRef.current !== route) return;
									setBotRollLanding({ conversationId: id, messageId });
									void select(id, { skipDirtyGuard: true });
								}}
								onRoll={currentMainBot === undefined ? undefined : () => rollChat(currentMainBot.id)}
								rollDisabled={currentMainBot !== undefined && all.some((chat) => chat.id === botMainId && chat.busy)}
								focusSignal={botRollLanding?.conversationId === current && (botRollLanding.messageId === undefined || botRollLanding.focus === true) ? 1 : undefined}
								followAfter={botRollLanding?.conversationId === current ? botRollLanding.messageId : undefined}
								onFollowStarted={() => setBotRollLanding((landing) => landing?.conversationId === current ? null : landing)}
								header={currentMainBot === undefined ? undefined : (
									<MainChatHistory
										onPrevious={previousBotMain === undefined ? undefined : () => openConversation(previousBotMain)}
										onLatest={current === currentMainBot.mainConversationId ? undefined : () => openConversation(currentMainBot.mainConversationId)}
									/>
								)}
								onOpenNote={openNote}
								notePins={notesChat === current}
								onBranched={openBranch}
							/>
					))}
				{page === "rolling" &&
					(rollingId === null ? (
						<div className="chat">
							<div className="transcript">
								<div className="transcript-inner">
									<p className="empty">Send a message — your chat with Little Goblin starts here.</p>
									{(startFailure || rollingUnconfirmed) && <p className="error" role="alert">{startFailure ?? DELIVERY_UNCONFIRMED}</p>}
									{pinRefusal !== null && <p className="error" role="alert">{pinRefusal}</p>}
								</div>
							</div>
							<Composer
								token={token}
								shared={conversations === null ? null : sharedFor({ kind: "rolling" })}
								onSharedApplied={sharedApplied}
								draftScope="rolling"
								busy={lockedPins.has("rolling")}
								stagedMemory={{ excluded: false, locked: true }}
								onStagedMemoryToggle={() => {}}
								notes={stagedNotes("rolling")}
								onOpenNote={openNote}
								onSend={async (parts, _whenBusy, initialModelSettings) => {
									if (lockedPinsRef.current.has("rolling")) return false;
									setRollingUnconfirmed(false);
									setStartFailure(null);
									setPinRefusal(null);
									const pinned = [...(stagedPinsRef.current.rolling ?? [])];
									setPinLock("rolling", true);
									let pinLockHeld = true;
									try {
										const message = { id: crypto.randomUUID(), role: "user", parts };
										const response = await fetch("/api/app/chat", {
											method: "POST",
											headers: {
												"content-type": "application/json",
												...(token === null ? {} : { authorization: `Bearer ${token}` }),
											},
											body: JSON.stringify({
												rolling: true,
												message,
												...(initialModelSettings === undefined ? {} : { initialModelSettings }),
												...(pinned.length === 0 ? {} : { pinnedNoteIds: pinned.map((pin) => pin.id) }),
											}),
										});
										if (response.status >= 400 && response.status < 500) {
											const body: unknown = await response.json().catch(() => null);
											const refused = response.status === 409 ? refusedNoteIds(body) : null;
											if (refused !== null) {
												unpinRefused("rolling", pinned, refused);
												return false;
											}
											const why = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
												? `: ${body.error.replace(/\.$/, "")}`
												: ` (error ${response.status})`;
											setStartFailure(`Message rejected${why}. Your draft is still here.`);
											return false;
										}
										if (response.status !== 202) throw new Error(statusFailure("Couldn't send your message", response.status));
										const result = parseAppChatResponse(await response.json());
										if (!("conversationId" in result))
											throw new Error(UNREADABLE_AFTER_CHANGE);
										const pinsSaved = removeStagedPins("rolling", pinned.map((pin) => pin.id));
										setRollingViewing(null);
										setRollingRouted(result.conversationId);
										setRollingFollow({
											conversationId: result.conversationId,
											messageId: message.id,
										});
										setPinLock("rolling", false);
										pinLockHeld = false;
										void acted("conversations")
											.catch(() => setRowError("The chat started, but the conversation list couldn't refresh."))
											.then(() => {
												if (!pinsSaved) setRowError("The chat started, but its saved note selection could not be cleared locally.");
											});
										return true;
									} catch {
										setRollingUnconfirmed(true);
										return false;
									} finally {
										if (pinLockHeld) setPinLock("rolling", false);
									}
								}}
							/>
						</div>
					) : !starterDraftMoved || (rollingId === rollHead && draftRoll !== rollHead) ? null : (
						<ChatView
							key={`rolling:${rollingId}`}
							onHistoryShown={historyShown}
							token={token}
							conversationId={rollingId}
							shared={sharedFor({ kind: "rolling" })}
							onSharedApplied={sharedApplied}
							title="Little Goblin"
							seed={null}
							jumpTo={jump?.conversationId === rollingId ? jump : undefined}
							onJumped={() => setJump(null)}
							rolling
							notePins={notesChat === rollingId}
							onRoll={rollChat}
							focusSignal={rollFocus}
							rollDisabled={rollingCurrent?.busy === true}
							onSeeded={() => {}}
							firstSendUnconfirmed={rollingUnconfirmed && rollingId === rollingCurrent?.id}
							onBranched={openBranch}
							onSendAccepted={() => {
								setRollingUnconfirmed(false);
								void acted("conversations");
							}}
							onRollingAccepted={(id, _rolled, messageId) => {
								if (id === rollingId) return;
								if (rollingViewing !== null) setDraftRoll(rollingViewing);
								setRollingViewing(null);
								setRollingRouted(id);
								setRollingFollow({ conversationId: id, messageId });
							}}
							followAfter={
								rollingFollow?.conversationId === rollingId
									? rollingFollow.messageId
									: undefined
							}
							onFollowStarted={() =>
								setRollingFollow((current) =>
									current?.conversationId === rollingId ? null : current,
								)
							}
							header={(() => {
								const index = rollingChain.findIndex((roll) => roll.id === rollingId);
								const previous = index >= 0 ? rollingChain[index + 1] : undefined;
								return <MainChatHistory
									onLatest={rollingViewing === null ? undefined : () => {
										setRollingViewing(null);
										setRollingRouted(null);
									}}
									onPrevious={previous === undefined ? undefined : () => {
										setRollingRouted(null);
										setRollingViewing(previous.id);
									}}
								/>;
							})()}
						/>
					))}
			</main>
			{!phone && shownDesktop !== null && (
				<aside className="desktop-column" aria-label={`Desktop ${shownDesktop.desktop}`}>
					<DesktopPane
						key={shownDesktop.desktop}
						target={shownDesktop}
						token={token}
						variant="column"
						onClose={() => showDesktop(null)}
					/>
				</aside>
			)}
			{phone && shownDesktop !== null && (
				<Dialog open onOpenChange={(open) => {
					if (!open) showDesktop(null);
				}}>
					<DialogContent className="desktop-sheet">
						<DialogTitle className="goblin-sheet-title">Desktop {shownDesktop.desktop}</DialogTitle>
						<DesktopPane
							key={shownDesktop.desktop}
							target={shownDesktop}
							token={token}
							variant="sheet"
							onClose={() => showDesktop(null)}
						/>
					</DialogContent>
				</Dialog>
			)}
			{!phone && showPanel && panelOpen && shownDesktop === null && (
				<aside className="goblin-column" aria-label={panelName}>
					<GoblinPanel
						variant="column"
						botName={currentBot?.name}
						botId={currentBot?.id}
						token={token}
						hasCustomBots={bots.length > 0}
						data={panelData}
						conversations={panelConversations}
						openConversationId={railCurrent ?? openRoll}
						route={route}
						rollingConversationIds={panelRolls}
						notes={panelNotes}
						additionalChecklists={panelAdditionalChecklists}
						notesError={notesError}
						onOpenTarget={(target) => {
							void openAttentionTarget(target).catch((err: unknown) =>
								console.error("open attention target failed", err));
						}}
						onOpenConversation={openConversation}
						onOpenMessage={openMessage}
						onOpenPage={openPage}
						onOpenNote={openNote}
						onOpenConversationLink={(id, historicalRolling) => {
							void openLinkedRoute({ kind: "conversation", id }, historicalRolling).catch((err: unknown) =>
								console.error("open linked chat failed", err));
						}}
						onReplyToTask={replyToTask}
						replyBlocked={shareWaits}
						onOpenProfile={() => void openPanelProfile()}
						onOpenBotMemory={() => {
							// oxlint-disable-next-line typescript/no-non-null-assertion -- GoblinPanel calls this only when botId, set from currentBot?.id, is defined
							void navigate({ kind: "bot", id: currentBot!.id, tab: "memory" });
						}}
					/>
				</aside>
			)}
			{phone && goblinSheetOpen && (
				<Drawer
					open={goblinSheetOpen}
					onOpenChange={setGoblinSheetOpen}
					modal
					side="bottom"
				>
					<DrawerBackdrop className="row-sheet-backdrop" />
					<DrawerContent className="goblin-sheet" finalFocus={sheetFinalFocus}>
						<DrawerTitle className="goblin-sheet-title">{panelName}</DrawerTitle>
						<GoblinPanel
							variant="sheet"
							botName={currentBot?.name}
							botId={currentBot?.id}
							token={token}
							hasCustomBots={bots.length > 0}
							data={panelData}
							conversations={panelConversations}
							openConversationId={railCurrent ?? openRoll}
							route={route}
							rollingConversationIds={panelRolls}
							notes={panelNotes}
							additionalChecklists={panelAdditionalChecklists}
							notesError={notesError}
							onOpenTarget={(target) => {
								setGoblinSheetOpen(false);
								void openAttentionTarget(target).catch((err: unknown) =>
									console.error("open attention target failed", err));
							}}
							onOpenConversation={(id) => {
								setGoblinSheetOpen(false);
								openConversation(id);
							}}
							onOpenMessage={(conversationId, messageId) => {
								setGoblinSheetOpen(false);
								openMessage(conversationId, messageId);
							}}
							onOpenPage={(target) => {
								setGoblinSheetOpen(false);
								void openPage(target);
							}}
							onOpenNote={(id) => {
								setGoblinSheetOpen(false);
								void openNote(id);
							}}
							onOpenConversationLink={(id, historicalRolling) => {
								setGoblinSheetOpen(false);
								void openLinkedRoute({ kind: "conversation", id }, historicalRolling).catch((err: unknown) =>
									console.error("open linked chat failed", err));
							}}
							onReplyToTask={replyToTask}
							replyBlocked={shareWaits}
							onOpenProfile={() => {
								setGoblinSheetOpen(false);
								void openPanelProfile();
							}}
							onOpenBotMemory={() => {
								setGoblinSheetOpen(false);
								// oxlint-disable-next-line typescript/no-non-null-assertion -- GoblinPanel calls this only when botId, set from currentBot?.id, is defined
								void navigate({ kind: "bot", id: currentBot!.id, tab: "memory" });
							}}
						/>
					</DrawerContent>
				</Drawer>
			)}
			{sendToShare !== null && goblinSharePlugin() !== undefined && (
				<SendToSheet
					share={sendToShare}
					conversations={all.filter((chat) => !home.list.botByChatId.has(chat.id))}
					alwaysRolling={alwaysRollingShare}
					onAlwaysRollingChange={(value) => {
						setAlwaysRollingShare(value);
						saveAlwaysRollingShare(value);
					}}
					onPick={(target) => void pickShareTarget(target)}
					onClose={() => {
						setSendToShare(null);
						pendingShare.clear();
					}}
				/>
			)}
			{pendingShare.unreadable && goblinSharePlugin() !== undefined && (
				<div className="undo-toast share-error" role="alert">
					<span className="undo-message">Couldn't read the shared item. Share it again.</span>
					<button
						type="button"
						className="undo-close"
						onClick={pendingShare.dismissUnreadable}
						aria-label="Dismiss"
					>
						×
					</button>
				</div>
			)}
			{sourcesOpen && chatToolsId !== null && (
				<ThreadSourcesSheet
					key={chatToolsId}
					token={token}
					conversationId={chatToolsId}
					title={page === "rolling" ? "Little Goblin" : currentTitle}
					onClose={() => setSourcesOpen(false)}
					onOpenDraft={(name) => {
						void openAttentionTarget({ kind: "page", page: "skills", skill: name }).catch((err: unknown) =>
							console.error("open skill draft failed", err));
					}}
				/>
			)}
			{undoToast.view}
			{confirm.view}
			{convertSource !== null && convertSource === current && (
				<BotConversionDialog
					key={convertSource}
					token={token}
					conversationId={convertSource}
					title={currentTitle}
					onClose={() => setConvertSource(null)}
					onConverted={() => {
						setConvertSource((source) => source === convertSource ? null : source);
						void acted("conversations");
					}}
				/>
			)}
		</div>
		</DesktopPaneProvider>
	);
}
