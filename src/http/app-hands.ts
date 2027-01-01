import { statSync } from "node:fs";
import { z } from "zod";
import type { HandsServer } from "../hands.ts";
import { isErrno } from "../errno.ts";
import { log } from "../log.ts";
import { jsonBodyRefusal, NO_STORE } from "./app-shared.ts";
import type {
	AppHand,
	AppHandCodeResponse,
	AppHandScreenDecisionResponse,
	AppHandsResponse,
} from "./app-wire.ts";
import { readBodyCapped } from "./check.ts";

const screenDecisionBody = z.strictObject({
	sessionId: z.string().min(1).max(128),
	action: z.enum(["allow", "deny", "continue", "stop"]),
});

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
		connectedAt: hand.connectedAt,
		pairingId: hand.pairingId,
		...(hand.screen === undefined ? {} : { screen: hand.screen }),
	};
}

function hasHandProgram(hands: HandsServer): boolean {
	try {
		return statSync(hands.exePath).isFile();
	} catch (err) {
		if (isErrno(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) return false;
		throw err;
	}
}

export async function handleHandsRoute(
	req: Request,
	url: URL,
	hands: HandsServer | undefined,
): Promise<Response | null> {
	const path = url.pathname;
	const isCode = path === "/api/app/hands/code";
	const screenMatch = /^\/api\/app\/hands\/([^/]+)\/screen$/.exec(path);
	if (screenMatch !== null) {
		if (req.method !== "POST") return json({ error: "method" }, 405);
		if (hands === undefined) return json({ error: "hands are not configured" }, 503);
		let handId: string;
		try {
			handId = decodeURIComponent(screenMatch[1] ?? "");
		} catch {
			return json({ error: "no such hand" }, 404);
		}
		if (hands.store.get(handId) === null) return json({ error: "no such hand" }, 404);
		const refused = jsonBodyRefusal(req);
		if (refused !== null) return refused;
		let raw: string;
		try {
			const body = await readBodyCapped(req, 16 * 1024);
			if (body.oversize) return json({ error: "request body too large" }, 413);
			raw = body.text;
		} catch {
			return json({ error: "bad json" }, 400);
		}
		let decoded: unknown;
		try {
			decoded = JSON.parse(raw);
		} catch {
			return json({ error: "bad json" }, 400);
		}
		const parsed = screenDecisionBody.safeParse(decoded);
		if (!parsed.success) return json({ error: "invalid screen decision" }, 422);
		const result = hands.screenDecision(
			handId,
			parsed.data.sessionId,
			parsed.data.action,
		);
		if (!result.ok) {
			return json({ error: "This screen session has ended." }, 409);
		}
		const body: AppHandScreenDecisionResponse = { ok: true, state: result.state };
		return json(body);
	}
	const wouldRemove = path.startsWith("/api/app/hands/") && path.length > "/api/app/hands/".length;
	if (path !== "/api/app/hands" && !isCode && !wouldRemove) return null;

	if (isCode) {
		if (req.method !== "POST") return json({ error: "method" }, 405);
		if (hands === undefined) return json({ error: "hands are not configured" }, 503);
		if (!hasHandProgram(hands)) {
			return json({ error: "This Goblin release has no Windows hand program." }, 503);
		}
		const { code, expiresAt, pairingId } = hands.createPairingCode();
		const base = hands.publicUrl.replaceAll("'", "''");
		const command = `irm '${base}/hand/install/${code}' | iex`;
		log.info("app hand pairing code minted");
		const body: AppHandCodeResponse = { command, expiresAt, pairingId };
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
