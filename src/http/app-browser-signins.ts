import { z } from "zod";
import { appIdOf, appIdSchema } from "../conversation-address.ts";
import { taskSecretMaxLength, taskSecretRequestId } from "../task-secrets.ts";
import type { BrowserSigninCard } from "../browser-signins.ts";
import { jsonBodyRefusal, NO_STORE } from "./app-shared.ts";
import type { AppChannelDeps } from "./app-shared.ts";
import type { AppBrowserSigninResponse, AppBrowserSigninUpdatesResponse, AppBrowserSigninWrongChat } from "./app-wire.ts";
import { readBodyCapped } from "./check.ts";
import { versionedJson } from "./live-version.ts";

const route = /^\/api\/app\/browser-signins\/([^/]+)(?:\/([^/]+))?$/;
const input = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("choose"), candidateId: z.uuid() }),
	z.strictObject({
		action: z.literal("manual"),
		username: z.string().min(1).max(taskSecretMaxLength),
		password: z.string().min(1).max(taskSecretMaxLength),
		saveToPass: z.boolean().optional(),
	}),
	z.strictObject({ action: z.literal("dismiss") }),
]);

function response(card: BrowserSigninCard): Response {
	return Response.json({
		id: card.id,
		state: card.state,
		stage: card.stage,
		pageOrigin: card.pageOrigin,
		actionOrigin: card.actionOrigin,
		candidates: card.candidates,
		reason: card.reason,
		saved: card.saved,
	} satisfies AppBrowserSigninResponse, { headers: NO_STORE });
}

function error(status: number, message: string): Response {
	return Response.json({ error: message }, { status, headers: NO_STORE });
}

export function browserSigninUpdatesBody(owner: AppChannelDeps["browserSignins"]): AppBrowserSigninUpdatesResponse {
	return { updates: owner?.updates() ?? [] };
}

export async function handleBrowserSigninRoute(
	req: Request,
	url: URL,
	owner: AppChannelDeps["browserSignins"],
): Promise<Response | null> {
	if (url.pathname === "/api/app/browser-signins") {
		if (req.method !== "GET") return error(405, "Method not allowed.");
		return versionedJson(browserSigninUpdatesBody(owner));
	}
	const match = route.exec(url.pathname);
	if (match === null) return null;
	if (owner === undefined) return error(503, "Browser sign-in is not available.");
	const childRaw = match[1];
	if (childRaw === undefined) return error(404, "Sign-in request not found.");
	const childId = appIdSchema.safeParse(childRaw);
	if (!childId.success) return error(404, "Sign-in request not found.");
	const childConversationId = `app/${childId.data}`;
	const conversationId = url.searchParams.get("conversationId");
	if (conversationId === null || appIdOf(conversationId) === null) return error(400, "A valid chat is required.");
	const requestRaw = match[2];
	if (requestRaw === undefined) {
		if (req.method !== "GET") return error(405, "Method not allowed.");
		const card = owner.getForChild(conversationId, childConversationId);
		return card === null ? error(404, "Sign-in request not found.") : response(card);
	}
	if (req.method !== "POST") return error(405, "Method not allowed.");
	const refusedJson = jsonBodyRefusal(req);
	if (refusedJson !== null) return refusedJson;
	const requestId = taskSecretRequestId.safeParse(requestRaw);
	if (!requestId.success) return error(404, "Sign-in request not found.");
	const scope = { id: requestId.data, parentConversationId: conversationId, childConversationId };
	if (owner.status(scope) === "other-chat") {
		return Response.json(
			{ code: "other-chat", error: "This sign-in request belongs to another chat." } satisfies AppBrowserSigninWrongChat,
			{ status: 403, headers: NO_STORE },
		);
	}
	let raw: string;
	try {
		const body = await readBodyCapped(req, 16 * 1024);
		if (body.oversize) return error(413, "The sign-in form is too long.");
		raw = body.text;
	} catch {
		return error(400, "Invalid sign-in form submission.");
	}
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		return error(400, "Invalid sign-in form submission.");
	}
	const parsed = input.safeParse(decoded);
	if (!parsed.success) return error(422, "Check the sign-in form and try again.");
	const card = await owner.decide(scope, parsed.data, req.signal);
	if (card === "other-chat") {
		return Response.json(
			{ code: "other-chat", error: "This sign-in request belongs to another chat." } satisfies AppBrowserSigninWrongChat,
			{ status: 403, headers: NO_STORE },
		);
	}
	return card === null ? error(404, "Sign-in request not found.") : response(card);
}
