import { log } from "../log.ts";
import { handleAttachmentsRoute } from "./app-attachments.ts";
import { handleAttentionRoute } from "./app-attention.ts";
import { handleActivityRoute } from "./app-activity.ts";
import { appAuth } from "./app-auth.ts";
import { handleBotsRoute } from "./app-bots.ts";
import { handleApprovalsRoute } from "./app-approvals.ts";
import { handlePromptReviewRoute } from "./app-prompt-review.ts";
import { handleChatRoute } from "./app-chat.ts";
import { handleConfigRoute } from "./app-config.ts";
import { handleConversationsRoute } from "./app-conversations.ts";
import { handleLiveRoute } from "./app-live.ts";
import { handleNotesRoute } from "./app-notes.ts";
import { handleProgramRoutes } from "./app-programs.ts";
import { handleReminderRoutes } from "./app-reminders.ts";
import { handleShapeRoutes } from "./app-shapes.ts";
import { handleAppPushRoute } from "./app-push.ts";
import { handleDesktopsRoute } from "./app-desktops.ts";
import { handleHandsRoute } from "./app-hands.ts";
import { handleSearchRoute } from "./app-search.ts";
import { handleStartupRoute } from "./app-startup.ts";
import { handleTaskSecretRoute } from "./app-task-secret.ts";
import { handleBrowserSigninRoute } from "./app-browser-signins.ts";
import { capJsonBody, jsonBodyRefusal, NO_STORE } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import { handleTurnsRoute } from "./app-turns.ts";
import { handleOperatorRoute } from "./operator.ts";

export { resolveAppAuth } from "./app-auth.ts";
export type { AppChannelDeps };

const APP_OPERATOR_TAILS: Record<string, string> = {
	"/api/app/settings": "config",
	"/api/app/thinking-levels": "thinking-levels",
	"/api/app/secrets": "secrets",
	"/api/app/programs": "programs",
	"/api/app/delegations": "delegations",
	"/api/app/status": "status",
	"/api/app/skills": "skills",
	"/api/app/skills/from": "skills/from",
	"/api/app/skills/forget-thread": "skills/forget-thread",
	"/api/app/skills/file": "skills/file",
	"/api/app/skills/preview": "skills/preview",
	"/api/app/skills/decide": "skills/decide",
	"/api/app/attachments/file": "attachments/file",
	"/api/app/identity": "identity",
	"/api/app/log": "log",
	"/api/app/accounts/chatgpt": "accounts/chatgpt",
	"/api/app/accounts/chatgpt/login": "accounts/chatgpt/login",
	"/api/app/accounts/chatgpt/logout": "accounts/chatgpt/logout",
};

export async function handleAppApi(
	incoming: Request,
	url: URL,
	configuredToken: string | undefined,
	deps: AppChannelDeps,
): Promise<Response> {
	const path = url.pathname;
	const refused = await appAuth(incoming, path, deps, configuredToken);
	if (refused !== null) return refused;
	const capped = await capJsonBody(incoming);
	if (capped instanceof Response) return capped;
	const req = capped;

	const opTail =
		APP_OPERATOR_TAILS[path] ??
		(path === "/api/app/attachments" && req.method === "GET" ? "attachments" : null) ??
		(path.startsWith("/api/app/memory/")
			? `memory/${path.slice("/api/app/memory/".length)}`
			: null) ??
		(path.startsWith("/api/app/delegations/")
			? `delegations/${path.slice("/api/app/delegations/".length)}`
			: null);
	if (opTail !== null) {
		if (deps.operator === undefined) {
			log.warn("app operator route refused — not wired", { path });
			return Response.json(
				{ error: "operator surface is not wired" },
				{ status: 503, headers: NO_STORE },
			);
		}
		if (
			(opTail === "config" ||
				opTail === "secrets" ||
				opTail === "skills/preview" ||
				opTail === "skills/decide" ||
				opTail === "skills/forget-thread" ||
				opTail === "memory/blocked" ||
				opTail === "memory/forget-thread") &&
			req.method === "POST"
		) {
			const refusedJson = jsonBodyRefusal(req);
			if (refusedJson !== null) return refusedJson;
		}
		const res = await handleOperatorRoute(
			{ ...deps.operator, configRef: deps.configRef, onConfigWritten: deps.onConfigWritten },
			{ via: "app" },
			req,
			opTail,
			url,
		);
		return res ?? Response.json({ error: "not found" }, { status: 404, headers: NO_STORE });
	}

	const route =
		(await handleLiveRoute(req, url, deps)) ??
		(await handleTaskSecretRoute(req, url, deps.taskSecrets)) ??
		(await handleBrowserSigninRoute(req, url, deps.browserSignins)) ??
		(await handleApprovalsRoute(req, url, deps)) ??
		(await handlePromptReviewRoute(req, url, deps)) ??
		(await handleProgramRoutes(req, url, deps)) ??
		(await handleReminderRoutes(req, url, deps)) ??
		(await handleShapeRoutes(req, url, deps)) ??
		(await handleAttentionRoute(req, url, deps)) ??
		(await handleActivityRoute(req, url, deps)) ??
		(await handleAppPushRoute(req, url, deps)) ??
		(await handleDesktopsRoute(req, url, deps.desktops)) ??
		(await handleHandsRoute(req, url, deps.hands)) ??
		(await handleBotsRoute(req, url, deps)) ??
		(await handleConversationsRoute(req, url, deps)) ??
		(await handleTurnsRoute(req, url, deps)) ??
		(await handleNotesRoute(req, url, deps)) ??
		(await handleConfigRoute(req, url, deps)) ??
		(await handleChatRoute(req, url, deps)) ??
		(await handleSearchRoute(req, url, deps)) ??
		(await handleStartupRoute(req, url)) ??
		(await handleAttachmentsRoute(req, url, deps));
	return route ?? Response.json({ error: "not found" }, { status: 404, headers: NO_STORE });
}
