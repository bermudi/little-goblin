import { z } from "zod";
import { taskSecretMaxLength, taskSecretRequestId, type TaskSecretState } from "../task-secrets.ts";
import { type AppChannelDeps, jsonBodyRefusal, NO_STORE } from "./app-shared.ts";
import type { AppTaskSecretResponse } from "./app-wire.ts";
import { readBodyCapped } from "./check.ts";

const bodySchema = z.union([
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
	const respond = (state: TaskSecretState | null) => state === null
		? fail(404, "Key request not found.")
		: Response.json({ state } satisfies AppTaskSecretResponse, { headers: NO_STORE });
	const id = taskSecretRequestId.safeParse(match[1]);
	if (!id.success) return fail(404, "Key request not found.");
	if (owner === undefined) return fail(503, "Key requests are not configured.");
	if (req.method === "GET") return respond(owner.status(id.data));
	if (req.method !== "POST") return fail(405, "Method not allowed.");
	const refused = jsonBodyRefusal(req);
	if (refused !== null) return refused;
	if (owner.status(id.data) === null) return respond(null);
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
	if (body.data.action === "dismiss") return respond(owner.dismiss(id.data));
	const outcome = await owner.submit(id.data, body.data.value, req.signal);
	if (outcome === "unavailable") return fail(503, "Proton Pass is unavailable. Check the Goblin agent session and vault setup.");
	if (outcome === "busy") return fail(409, "Another key is being saved. Try again after it finishes.");
	return respond(outcome);
}
