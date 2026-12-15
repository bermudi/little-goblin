import { z } from "zod";
import { log } from "../log.ts";
import type { AppStartupTiming } from "./app-wire.ts";

const NO_STORE = { "cache-control": "no-store" };
const MAX_MS = 2_592_000_000;
const MAX_WALL_MS = 10_000_000_000_000;
const MAX_BYTES = 100_000_000;
const ms = z.number().finite().min(0).max(MAX_MS);
const wallMs = z.number().finite().min(0).max(MAX_WALL_MS);
const bytes = z.number().finite().min(0).max(MAX_BYTES);

export const appStartupTimingSchema: z.ZodType<AppStartupTiming> = z.strictObject({
	kind: z.enum(["load", "resume"]),
	bootAt: ms,
	wallAt: wallMs,
	reportedAt: ms,
	hiddenMs: ms.nullable(),
	controlled: z.boolean(),
	visibility: z.string().max(64),
	connection: z.string().max(64).nullable(),
	navigation: z
		.strictObject({
			type: z.string().max(64),
			deliveryType: z.string().max(64),
			workerStart: ms,
			fetchStart: ms,
			requestStart: ms,
			responseStart: ms,
			responseEnd: ms,
			domInteractive: ms,
			domContentLoadedEventEnd: ms,
			loadEventEnd: ms,
			transferSize: bytes,
		})
		.nullable(),
	resources: z
		.array(
			z.strictObject({
				name: z.string().max(200),
				startTime: ms,
				workerStart: ms,
				responseEnd: ms,
				transferSize: bytes,
			}),
		)
		.max(30),
});

export async function handleStartupRoute(req: Request, url: URL): Promise<Response | null> {
	if (url.pathname !== "/api/app/startup") return null;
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
		return Response.json({ error: "bad body" }, { status: 400, headers: NO_STORE });
	}
	const parsed = appStartupTimingSchema.safeParse(body);
	if (!parsed.success) {
		return Response.json({ error: "bad body" }, { status: 400, headers: NO_STORE });
	}
	log.info("app startup timing", { ...parsed.data });
	return new Response(null, { status: 204, headers: NO_STORE });
}
