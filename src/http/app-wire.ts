// Leaf by design: app/src imports these types, and the client tsconfig
// (lib DOM) typechecks every file they transitively pull — DOM's
// ReadableStream is not async-iterable, so nothing deeper may enter.

import type { Message } from "../message.ts";
import type { AppConversationSummary } from "../conversation-read.ts";
import type { AttachmentRef } from "../agent/attachments.ts";
import type { DiffLine } from "../line-diff.ts";
import type { NoteChecklist } from "../note-checklist.ts";
import type { NoteBatchAction, NoteSelection } from "../note-owner.ts";
import type { GmailMailChoice, GmailMailForm } from "../mail-mcp.ts";
import type { TaskSecretState } from "../task-secrets.ts";
import type { BrowserSigninState } from "../browser-signins.ts";
export type { ChatNotePinCandidates, ChatNotePinsView } from "../chat-note-pins.ts";

export interface AppBot {
	id: string;
	name: string;
	instructions: string;
	folder: string | null;
	model: string | null;
	thinking: string | null;
	mainConversationId: string;
	previousMainConversationIds?: string[];
	sideConversationIds: string[];
	canMoveBack: boolean;
}

export interface AppBotName {
	name: string;
}

export type AppBotPatch = {
	[K in "name" | "instructions" | "folder" | "model" | "thinking"]?: AppBot[K] | undefined;
};

export interface AppBotMemory {
	path: string | null;
	text: string | null;
	truncated?: true;
}

export interface AppBotProposal {
	id: number;
	conversationId: string;
	name: string;
	instructions: string;
	model: string | null;
	thinking: string | null;
	state: "pending" | "approved" | "declined";
	createdAt: string;
	decidedAt: string | null;
	botId: string | null;
}

export interface AppBotMoveBack {
	conversationId: string;
}

export interface AppConversationList {
	conversations: AppConversationListItem[];
	rolling: { chain: AppConversationListItem[] };
	bots: AppBot[];
}

export interface AppRollResponse {
	conversationId: string;
	rolled: boolean;
}

export interface AppConversationListItem extends AppConversationSummary {
	busy: boolean;
}

export interface AppConversationReadRequest {
	seq: number;
}

export interface AppConversationReadResponse {
	ok: true;
}

export interface AppConversationCreateRequest {
	id?: string | undefined;
	title?: string | undefined;
	botId?: string | undefined;
	memoryExcluded?: boolean | undefined;
	initialModelSettings?: AppModelSettings | undefined;
	pinnedNoteIds?: string[] | undefined;
}

export interface AppConversationCreate {
	id: string;
	title: string | null;
	createdAt: string;
}

export interface AppConversationItem {
	id: string;
	title: string | null;
}

// A branch is a fresh app conversation copied through one durable
// message — the same shape create returns, so the client navigates with
// one code path.
export type AppConversationBranch = AppConversationCreate;

export interface AppNoteCreate {
	title: string;
	body?: string | undefined;
	conversation?: string | undefined;
}

export interface AppNote {
	botId?: string | null;
	id: string;
	projectId: string | null;
	title: string;
	body: string;
	rev: number;
	stateRev: number;
	lastSource: "app" | "agent" | "rewrite" | "append" | "restore";
	pinnedAt: string | null;
	archivedAt: string | null;
	createdAt: string;
	updatedAt: string;
	lastChat?: string;
	lastChatRolling?: true;
}

export interface AppNoteSummary {
	checklist?: NoteChecklist;
	botId?: string | null;
	id: string;
	projectId: string | null;
	title: string;
	rev: number;
	stateRev: number;
	pinnedAt: string | null;
	archivedAt: string | null;
	updatedAt: string;
	preview: string;
}
export interface AppNoteList {
	notes: AppNoteSummary[];
	truncated: boolean;
	additionalChecklists?: AppNoteSummary[];
}
export interface AppNoteBatch {
	selection: NoteSelection[];
	change: NoteBatchAction;
}

export interface AppNoteVersionMeta {
	rev: number;
	source: "app" | "agent" | "rewrite" | "append" | "restore";
	conversation: string | null;
	at: string;
	bytes: number;
}
export interface AppNoteVersionList {
	versions: AppNoteVersionMeta[];
}

export interface AppNoteVersion extends AppNoteVersionMeta {
	title: string;
	body: string;
}

export interface AppNoteRewriteRequest {
	selection: string;
	instruction: string;
}
export interface AppNoteRewriteResponse {
	replacement: string;
}

export type AppReplyRating = "up" | "down";

export interface AppMessageList {
	messages: Message[];
	/** Absolute causal index of `messages[0]` in the full transcript —
	 *  mark indexes and the paging cursor are transcript-absolute, so
	 *  subtract `start` to address this page's array. */
	start: number;
	/** Set while entries older than `start` remain — feed back as
	 *  `?before=` for the next page up. */
	olderCursor: string | null;
	throughSeq?: number;
	ratings: AppRatedReply[];
	rateableMessageIds: string[];
	/** Fold pointers as transcript marks, oldest first — each renders a
	 *  pill after the message at `afterIndex` (-1 = before the first).
	 *  Indexes are transcript-absolute: `afterIndex - start` addresses
	 *  this page's array. */
	compactions: AppCompactionMark[];
}

export interface AppCompactionMark {
	boundarySeq: number;
	/** Transcript-absolute index the pill renders after: the last message
	 *  that existed when the fold ran (its created_at ≤ the row's) —
	 *  where the fold ran, not at the cut. -1 = before every message. */
	afterIndex: number;
	/** Transcript-absolute index of the first message the model still
	 *  sees verbatim after this fold — the causal cut's far side. */
	firstKeptIndex: number;
	eventsCompacted: number;
	/** Fold-time tail size; null on rows written before it was recorded. */
	tailEvents: number | null;
	tokensBefore: number;
	summary: string;
	model: string;
	createdAt: string;
}

export interface AppRatedReply {
	messageId: string;
	eventSeq: number;
	anchorSeq: number | null;
	rating: AppReplyRating;
	createdAt: string;
}

export interface AppReplyRatingList {
	ratings: AppRatedReply[];
}

export interface AppReplyRatingResponse {
	rating: AppRatedReply;
}

export type AppChatRequest =
	| {
			conversationId: string;
			message: Message;
			whenBusy?: "steer" | "followUp";
			editMessageId?: string;
	  }
	| { conversationId: string; retry: true; whenBusy?: "steer" | "followUp" }
	| { rolling: true; message: Message; whenBusy?: "steer" | "followUp" };

export type AppChatResponse =
	| { submitted: true; pendingId?: string }
	| {
			submitted: true;
			conversationId: string;
			rolled: boolean;
			pendingId?: string;
	  };

export interface AppAttachmentResponse {
	ref: AttachmentRef;
}

export interface AppStopResponse {
	stopped: boolean;
	/** True when the stopped turn's terminal delivery (history writes,
	 *  sink notifications) had settled before this response was sent —
	 *  false only when the settle wait timed out. */
	settled: boolean;
	notSent: { id: string; message: Message }[];
}

export interface AppPendingInput {
	id: string;
	mode: "steer" | "followUp";
	message: Message;
	createdAt: string;
	status: "waiting" | "notSent";
}

export interface AppPendingList {
	items: AppPendingInput[];
	removed: string[];
}

export interface SentMediaMetadata {
	sentMedia: { replyId: string; toolCallId: string };
}

export type AppConversationEvent =
	| { type: "state"; live: false }
	| { type: "state"; live: true; elapsedMs: number }
	| { type: "turn-start"; elapsedMs: number }
	| { type: "turn-end" }
	| { type: "history" }
	| { type: "pending" }
	| { type: "rewound"; messageId: string; replacedBy: string };

// Rides `metadata` of the system unlanded-progress event (design/runtime-turn.md → Unlanded-turn progress).
export interface UnlandedTurnMetadata {
	unlanded: {
		kind: "failed" | "aborted" | "interrupted";
		failure?: string;
		runId: string;
		// The reply as the wire streamed it, for display. Absent when no wire log exists or nothing was streamed.
		reply?: Message["parts"];
	};
}

// A suggestion only — nothing is written; the PATCH stays the one saver.
export interface AppSuggestTitleResponse {
	title: string;
}

export type AppCompactResponse =
	| {
			compacted: true;
			eventsCompacted: number;
			tailEvents: number;
			tokensBefore: number;
	  }
	| { compacted: false; reason: string };

export interface AppConversationPatch {
	title?: string;
	archived?: boolean;
	pinned?: boolean;
}

export interface AppSearchHit {
	conversationId: string;
	title: string | null;
	messageId: string;
	seq: number;
	role: string;
	text: string;
	createdAt: string;
}
export interface AppSearchResponse {
	hits: AppSearchHit[];
}

export interface ModelOption {
	id: string;
	name: string | null;
	releaseDate: string | null;
}

export interface ProviderModelCatalog {
	provider: string;
	models: ModelOption[];
}

export interface AppConfigView {
	model: string;
	thinking: string;
	favorites: string[];
	/** The chat picker's curated membership — null = not curated, the
	 *  picker offers the whole catalog; a list = exactly these refs, in
	 *  order, custom refs included (settings → Models owns it). */
	pickerModels: string[] | null;
	thinkingLevels: string[];
	/** The configured providers' cached model catalogs — the composer
	 *  picker's friendly names and its "All models…" list. Empty on a
	 *  cold models.dev cache; the picker still takes typed refs. */
	catalog: ProviderModelCatalog[];
}

export interface AppFavoriteToggleRequest {
	ref: string;
	on: boolean;
}

export interface AppFavoritesResponse {
	favorites: string[];
}

export interface AppConfigPatch {
	model?: string;
	thinking?: string;
}

export interface AppModelSettings {
	model: string;
	thinking: string;
}

export interface AppConfigPatchResponse extends AppConfigView {
	/** A turn is running — it keeps the model pair it admitted on; the
	 *  stored pair binds the next turn. Absent when the lane is idle. */
	appliesFrom?: "next-turn";
	/** The asked-for level clamped onto the destination model's ladder —
	 *  from = requested/effective, to = applied. Absent otherwise. */
	thinkingClamped?: { from: string; to: string };
}

export interface AppConversationMemoryView {
	memoryExcluded: boolean;
}

export interface AppConversationMemoryResponse extends AppConversationMemoryView {
	cancelled: number;
}

export interface AppTtsResponse {
	chunks: string[];
	mediaType: "audio/ogg";
}

// One rate-limit window as the codex backend reports it — the
// adapter's receipts.ts parses the headers/SSE event into this shape;
// every other consumer sees it already validated.
export interface AppQuotaWindow {
	usedPercent: number;
	windowMinutes: number | null;
	/** Unix seconds. */
	resetsAt: number | null;
}

export interface AppQuota {
	limitName: string | null;
	primary: AppQuotaWindow | null;
	secondary: AppQuotaWindow | null;
}

export interface TurnMetadata {
	model: string;
	finishReason: string;
	durationMs: number;
	/** Turn-finish instant (ISO) — how the transcript answers "how old
	 *  is this reply" live. History serves the same key on every
	 *  message from the event row's append stamp, so pre-stamp turns
	 *  and non-reply events carry it too. Absent on pre-stamp stored
	 *  metadata. */
	createdAt?: string;
	/** Turn start → the model's first streamed content token (text,
	 * reasoning, or tool input), same base as durationMs. Absent when
	 * nothing streamed and on pre-stamp history. */
	ttftMs?: number;
	forcedCompletion: "repeat" | "watchdog" | "context" | "approval" | null;
	steers?: Array<{ step: number; seq: number }>;
	usage: {
		/** Whole turn's billed prompt, summed across the tool loop's steps. */
		input: number | null;
		output: number | null;
		cacheRead: number | null;
		cacheWrite: number | null;
		/** Final step's prompt — the current window occupancy. */
		lastInput: number | null;
		lastCacheRead: number | null;
	};
	/** Itemization of the final step's prompt in serialized characters
	 *  (src/turn/itemize.ts keys); absent on pre-itemization turns. */
	promptChars?: Record<string, number>;
	/** Codex rate-limit snapshot at turn end, when the provider issued one. */
	quota?: AppQuota;
	/** Candidates that failed before `model` served (design/model.md →
	 *  Model fallback list); absent when the conversation's own model did. */
	fallbackFrom?: Array<{ ref: string; reason: string }>;
}

export interface AppContextSegment {
	key: string;
	tokens: number;
}

// The in-flight turn's window occupancy, pushed over the chat stream as
// a transient `data-context` part after each model step — the composer's
// gauge shows it while the turn runs: input drives the label and ring,
// cacheRead/input feeds the popover's cache-hit row. Transient: never
// lands in message parts or durable history; the wire log replays the
// last figure to a late joiner.
export interface AppLiveContext {
	input: number | null;
	cacheRead: number | null;
	/** Codex rate-limit snapshot while the turn runs, when issued. */
	quota?: AppQuota;
}

export interface AppContextView {
	model: string;
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	estimated: boolean;
	cacheHitRate: number | null;
	avgCacheHitRate: number | null;
	limit: number | null;
	modelLimit: number | null;
	pct: number | null;
	turns: number;
	/** Last turn's window itemization, scaled to tokens. Null on turns
	 *  without itemization metadata. */
	segments: AppContextSegment[] | null;
	/** Latest settled turn's quota receipt, when the provider issued one. */
	quota?: AppQuota;
}

// ---------- the context window view (design/app.md → Context window view) ----------

export interface AppWindowTool {
	name: string;
	description: string | null;
	/** JSON Schema of the tool input; null when the SDK's async schema
	 *  converter hadn't materialized it at capture time. */
	parameters: unknown;
}

export interface AppWindowCall {
	callId: string;
	purpose: string | null;
	model: string;
	startedMs: number;
	finishedMs: number | null;
	status: string;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	prefixRelation: string;
	sharedMessages: number;
}

/** GET /api/app/conversations/<id>/window — the newest model call's
 *  outbound prompt, captured at prepareStep and stored verbatim
 *  (window-capture.ts; media bytes stubbed to byte counts), plus the
 *  conversation's model-call lineage. Null sections: no step has run
 *  yet. Captured at the source, never reconstructed. */
export interface AppWindowView {
	/** The conversation's current model — may differ from the captured
	 *  one; the view says so instead of hiding the staleness. */
	model: string;
	capturedAt: string | null;
	capturedModel: string | null;
	steps: number | null;
	/** Serialized characters per segment — the src/turn/itemize.ts keys,
	 *  defined structurally: this file stays a leaf. */
	segments: {
		identity: number;
		environment: number;
		project: number;
		botMemory?: number;
		agentsMd: number;
		userMd: number;
		skills: number;
		toolDefs: number;
		history: number;
		toolResults: number;
	} | null;
	system: string | null;
	tools: AppWindowTool[] | null;
	/** The captured prompt as sent — PromptMessage-shaped with media bytes
	 *  stubbed to `{omitted: "bytes", count}` (window-capture.ts), so
	 *  typed loose: a stub is deliberately not a DataContent. */
	messages: unknown[] | null;
	calls: AppWindowCall[];
	toolRuns: AppWindowToolRun[];
	runs: AppWindowRun[];
	callCount: number;
	toolRunCount: number;
	nowMs: number;
}

export interface AppWindowToolRun {
	toolCallId: string;
	runId: string;
	name: string;
	state: string;
	beganMs: number;
	settledMs: number | null;
	modelCallId: string | null;
}

export interface AppWindowRun {
	runId: string;
	startedMs: number;
	finishedMs: number | null;
	status: string;
	resumedFrom: string | null;
}

export interface AppProgramCandidate {
	name: string;
	charter: string;
	cron: string | null;
	maxLatenessMinutes: number | null;
	hook: boolean;
	mailFilter: string | null;
	runMode: "chat" | "fresh";
}

/** One field an update proposal changes. `lines` is a line diff (unchanged
 *  runs collapsed to gaps) for long text; null for single-line fields. */
export interface AppProgramChange {
	field: keyof AppProgramCandidate;
	label: string;
	before: string;
	after: string;
	lines: DiffLine[] | null;
}

export interface AppProgramProposal {
	id: number;
	kind: "create" | "update";
	targetId: number | null;
	target: string;
	state: "pending" | "approved" | "rejected" | "superseded";
	createdAt: string;
	decidedAt: string | null;
	decidedBy: string | null;
	activatedId: number | null;
	candidate: AppProgramCandidate | null;
	/** Update proposals: fields that differ from the program the proposal
	 *  was staged against. null on creates and when that base is gone. */
	changes: AppProgramChange[] | null;
}

export interface AppMailDraft {
	id: number;
	from?: string;
	draftVersion?: string;
	sendCheck?: string;
	to: string[];
	cc: string[];
	subject: string;
	body: string;
	replyToId: string | null;
	target: string;
	status: "pending" | "sending" | "sent" | "cancelled" | "expired";
	createdAt: string;
	expiresAt: string;
	decidedAt: string | null;
	decidedBy: string | null;
	sentId: string | null;
}

export type AppMailApprovalDetail = Omit<AppMailDraft, "body">;

export interface AppApprovalsResponse {
	programs: AppProgramProposal[];
	mail: AppMailDraft[];
	bots: AppBotProposal[];
	actions: AppActionRequest[];
	workingActions: number[];
	/** IANA zone the scheduler evaluates crons in — cards show it. */
	serverTimeZone: string;
}

export type AppAttentionPage = "programs" | "memory" | "skills" | "delegations";
export type AppTaskSecretDecision =
	| { action: "submit"; value: string }
	| { action: "dismiss" }
	| { action: "list" }
	| { action: "choose"; candidateId: string };
export type AppTaskSecretResponse = { state: TaskSecretState; candidates?: { id: string | null; title: string }[] };
export type AppTaskSecretWrongChat = { code: "other-chat"; error: string };
export type AppBrowserSigninCandidate = { id: string; title: string; username: string; hasTotp: boolean };
export type AppBrowserSigninResponse = {
	id: string;
	state: BrowserSigninState;
	stage: "password" | "totp";
	pageOrigin: string;
	actionOrigin: string;
	candidates: AppBrowserSigninCandidate[];
	reason: string | null;
	saved: "saved" | "failed" | null;
};
export type AppBrowserSigninUpdate = {
	parentConversationId: string;
	desktop: string;
	childConversationId: string;
	state: BrowserSigninState;
	version: string;
};
export type AppBrowserSigninUpdatesResponse = { updates: AppBrowserSigninUpdate[] };
export type AppBrowserSigninWrongChat = { code: "other-chat"; error: string };
export type AppAttentionTarget =
	| { kind: "page"; page: AppAttentionPage; skill?: string }
	| { kind: "conversation"; conversationId: string };

/** One cause of blocked memory saves, with what the operator needs to decide. */
export interface AppAttentionMemoryCause {
	/** The stored error text; the key that scopes Try again / Drop them. */
	error: string | null;
	count: number;
	conversations: { conversationId: string | null; name: string | null; count: number }[];
	/** What to do about this kind of error. */
	fix: string;
}

export interface AppAttentionItem {
	id: string;
	kind:
		| "program-approval"
		| "bot-approval"
		| "mail-approval"
		| "action-approval"
		| "memory-blocked"
		| "memory-outage"
		| "memory-recall"
		| "skill-proposal"
		| "delegation-input"
		| "task-secret"
		| "browser-signin"
		| "hand-screen"
		| "ask";
	title: string;
	detail: string;
	createdAt: string | null;
	conversationId: string | null;
	childConversationId?: string;
	desktop?: string;
	target: AppAttentionTarget;
	/** Only on `memory-blocked` items. */
	memory?: AppAttentionMemoryCause;
}

export interface AppAttentionResponse {
	items: AppAttentionItem[];
	unavailable: string[];
	screens?: AppHandScreen[];
}

export interface AppBusyConversation {
	id: string;
	title: string | null;
	parentId: string | null;
	rolling: boolean;
}

export interface AppPost {
	id: number;
	title: string | null;
	text: string;
	createdAt: string;
	conversation: { id: string; rolling: boolean } | null;
}

export interface AppActivityResponse {
	busy: AppBusyConversation[];
	otherBusy: number;
	posts: AppPost[];
}

export interface AppPostsResponse {
	posts: AppPost[];
	more: boolean;
}

export interface AppApprovalDecisionResponse {
	status:
		| "activated"
		| "done"
		| "failed"
		| "uncertain"
		| "declined"
		| "rejected"
		| "refused"
		| "needs-public-url"
		| "gone"
		| "settled"
		| "busy"
		| "stale-form"
		| "stale-draft"
		| "not-yours"
		| "expired"
		| "cancelled"
		| "sent"
		| "retry"
		| "unknown"
		| "conflict";
	message: string;
	outcome?: unknown;
	/** One authenticated reveal for a newly granted webhook URL. Never
	 *  persisted or repeated by a later GET. */
	hookUrl?: string;
	programId?: number;
}

export type AppMailDecisionInput =
	| { action: "send"; draftVersion?: string }
	| { action: "cancel" }
	| { action: "answer"; formId: string; choice: GmailMailChoice };

export type AppMailDecisionResponse = AppApprovalDecisionResponse | {
	status: "form";
	message: string;
	formId: string;
	form: GmailMailForm;
	hookUrl?: never;
	programId?: never;
};

export interface AppProgramView {
	id: number;
	name: string;
	charter: string;
	cron: string | null;
	maxLatenessMinutes: number | null;
	hasHook: boolean;
	mailFilter: string | null;
	enabled: boolean;
	target: string;
	lastRun: string | null;
	nextRun: string | null;
	lastSkippedAt: string | null;
	lastSkipReason: string | null;
}

export interface AppReminderItem {
	id: number;
	kind: "once" | "repeating";
	conversationId: string;
	text: string;
	at: string;
	cron: string | null;
	until: string | null;
	everyDays: number | null;
	everyWeeks: number | null;
}

export interface AppRemindersResponse {
	reminders: AppReminderItem[];
	serverTimeZone: string;
}

export interface AppShapeItem {
	id: string;
	name: string;
	version: number;
	savedVersion: number;
	createdAt: string;
	updatedAt: string;
}

export interface AppShapeSaveRequest {
	saves: Record<string, unknown>[];
	createdAt: string;
	screen: string;
	seq: number;
}

export interface AppShapesResponse {
	shapes: AppShapeItem[];
}

export interface AppShapeResponse extends AppShapeItem {
	page: string;
	pageVersion: number;
	data: Record<string, unknown>;
	saved: Record<string, unknown>;
	images: Record<string, string>;
}

export interface AppShapeSavedResponse {
	savedVersion: number;
	tooBig: string | null;
}

export interface AppShapeRemovedResponse {
	removed: string;
}

export interface AppReminderCancelResponse {
	cancelled: number;
}

export interface AppProgramMutationResponse {
	status: "updated" | "proposal" | "deleted" | "rotated" | "error";
	message: string;
	program?: AppProgramView;
	proposalId?: number;
	/** One authenticated reveal for a direct hook rotation. Never
	 *  persisted or repeated by a later GET. */
	hookUrl?: string;
}

export interface AppPushSubscriptionView {
	endpointHash: string;
	userAgent: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface AppPushSubscriptionRequest {
	endpoint: string;
	expirationTime?: number | null;
	keys: {
		p256dh: string;
		auth: string;
	};
}

export interface AppPushStatus {
	configured: boolean;
	subscriptions: AppPushSubscriptionView[];
}

export interface AppPushPublicKeyResponse {
	publicKey: string;
}

export interface AppPushRegisterResponse {
	endpointHash: string;
}

export interface AppPushUnregisterResponse {
	removed: boolean;
}

export interface AppAndroidPushStatus {
	configured: boolean;
	registered: boolean;
}

export interface AppAndroidPushRegistration {
	installationId: string;
	token: string;
}

export const DESKTOP_STREAM_CLOSE = {
	controlEnded: 4001,
	noLiveView: 4002,
	refused: 4003,
} as const;

export type AppDesktopController = "agent" | "operator" | null;

export interface AppDesktopChild {
	id: string;
	status: "queued" | "running" | "done" | "needs-input" | "failed" | "stopped";
}

export interface AppDesktopView {
	name: string;
	controller: AppDesktopController;
	child: AppDesktopChild | null;
}

export type AppDesktopControlRequest =
	| { action: "take" }
	| { action: "return"; child?: string };

export interface AppDesktopTicketRequest {
	mode: "view" | "control";
}

export interface AppDesktopTicket {
	ticket: string;
}

export interface AppHandScreenSummary {
	sessionId: string;
	state: "asking" | "active" | "paused";
	cause: null;
}

export interface AppHandScreen {
	sessionId: string;
	handId: string;
	handName: string;
	conversationId: string;
	state: "asking" | "active" | "paused" | "ended";
	reason: string;
	cause: string | null;
	toolCallId: string | null;
	createdAt: string;
}

export interface AppHand {
	id: string;
	name: string;
	os: string;
	online: boolean;
	user: string | null;
	connectedAt: string | null;
	pairingId: string | null;
	screen?: AppHandScreenSummary | null;
}

export interface AppHandsResponse {
	configured: boolean;
	hands: AppHand[];
}

export interface AppHandScreenDecisionResponse {
	ok: true;
	state: "asking" | "active" | "paused" | "ended";
}

export interface AppHandCodeResponse {
	command: string;
	expiresAt: string;
	pairingId: string;
}

export interface AppActionRequest {
	id: number;
	conversationId: string;
	conversationTitle: string | null;
	tool: string;
	args: unknown;
	target: unknown | null;
	origins: string[];
	key: string | null;
	state: string;
	createdAt: string;
	outcome?: unknown;
}

export interface AppActionDecisionResponse {
	status: "settled" | "gone" | "expired" | "done" | "failed" | "uncertain" | "stopped" | "declined" | "mismatch";
	outcome?: unknown;
}

export interface AppPromptInput {
	key: string;
	label: string;
	group: string;
	text: string | null;
	sha256: string | null;
	trust: "trusted" | "untrusted";
	origins: string[];
}

export interface AppPromptInputsResponse {
	inputs: AppPromptInput[];
	allTrusted: boolean;
}

export interface AppPromptInputTrustRequest {
	key: string;
	sha256: string;
}

export interface AppPromptInputTrustResponse {
	status: "trusted" | "changed" | "gone" | "unreadable";
}

export interface AppPromptInputsSummary {
	untrusted: number;
	total: number;
}

export interface AppStartupNavigationTiming {
	type: string;
	deliveryType: string;
	workerStart: number;
	fetchStart: number;
	requestStart: number;
	responseStart: number;
	responseEnd: number;
	domInteractive: number;
	domContentLoadedEventEnd: number;
	loadEventEnd: number;
	transferSize: number;
}

export interface AppStartupResourceTiming {
	name: string;
	startTime: number;
	workerStart: number;
	responseEnd: number;
	transferSize: number;
}

export interface AppStartupTiming {
	kind: "load" | "resume";
	bootAt: number;
	wallAt: number;
	reportedAt: number;
	hiddenMs: number | null;
	controlled: boolean;
	visibility: string;
	connection: string | null;
	navigation: AppStartupNavigationTiming | null;
	resources: AppStartupResourceTiming[];
}
