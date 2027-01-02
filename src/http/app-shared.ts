import { z } from "zod";
import { modelCatalogFor } from "../agent/models-dev.ts";
import { clampThinkingFor, thinkingLevelsFor } from "../agent/thinking.ts";
import type { SpeechFile } from "../agent/transcribe.ts";
import type { AuthStore } from "../auth.ts";
import { ConfigValidationError, parseConfig } from '../config.ts';
import type { ConfigRef } from '../config.ts';
import { splitModelRef, thinkingLevels } from '../config-schema.ts';
import type { Config } from '../config-schema.ts';
import { appIdSchema } from "../conversation-address.ts";
import type { ConversationStore } from "../conversation.ts";
import { modelSettingsSchema } from '../conversation-settings.ts';
import type { ModelSettings } from '../conversation-settings.ts';
import type { NoteStore } from "../notes.ts";
import type { Posts } from "../posts.ts";
import type { Shapes } from "../shapes.ts";
import type { AgentChildren } from "../agent-children.ts";
import type { Asks } from "../asks.ts";
import type { TaskSecrets } from "../task-secrets.ts";
import type { BrowserSignins } from "../browser-signins.ts";
import type { Runtime } from "../runtime.ts";
import type { System1Client } from "../system1.ts";

import type { openWindowCapture } from "../window-capture.ts";
import type { MailApproval } from "../mail-approval.ts";
import type { BotProposals } from "../bot-proposals.ts";
import type { openActionRequests } from "../action-requests.ts";
import type { ProgramApproval } from "../program-approval.ts";
import type { ProgramOps } from "../program-ops.ts";
import type { Reminders } from "../reminders.ts";
import type { Watches } from "../watches.ts";
import type { AppPush } from "../app-push.ts";
import type { AppConfigPatchResponse, AppConfigView, AppNoteRewriteRequest } from "./app-wire.ts";
import type { AppLive } from "./live-version.ts";
import type { OperatorDeps } from "./operator-deps.ts";
import type { Desktops } from "../desktops.ts";
import type { HandsServer } from "../hands.ts";
import type { DevelopmentInput } from "../wake-store.ts";
import type { DesktopStreams } from "./desktop-streams.ts";
import { readBodyBytesCapped } from "./check.ts";
import { refusalText } from "./refusal-words.ts";

export const NO_STORE = { "cache-control": "no-store" };

export const JSON_BODY_CAP = 16 * 1024 * 1024;

const OWN_BODY_LIMIT = /^\/api\/app\/(?:task-secrets|browser-signins)\//;

export async function capJsonBody(req: Request): Promise<Request | Response> {
	if (OWN_BODY_LIMIT.test(new URL(req.url).pathname)) return req;
	const mediaType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (mediaType !== "application/json") return req;
	return capBody(req);
}

export async function capBody(req: Request): Promise<Request | Response> {
	if (req.body === null) return req;
	const bytes = await readBodyBytesCapped(req, JSON_BODY_CAP);
	if (bytes === null) {
		return Response.json({ error: "request body too large" }, { status: 413, headers: NO_STORE });
	}
	const headers = new Headers(req.headers);
	headers.delete("content-length");
	return new Request(req.url, { method: req.method, headers, body: bytes, signal: req.signal });
}

export function jsonBodyRefusal(req: Request): Response | null {
	const mediaType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (mediaType === "application/json") return null;
	return Response.json({ error: "expected application/json" }, { status: 415, headers: NO_STORE });
}

/** A JSON body parsed against `schema`, or the refusal response for it. */
export async function parsedJson<T>(req: Request, schema: z.ZodType<T>): Promise<T | Response> {
	const refusedJson = jsonBodyRefusal(req);
	if (refusedJson !== null) return refusedJson;
	let json: unknown;
	try {
		json = await req.json();
	} catch {
		return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		return Response.json(
			{ error: refusalText(parsed.error) },
			{ status: 422, headers: NO_STORE },
		);
	}
	return parsed.data;
}

/** A conversation id path segment — decoded and checked, or its 404. */
export function conversationFromSegment(segment: string): { id: string } | Response {
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch {
		decoded = "";
	}
	const parsed = appIdSchema.safeParse(decoded);
	if (!parsed.success) {
		return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
	}
	return { id: `app/${parsed.data}` };
}

export interface AppDesktopsDeps {
	pool: Desktops;
	children: Pick<AgentChildren, "get">;
	record(input: DevelopmentInput): unknown;
	streams: DesktopStreams;
	now(): Date;
}

export interface AppChannelDeps {
	store: ConversationStore;
	runtime: Runtime;
	notes: NoteStore;
	posts: Pick<Posts, "recent">;
	shapes?: Pick<Shapes, "list" | "get" | "images" | "save" | "remove">;
	asks?: Pick<Asks, "openForAttention" | "close">;
	taskSecrets?: Pick<TaskSecrets, "keys" | "attention" | "status" | "dismiss" | "submit">;
	browserSignins?: Pick<BrowserSignins, "attention" | "updates" | "getForChild" | "status" | "decide">;
	agents?: Pick<AgentChildren, "stop">;
	auth: Pick<AuthStore, "resolve">;
	configRef: ConfigRef;
	gate?: () => Pick<System1Client, "decide"> | undefined;
	onConfigWritten: () => void;
	transcribe?: (file: SpeechFile) => Promise<string | null>;
	speak?: (text: string) => Promise<Uint8Array[] | null>;
	// The context-window view's read handle (window-capture.ts); absent
	// = the window route answers 503.
	windowCapture?: ReturnType<typeof openWindowCapture>;
	titleFor?: (
		text: string,
		opts?: { avoid?: string; model?: string },
	) => Promise<string | null>;
	rewriteNote?: (
		noteId: string,
		input: AppNoteRewriteRequest,
		signal: AbortSignal,
	) => Promise<string>;
	operator?: Omit<OperatorDeps, "configRef" | "onConfigWritten">;
	live: AppLive;
	approvals?: {
		program: Pick<ProgramApproval, "base" | "candidate" | "decide" | "get" | "pending">;
		mail: Pick<MailApproval, "decide" | "get" | "pending">;
		bot?: Pick<BotProposals, "approve" | "decline" | "get" | "pending">;
		action?: ReturnType<typeof openActionRequests>;
	};
	programOps?: ProgramOps;
	reminders?: {
		watches: Pick<Watches, "active" | "get" | "cancel">;
		repeating: Pick<Reminders, "active" | "cancelAny">;
	};
	push?: AppPush;
	desktops?: AppDesktopsDeps;
	hands?: HandsServer | undefined;
}

export const configPatchBody = z
	.object({
		model: z.string().min(1).optional(),
		thinking: z.enum(thinkingLevels).optional(),
	})
	.refine((p) => p.model !== undefined || p.thinking !== undefined, {
		message: "nothing to write",
	});

export const modelSettingsBody = modelSettingsSchema.strict();

export function resolveModelSettings(
	cfg: Config,
	requested: ModelSettings,
): Response | ({ settings: ModelSettings } & Pick<AppConfigPatchResponse, "thinkingClamped">) {
	let model: string;
	try {
		model = parseConfig({ ...cfg, ...requested }).model;
	} catch (err) {
		if (err instanceof ConfigValidationError) {
			return Response.json({ error: err.message }, { status: 422, headers: NO_STORE });
		}
		throw err;
	}
	const thinking = clampThinkingFor(cfg.providers, model, requested.thinking);
	return {
		settings: { model, thinking },
		...(requested.thinking !== thinking
			? { thinkingClamped: { from: requested.thinking, to: thinking } }
			: {}),
	};
}

export function configView(cfg: Config, settings: ModelSettings = cfg): AppConfigView {
	const { provider, modelId } = splitModelRef(settings.model);
	const p = cfg.providers[provider];
	const levels =
		p === undefined
			? [...thinkingLevels]
			: [...thinkingLevelsFor(p.kind, modelId, "baseUrl" in p ? p.baseUrl : undefined)];
	// thinking must be one of the offered rungs — the select renders its
	// value as an option, so a stale pair would fake a rung the model
	// can't express. The wire clamp lands on the same rung this shows.
	const thinking = clampThinkingFor(cfg.providers, settings.model, settings.thinking);
	return {
		model: settings.model,
		thinking,
		favorites: cfg.favorites,
		pickerModels: cfg.pickerModels ?? null,
		thinkingLevels: levels,
		catalog: modelCatalogFor(cfg),
	};
}
