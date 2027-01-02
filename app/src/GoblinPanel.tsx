import { headOf } from "../../src/text-head.ts";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { BookOpen, Brain, Check, Clock, FileText, List } from "lucide-react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { AppAttentionTarget, AppConversationListItem, AppNoteSummary, AppPost } from "../../src/http/app-wire.ts";
import type { AppPageKey } from "../../src/http/app-routes.ts";
import type { Route } from "./routing.ts";
import type { OperatorDelegationItem } from "../../src/http/operator-wire.ts";
import { PanelTodos } from "./PanelTodos.tsx";
import { TaskDetail, useTaskActions } from "./TaskDetail.tsx";
import type { TaskDetailReplyInput } from "./TaskDetail.tsx";
import { GoblinAvatar } from "./GoblinAvatar.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { capitalized, PanelSection, relTime, ts, yearIfOther } from "./opsShared.tsx";
import { executionStatus, runSummary, scheduleLabel } from "./ProgramsView.tsx";
import { scheduleWords } from "./RemindersSection.tsx";
import type { useGoblinActivity } from "./useGoblinActivity.ts";
import { flatLine, flatTitle } from "./flatText.ts";
import { newestFirst } from "./homeList.ts";
import { ApiError, getBotMemory, getMemoryDocument, listMemoryDocuments } from "./api.ts";

export type ActivityData = ReturnType<typeof useGoblinActivity>;
type GoblinPanelTab = "activity" | "memory" | "library";

const TAB_KEY = "goblin.panelTab";
const ACTIVE = new Set<OperatorDelegationItem["status"]>(["starting", "running", "needs_input"]);
const FINISHED = new Set<OperatorDelegationItem["status"]>(["done", "failed", "stopped"]);
const ACTIVITY_ROWS = 8;
const SCHEDULED_ROWS = 8;
const SCHEDULED_SHOWN = 2;
const LIBRARY_ROWS = 6;
const NEEDS_ROWS = 3;

function loadTab(): GoblinPanelTab {
	try {
		const value = localStorage.getItem(TAB_KEY);
		return value === "memory" || value === "library" ? value : "activity";
	} catch {
		return "activity";
	}
}

function saveTab(value: GoblinPanelTab): void {
	try {
		localStorage.setItem(TAB_KEY, value);
	} catch {
		return;
	}
}

const OPEN_KEY = "goblin.panelOpen";

export function loadPanelOpen(): boolean {
	try {
		return localStorage.getItem(OPEN_KEY) !== "false";
	} catch {
		return true;
	}
}

export function savePanelOpen(open: boolean): void {
	try {
		localStorage.setItem(OPEN_KEY, String(open));
	} catch {
		return;
	}
}

export function goblinStatusText(working: number): string {
	if (working <= 0) return "Idle";
	return `Working · ${working} ${working === 1 ? "job" : "jobs"}`;
}

export function GoblinProfileHeader({ page, working, onPage, onSettings, onMain }: {
	page: "settings" | "status" | "memory" | "skills" | "log";
	working: number;
	onPage: (page: AppPageKey) => void;
	onSettings: () => void;
	onMain: () => void;
}) {
	const pages = ["status", "memory", "skills", "log"] as const;
	return (
		<div className="goblin-profile-header">
			<GoblinAvatar size="md" working={working > 0} />
			<strong>Little Goblin</strong>
			<span>{goblinStatusText(working)}</span>
			<a className="addbtn" href="/app/rolling" onClick={(event) => {
				if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
				event.preventDefault();
				onMain();
			}}>Open main chat</a>
			<nav aria-label="Little Goblin's profile">
				<a href="/app/b/little-goblin" aria-current={page === "settings" ? "page" : undefined} onClick={(event) => {
					if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
					event.preventDefault(); onSettings();
				}}>Settings</a>
				{pages.map((key) => (
					<a
						key={key}
						href={`/app/${key}`}
						aria-current={page === key ? "page" : undefined}
						onClick={(event) => {
							if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
							event.preventDefault();
							onPage(key);
						}}
					>
						{key[0]?.toUpperCase()}{key.slice(1)}
					</a>
				))}
			</nav>
		</div>
	);
}

export interface GoblinPanelProps {
	data: ActivityData;
	conversations?: readonly AppConversationListItem[];
	openConversationId?: string | null;
	route?: Route;
	rollingConversationIds?: readonly string[];
	notes: AppNoteSummary[] | null;
	additionalChecklists?: AppNoteSummary[] | null | undefined;
	notesError?: boolean;
	botName?: string | undefined;
	botId?: string | undefined;
	token?: string | null;
	hasCustomBots?: boolean;
	variant: "column" | "sheet";
	onOpenTarget(target: AppAttentionTarget): void;
	onOpenConversation(id: string): void;
	onOpenMessage(conversationId: string, messageId: string): void;
	onOpenPage(page: AppPageKey): void;
	onOpenNote(id: string): void;
	onOpenProfile: () => void;
	onOpenBotMemory?(): void;
	onOpenConversationLink?(id: string, historicalRolling?: boolean): void;
	onReplyToTask?(input: TaskDetailReplyInput): Promise<boolean | void> | boolean | void;
	replyBlocked?: boolean;
}

interface PanelRowData {
	key: string;
	label: string;
	detail: string;
	action?: () => void;
}

export interface ActivityItem {
	key: string;
	at: number;
	label: string;
	detail: string;
	time: string;
	iso: string | null;
	tone: "working" | "needs" | "failed" | "quiet" | "done";
	kind?: "program" | "post";
	body?: string;
	action?: () => void;
	subagents?: ActivityItem[];
	expandedInitially?: boolean;
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export function activityTime(iso: string, now = Date.now()): string {
	const timestamp = Date.parse(iso);
	if (Number.isNaN(timestamp)) return "";
	if (now - timestamp < 24 * 60 * 60 * 1000) return relTime(iso, now);
	return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric", ...yearIfOther(timestamp, now) });
}

function at(iso: string | null): number {
	if (iso === null) return 0;
	const t = Date.parse(iso);
	return Number.isNaN(t) ? 0 : t;
}

export function PanelRow({ row, icon }: { row: PanelRowData; icon?: ReactNode }) {
	const body = (
		<>
			{icon !== undefined && <span className="activity-tile scheduled-tile" aria-hidden="true">{icon}</span>}
			<strong>{row.label}</strong>
			<span>{row.detail}</span>
		</>
	);
	const className = icon === undefined ? "goblin-panel-row" : "goblin-panel-row tiled";
	if (row.action === undefined) return <div className={className}>{body}</div>;
	return (
		<button type="button" className={className} onClick={row.action}>
			{body}
		</button>
	);
}

function ActivityTile({ row }: { row: ActivityItem }) {
	const busy = row.tone === "working" || row.tone === "needs" || row.tone === "failed";
	const Icon = row.kind === "post" ? FileText : row.kind === "program" ? Clock : Check;
	return (
		<span className="activity-tile" aria-hidden="true">
			{busy
				? <span className={`mark mark-${row.tone}`}>{row.tone === "needs" ? "!" : null}</span>
				: <span className="activity-icon" data-tone={row.tone}><Icon size={17} strokeWidth={1.7} /></span>}
		</span>
	);
}

export function ActivityRow({ row }: { row: ActivityItem }) {
	const [expanded, setExpanded] = useState(row.expandedInitially ?? true);
	const [open, setOpen] = useState(false);
	const listId = useId();
	const bodyId = useId();
	const time = row.iso === null
		? <span className="activity-time">{row.time}</span>
		: <time className="activity-time" dateTime={row.iso} title={ts(row.iso)}>{row.time}</time>;
	const children = (
		<>
			<ActivityTile row={row} />
			<strong>{row.label}</strong>
			<span className="activity-detail">{row.detail}</span>
			{time}
		</>
	);
	const className = `goblin-panel-row activity-row${row.kind === "post" ? " goblin-panel-post" : ""}${row.tone === "failed" ? " activity-failed" : ""}`;
	if (row.body !== undefined) {
		return (
			<div className="activity-row-wrap">
				<button type="button" className={className} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)}>
					{children}
				</button>
				<div id={bodyId} className="activity-body" hidden={!open}>
					<p>{row.body}</p>
					{row.action !== undefined && <button type="button" className="link" onClick={row.action}>Open chat</button>}
				</div>
			</div>
		);
	}
	const body = row.action === undefined
		? <div className={className}>{children}</div>
		: <button type="button" className={className} onClick={row.action}>{children}</button>;
	return (
		<div className="activity-row-wrap">
			<div className="activity-row-main">
				{body}
				{row.subagents && row.subagents.length > 0 && (
					<button
						type="button"
						className="activity-expand"
						aria-expanded={expanded}
						aria-controls={listId}
						aria-label={`Subagents of ${row.label}`}
						onClick={() => setExpanded((value) => !value)}
					>›</button>
				)}
			</div>
			{row.subagents && row.subagents.length > 0 && (
				<div id={listId} className="activity-subagents" hidden={!expanded}>
					{row.subagents.map((subagent) => <ActivityRow key={subagent.key} row={subagent} />)}
				</div>
			)}
		</div>
	);
}

export function byDay(rows: readonly ActivityItem[], now = Date.now()): Array<{ title: string; rows: ActivityItem[] }> {
	const today = new Date(now);
	const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
	const startOfYesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
	return [
		{ title: "Today", rows: rows.filter((row) => row.at >= startOfToday) },
		{ title: "Yesterday", rows: rows.filter((row) => row.at >= startOfYesterday && row.at < startOfToday) },
		{ title: "Earlier", rows: rows.filter((row) => row.at < startOfYesterday) },
	].filter((group) => group.rows.length > 0);
}

export interface ActivityOpeners {
	onOpenConversation(id: string): void;
	onOpenMessage(conversationId: string, messageId: string): void;
	onOpenPage(page: AppPageKey): void;
}

export interface ActivityRows {
	running: ActivityItem[];
	otherBusy: number;
	finished: ActivityItem[];
	thisChat: ActivityItem | null;
}

export function activityRows(
	data: ActivityData,
	posts: readonly AppPost[],
	open: ActivityOpeners,
	conversations: readonly AppConversationListItem[] = [],
	openConversationId: string | null = null,
	rollingConversationIds: readonly string[] = [],
): ActivityRows {
	const delegations = data.delegations ?? [];
	const conversationsById = new Map(conversations.map((conversation) => [conversation.id, conversation]));
	const busyConversationIds = new Set((data.activity?.busy ?? []).map((conversation) => conversation.id));
	const rollingIds = new Set([
		...rollingConversationIds,
		...(data.activity?.busy ?? []).filter((conversation) => conversation.rolling).map((conversation) => conversation.id),
	]);
	const topParent = (conversation: AppConversationListItem): AppConversationListItem | null => {
		let current = conversation;
		const seen = new Set<string>();
		while (current.parentId !== null) {
			if (seen.has(current.id)) return null;
			seen.add(current.id);
			const parent = conversationsById.get(current.parentId);
			if (!parent) return null;
			current = parent;
		}
		return current;
	};
	const chatLabel = (conversation: AppConversationListItem, fallback: string): string =>
		flatTitle(conversation.title) ?? (headOf(flatLine(conversation.preview), 60) || fallback);
	const subagentItem = (conversation: AppConversationListItem): ActivityItem => ({
		key: `subagent:${conversation.id}`,
		at: at(conversation.updatedAt),
		label: chatLabel(conversation, "Subagent"),
		detail: "",
		time: conversation.busy || busyConversationIds.has(conversation.id) ? "now" : activityTime(conversation.updatedAt),
		iso: conversation.busy || busyConversationIds.has(conversation.id) ? null : conversation.updatedAt,
		tone: conversation.busy || busyConversationIds.has(conversation.id)
			? "working"
			: (data.attention ?? []).some((item) => item.conversationId === conversation.id)
			? "needs"
			: "done",
		action: () => open.onOpenConversation(conversation.id),
	});
	const childGroups = new Map<string, AppConversationListItem[]>();
	for (const conversation of conversations) {
		if (conversation.parentId === null) continue;
		const parent = topParent(conversation);
		if (!parent) continue;
		const children = childGroups.get(parent.id) ?? [];
		children.push(conversation);
		childGroups.set(parent.id, children);
	}
	for (const children of childGroups.values()) {
		children.sort((left, right) =>
			Number(right.busy || busyConversationIds.has(right.id)) -
				Number(left.busy || busyConversationIds.has(left.id)) ||
			at(right.updatedAt) - at(left.updatedAt)
		);
	}
	const busyByParent = new Map<string, AppConversationListItem[]>();
	for (const busy of data.activity?.busy ?? []) {
		if (busy.parentId === null) continue;
		const child = conversationsById.get(busy.id);
		if (!child) continue;
		const parent = topParent(child);
		if (!parent) continue;
		const group = busyByParent.get(parent.id) ?? [];
		group.push(child);
		busyByParent.set(parent.id, group);
	}
	const parentRows = new Map<string, ActivityItem>();
	for (const [parentId, children] of busyByParent) {
		const parent = conversationsById.get(parentId);
		const busyParent = parent?.busy === true ||
			(data.activity?.busy ?? []).some((row) => row.id === parentId);
		const parentRow: ActivityItem = {
			key: `chat:${parentId}`,
			at: Number.POSITIVE_INFINITY,
			label: parent === undefined || rollingIds.has(parentId) ? "Little Goblin" : chatLabel(parent, "Untitled"),
			detail: busyParent
				? `Replying · ${children.length} subagent${children.length === 1 ? "" : "s"}`
				: `Waiting on ${children.length} subagent${children.length === 1 ? "" : "s"}`,
			time: "now",
			iso: null,
			tone: "working",
			action: parent === undefined || rollingIds.has(parentId)
				? () => open.onOpenPage("rolling")
				: () => open.onOpenConversation(parent.id),
			subagents: children.map(subagentItem),
		};
		parentRows.set(parentId, parentRow);
	}
	const openDelegation = (d: OperatorDelegationItem) => () =>
		d.appConversation !== null
			? open.onOpenConversation(d.appConversation)
			: open.onOpenPage("delegations");
	const busyRows: ActivityItem[] = (data.activity?.busy ?? [])
		.filter((conversation) => conversation.parentId === null)
		.map((c) => {
			const conv = conversationsById.get(c.id);
			const parentRow = parentRows.get(c.id);
			return {
			key: `chat:${c.id}`,
			at: Number.POSITIVE_INFINITY,
			label: c.rolling
				? "Little Goblin"
				: conv !== undefined
				? chatLabel(conv, "Untitled")
				: oneLine(c.title ?? "Untitled"),
			detail: parentRow?.detail ?? "Replying",
			time: "now",
			iso: null,
			tone: "working",
				action: c.rolling || rollingIds.has(c.id)
					? () => open.onOpenPage("rolling")
					: () => open.onOpenConversation(c.id),
			...(parentRow?.subagents === undefined
				? {}
				: { subagents: parentRow.subagents }),
			};
		})
	for (const [parentId, row] of parentRows) {
		if (!(data.activity?.busy ?? []).some((busy) => busy.id === parentId)) busyRows.push(row);
	}
	const openConversation = openConversationId === null ? null : conversationsById.get(openConversationId) ?? null;
	const openParent = openConversation === null ? null : topParent(openConversation);
	const openRunning = openParent === null ? undefined : busyRows.find((row) => row.key === `chat:${openParent.id}`);
	const thisChat = openParent && (childGroups.get(openParent.id)?.length ?? 0) > 0
		? {
				key: `this-chat:${openParent.id}`,
				at: 0,
				label: rollingIds.has(openParent.id) ? "Little Goblin" : chatLabel(openParent, "Untitled"),
				detail: openRunning?.detail ?? "",
				time: openRunning?.time ?? "",
				iso: null,
				tone: openRunning?.tone ?? ("quiet" as const),
				action: rollingIds.has(openParent.id)
					? () => open.onOpenPage("rolling")
					: () => open.onOpenConversation(openParent.id),
				subagents: (childGroups.get(openParent.id) ?? []).map(subagentItem),
				expandedInitially: true,
			}
		: null;
	const activeRows: ActivityItem[] = delegations
		.filter((d) => ACTIVE.has(d.status))
		.map((d): ActivityItem => ({
			key: `delegation:${d.id}`,
			at: at(d.createdAt),
			label: oneLine(d.name) || "Untitled",
			detail: `${d.harness} · ${d.status === "needs_input" ? "needs input" : d.status}`,
			time: activityTime(d.createdAt),
			iso: d.createdAt,
			tone: d.status === "needs_input" ? "needs" : "working",
			action: openDelegation(d),
		}))
		.sort((a, b) => b.at - a.at);
	const finishedRows: ActivityItem[] = [
		...delegations
			.filter((d) => FINISHED.has(d.status))
			.map((d): ActivityItem => ({
				key: `finished:${d.id}`,
				at: at(d.finishedAt ?? d.createdAt),
				label: oneLine(d.name) || "Untitled",
				detail: `${d.harness} · ${d.status}`,
				time: activityTime(d.finishedAt ?? d.createdAt),
				iso: d.finishedAt ?? d.createdAt,
				tone: d.status === "failed" ? "failed" : "quiet",
				action: openDelegation(d),
			})),
		...(data.programs ?? []).flatMap((p): ActivityItem[] => {
			const run = p.recentRuns?.[0];
			const latest = run && (p.lastRun === null || run.startedAt >= p.lastRun) ? run : null;
			const iso = latest?.updatedAt ?? p.lastRun;
			if (iso === null) return [];
			const summary = latest && (latest.status === "starting" || latest.status === "submitted"
				? executionStatus(latest)
				: runSummary(latest));
			const notice = latest?.status === "turn_completed" && latest.outcome === "needs_operator"
				? latest.notice ?? null
				: null;
			return [{
				key: `program:${p.id}`,
				at: at(iso),
				label: oneLine(p.name),
				detail: summary?.label ?? "Program triggered",
				time: activityTime(iso),
				iso,
				tone: summary?.problem ? "failed" : "quiet",
				kind: "program",
				action: notice === null
					? () => open.onOpenPage("programs")
					: () => open.onOpenMessage(notice.conversationId, notice.messageId),
			}];
		}),
		...posts.map((post): ActivityItem => {
			const source = post.conversation;
			return {
				key: `post:${post.id}`,
				at: at(post.createdAt),
				label: post.title ?? headOf(flatLine(post.text.split("\n")[0] ?? ""), 80),
				detail: post.title === null ? "Post" : oneLine(post.text),
				body: post.text,
				time: activityTime(post.createdAt),
				iso: post.createdAt,
				tone: "quiet",
				kind: "post",
				...(source === null
					? {}
					: {
							action: source.rolling
								? () => open.onOpenPage("rolling")
								: () => open.onOpenConversation(source.id),
						}),
			};
		}),
	].sort((a, b) => b.at - a.at);
	return {
		running: [
			...busyRows.filter((row) => thisChat === null || row.key !== `chat:${openParent?.id ?? ""}`),
			...activeRows,
		],
		otherBusy: data.activity?.otherBusy ?? 0,
		finished: finishedRows,
		thisChat,
	};
}

export function otherBusyRow(otherBusy: number): ActivityItem {
	return {
		key: "other",
		at: 0,
		label: `Working in ${otherBusy} other ${otherBusy === 1 ? "chat" : "chats"}`,
		detail: "outside the app",
		time: "now",
		iso: null,
		tone: "working",
	};
}

export function GoblinPanel(props: GoblinPanelProps) {
	return <GoblinPanelContent key={props.botId ?? ""} {...props} />;
}

function GoblinPanelContent(props: GoblinPanelProps) {
	const actions = useTaskActions(props.token ?? null);
	const { data } = props;
	const [tab, setTab] = useState<GoblinPanelTab>(loadTab);
	const [botMemory, setBotMemory] = useState<{ path: string | null; text: string | null } | null>(null);
	const [botMemoryError, setBotMemoryError] = useState<string | null>(null);
	const [hindsight, setHindsight] = useState<{ id: string; text: string }[] | null>(null);
	const [selectedTodo, setSelectedTodo] = useState<{
		noteId: string;
		offset: number | null;
		summary?: AppNoteSummary;
	} | null>(null);
	const [todosExpanded, setTodosExpanded] = useState(false);
	const panelRef = useRef<HTMLDivElement | null>(null);
	const returnFocusRef = useRef<{ noteId: string; offset: number | null } | null>(null);
	const hadDetailRef = useRef(false);
	useEffect(() => {
		if (tab !== "memory") return;
		let active = true;
		setBotMemoryError(null);
		const failed = (err: unknown) => {
			if (!active) return;
			setBotMemoryError(err instanceof ApiError && err.status === 503 ? `${capitalized(err.message)}.` : "Couldn't load memory.");
		};
		if (props.botId !== undefined) {
			setBotMemory(null);
			void getBotMemory(props.token ?? null, props.botId).then((value) => { if (active) setBotMemory(value); }, failed);
		} else {
			setHindsight(null);
			void listMemoryDocuments(props.token ?? null, { limit: 5 }).then(async (result) => {
				const documents = await Promise.all(result.items.map(async (item) => {
					const detail = await getMemoryDocument(props.token ?? null, item.id);
					return { id: item.id, text: detail.originalText ?? detail.facts.map((fact) => fact.text).join("\n") };
				}));
				if (active) setHindsight(documents);
			}).catch(failed);
		}
		return () => { active = false; };
	}, [props.botId, props.token, tab]);
	const selectTab = (value: string | null) => {
		if (value !== "activity" && value !== "memory" && value !== "library") return;
		setTab(value);
		saveTab(value);
	};

	const all = activityRows(
		data,
		data.activity?.posts ?? [],
		props,
		props.conversations ?? [],
		props.openConversationId ?? null,
		props.rollingConversationIds ?? [],
	);
	const otherBusy = all.otherBusy;
	const running = all.running.slice(0, ACTIVITY_ROWS - (otherBusy > 0 ? 1 : 0));
	const finished = all.finished.slice(
		0,
		Math.max(0, ACTIVITY_ROWS - running.length - (otherBusy > 0 ? 1 : 0)),
	);
	const activityHidden = running.length < all.running.length || finished.length < all.finished.length;

	const reminderZone = data.serverTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const scheduledRows: Array<PanelRowData & { sortAt: number; paused: boolean }> = [
		...(data.programs ?? []).map((p) => ({
			key: `program:${p.id}`,
			label: p.name,
			detail: p.enabled
				? `${scheduleLabel(p, data.serverTimeZone)}${p.nextRun !== null ? ` · next ${ts(p.nextRun, data.serverTimeZone)}` : ""}`
				: "paused",
			action: () => props.onOpenPage("programs"),
			sortAt: p.enabled ? at(p.nextRun) || Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER,
			paused: !p.enabled,
		})),
		...(data.reminders ?? []).map((item) => {
			const schedule = item.cron === null ? null : scheduleWords(item, at(item.at), reminderZone).main;
			return {
				key: `reminder:${item.id}`,
				label: oneLine(item.text) || "Reminder",
				detail: `Reminder · ${schedule === null ? "" : `${schedule} · `}next ${ts(item.at, reminderZone)}`,
				action: () => props.onOpenPage("programs"),
				sortAt: at(item.at) || Number.MAX_SAFE_INTEGER,
				paused: false,
			};
		}),
	].sort((a, b) => {
		if (a.paused !== b.paused) return a.paused ? 1 : -1;
		return a.sortAt - b.sortAt;
	});
	const [allScheduled, setAllScheduled] = useState(false);
	const scheduled = scheduledRows.slice(0, allScheduled ? SCHEDULED_ROWS : SCHEDULED_SHOWN);
	const moreScheduled = Math.min(scheduledRows.length, SCHEDULED_ROWS) - SCHEDULED_SHOWN;
	const scheduledError = data.programsError === true && data.remindersError === true
		? "Couldn't load programs or reminders."
		: data.programsError === true
			? "Couldn't load programs."
			: data.remindersError === true
				? "Couldn't load reminders."
				: null;

	const noteOrder = (a: AppNoteSummary, b: AppNoteSummary) =>
		Number(b.pinnedAt !== null) - Number(a.pinnedAt !== null) || at(b.updatedAt) - at(a.updatedAt);
	const notes = (props.notes ?? [])
		.filter((n) => n.archivedAt === null)
		.sort(noteOrder);
	const activityNotes = props.additionalChecklists?.length
		? [...notes, ...props.additionalChecklists.filter((n) => n.archivedAt === null)].sort(noteOrder)
		: notes;
	const selectedNote = selectedTodo !== null
		? props.notes === null
			? selectedTodo.summary
			: activityNotes.find((n) => n.id === selectedTodo.noteId)
		: undefined;
	const detailOpen = selectedTodo !== null && selectedNote !== undefined;

	useEffect(() => {
		if (selectedTodo !== null && props.notes !== null && selectedNote === undefined) setSelectedTodo(null);
	}, [selectedTodo, props.notes, selectedNote]);

	useEffect(() => {
		if (detailOpen) {
			hadDetailRef.current = true;
			return;
		}
		if (!hadDetailRef.current) return;
		hadDetailRef.current = false;
		const focus = returnFocusRef.current;
		returnFocusRef.current = null;
		const root = panelRef.current;
		let target: HTMLElement | null = null;
		if (focus !== null && root !== null) {
			if (focus.offset !== null) {
				const row = [...root.querySelectorAll<HTMLElement>(".panel-todo-row")].find(
					(item) => item.dataset.noteId === focus.noteId && item.dataset.offset === String(focus.offset),
				);
				target = row?.querySelector<HTMLElement>(".panel-todo-text") ?? null;
			}
			if (target === null) {
				const list = [...root.querySelectorAll<HTMLElement>(".panel-checklist")].find(
					(item) => item.dataset.noteId === focus.noteId,
				);
				target = list?.querySelector<HTMLElement>(".panel-checklist-open") ?? null;
			}
		}
		if (target !== null) target.focus();
		else root?.querySelector<HTMLElement>('[role="tab"]')?.focus();
	}, [detailOpen]);

	const openTodoDetail = (noteId: string, offset: number | null) => {
		returnFocusRef.current = { noteId, offset };
		const summary = activityNotes.find((n) => n.id === noteId);
		setSelectedTodo({
			noteId,
			offset,
			...(summary === undefined ? {} : { summary }),
		});
	};

	if (selectedTodo !== null && selectedNote !== undefined) {
		return (
			<div ref={panelRef} className={`goblin-panel goblin-panel-${props.variant} goblin-panel-task`}>
				<TaskDetail
					key={selectedNote.id}
					note={selectedNote}
					actions={actions}
					token={props.token ?? null}
					conversations={props.conversations ?? []}
					openConversationId={props.openConversationId ?? null}
					route={props.route}
					initialSelectedOffset={selectedTodo.offset}
					sharePending={props.replyBlocked === true}
					littleGoblin={props.botId === undefined}
					onBack={() => setSelectedTodo(null)}
					onOpenNote={(id) => props.onOpenNote(id)}
					onOpenChat={(id, historicalRolling) => props.onOpenConversationLink?.(id, historicalRolling)}
					onReply={(input) => props.onReplyToTask?.(input) ?? false}
				/>
			</div>
		);
	}

	const attention = newestFirst(data.attention ?? []);
	const showNeeds = attention.length > 0 || data.attentionError;
	const name = props.botName ?? "Little Goblin";

	return (
		<div ref={panelRef} className={`goblin-panel goblin-panel-${props.variant}`}>
			<header className="goblin-panel-header">
				<button
					type="button"
					className="goblin-profile-button"
					aria-label="Bot page"
					onClick={props.onOpenProfile}
				>
					{props.botName === undefined
						? <GoblinAvatar size="lg" working={data.working > 0} />
						: <BotAvatar name={name} large />}
				</button>
				<strong>{name}</strong>
				<span className="goblin-panel-status" data-busy={data.working > 0 || undefined}>{goblinStatusText(data.working)}</span>
				{props.variant === "sheet" && <button type="button" className="goblin-panel-footer" onClick={props.onOpenProfile}>Bot page</button>}
			</header>
			<Tabs value={tab} onValueChange={selectTab}>
				<TabsList aria-label={`${name}'s work`}>
					<TabsTab value="activity" aria-label="Activity" title="Activity"><List size={17} strokeWidth={1.7} aria-hidden="true" /></TabsTab>
					<TabsTab value="memory" aria-label="Memory" title="Memory"><Brain size={17} strokeWidth={1.7} aria-hidden="true" /></TabsTab>
					<TabsTab value="library" aria-label="Library" title="Library"><BookOpen size={17} strokeWidth={1.7} aria-hidden="true" /></TabsTab>
				</TabsList>
				{showNeeds && (
					<section className="goblin-needs" aria-label="Needs you">
						<h2>
							{data.attentionError ? "Couldn't load what needs you." : `Needs you · ${attention.length}${props.hasCustomBots ? " · all bots" : ""}`}
						</h2>
						{attention.slice(0, NEEDS_ROWS).map((item) => (
							<button
								type="button"
								className="goblin-need-row"
								key={item.id}
								onClick={() => props.onOpenTarget(item.target)}
							>
								<strong>{item.title}</strong>
								<span>{item.detail}</span>
							</button>
						))}
						{attention.length > NEEDS_ROWS && (
							<button type="button" className="link" onClick={() => props.onOpenPage("attention")}>
								See all {attention.length}
							</button>
						)}
					</section>
				)}
				<TabsPanel value="activity">
					<div className="goblin-panel-rows">
						{props.notesError
							? <p className="error" role="alert">Couldn't load to-dos.</p>
							: <PanelTodos
								notes={activityNotes}
								actions={actions}
								expanded={todosExpanded}
								onExpandedChange={setTodosExpanded}
								onOpenDetail={openTodoDetail}
							/>}
						{(scheduledRows.length > 0 || scheduledError !== null) && (
							<PanelSection title={scheduledRows.length === 0 ? "Scheduled" : `${scheduledRows.length} scheduled`}>
								{scheduledError !== null && <p className="error" role="alert">{scheduledError}</p>}
								{scheduled.map((row) => (
									<PanelRow key={row.key} row={row} icon={<Clock size={17} strokeWidth={1.7} />} />
								))}
								{moreScheduled > 0 && (
									<button type="button" className="goblin-panel-footer" aria-expanded={allScheduled} onClick={() => setAllScheduled((value) => !value)}>
										{allScheduled ? "Show fewer" : `Show ${moreScheduled} more`}
									</button>
								)}
							</PanelSection>
						)}
						{all.thisChat !== null && (
							<PanelSection title="This chat">
								<ActivityRow row={all.thisChat} />
							</PanelSection>
						)}
						{(running.length > 0 || otherBusy > 0) && (
							<PanelSection title="Running">
								{running.map((row) => (
									<ActivityRow key={row.key} row={row} />
								))}
								{otherBusy > 0 && <ActivityRow row={otherBusyRow(otherBusy)} />}
							</PanelSection>
						)}
						{scheduledRows.length === 0 && scheduledError === null && <p className="empty">Nothing scheduled.</p>}
						{byDay(finished).map((group) => (
							<PanelSection key={group.title} title={group.title}>
								{group.rows.map((row) => (
									<ActivityRow key={row.key} row={row} />
								))}
							</PanelSection>
						))}
						{running.length === 0 && otherBusy === 0 && finished.length === 0 && (
							<p className="empty">Nothing running.</p>
						)}
					</div>
					<div className="goblin-panel-footer-group">
						{activityHidden && (
							<button
								type="button"
								className="goblin-panel-footer"
								onClick={() => props.onOpenPage("activity")}
							>
								See all
							</button>
						)}
						<button
							type="button"
							className="goblin-panel-footer"
							onClick={() => props.onOpenPage("programs")}
						>
							All programs
						</button>
						<button
							type="button"
							className="goblin-panel-footer"
							onClick={() => props.onOpenPage("delegations")}
						>
							All delegations
						</button>
					</div>
				</TabsPanel>
				<TabsPanel value="memory">
					{props.botId !== undefined
						? botMemoryError !== null ? <p className="empty">{botMemoryError}</p>
							: botMemory === null ? <p className="empty">Loading memory…</p>
								: botMemory.path === null ? <p className="empty">This bot has no folder, so it has no memory file.</p>
									: botMemory.text === null ? <p className="empty">No MEMORY.md yet. The bot writes it as it learns.</p>
										: <pre className="goblin-panel-memory">{botMemory.text.split("\n").slice(0, 12).join("\n")}</pre>
						: botMemoryError !== null ? <p className="empty">{botMemoryError}</p>
							: hindsight === null ? <p className="empty">Loading memory…</p>
								: hindsight.length === 0 ? <p className="empty">No memories yet.</p>
									: hindsight.map((item) => <p key={item.id} className="goblin-panel-memory-item">{item.text}</p>)}
					<div className="goblin-panel-footer-group">
						<button type="button" className="goblin-panel-footer" onClick={() => props.botId === undefined ? props.onOpenPage("memory") : props.onOpenBotMemory?.()}>
							{props.botId === undefined ? "All memories" : "Open on bot page"}
						</button>
					</div>
				</TabsPanel>
				<TabsPanel value="library">
					<div className="goblin-panel-rows">
						{notes.slice(0, LIBRARY_ROWS).map((n) => (
							<PanelRow
								key={n.id}
								row={{
									key: n.id,
									label: oneLine(n.title) || "Untitled note",
									detail: n.checklist
										? `${n.checklist.total - n.checklist.open} of ${n.checklist.total} done · ${relTime(n.updatedAt)}`
										: `note · ${relTime(n.updatedAt)}`,
									action: () => props.onOpenNote(n.id),
								}}
							/>
						))}
						{props.notesError ? (
							<p className="error" role="alert">Couldn't load notes.</p>
						) : notes.length === 0 && (
							<p className="empty">No notes yet.</p>
						)}
					</div>
					<div className="goblin-panel-footer-group">
						<button
							type="button"
							className="goblin-panel-footer"
							onClick={() => props.onOpenPage("notes")}
						>
							All notes
						</button>
						<button
							type="button"
							className="goblin-panel-footer"
							onClick={() => props.onOpenPage("files")}
						>
							Files
						</button>
					</div>
				</TabsPanel>
			</Tabs>
		</div>
	);
}
