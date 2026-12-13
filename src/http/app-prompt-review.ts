import { z } from "zod";
import { listPromptInputs, trustPromptInput } from "../prompt-review.ts";
import type { PromptInputSource } from "../agent/prompt.ts";
import { openSources } from "../sources.ts";
import { NO_STORE } from "./app-shared.ts";
import type { AppChannelDeps } from "./app-shared.ts";
import type { AppPromptInputsResponse } from "./app-wire.ts";

const trustBody = z.strictObject({
	key: z.string().min(1),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

function depsFor(deps: AppChannelDeps, promptSources?: () => PromptInputSource[]) {
	const bots = deps.store.bots.list();
	return {
		bots,
		sources: openSources(deps.store.db),
		...(promptSources === undefined ? {} : { promptSources }),
	};
}

export async function handlePromptReviewRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
	promptSources?: () => PromptInputSource[],
): Promise<Response | null> {
	if (url.pathname === "/api/app/prompt-inputs") {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const inputs = listPromptInputs(depsFor(deps, promptSources));
		if (url.searchParams.get("summary") === "1") {
			return Response.json({
				untrusted: inputs.filter((input) => input.trust !== "trusted").length,
				total: inputs.length,
			}, { headers: NO_STORE });
		}
		const body: AppPromptInputsResponse = {
			inputs,
			allTrusted: inputs.every((input) => input.trust === "trusted"),
		};
		return Response.json(body, { headers: NO_STORE });
	}
	if (url.pathname !== "/api/app/prompt-inputs/trust") return null;
	if (req.method !== "POST") {
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}
	const mediaType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (mediaType !== "application/json") {
		return Response.json({ error: "expected application/json" }, { status: 415, headers: NO_STORE });
	}
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
	}
	const parsed = trustBody.safeParse(body);
	if (!parsed.success) return Response.json({ error: "bad body" }, { status: 400, headers: NO_STORE });
	const result = trustPromptInput(depsFor(deps, promptSources), parsed.data.key, parsed.data.sha256);
	if (result !== "trusted") {
		const status = result === "changed" ? 409 : result === "gone" ? 404 : 422;
		return Response.json({ status: result }, { status, headers: NO_STORE });
	}
	return Response.json({ status: "trusted" }, { headers: NO_STORE });
}
