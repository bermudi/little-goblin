import type { Server, WebSocketHandler } from "bun";
import type { Program, ProgramsStore } from "../programs.ts";
import type { System1Client } from "../system1.ts";
import type { DelegationsStore } from "../delegations.ts";
import { log } from "../log.ts";
import { isLoopbackHost, readBodyCapped, serveInjectionCheck } from "./check.ts";
import { serveAppDist } from "./app-dist.ts";
import { FRAME_PATH, FRAME_TAB_PATH, framePage, frameTabPage } from "./frame-page.ts";
import { capBody } from "./app-shared.ts";
import { compressJson } from "./compress.ts";
import { parseAppPath } from "./app-routes.ts";
import { validateInitData } from './auth.ts';
import type { InitDataResult } from './auth.ts';
import type { OperatorDeps } from "./operator-deps.ts";
import { handleOperatorRoute } from "./operator.ts";

export interface HttpStreams<T> {
	isStreamPath(pathname: string): boolean;
	upgrade(req: Request, url: URL, server: Server<T>): Response | undefined;
	websocket: WebSocketHandler<T>;
	stop(): void;
}

export interface HttpDeps<T = undefined> extends OperatorDeps {
	/** Absent when Telegram is disabled: /app stays live, while the
	 * Telegram mini-app door and its /api tails answer an explicit 503. */
	botToken?: string | undefined;
	/** The runtime's busy lanes for the loopback /api/runtime/busy endpoint
	 * (the release script's idle wait). Absent — only in tests — answers 503. */
	busyConversations?: () => string[];
	programs?: Pick<ProgramsStore, "list">;
	delegations?: Pick<DelegationsStore, "list" | "active"> | null;
	hooks?: {
		programs: ProgramsStore;
		accepting(): boolean;
		fire(program: Program, event: string | undefined, now: Date): boolean;
	};
	checkInjection?: { gate: Pick<System1Client, "decide"> };
	appApi?: (req: Request, url: URL) => Promise<Response>;
	streams?: HttpStreams<T>;
	appDistDir?: string;
}

const NO_STORE = { "cache-control": "no-store" };

// The busy endpoint answers only the box itself: the listener binds
// loopback, so these are the only addresses a connected peer can have.
export function isLoopback(addr: string | undefined): boolean {
	return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

const PROXY_HEADER = /^(?:forwarded|via|x-real-ip|x-forwarded-.+|tailscale-.+)$/i;

function cameThroughProxy(req: Request): boolean {
	return !isLoopbackHost(req) || [...req.headers.keys()].some((name) => PROXY_HEADER.test(name));
}

// A /hook/ pathname is the webhook credential itself — logs record the
// route, never the token (design/programs.md → Webhooks).
export function redactHookPath(pathname: string): string {
	return pathname.startsWith("/hook/") ? "/hook/<token>" : pathname;
}

const OPERATOR_TAILS: Record<string, string> = {
	"/api/settings": "config",
	"/api/thinking-levels": "thinking-levels",
	"/api/secrets": "secrets",
	"/api/memory/status": "memory/status",
	"/api/memory/documents": "memory/documents",
	"/api/memory/forget-thread": "memory/forget-thread",
	"/api/programs": "programs",
	"/api/delegations": "delegations",
	"/api/status": "status",
	"/api/skills": "skills",
	"/api/skills/from": "skills/from",
	"/api/skills/forget-thread": "skills/forget-thread",
	"/api/skills/file": "skills/file",
	"/api/skills/decide": "skills/decide",
	"/api/attachments": "attachments",
	"/api/attachments/file": "attachments/file",
	"/api/identity": "identity",
	"/api/log": "log",
	"/api/accounts/chatgpt": "accounts/chatgpt",
	"/api/accounts/chatgpt/login": "accounts/chatgpt/login",
	"/api/accounts/chatgpt/logout": "accounts/chatgpt/logout",
};

const HOOK_BODY_CAP = 32 * 1024;
const HOOK_THROTTLE_MS = 60_000;

export function startHttp<T = undefined>(deps: HttpDeps<T>): { port: number; stop(): void } {
	const hookLastFired = new Map<number, number>();
	const serveClient = (req: Request, rel: string) =>
		serveAppDist(rel, deps.appDistDir, req.headers.get("accept-encoding"));

	async function serveApp(req: Request, rel: string): Promise<Response> {
		const res = await serveClient(req, rel);
		res.headers.set("content-security-policy", "frame-ancestors 'self'; frame-src 'self'");
		return res;
	}

	async function handleHook(req: Request, token: string): Promise<Response> {
		const t0 = Date.now();
		// The program the token resolved to before any failure — the
		// error line below carries it because the token itself (and so
		// the pathname it rode in on) must never log.
		let matched: Program | null = null;
		const done = (
			status: number,
			program?: Program,
			extraHeaders?: Record<string, string>,
		): Response => {
			log.info("program hook hit", {
				status,
				ms: Date.now() - t0,
				...(program ? { program: program.id, name: program.name } : {}),
			});
			return new Response(null, {
				status,
				headers: { ...NO_STORE, ...extraHeaders },
			});
		};
		try {
			if (req.method !== "POST") return done(405);
			const hooks = deps.hooks;
			if (!hooks) return done(404);
			const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex");
			const program = hooks.programs.findByHook(hash);
			if (program === null || !program.enabled) return done(404, program ?? undefined);
			matched = program;
			const body = await readBodyCapped(req, HOOK_BODY_CAP);
			if (body.oversize) return done(413, program);
			const fresh = hooks.programs.findByHook(hash);
			if (fresh === null || !fresh.enabled) return done(404, fresh ?? undefined);
			matched = fresh;
			const last = hookLastFired.get(fresh.id);
			const now = new Date();
			if (last !== undefined && now.getTime() - last < HOOK_THROTTLE_MS) {
				return done(429, fresh);
			}
			if (!hooks.accepting()) return done(503, fresh, { "retry-after": "30" });
			const landed = hooks.fire(fresh, body.text, now);
			if (landed) {
				hookLastFired.set(fresh.id, now.getTime());
			}
			return done(landed ? 202 : 500, fresh);
		} catch (err) {
			log.error("program hook failed", err, {
				method: req.method,
				ms: Date.now() - t0,
				...(matched !== null ? { program: matched.id } : {}),
			});
			return new Response(null, { status: 500, headers: NO_STORE });
		}
	}
	type AuthOutcome = InitDataResult | { ok: false; why: "channel-disabled" };
	function authedUser(req: Request): AuthOutcome {
		if (deps.botToken === undefined) return { ok: false, why: "channel-disabled" };
		const initData = req.headers.get("x-init-data") ?? "";
		const allowed = new Set(deps.configRef.current.operators);
		return validateInitData(initData, deps.botToken, allowed);
	}

	const streams = deps.streams;
	const server = Bun.serve<T>({
		hostname: "127.0.0.1",
		port: deps.configRef.current.http.port,
		idleTimeout: 255,
		websocket: streams?.websocket ?? { message: () => undefined },
		// Bun.serve's onError never fires for handler throws in this Bun
		// (verified sync and async) — hence the wrapping try/catch.
		async fetch(req, srv) {
			const url = new URL(req.url);
			try {
				if (streams !== undefined && deps.appApi !== undefined && streams.isStreamPath(url.pathname)) {
					return streams.upgrade(req, url, srv);
				}
				return await compressJson(req.headers.get("accept-encoding"), await dispatch(req, url));
			} catch (err) {
				log.error("http request failed", err, {
					method: req.method,
					// Backstop: hook errors are caught inside handleHook with
					// the matched program; if one ever escapes, the token
					// still never logs.
					path: redactHookPath(url.pathname),
				});
				return Response.json({ error: "internal" }, { status: 500, headers: NO_STORE });
			}
		},
	});

	async function dispatch(req: Request, url: URL): Promise<Response> {
		if (url.pathname.startsWith("/hook/")) {
			return handleHook(req, url.pathname.slice("/hook/".length));
		}
		if (url.pathname.startsWith("/api/app/")) {
			if (deps.appApi === undefined) {
				log.warn("app api refused — app surface not wired", { path: url.pathname });
				return Response.json(
					{ error: "app channel is not configured" },
					{ status: 503, headers: NO_STORE },
				);
			}
			return deps.appApi(req, url);
		}
		if (url.pathname === FRAME_PATH) {
			return framePage();
		}
		if (url.pathname === FRAME_TAB_PATH) {
			return frameTabPage();
		}
		if (url.pathname === "/app") {
			return serveApp(req, "");
		}
		if (parseAppPath(url.pathname) !== null) {
			return serveApp(req, "");
		}
		if (/^\/app\/[cpn]\//.test(url.pathname)) {
			// An id route with a malformed id is a 404, never an asset lookup.
			return Response.json({ error: "not found" }, { status: 404 });
		}
		if (url.pathname.startsWith("/app/")) {
			return serveApp(req, url.pathname.slice("/app/".length));
		}
		if (
			url.pathname === "/t" ||
			url.pathname === "/t/" ||
			/^\/t\/(?:settings|memory)\/?$/.test(url.pathname)
		) {
			if (deps.botToken === undefined) {
				return Response.json(
					{ error: "telegram channel is disabled" },
					{ status: 503, headers: NO_STORE },
				);
			}
			const res = await serveClient(req, "");
			res.headers.set("content-security-policy", "frame-src 'self'");
			return res;
		}
		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(null, { status: 302, headers: { location: "/app/", ...NO_STORE } });
		}
		const memDocTail = url.pathname.match(/^\/api\/memory\/documents\/([^/]+)$/);
		const operatorTail =
			OPERATOR_TAILS[url.pathname] ?? (memDocTail ? `memory/documents/${memDocTail[1]}` : null);
		if (operatorTail !== null) {
			const auth = authedUser(req);
			if (!auth.ok) {
				// Category and path only — the presented credential never logs.
				log.warn("mini-app auth refused", { path: url.pathname, why: auth.why });
				if (auth.why === "channel-disabled") {
					return Response.json(
						{ error: "telegram channel is disabled" },
						{ status: 503, headers: NO_STORE },
					);
				}
				return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
			}
			const bounded = await capBody(req);
			if (bounded instanceof Response) return bounded;
			const res = await handleOperatorRoute(
				deps,
				{ via: "mini-app", userId: auth.user.id },
				bounded,
				operatorTail,
				url,
			);
			return res ?? new Response("not found", { status: 404 });
		}
		if (url.pathname === "/api/check-injection") {
			return serveInjectionCheck(req, deps.checkInjection);
		}
		if (url.pathname === "/api/runtime/busy") {
			// Loopback only: this answers the release script's idle wait on
			// this box; the network never sees which lanes are running.
			const address = server.requestIP(req)?.address;
			const proxied = cameThroughProxy(req);
			if (!isLoopback(address) || proxied) {
				log.warn("runtime busy refused — not loopback", { path: url.pathname, proxied });
				return Response.json({ error: "loopback only" }, { status: 403, headers: NO_STORE });
			}
			if (req.method !== "GET") {
				return Response.json({ error: "method not allowed" }, { status: 405, headers: NO_STORE });
			}
			const busyConversations = deps.busyConversations;
			if (busyConversations === undefined) {
				return Response.json({ error: "runtime not wired" }, { status: 503, headers: NO_STORE });
			}
			const busy = busyConversations();
			log.debug("runtime busy served", { count: busy.length });
			return Response.json({ busy }, { headers: NO_STORE });
		}
		return new Response("not found", { status: 404 });
	}

	const port = server.port ?? deps.configRef.current.http.port;
	log.info("http listening", { port });
	return {
		port,
		stop: () => {
			streams?.stop();
			void server.stop();
		},
	};
}
