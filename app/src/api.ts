// Wire types come from the server source (src/http/app-wire.ts) —
// never redeclared here.
//
// One client, two doors: served under /t/ it is the Telegram mini app
// and operator requests ride the initData-authed /api/* tails;
// everywhere else it is the PWA on the app channel's /api/app/*
// (bearer/trust). The chat routes exist only on the app door — a bug
// that mounts them in telegram mode fails loudly with 404, never
// silently.

import type {
	AppDesktopControlRequest,
	AppDesktopTicket,
	AppDesktopTicketRequest,
	AppDesktopView,
	AppHandCodeResponse,
	AppHandsResponse,
	AppActionRequest,
	AppApprovalDecisionResponse,
	AppActionDecisionResponse,
	AppMailApprovalDetail,
	AppMailDecisionInput,
	AppMailDecisionResponse,
	AppApprovalsResponse,
	AppAttachmentResponse,
	AppAttentionResponse,
	AppActivityResponse,
	AppPostsResponse,
	AppBot,
	AppBotPatch,
	AppBotProposal,
	AppBotMemory,
	AppBotMoveBack,
	AppBotName,
	AppChatResponse,
	AppCompactResponse,
	AppRollResponse,
	AppSuggestTitleResponse,
	AppConfigPatch,
	AppConfigPatchResponse,
	AppModelSettings,
	AppConfigView,
	AppContextView,
	AppConversationBranch,
	AppConversationCreate,
	AppConversationCreateRequest,
	AppConversationItem,
	AppConversationList,
	AppConversationMemoryResponse,
	AppConversationMemoryView,
	AppConversationPatch,
	AppFavoriteToggleRequest,
	AppFavoritesResponse,
	AppMessageList,
	AppNote,
	AppNoteBatch,
	AppNoteCreate,
	AppNoteList,
	AppNoteRewriteRequest,
	AppNoteRewriteResponse,
	AppNoteVersion,
	AppNoteVersionList,
	ChatNotePinCandidates,
	ChatNotePinsView,
	AppProgramMutationResponse,
	AppProgramProposal,
	AppReminderCancelResponse,
	AppShapeRemovedResponse,
	AppShapeResponse,
	AppShapeSaveRequest,
	AppShapeSavedResponse,
	AppReplyRating,
	AppReplyRatingResponse,
	AppPushPublicKeyResponse,
	AppAndroidPushRegistration,
	AppAndroidPushStatus,
	AppPushRegisterResponse,
	AppPushStatus,
	AppPromptInputsResponse,
	AppPromptInputsSummary,
	AppPromptInputTrustRequest,
	AppPromptInputTrustResponse,
	AppPushSubscriptionRequest,
	AppPushUnregisterResponse,
	AppSearchResponse,
	AppStartupTiming,
	AppStopResponse,
	AppTaskSecretDecision,
	AppTaskSecretResponse,
	AppBrowserSigninResponse,
	AppTtsResponse,
	AppWindowView,
} from "../../src/http/app-wire.ts";
import type { NoteEdit, NoteEditPage } from "../../src/note-edit.ts";
import type {
	AttachmentsResponse,
	ConfigPostBody,
	ConfigResponse,
	IdentityResponse,
	LogTailResponse,
	MemoryBlockedResponse,
	MemoryDocDetailResponse,
	MemoryForgetResponse,
	MemoryForgetThreadBody,
	MemoryForgetThreadResponse,
	MemoriesListResponse,
	MemorySavesResponse,
	MemoryStatusResponse,
	OperatorDelegationStopResponse,
	OperatorDelegationsResponse,
	OperatorProgramsResponse,
	ChatGptStatus,
	OperatorStatusResponse,
	SecretStoreResponse,
	SkillDecideBody,
	SkillDecideResponse,
	SkillFileResponse,
	SkillForgetBody,
	SkillForgetResponse,
	SkillPreviewResponse,
	SkillsResponse,
	ThinkingLevelsResponse,
	ThreadSkillsResponse,
} from "../../src/http/operator-wire.ts";
import { APP_LIVE_VERSION_HEADER } from "../../src/http/app-live-topics.ts";
import { z } from "zod";
import { holdReload } from "./holds.ts";

// sessionStorage, not localStorage — /t/ and /app/ are one origin, so
// nothing origin-scoped isolates this key from the mini app's scripts;
// the win is only that the credential dies with the tab.
const TOKEN_KEY = "goblin.appToken";

// Upgraded installs may still carry the key in localStorage — without
// an eviction the credential would stay persistently stored forever.
// Every credential touch removes the local copy; a read with no session
// value adopts it into this tab's session first, so the migration keeps
// the operator logged in instead of dropping them at the gate.
function evictLocalToken(): string | null {
	const legacy = localStorage.getItem(TOKEN_KEY);
	if (legacy !== null) localStorage.removeItem(TOKEN_KEY);
	return legacy;
}

export function loadToken(): string | null {
	const session = sessionStorage.getItem(TOKEN_KEY);
	const legacy = evictLocalToken();
	if (session !== null) return session;
	if (legacy === null) return null;
	sessionStorage.setItem(TOKEN_KEY, legacy);
	return legacy;
}

export function saveToken(token: string): void {
	evictLocalToken();
	sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
	evictLocalToken();
	sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** The parsed error body — structured refusal fields ride it,
		 *  beyond the error string. */
		readonly data?: unknown,
		cause?: unknown,
	) {
		super(message, cause === undefined ? undefined : { cause });
	}
}

export function statusFailure(lead: string, status: number): string {
	return `${lead} (error ${status}). Try again.`;
}

export const UNREADABLE_ANSWER = "Goblin sent an answer the app can't read. Reload and try again.";
export const UNREADABLE_AFTER_CHANGE =
	"Goblin sent an answer the app can't read. It may have worked: reload and check before you try again.";

const errorBodySchema = z.looseObject({ error: z.string().optional(), message: z.string().optional() });

export function errorDetail(body: unknown, fallback: string): string {
	const parsed = errorBodySchema.safeParse(body);
	const said = parsed.success ? (parsed.data.error ?? parsed.data.message) : undefined;
	return said === undefined || said === "internal" ? fallback : said;
}

const appConversationItemSchema = z.object({
	id: z.string(),
	title: z.string().nullable(),
});

export const appNoteSchema = z
	.looseObject({
		botId: z.string().nullable().optional(),
		id: z.string(),
		projectId: z.string().nullable(),
		title: z.string(),
		body: z.string(),
		rev: z.number(),
		stateRev: z.number(),
		lastSource: z.enum(["app", "agent", "rewrite", "append", "restore"]),
		pinnedAt: z.string().nullable(),
		archivedAt: z.string().nullable(),
		createdAt: z.string(),
		updatedAt: z.string(),
		lastChat: z.string().optional(),
		lastChatRolling: z.literal(true).optional(),
	})
	.transform((n): AppNote => ({
		...(n.botId !== undefined ? { botId: n.botId } : {}),
		...(n.lastChat !== undefined ? { lastChat: n.lastChat } : {}),
		...(n.lastChatRolling ? { lastChatRolling: n.lastChatRolling } : {}),
		id: n.id,
		projectId: n.projectId,
		title: n.title,
		body: n.body,
		rev: n.rev,
		stateRev: n.stateRev,
		lastSource: n.lastSource,
		pinnedAt: n.pinnedAt,
		archivedAt: n.archivedAt,
		createdAt: n.createdAt,
		updatedAt: n.updatedAt,
	}));

export const appChatResponseSchema = z
	.union([
		z.looseObject({
			submitted: z.literal(true),
			conversationId: z.string(),
			rolled: z.boolean(),
			pendingId: z.string().optional(),
		}),
		z.looseObject({
			submitted: z.literal(true),
			pendingId: z.string().optional(),
			conversationId: z.undefined().optional(),
			rolled: z.undefined().optional(),
		}),
	])
	.transform((d): AppChatResponse => {
		const pendingId = typeof d.pendingId === "string" ? d.pendingId : undefined;
		if (typeof d.conversationId === "string" && typeof d.rolled === "boolean") {
			return {
				submitted: true,
				conversationId: d.conversationId,
				rolled: d.rolled,
				...(pendingId !== undefined ? { pendingId } : {}),
			};
		}
		return { submitted: true, ...(pendingId !== undefined ? { pendingId } : {}) };
	});

export function parseAppChatResponse(value: unknown): AppChatResponse {
	const parsed = appChatResponseSchema.safeParse(value);
	if (!parsed.success) throw new Error(`bad chat response: ${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

interface Parseable<T> {
	safeParse: (data: unknown) => { success: true; data: T } | { success: false; error: unknown };
}

// token null = trust mode: the server has no appToken, the tailnet is
// the only lock, and requests go bare. A stored token is always sent
// when present — trust mode ignores it either way. On the telegram
// door no credential is stored: initData rides x-init-data instead,
// and the paths swap their /api/app prefix for /api (the tails are
// named identically on both doors).
export function telegramDoor(): boolean {
	// Browser: window.location. DOM-less test envs (bun's default) have no
	// window and are never on /t/ — the door is a browser-URL property.
	const pathname = typeof window === "undefined" ? "/" : window.location.pathname;
	return /^\/t(\/|$)/.test(pathname);
}

export async function rawRequest(
	token: string | null,
	path: string,
	init?: RequestInit,
): Promise<Response> {
	const telegram = telegramDoor();
	// A rejected fetch is transport failure, not an HTTP status — label
	// it so screens show "offline" instead of a bare exception.
	// A caller's own abort keeps its original error.
	return fetch(telegram ? `/api${path.slice("/api/app".length)}` : path, {
		...init,
		headers: {
			...(telegram
				? { "x-init-data": window.Telegram?.WebApp.initData ?? "" }
				: token === null
					? {}
					: { authorization: `Bearer ${token}` }),
			...(init?.headers ?? {}),
		},
	}).catch((err: unknown) => {
		if (init?.signal?.aborted === true) throw err;
		throw new ApiError(0, "Can't reach goblin — offline or connection dropped", undefined, err);
	});
}

async function jsonBody(res: Response, unreadable: string): Promise<unknown> {
	try {
		const raw: unknown = await res.json();
		return raw;
	} catch (err) {
		throw new ApiError(res.status, unreadable, undefined, err);
	}
}

export async function requestMeta<T>(
	token: string | null,
	path: string,
	init?: RequestInit,
	schema?: Parseable<T>,
): Promise<{ data: T; etag: string | null; version: string | null }> {
	const res = await rawRequest(token, path, init);
	if (!res.ok) {
		let detail = statusFailure("Goblin couldn't do that", res.status);
		let body: unknown;
		try {
			body = await res.json();
			detail = errorDetail(body, detail);
		} catch {
			/* not json */
		}
		throw new ApiError(res.status, detail, body);
	}
	const unreadable = (init?.method ?? "GET") === "GET" ? UNREADABLE_ANSWER : UNREADABLE_AFTER_CHANGE;
	const raw = await jsonBody(res, unreadable);
	if (schema !== undefined) {
		const parsed = schema.safeParse(raw);
		if (!parsed.success) {
			throw new ApiError(res.status, unreadable, undefined, parsed.error);
		}
		return {
			data: parsed.data,
			etag: res.headers.get("etag"),
			version: res.headers.get(APP_LIVE_VERSION_HEADER),
		};
	}
	return {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- callers without a schema ride the server-owned wire types imported from src/http/app-wire.ts; the note and chat boundaries pass schemas
		data: raw as T,
		etag: res.headers.get("etag"),
		version: res.headers.get(APP_LIVE_VERSION_HEADER),
	};
}

async function request<T>(
	token: string | null,
	path: string,
	init?: RequestInit,
	schema?: Parseable<T>,
): Promise<T> {
	return (await requestMeta<T>(token, path, init, schema)).data;
}

export function listConversations(token: string | null): Promise<AppConversationList> {
	return request(token, "/api/app/conversations");
}

export function getConversation(token: string | null, id: string): Promise<AppConversationItem> {
	return request(token, `/api/app/conversations/${appSegment(id)}`, undefined, appConversationItemSchema);
}

export function requestBot(token: string | null, id: string, text: string): Promise<AppChatResponse> {
	return request(token, "/api/app/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			rolling: true,
			requireBotTool: true,
			message: { id, role: "user", parts: [{ type: "text", text: `New bot: ${text}` }] },
		}),
	}, appChatResponseSchema);
}

export function getBotConfig(token: string | null, id: string): Promise<AppConfigView> {
	return request(token, `/api/app/bots/${encodeURIComponent(id)}/config`);
}

export function convertSideChat(token: string | null, id: string, body: AppBotName): Promise<AppBot> {
	return request(token, `/api/app/conversations/${appSegment(id)}/convert-to-bot`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function renameBot(token: string | null, id: string, body: AppBotName): Promise<AppBot> {
	return request(token, `/api/app/bots/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function patchBot(token: string | null, id: string, body: AppBotPatch): Promise<AppBot> {
	return request(token, `/api/app/bots/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function getBotMemory(token: string | null, id: string): Promise<AppBotMemory> {
	return request(token, `/api/app/bots/${encodeURIComponent(id)}/memory`);
}

export function moveBotChatBack(token: string | null, id: string): Promise<AppBotMoveBack> {
	return request(token, `/api/app/bots/${encodeURIComponent(id)}/move-back`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
}

export function markConversationRead(token: string | null, id: string, seq: number): Promise<{ ok: true }> {
	return request(token, `/api/app/conversations/${appSegment(id)}/read`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ seq }),
	});
}

// Branch: a new app conversation copied through one durable message. The
// source is untouched, so the client navigates to the returned id.
export function branchConversation(
	token: string | null,
	id: string,
	messageId: string,
): Promise<AppConversationBranch> {
	return request(token, `/api/app/conversations/${appSegment(id)}/branch`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ messageId }),
	});
}

export function createConversation(
	token: string | null,
	opts?: AppConversationCreateRequest,
): Promise<AppConversationCreate> {
	return request(token, "/api/app/conversations", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(opts ?? {}),
	});
}

export function listPosts(token: string | null, before: number | null): Promise<AppPostsResponse> {
	return request(token, before === null ? "/api/app/posts" : `/api/app/posts?before=${before}`);
}

export function getPushStatus(token: string | null): Promise<AppPushStatus> {
	return request(token, "/api/app/push");
}

export function getPushPublicKey(token: string | null): Promise<AppPushPublicKeyResponse> {
	return request(token, "/api/app/push/public-key", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
}

export function registerPushSubscription(
	token: string | null,
	subscription: AppPushSubscriptionRequest,
): Promise<AppPushRegisterResponse> {
	return request(token, "/api/app/push/subscription", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(subscription),
	});
}

export function unregisterPushSubscription(
	token: string | null,
	endpoint: string,
): Promise<AppPushUnregisterResponse> {
	return request(token, "/api/app/push/subscription", {
		method: "DELETE",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ endpoint }),
	});
}

const ANDROID_PUSH_PATH = "/api/app/push/android";

export function getAndroidPushStatus(
	token: string | null,
	installationId: string | null,
): Promise<AppAndroidPushStatus> {
	return request(
		token,
		installationId === null
			? ANDROID_PUSH_PATH
			: `${ANDROID_PUSH_PATH}?${new URLSearchParams({ installationId })}`,
	);
}

export function writeAndroidPush(
	token: string | null,
	registration: AppAndroidPushRegistration | Pick<AppAndroidPushRegistration, "installationId">,
): Promise<unknown> {
	return request(token, ANDROID_PUSH_PATH, {
		method: "token" in registration ? "POST" : "DELETE",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(registration),
		redirect: "error",
	});
}

export function decideProgramApproval(
	token: string | null,
	id: number,
	action: "approve" | "reject",
): Promise<AppApprovalDecisionResponse> {
	return request(token, `/api/app/approvals/program/${id}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action }),
	});
}

export function decideBotApproval(token: string | null, id: number, action: "approve" | "decline"): Promise<AppApprovalDecisionResponse> {
	return request(token, `/api/app/approvals/bot/${id}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action }),
	});
}

export async function decideActionApproval(
	token: string | null,
	id: number,
	action: "approve" | "decline" | "stop",
	binding?: { key: string | null; brief?: string },
): Promise<AppActionDecisionResponse> {
	try {
		return await request(token, `/api/app/approvals/action/${id}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				action,
				...(binding?.key ? { key: binding.key } : {}),
				...(binding?.brief === undefined ? {} : { brief: binding.brief }),
			}),
		});
	} catch (err) {
		if (err instanceof ApiError && err.status === 409) {
			const data = err.data;
			if (data !== null && typeof data === "object" && "status" in data && data.status === "mismatch") {
				return { status: "mismatch" };
			}
		}
		throw err;
	}
}

export function getActionApproval(token: string | null, id: number): Promise<AppActionRequest> {
	return request(token, `/api/app/approvals/action/${id}`);
}

export function getProgramApproval(token: string | null, id: number): Promise<AppProgramProposal> {
	return request(token, `/api/app/approvals/program/${id}`);
}

export function getMailApproval(token: string | null, id: number): Promise<AppMailApprovalDetail> {
	return request(token, `/api/app/approvals/mail/${id}`);
}

export function getBotApproval(token: string | null, id: number): Promise<AppBotProposal> {
	return request(token, `/api/app/approvals/bot/${id}`);
}

export function decideMailApproval(
	token: string | null,
	id: number,
	input: AppMailDecisionInput,
): Promise<AppMailDecisionResponse> {
	return request(token, `/api/app/approvals/mail/${id}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
}

export function getPromptInputs(token: string | null): Promise<AppPromptInputsResponse> {
	return request(token, "/api/app/prompt-inputs");
}

export function getPromptInputSummary(token: string | null): Promise<AppPromptInputsSummary> {
	return request(token, "/api/app/prompt-inputs?summary=1");
}

export function trustPromptInputRequest(
	token: string | null,
	input: AppPromptInputTrustRequest,
): Promise<AppPromptInputTrustResponse> {
	return request(token, "/api/app/prompt-inputs/trust", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
}

export function closeAsk(
	token: string | null,
	id: number,
	by: "tap" | "dismiss",
): Promise<{ ok: true; closed: boolean }> {
	return request(token, `/api/app/asks/${id}/close`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ by }),
	});
}

function taskSecretPath(conversationId: string, id: string): string {
	return `/api/app/task-secrets/${encodeURIComponent(id)}?conversationId=${encodeURIComponent(conversationId)}`;
}

export function getTaskSecret(
	token: string | null,
	conversationId: string,
	id: string,
	signal: AbortSignal,
): Promise<AppTaskSecretResponse> {
	return request(token, taskSecretPath(conversationId, id), { signal, cache: "no-store" });
}

export function decideTaskSecret(
	token: string | null,
	conversationId: string,
	id: string,
	body: AppTaskSecretDecision,
): Promise<AppTaskSecretResponse> {
	return request(token, taskSecretPath(conversationId, id), {
		method: "POST",
		cache: "no-store",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function browserSigninPath(parentConversationId: string, childConversationId: string, requestId?: string): string {
	const childId = childConversationId.startsWith("app/") ? childConversationId.slice("app/".length) : "";
	const tail = requestId === undefined ? "" : `/${encodeURIComponent(requestId)}`;
	return `/api/app/browser-signins/${encodeURIComponent(childId)}${tail}?conversationId=${encodeURIComponent(parentConversationId)}`;
}

export function getBrowserSignin(
	token: string | null,
	parentConversationId: string,
	childConversationId: string,
	signal: AbortSignal,
): Promise<AppBrowserSigninResponse> {
	return request(token, browserSigninPath(parentConversationId, childConversationId), { signal, cache: "no-store" });
}

export function decideBrowserSignin(
	token: string | null,
	parentConversationId: string,
	childConversationId: string,
	requestId: string,
	body:
		| { action: "choose"; candidateId: string }
		| { action: "manual"; username: string; password: string; saveToPass: boolean }
		| { action: "dismiss" },
): Promise<AppBrowserSigninResponse> {
	return request(token, browserSigninPath(parentConversationId, childConversationId, requestId), {
		method: "POST",
		cache: "no-store",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

// ---------- notes ----------
// The editor's etag is the rev — If-Match guards content writes;
// flag writes (pin/archive/move) go bare. A 409 carries the live note
// so "load theirs" never needs a refetch.
export class NoteConflictError extends ApiError {
	constructor(readonly note: AppNote) {
		super(409, `note is at rev ${note.rev}`);
	}
}

export function listNotes(
	token: string | null,
	filter: { owner?: string; q?: string; archived?: boolean } = {},
): Promise<AppNoteList> {
	const params = new URLSearchParams();
	if (filter.owner !== undefined) params.set("owner", filter.owner);
	if (filter.q !== undefined && filter.q !== "") params.set("q", filter.q);
	if (filter.archived === true) params.set("archived", "1");
	const q = params.toString();
	return request(token, `/api/app/notes${q === "" ? "" : `?${q}`}`);
}

export function batchNotes(token: string | null, body: AppNoteBatch): Promise<{ ok: true }> {
	return request(token, "/api/app/notes/batch", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function createNote(
	token: string | null,
	body: AppNoteCreate,
): Promise<AppNote> {
	return request(token, "/api/app/notes", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function getNote(
	token: string | null,
	id: string,
): Promise<{ data: AppNote; etag: string | null }> {
	return requestMeta(token, `/api/app/notes/${encodeURIComponent(id)}`, undefined, appNoteSchema);
}

export async function patchNote(
	token: string | null,
	id: string,
	patch: {
		title?: string;
		body?: string;
		pinned?: boolean;
		archived?: boolean;
		// 'rewrite' marks the accepted proposal so the version names it.
		source?: "app" | "rewrite";
		reason?: string;
	},
	// keepalive: the pagehide flush — best effort that the request
	// outlives the page, never a guarantee. Browsers cap keepalive
	// bytes at their own discretion, so past the portable 64KiB bound
	// the request goes as an ordinary fetch and the durable draft
	// carries the edit.
	opts: { ifMatch?: number; expectedStateRev?: number; keepalive?: boolean } = {},
): Promise<{ data: AppNote; etag: string | null }> {
	const payload = JSON.stringify(
		opts.expectedStateRev === undefined ? patch : { ...patch, expectedStateRev: opts.expectedStateRev },
	);
	const keepalive =
		opts.keepalive === true && new TextEncoder().encode(payload).byteLength <= 64 * 1024;
	const res = await rawRequest(token, `/api/app/notes/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: {
			"content-type": "application/json",
			...(opts.ifMatch !== undefined ? { "if-match": `"${opts.ifMatch}"` } : {}),
		},
		body: payload,
		...(keepalive ? { keepalive: true } : {}),
	});
	return decodeNoteMutation(res);
}

// Every note mutation that can conflict decodes the same way: a 409
// carries the live note so the page's conflict bar never refetches.
async function decodeNoteMutation(res: Response): Promise<{ data: AppNote; etag: string | null }> {
	if (res.status === 409) {
		const raw = await jsonBody(res, UNREADABLE_ANSWER);
		const parsed = z.looseObject({ note: appNoteSchema }).safeParse(raw);
		if (!parsed.success)
			throw new ApiError(409, UNREADABLE_ANSWER, undefined, parsed.error);
		throw new NoteConflictError(parsed.data.note);
	}
	if (!res.ok) {
		let detail = statusFailure("Goblin couldn't do that", res.status);
		try {
			const raw: unknown = await res.json();
			detail = errorDetail(raw, detail);
		} catch {
			/* not json */
		}
		throw new ApiError(res.status, detail);
	}
	const raw = await jsonBody(res, UNREADABLE_AFTER_CHANGE);
	const parsed = appNoteSchema.safeParse(raw);
	if (!parsed.success)
		throw new ApiError(res.status, UNREADABLE_AFTER_CHANGE, undefined, parsed.error);
	return { data: parsed.data, etag: res.headers.get("etag") };
}

export function appendNote(token: string | null, id: string, text: string): Promise<AppNote> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/append`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
}

// The rewrite POST generates only — the proposal returns through the
// guarded PATCH with source 'rewrite'.
export function rewriteNote(
	token: string | null,
	id: string,
	input: AppNoteRewriteRequest,
	opts: { signal?: AbortSignal } = {},
): Promise<AppNoteRewriteResponse> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/rewrite`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		...(opts.signal !== undefined ? { signal: opts.signal } : {}),
	});
}

export function deleteNote(token: string | null, id: string): Promise<{ ok: true }> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function listNoteVersions(token: string | null, id: string): Promise<AppNoteVersionList> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/versions`);
}

export function listNoteEdits(token: string | null, id: string, before?: number): Promise<NoteEditPage> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/edits${before === undefined ? "" : `?before=${before}`}`);
}

export function getNoteEdit(token: string | null, id: string, rev: number): Promise<NoteEdit> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/edits/${rev}`);
}

export function getNoteVersion(
	token: string | null,
	id: string,
	rev: number,
): Promise<AppNoteVersion> {
	return request(token, `/api/app/notes/${encodeURIComponent(id)}/versions/${rev}`);
}

// Restore is a content write — expectedRev is the caller's live rev,
// sent as If-Match so a stale panel conflicts instead of rolling a
// newer body back.
export async function restoreNoteVersion(
	token: string | null,
	id: string,
	rev: number,
	expectedRev: number,
): Promise<AppNote> {
	const res = await rawRequest(token, `/api/app/notes/${encodeURIComponent(id)}/versions/${rev}/restore`, {
		method: "POST",
		headers: { "if-match": `"${expectedRev}"` },
	});
	return (await decodeNoteMutation(res)).data;
}

export function getPendingInputs(token: string | null, id: string): Promise<unknown> {
	return request(token, `/api/app/conversations/${appSegment(id)}/pending`);
}

export function getMessages(
	token: string | null,
	id: string,
	before?: string,
	through?: string,
): Promise<AppMessageList> {
	const query = [
		...(before === undefined ? [] : [`before=${encodeURIComponent(before)}`]),
		...(through === undefined ? [] : [`through=${encodeURIComponent(through)}`]),
	].join("&");
	return request(token, `/api/app/conversations/${appSegment(id)}/messages${query === "" ? "" : `?${query}`}`);
}

// The document reader — bytes through the same door and auth as
// request(), but a Response so the caller picks blob or text.
export async function fetchConversationFile(
	token: string | null,
	id: string,
	path: string,
): Promise<Response> {
	const res = await rawRequest(
		token,
		`/api/app/conversations/${appSegment(id)}/file?path=${encodeURIComponent(path)}`,
	);
	if (!res.ok) {
		let detail = statusFailure("Couldn't load this file", res.status);
		try {
			const raw: unknown = await res.json();
			detail = errorDetail(raw, detail);
		} catch {
			/* not json */
		}
		throw new ApiError(res.status, detail);
	}
	return res;
}

export function rateReply(
	token: string | null,
	id: string,
	messageId: string,
	rating: AppReplyRating,
): Promise<AppReplyRatingResponse> {
	return request(token, `/api/app/conversations/${appSegment(id)}/ratings`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ messageId, rating }),
	});
}

export function getDesktop(token: string | null, name: string, child: string | null): Promise<AppDesktopView> {
	const query = child === null ? "" : `?${new URLSearchParams({ child })}`;
	return request(token, `/api/app/desktops/${encodeURIComponent(name)}${query}`);
}

export function controlDesktop(
	token: string | null,
	name: string,
	body: AppDesktopControlRequest,
): Promise<AppDesktopView> {
	return request(token, `/api/app/desktops/${encodeURIComponent(name)}/control`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function desktopTicket(
	token: string | null,
	name: string,
	mode: AppDesktopTicketRequest["mode"],
): Promise<AppDesktopTicket> {
	return request(token, `/api/app/desktops/${encodeURIComponent(name)}/ticket`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ mode } satisfies AppDesktopTicketRequest),
	});
}

export function listHands(token: string | null): Promise<AppHandsResponse> {
	return request(token, "/api/app/hands");
}

export function createHandCode(token: string | null): Promise<AppHandCodeResponse> {
	return request(token, "/api/app/hands/code", { method: "POST" });
}

export function removeHand(token: string | null, id: string): Promise<{ ok: true }> {
	return request(token, `/api/app/hands/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function decideHandScreen(
	token: string | null,
	id: string,
	sessionId: string,
	action: "allow" | "deny" | "continue" | "stop",
): Promise<{ ok: true; state: "asking" | "active" | "paused" | "ended" }> {
	return request(token, `/api/app/hands/${encodeURIComponent(id)}/screen`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId, action }),
	});
}

// /stop rides the runtime's own stop — abort the turn server-side, not
// just this client's stream (history keeps whatever the turn wrote).
export function stopConversation(token: string | null, id: string): Promise<AppStopResponse> {
	return request(
		token,
		`/api/app/conversations/${appSegment(id)}/stop`,
		{
			method: "POST",
		},
	);
}

export async function uploadAttachment(
	token: string | null,
	file: File,
): Promise<AppAttachmentResponse> {
	const form = new FormData();
	form.append("file", file, file.name);
	const release = holdReload();
	try {
		return await request(token, "/api/app/attachments", { method: "POST", body: form });
	} finally {
		release();
	}
}

// The app conversation ids are full "app/<id>" addresses — path segments
// carry the bare id only.
export const appSegment = (id: string) => encodeURIComponent(id.slice("app/".length));

export function listChatNotePins(
	token: string | null,
	id: string,
	query: string | null,
): Promise<ChatNotePinsView> {
	const suffix = query === null ? "" : `?${new URLSearchParams({ q: query })}`;
	return request(token, `/api/app/conversations/${appSegment(id)}/note-pins${suffix}`);
}

export function listNotePinCandidates(
	token: string | null,
	query: string,
): Promise<ChatNotePinCandidates> {
	const params = new URLSearchParams({ q: query });
	return request(token, `/api/app/note-pin-candidates?${params}`);
}

export function setChatNotePin(
	token: string | null,
	id: string,
	noteId: string,
	pinned: boolean,
): Promise<ChatNotePinsView> {
	return request(token, `/api/app/conversations/${appSegment(id)}/note-pins`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ noteId, pinned }),
	});
}

export function patchConversation(
	token: string | null,
	id: string,
	patch: AppConversationPatch,
): Promise<AppConversationPatch> {
	return request(token, `/api/app/conversations/${appSegment(id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

export function deleteConversation(token: string | null, id: string): Promise<{ ok: true }> {
	return request(token, `/api/app/conversations/${appSegment(id)}`, { method: "DELETE" });
}

export function searchConversations(token: string | null, q: string): Promise<AppSearchResponse> {
	return request(token, `/api/app/search?q=${encodeURIComponent(q)}`);
}

export async function postStartupTiming(
	token: string | null,
	body: AppStartupTiming,
): Promise<boolean> {
	const res = await rawRequest(token, "/api/app/startup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		keepalive: true,
	});
	return res.ok;
}

// New-chat defaults, not an existing conversation's selection.
export function getConfig(token: string | null): Promise<AppConfigView> {
	return request(token, "/api/app/config");
}

export function patchConfig(
	token: string | null,
	patch: AppConfigPatch,
): Promise<AppConfigPatchResponse> {
	return request(token, "/api/app/config", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

export function previewConfig(
	token: string | null,
	settings: AppModelSettings,
): Promise<AppConfigPatchResponse> {
	return request(token, "/api/app/config/preview", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(settings),
	});
}

export function getConversationConfig(token: string | null, id: string): Promise<AppConfigView> {
	return request(token, `/api/app/conversations/${appSegment(id)}/config`);
}

export function patchConversationConfig(
	token: string | null,
	id: string,
	patch: AppConfigPatch,
): Promise<AppConfigPatchResponse> {
	return request(token, `/api/app/conversations/${appSegment(id)}/config`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

// One favorite at a time — the picker's star writes directly, no draft.
export function toggleFavorite(
	token: string | null,
	ref: string,
	on: boolean,
): Promise<AppFavoritesResponse> {
	return request(token, "/api/app/favorites", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ref, on } satisfies AppFavoriteToggleRequest),
	});
}

export function getConversationMemory(
	token: string | null,
	id: string,
): Promise<AppConversationMemoryView> {
	return request(token, `/api/app/conversations/${appSegment(id)}/memory`);
}

export function patchConversationMemory(
	token: string | null,
	id: string,
	memoryExcluded: boolean,
): Promise<AppConversationMemoryResponse> {
	return request(token, `/api/app/conversations/${appSegment(id)}/memory`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ memoryExcluded }),
	});
}

// The composer's context gauge — last-turn window utilization for one
// conversation. Null fields mean unknown (no turns yet, or the catalog
// doesn't list the model), never zero.
export function getContext(token: string | null, id: string): Promise<AppContextView> {
	return request(token, `/api/app/conversations/${appSegment(id)}/context`);
}

// The context-window view — the newest model call's captured prompt
// plus the call lineage. Null sections: no step has run yet.
export function getWindow(
	token: string | null,
	id: string,
	part?: "trajectory",
): Promise<AppWindowView> {
	const query = part === undefined ? "" : `?part=${part}`;
	return request(token, `/api/app/conversations/${appSegment(id)}/window${query}`);
}

// The manual lever — the same lane compaction /compact runs in
// Telegram. The POST awaits the job, so a running turn finishing first
// shows up as a slow response.
export function compactConversation(
	token: string | null,
	id: string,
	focus?: string,
): Promise<AppCompactResponse> {
	return request(token, `/api/app/conversations/${appSegment(id)}/compact`, {
		method: "POST",
		...(focus !== undefined
			? { headers: { "content-type": "application/json" }, body: JSON.stringify({ focus }) }
			: {}),
	});
}

export function rollRollingChat(token: string | null, botId?: string): Promise<AppRollResponse> {
	const path = botId === undefined ? "/api/app/rolling/roll" : `/api/app/bots/${encodeURIComponent(botId)}/roll`;
	return request(token, path, { method: "POST" });
}

// Suggest only — the caller decides whether to save via patchConversation.
export function suggestConversationTitle(
	token: string | null,
	id: string,
): Promise<AppSuggestTitleResponse> {
	return request(token, `/api/app/conversations/${appSegment(id)}/suggest-title`, { method: "POST" });
}

// Read-aloud — reply text in, base64 ogg chunks out.
export type SpeechSource = "reply" | "markdown" | "text";

export function synthesize(token: string | null, text: string, source: SpeechSource): Promise<AppTtsResponse> {
	return request(token, "/api/app/tts", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text, source }),
	});
}

// ---------- operator surface ----------
// `/api/app/config` is the composer's app-defaults route; the full
// editor rides /api/app/settings.

export function getOperatorConfig(
	token: string | null,
): Promise<{ data: ConfigResponse; etag: string | null }> {
	return requestMeta(token, "/api/app/settings");
}

export function saveOperatorConfig(
	token: string | null,
	body: ConfigPostBody,
	ifMatch: string,
): Promise<{ data: { ok: true }; etag: string | null }> {
	return requestMeta(
		token,
		"/api/app/settings",
		{
			method: "POST",
			headers: { "content-type": "application/json", "if-match": ifMatch },
			body: JSON.stringify(body),
		},
		z.looseObject({ ok: z.literal(true) }),
	);
}

// The record resolves on the running process — no restart.
export function storeSecret(
	token: string | null,
	body: { name: string; value: string },
): Promise<SecretStoreResponse> {
	return request(token, "/api/app/secrets", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function getChatGptStatus(token: string | null): Promise<ChatGptStatus> {
	return request(token, "/api/app/accounts/chatgpt");
}

export function startChatGptLogin(token: string | null): Promise<ChatGptStatus> {
	return request(token, "/api/app/accounts/chatgpt/login", { method: "POST" });
}

export function cancelChatGptLogin(token: string | null): Promise<ChatGptStatus> {
	return request(token, "/api/app/accounts/chatgpt/login", { method: "DELETE" });
}

export function signOutChatGpt(token: string | null): Promise<ChatGptStatus> {
	return request(token, "/api/app/accounts/chatgpt/logout", { method: "POST" });
}

export function getThinkingLevels(
	token: string | null,
	kind: string,
	model: string,
	base?: string,
): Promise<ThinkingLevelsResponse> {
	const q =
		`kind=${encodeURIComponent(kind)}&model=${encodeURIComponent(model)}` +
		(base !== undefined && base !== "" ? `&base=${encodeURIComponent(base)}` : "");
	return request(token, `/api/app/thinking-levels?${q}`);
}

export function getMemoryStatus(token: string | null): Promise<MemoryStatusResponse> {
	return request(token, "/api/app/memory/status");
}

export function decideBlockedMemory(
	token: string | null,
	action: "retry" | "dismiss",
	/** Scope to one cause (its stored error text, null = none recorded); omit for all. */
	error?: string | null,
): Promise<MemoryBlockedResponse> {
	return request(token, "/api/app/memory/blocked", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(error === undefined ? { action } : { action, error }),
	});
}

export function listMemoryDocuments(
	token: string | null,
	opts: { q?: string; conversation?: string; limit?: number; offset?: number } = {},
): Promise<MemoriesListResponse> {
	const params = new URLSearchParams();
	if (opts.q !== undefined && opts.q !== "") params.set("q", opts.q);
	// The thread panel's filter — translated server-side into the
	// bank's id-substring filter.
	if (opts.conversation !== undefined) params.set("conversation", opts.conversation);
	if (opts.limit !== undefined) params.set("limit", String(opts.limit));
	if (opts.offset !== undefined) params.set("offset", String(opts.offset));
	const q = params.toString();
	return request(token, `/api/app/memory/documents${q === "" ? "" : `?${q}`}`);
}

export function listMemorySaves(
	token: string | null,
	opts: { q?: string; limit?: number; offset?: number } = {},
): Promise<MemorySavesResponse> {
	const params = new URLSearchParams();
	if (opts.q !== undefined && opts.q !== "") params.set("q", opts.q);
	if (opts.limit !== undefined) params.set("limit", String(opts.limit));
	if (opts.offset !== undefined) params.set("offset", String(opts.offset));
	const q = params.toString();
	return request(token, `/api/app/memory/saves${q === "" ? "" : `?${q}`}`);
}

export function listThreadSkills(
	token: string | null,
	conversation: string,
): Promise<ThreadSkillsResponse> {
	return request(token, `/api/app/skills/from?conversation=${encodeURIComponent(conversation)}`);
}

// Provenance only: the thread's skill-generation records go, installed
// skills and pending proposals stay where they are.
export function forgetThreadSkills(
	token: string | null,
	conversation: string,
): Promise<SkillForgetResponse> {
	return request(token, "/api/app/skills/forget-thread", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ conversation } satisfies SkillForgetBody),
	});
}

export function getMemoryDocument(
	token: string | null,
	id: string,
): Promise<MemoryDocDetailResponse> {
	return request(token, `/api/app/memory/documents/${encodeURIComponent(id)}`);
}

export function forgetMemoryDocument(
	token: string | null,
	id: string,
): Promise<MemoryForgetResponse> {
	return request(token, `/api/app/memory/documents/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

// The thread sheet's bulk forget: every retained exchange of one
// conversation, each run through the same per-doc protocol. A refusal
// (`failed`) is partial success, not an error — the caller decides.
export function forgetThreadMemories(
	token: string | null,
	conversation: string,
): Promise<MemoryForgetThreadResponse> {
	return request(token, "/api/app/memory/forget-thread", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ conversation } satisfies MemoryForgetThreadBody),
	});
}

export function updateProgram(
	token: string | null,
	id: number,
	patch: {
		name?: string;
		charter?: string;
		cron?: string | null;
		maxLatenessMinutes?: number | null;
		mailFilter?: string | null;
		runMode?: "chat" | "fresh";
	},
): Promise<AppProgramMutationResponse> {
	return request(token, `/api/app/programs/${id}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

export function toggleProgram(
	token: string | null,
	id: number,
): Promise<AppProgramMutationResponse> {
	return request(token, `/api/app/programs/${id}/toggle`, { method: "POST" });
}

export function cancelReminder(token: string | null, id: number): Promise<AppReminderCancelResponse> {
	return request(token, `/api/app/reminders/${id}`, { method: "DELETE" });
}

export function getShape(token: string | null, id: string): Promise<AppShapeResponse> {
	return request(token, `/api/app/shapes/${encodeURIComponent(id)}`);
}

export function saveToShape(
	token: string | null,
	id: string,
	body: AppShapeSaveRequest,
	opts: { keepalive?: boolean } = {},
): Promise<AppShapeSavedResponse> {
	return request(token, `/api/app/shapes/${encodeURIComponent(id)}/saved`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		...(opts.keepalive === true ? { keepalive: true } : {}),
	});
}

export function deleteShape(
	token: string | null,
	id: string,
	createdAt: string,
): Promise<AppShapeRemovedResponse> {
	return request(
		token,
		`/api/app/shapes/${encodeURIComponent(id)}?createdAt=${encodeURIComponent(createdAt)}`,
		{ method: "DELETE" },
	);
}

export function deleteProgram(
	token: string | null,
	id: number,
): Promise<AppProgramMutationResponse> {
	return request(token, `/api/app/programs/${id}`, { method: "DELETE" });
}

export function programHook(
	token: string | null,
	id: number,
	op: "enable" | "rotate" | "disable",
): Promise<AppProgramMutationResponse> {
	return request(token, `/api/app/programs/${id}/hook`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ op }),
	});
}

export function stopDelegation(
	token: string | null,
	id: number,
): Promise<OperatorDelegationStopResponse> {
	return request(token, `/api/app/delegations/${id}/stop`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
}

export function getServiceStatus(token: string | null): Promise<OperatorStatusResponse> {
	return request(token, "/api/app/status");
}

export function listSkills(token: string | null): Promise<SkillsResponse> {
	return request(token, "/api/app/skills");
}

// Temp-skill preview (ruling 2026-10-21): the server fetches, scores,
// stamps the verdict; the card decides.
export function previewSkill(token: string | null, url: string): Promise<SkillPreviewResponse> {
	return request(token, "/api/app/skills/preview", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ url }),
	});
}

// The same mechanical decision the Telegram ✅/🚫 row runs.
export function decideSkill(
	token: string | null,
	name: string,
	action: "install" | "discard",
	fingerprint: string | null,
): Promise<SkillDecideResponse> {
	return request(token, "/api/app/skills/decide", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name, action, fingerprint } satisfies SkillDecideBody),
	});
}

export function getSkillFile(
	token: string | null,
	origin: "skills" | "proposed",
	name: string,
	path: string,
): Promise<SkillFileResponse> {
	const q = new URLSearchParams({ origin, name, path });
	return request(token, `/api/app/skills/file?${q.toString()}`);
}

export function listAttachments(token: string | null): Promise<AttachmentsResponse> {
	return request(token, "/api/app/attachments");
}

export function getIdentity(token: string | null): Promise<IdentityResponse> {
	return request(token, "/api/app/identity");
}

export function tailLog(
	token: string | null,
	opts: { limit: number; level: string | null; q: string | null },
): Promise<LogTailResponse> {
	const q = new URLSearchParams({ limit: String(opts.limit) });
	if (opts.level !== null) q.set("level", opts.level);
	if (opts.q !== null) q.set("q", opts.q);
	return request(token, `/api/app/log?${q.toString()}`);
}

// Attachments are bytes, not JSON — same door rewrite and auth headers
// as requestMeta, but a blob body. Only the PWA's Files view calls it.
export async function fetchAttachment(token: string | null, name: string): Promise<Blob> {
	const res = await rawRequest(token, `/api/app/attachments/file?name=${encodeURIComponent(name)}`);
	if (!res.ok) {
		let detail = statusFailure("Couldn't load this file", res.status);
		try {
			const raw: unknown = await res.json();
			detail = errorDetail(raw, detail);
		} catch (err) {
			console.warn("attachment error body was not json", err);
		}
		throw new ApiError(res.status, detail);
	}
	return res.blob();
}
