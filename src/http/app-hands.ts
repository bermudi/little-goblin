import type { HandsServer } from "../hands.ts";
import { log } from "../log.ts";
import { NO_STORE } from "./app-shared.ts";
import type { AppHand, AppHandCodeResponse, AppHandsResponse } from "./app-wire.ts";

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

function view(hand: AppHand): AppHand {
	return {
		id: hand.id,
		name: hand.name,
		os: hand.os,
		online: hand.online,
		user: hand.user,
	};
}

export async function handleHandsRoute(
	req: Request,
	url: URL,
	hands: HandsServer | undefined,
): Promise<Response | null> {
	const path = url.pathname;
	const isCode = path === "/api/app/hands/code";
	const wouldRemove = path.startsWith("/api/app/hands/") && path.length > "/api/app/hands/".length;
	if (path !== "/api/app/hands" && !isCode && !wouldRemove) return null;

	if (isCode) {
		if (req.method !== "POST") return json({ error: "method" }, 405);
		if (hands === undefined) return json({ error: "hands are not configured" }, 503);
		const { code, expiresAt } = hands.createPairingCode();
		const base = hands.publicUrl.replaceAll("'", "''");
		const command = `irm '${base}/hand/install/${code}' | iex`;
		log.info("app hand pairing code minted");
		const body: AppHandCodeResponse = { command, expiresAt };
		return json(body);
	}

	if (path === "/api/app/hands") {
		if (req.method !== "GET") return json({ error: "method" }, 405);
		if (hands === undefined) {
			const body: AppHandsResponse = { configured: false, hands: [] };
			return json(body);
		}
		const body: AppHandsResponse = {
			configured: true,
			hands: hands.listForApp().map(view),
		};
		return json(body);
	}

	if (req.method !== "DELETE") return json({ error: "method" }, 405);
	if (hands === undefined) return json({ error: "hands are not configured" }, 503);
	const raw = path.slice("/api/app/hands/".length);
	if (raw.includes("/")) return json({ error: "no such hand" }, 404);
	let id: string;
	try {
		id = decodeURIComponent(raw);
	} catch {
		return json({ error: "no such hand" }, 404);
	}
	if (!hands.revoke(id)) return json({ error: "no such hand" }, 404);
	return json({ ok: true });
}
