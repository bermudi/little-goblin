import { z } from "zod";
import { appIdOf } from "../conversation-address.ts";
import { taskSecretMaxLength, taskSecretRequestId } from '../task-secrets.ts';
import type { TaskSecretStatus } from '../task-secrets.ts';
import { jsonBodyRefusal, NO_STORE } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppTaskSecretResponse, AppTaskSecretWrongChat } from "./app-wire.ts";
import { readBodyCapped } from "./check.ts";

const bodySchema = z.union([
	z.strictObject({ action: z.literal("list") }),
	z.strictObject({ action: z.literal("choose"), candidateId: z.string().regex(/^[a-f0-9]{64}$/) }),
	z.strictObject({ action: z.literal("submit"), value: z.string().min(1).max(taskSecretMaxLength).refine((value) => value.trim() !== "") }),
	z.strictObject({ action: z.literal("dismiss") }),
]);

export async function handleTaskSecretRoute(
	req: Request,
	url: URL,
	owner: AppChannelDeps["taskSecrets"],
): Promise<Response | null> {
	const match = /^\/api\/app\/task-secrets\/([^/]+)$/.exec(url.pathname);
	if (match === null) return null;
	const fail = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });
	const respond = (state: TaskSecretStatus) => {
		if (state === null) return fail(404, "Key request not found.");
		if (state === "other-chat") {
			return Response.json({ code: state, error: "This request belongs to another chat." } satisfies AppTaskSecretWrongChat,
				{ status: 403, headers: NO_STORE });
		}
		return Response.json({ state } satisfies AppTaskSecretResponse, { headers: NO_STORE });
	};
	const id = taskSecretRequestId.safeParse(match[1]);
	if (!id.success) return fail(404, "Key request not found.");
	if (owner === undefined) return fail(503, "Key requests are not configured.");
	if (req.method !== "GET" && req.method !== "POST") return fail(405, "Method not allowed.");
	const conversationId = url.searchParams.get("conversationId");
	if (conversationId === null || appIdOf(conversationId) === null) return fail(400, "A valid chat is required.");
	const scope = { id: id.data, conversationId };
	const state = owner.status(scope);
	if (req.method === "GET" || state === null || state === "other-chat") return respond(state);
	const refused = jsonBodyRefusal(req);
	if (refused !== null) return refused;
	let input: unknown;
	try {
		const body = await readBodyCapped(req, 32 * 1024);
		if (body.oversize) return fail(413, "The API key is too long.");
		input = JSON.parse(body.text);
	} catch {
		return fail(400, "Invalid key form submission.");
	}
	const body = bodySchema.safeParse(input);
	if (!body.success) return fail(422, "Enter a non-empty API key up to 4,096 characters.");
	if (body.data.action === "dismiss") return respond(owner.dismiss(scope));
	const outcome = body.data.action === "submit"
		? await owner.submit(scope, body.data.value, req.signal)
		: await owner.keys(scope, req.signal, body.data.action === "choose" ? body.data.candidateId : undefined);
	if (Array.isArray(outcome)) {
		return Response.json({ state: "open", candidates: outcome } satisfies AppTaskSecretResponse, { headers: NO_STORE });
	}
	if (outcome === "stale") return fail(409, "The selected item changed. Choose again.");
	if (outcome === "unavailable") return fail(503, "Proton Pass is unavailable. Check the Goblin agent session and vault setup.");
	if (outcome === "busy") return fail(409, "Another key is being saved. Try again after it finishes.");
	return respond(outcome);
}
