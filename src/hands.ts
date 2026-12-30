import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { ownedReader } from "./dispose.ts";
import { isErrno } from "./errno.ts";
import { buildHandInstallScript } from "./hand-installer.ts";
import { createHandScreenSessions, HandScreenError } from "./hand-screen-sessions.ts";
import type {
	HandScreenDecisionResult,
	HandScreenSessions,
	HandScreenStarted,
	HandScreenStartOptions,
} from "./hand-screen-sessions.ts";
import type { HandScreenObservation, HandScreenSnapshot } from "./hand-screens.ts";
import {
	clampHandTimeout,
	decodeHandChunk,
	encodeHandChunk,
	HAND_CHUNK_BYTES,
	HAND_MAX_FRAME_BYTES,
	HAND_MAX_TRANSFER_BYTES,
	handGetSchema,
	handHelloSchema,
	handPairRequestSchema,
	handPutStartSchema,
	handReplySchema,
	handRunSchema,
} from "./hand-protocol.ts";
import type {
	HandReply,
	HandScreenActWire,
	HandServerFrame,
	HandTruncated,
} from "./hand-protocol.ts";
import type { HandStore } from "./hands-store.ts";
import { log } from "./log.ts";
import { after, every } from "./timing.ts";
import type { Timer } from "./timing.ts";

const NO_STORE = { "cache-control": "no-store" };
const HAND_ERROR_TEXT_MAX = 2000;
const PAIR_BODY_CAP = 4 * 1024;

export type HandCallErrorCode =
	| "unknown-hand"
	| "offline"
	| "connection-lost"
	| "timeout"
	| "cancelled"
	| "hand-error"
	| "busy"
	| "protocol";

export class HandCallError extends Error {
	readonly code: HandCallErrorCode;

	constructor(code: HandCallErrorCode, message: string) {
		super(message);
		this.name = "HandCallError";
		this.code = code;
	}
}

export interface HandInfo {
	name: string;
	os: string;
	online: boolean;
	user: string | null;
	home: string | null;
}

export interface HandAppInfo {
	id: string;
	name: string;
	os: string;
	online: boolean;
	user: string | null;
	connectedAt: string | null;
	pairingId: string | null;
	screen?: {
		sessionId: string;
		state: "asking" | "active" | "paused";
		cause: null;
	};
}

export interface HandRunResult {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
	truncated: HandTruncated;
}

export interface HandCallOptions {
	signal?: AbortSignal | undefined;
}

export { HandScreenError };
export type { HandScreenDecisionResult, HandScreenStarted };

export interface HandScreens {
	screenStart(
		hand: string,
		conversationId: string,
		reason: string,
		options?: HandScreenStartOptions,
	): Promise<HandScreenStarted>;
	screenLook(
		hand: string,
		conversationId: string,
		monitor?: number,
		options?: HandCallOptions,
	): Promise<HandScreenObservation>;
	screenAct(
		hand: string,
		conversationId: string,
		observationId: string,
		act: HandScreenActWire,
		options?: HandCallOptions,
	): Promise<HandScreenObservation>;
	screenEnd(hand: string, conversationId: string): Promise<void>;
	screenDecision(
		handId: string,
		sessionId: string,
		action: "allow" | "deny" | "continue" | "stop",
	): HandScreenDecisionResult;
	screenAttention(): HandScreenSnapshot[];
	screenVersion(): string;
	screenConversationArchived(conversationId: string): boolean;
	screenConversationStopped(conversationId: string): boolean;
}

export interface Hands {
	list(): HandInfo[];
	run(
		hand: string,
		command: string,
		timeoutMs?: number,
		options?: HandCallOptions,
	): Promise<HandRunResult>;
	checkCopyRoom(bytes: number): void;
	put(
		hand: string,
		to: string,
		data: Uint8Array,
		options?: HandCallOptions,
	): Promise<void>;
	get(hand: string, from: string, options?: HandCallOptions): Promise<Uint8Array>;
	revoke(id: string): boolean;
	stop(): void;
}

export interface HandsServer extends Hands, HandScreens {
	readonly port: number;
	readonly publicUrl: string;
	readonly exePath: string;
	readonly store: HandStore;
	readonly stopped: Promise<void>;
	listForApp(): HandAppInfo[];
	createPairingCode(): { code: string; expiresAt: string; pairingId: string };
}

export interface HandsTiming {
	helloMs: number;
	pingMs: number;
	silentMs: number;
	runGraceMs: number;
	cancelGraceMs: number;
	transferMs: number;
	screenAskMs: number;
	screenIdleMs: number;
	screenTotalMs: number;
	screenLookMs: number;
	screenActGraceMs: number;
}

export const HANDS_DEFAULT_TIMING: HandsTiming = {
	helloMs: 10_000,
	pingMs: 30_000,
	silentMs: 90_000,
	runGraceMs: 30_000,
	cancelGraceMs: 2_000,
	transferMs: 10 * 60_000,
	screenAskMs: 5 * 60_000,
	screenIdleMs: 5 * 60_000,
	screenTotalMs: 60 * 60_000,
	screenLookMs: 30_000,
	screenActGraceMs: 30_000,
};

const TOO_MANY_COPIES = "too many file copies at once; try again when the others finish";
const HANDS_MAX_HELD_BYTES = 2 * HAND_MAX_TRANSFER_BYTES;

export interface HandsServerDeps {
	store: HandStore;
	port: number;
	publicUrl?: string | undefined;
	exePath?: string | undefined;
	timing?: Partial<HandsTiming> | undefined;
	now?: (() => number) | undefined;
	conversationArchived?: ((conversationId: string) => boolean) | undefined;
	maxHeldBytes?: number | undefined;
}

export function redactHandPath(pathname: string): string {
	return /^\/hand\/install\/[^/]+$/.test(pathname) ? "/hand/install/<code>" : pathname;
}

interface WsData {
	handId: string;
	name: string;
}

interface HelloInfo {
	os: string;
	user: string;
	hostname: string;
	home: string;
	screen: boolean;
}

interface PendingCall {
	id: string;
	kind: "run" | "put" | "get";
	startedAt: number;
	conn: ConnState;
	timers: Timer[];
	removeAbort: () => void;
	done: boolean;
	onFrame: (frame: HandReply) => void;
	onAbort: () => void;
	onDisconnect: () => void;
}

interface ConnState {
	ws: ServerWebSocket<WsData>;
	handId: string;
	name: string;
	openedAt: number;
	lastSeen: number;
	connectedAt: number | null;
	hello: HelloInfo | null;
	closed: boolean;
	helloTimer: Timer | null;
	pingTimer: Timer | null;
	pending: Map<string, PendingCall>;
}

interface CallApi<T> {
	readonly id: string;
	send(frame: HandServerFrame): boolean;
	succeed(value: T, outcome: string): void;
	fail(err: HandCallError, outcome: string): void;
	isCancelled(): boolean;
	addTimer(timer: Timer): void;
	protocolViolation(message: string): void;
}

interface StartCallOptions<T> {
	conn: ConnState;
	kind: "run" | "put" | "get";
	signal?: AbortSignal | undefined;
	cancelMessage: string;
	deadline: { ms: number; label: string; message: string } | null;
	sendInitial(api: CallApi<T>): boolean;
	handleFrame(frame: HandReply, api: CallApi<T>): void;
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function issueText(error: { issues: readonly { message: string }[] }): string {
	return error.issues[0]?.message ?? "invalid input";
}

async function readBounded(req: Request, cap: number): Promise<Uint8Array | null> {
	const declared = Number(req.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > cap) return null;
	const body = req.body;
	if (body === null) return new Uint8Array(0);
	await using owner = ownedReader<Uint8Array>(body);
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await owner.reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) return null;
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

function bindAbort(call: PendingCall, signal: AbortSignal | undefined): void {
	if (signal === undefined) {
		call.removeAbort = () => {};
		return;
	}
	const listener = (): void => {
		if (!call.done) call.onAbort();
	};
	signal.addEventListener("abort", listener, { once: true });
	call.removeAbort = () => signal.removeEventListener("abort", listener);
}

export function startHandsServer(deps: HandsServerDeps): HandsServer {
	const store = deps.store;
	const timing: HandsTiming = { ...HANDS_DEFAULT_TIMING, ...deps.timing };
	const now = deps.now ?? Date.now;
	const conns = new Map<ServerWebSocket<WsData>, ConnState>();
	const active = new Map<string, ConnState>();
	const lastUser = new Map<string, string>();
	const maxHeldBytes = deps.maxHeldBytes ?? HANDS_MAX_HELD_BYTES;
	let heldBytes = 0;
	function checkCopyRoom(bytes: number): void {
		if (heldBytes + bytes > maxHeldBytes) throw new HandCallError("busy", TOO_MANY_COPIES);
	}

	function sendFrame(conn: ConnState, frame: HandServerFrame): boolean {
		if (conn.closed) return false;
		try {
			conn.ws.send(JSON.stringify(frame));
			return true;
		} catch {
			return false;
		}
	}

	const screenSessions: HandScreenSessions = createHandScreenSessions({
		send: (handId, frame) => {
			const conn = active.get(handId);
			return conn !== undefined && !conn.closed && sendFrame(conn, frame);
		},
		online: (handId) => {
			const conn = active.get(handId);
			return conn !== undefined && !conn.closed && conn.hello !== null;
		},
		timing: {
			askMs: timing.screenAskMs,
			idleMs: timing.screenIdleMs,
			totalMs: timing.screenTotalMs,
			lookMs: timing.screenLookMs,
			actGraceMs: timing.screenActGraceMs,
		},
		now,
		...(deps.conversationArchived === undefined
			? {}
			: { conversationArchived: deps.conversationArchived }),
	});
	function finishCall(call: PendingCall, outcome: string): boolean {
		if (call.done) return false;
		call.done = true;
		for (const timer of call.timers.splice(0)) timer.cancel();
		call.removeAbort();
		call.conn.pending.delete(call.id);
		log.info("hand call", {
			hand: call.conn.name,
			kind: call.kind,
			ms: Math.max(0, now() - call.startedAt),
			outcome,
		});
		return true;
	}

	function startCall<T>(options: StartCallOptions<T>): Promise<T> {
		const id = randomBytes(12).toString("hex");
		return new Promise<T>((resolve, reject) => {
			const conn = options.conn;
			let cancelled = false;
			const call: PendingCall = {
				id,
				kind: options.kind,
				startedAt: now(),
				conn,
				timers: [],
				removeAbort: () => {},
				done: false,
				onFrame: () => {},
				onAbort: () => {},
				onDisconnect: () => {},
			};
			const api: CallApi<T> = {
				id,
				send: (frame) => sendFrame(conn, frame),
				succeed: (value, outcome) => {
					if (finishCall(call, outcome)) resolve(value);
				},
				fail: (err, outcome) => {
					if (finishCall(call, outcome)) reject(err);
				},
				isCancelled: () => cancelled,
				addTimer: (timer) => {
					call.timers.push(timer);
				},
				protocolViolation: (message) => {
					api.fail(new HandCallError("protocol", message), "protocol");
					closeConn(conn, 1008, "protocol error", "protocol-error");
				},
			};
			call.onFrame = (frame) => options.handleFrame(frame, api);
			call.onAbort = () => {
				if (call.done || cancelled) return;
				cancelled = true;
				for (const timer of call.timers.splice(0)) timer.cancel();
				api.send({ type: "cancel", id });
				api.addTimer(
					after(timing.cancelGraceMs, "hand cancel grace", () => {
						api.fail(new HandCallError("cancelled", options.cancelMessage), "cancelled");
					}),
				);
			};
			call.onDisconnect = () => {
				api.fail(
					new HandCallError("connection-lost", `connection to hand "${conn.name}" was lost`),
					"connection-lost",
				);
			};
			conn.pending.set(id, call);
			bindAbort(call, options.signal);
			if (!options.sendInitial(api)) {
				api.fail(new HandCallError("offline", `hand "${conn.name}" is offline`), "connection-lost");
				return;
			}
			if (options.deadline !== null && !call.done) {
				const deadline = options.deadline;
				api.addTimer(
					after(deadline.ms, deadline.label, () => {
						api.send({ type: "cancel", id });
						api.fail(new HandCallError("timeout", deadline.message), "timeout");
					}),
				);
			}
		});
	}

	function teardown(conn: ConnState, reason: string): void {
		if (conn.closed) return;
		conn.closed = true;
		conn.helloTimer?.cancel();
		conn.helloTimer = null;
		conn.pingTimer?.cancel();
		conn.pingTimer = null;
		conns.delete(conn.ws);
		const wasActive = active.get(conn.handId) === conn;
		if (wasActive) active.delete(conn.handId);
		if (wasActive) screenSessions.onConnectionLost(conn.handId, reason);
		for (const call of [...conn.pending.values()]) call.onDisconnect();
		log.info("hand disconnect", {
			hand: conn.name,
			reason,
			ms: Math.max(0, now() - conn.openedAt),
		});
	}

	function closeConn(
		conn: ConnState,
		code: number,
		reason: string,
		logReason: string,
	): void {
		if (conn.closed) return;
		teardown(conn, logReason);
		try {
			conn.ws.close(code, reason);
		} catch {
			return;
		}
	}

	function requireOnline(name: string): ConnState {
		const record = store.findByName(name);
		if (record === null) {
			throw new HandCallError("unknown-hand", `unknown hand "${name}"`);
		}
		const conn = active.get(record.id);
		if (conn === undefined || conn.closed || conn.hello === null) {
			throw new HandCallError("offline", `hand "${name}" is offline`);
		}
		return conn;
	}

	function handleHello(conn: ConnState, raw: unknown): void {
		const parsed = handHelloSchema.safeParse(raw);
		if (!parsed.success) {
			log.warn("hand refused", { reason: "bad-hello", hand: conn.name });
			closeConn(conn, 1008, "invalid hello", "bad-hello");
			return;
		}
		if (store.get(conn.handId) === null) {
			log.warn("hand refused", { reason: "revoked", hand: conn.name });
			closeConn(conn, 4001, "revoked", "revoked");
			return;
		}
		conn.helloTimer?.cancel();
		conn.helloTimer = null;
		conn.hello = {
			os: parsed.data.os,
			user: parsed.data.user,
			hostname: parsed.data.hostname,
			home: parsed.data.home,
			screen: parsed.data.screen === true,
		};
		lastUser.set(conn.handId, conn.hello.user);
		conn.connectedAt = now();
		conn.lastSeen = conn.connectedAt;
		const previous = active.get(conn.handId);
		if (previous !== undefined && previous !== conn) {
			closeConn(previous, 4002, "replaced", "replaced");
		}
		active.set(conn.handId, conn);
		conn.pingTimer = every(
			timing.pingMs,
			"hand ping",
			() => {
				if (conn.closed) return;
				const silent = now() - conn.lastSeen;
				if (silent >= timing.silentMs) {
					closeConn(conn, 4000, "silent", "silent");
					return;
				}
				sendFrame(conn, { type: "ping" });
			},
			{ unref: true },
		);
		log.info("hand connect", {
			hand: conn.name,
			os: conn.hello.os,
			user: conn.hello.user,
			hostname: conn.hello.hostname,
		});
		sendFrame(conn, { type: "ping" });
	}

	function invalidFrame(conn: ConnState): void {
		log.warn("hand frame invalid", {
			hand: conn.name,
			phase: conn.hello === null ? "hello" : "reply",
		});
		closeConn(conn, 1008, "invalid frame", "invalid-frame");
	}

	function onMessage(ws: ServerWebSocket<WsData>, message: string | Buffer): void {
		const conn = conns.get(ws);
		if (conn === undefined || conn.closed) return;
		conn.lastSeen = now();
		if (typeof message !== "string") {
			invalidFrame(conn);
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(message);
		} catch {
			invalidFrame(conn);
			return;
		}
		if (conn.hello === null) {
			handleHello(conn, parsed);
			return;
		}
		if (store.get(conn.handId) === null) {
			closeConn(conn, 4001, "revoked", "revoked");
			return;
		}
		const frame = handReplySchema.safeParse(parsed);
		if (!frame.success) {
			invalidFrame(conn);
			return;
		}
		if (frame.data.type === "screen_state") {
			screenSessions.onState(conn.handId, frame.data);
			return;
		}
		if (frame.data.type === "screen_look_result" || frame.data.type === "screen_act_result") {
			screenSessions.onResult(conn.handId, frame.data);
			return;
		}
		if (frame.data.type === "error") {
			const message = frame.data.message.slice(0, HAND_ERROR_TEXT_MAX);
			const call = conn.pending.get(frame.data.id);
			if (call !== undefined) {
				call.onFrame({ ...frame.data, message });
				return;
			}
			screenSessions.onError(conn.handId, frame.data.id, message);
			return;
		}
		if (frame.data.type === "pong") return;
		const call = conn.pending.get(frame.data.id);
		if (call === undefined) return;
		call.onFrame(frame.data);
	}

	async function handlePair(req: Request): Promise<Response> {
		const bytes = await readBounded(req, PAIR_BODY_CAP);
		if (bytes === null) {
			log.warn("hand refused", { reason: "body-too-large" });
			return json({ error: "body too large" }, 413);
		}
		let raw: unknown;
		try {
			raw = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			log.warn("hand refused", { reason: "bad-json" });
			return json({ error: "invalid request" }, 400);
		}
		const parsed = handPairRequestSchema.safeParse(raw);
		if (!parsed.success) {
			log.warn("hand refused", { reason: "bad-request" });
			return json({ error: "invalid request" }, 400);
		}
		const replaced =
			parsed.data.replaces === undefined ? null : store.verifyKey(parsed.data.replaces);
		const outcome = store.pair({
			code: parsed.data.code,
			name: parsed.data.name,
			os: parsed.data.os,
			...(parsed.data.replaces === undefined ? {} : { replaces: parsed.data.replaces }),
		});
		if (!outcome.ok) {
			log.warn("hand refused", { reason: outcome.reason });
			return outcome.reason === "name-taken"
				? json({ error: "name already in use" }, 409)
				: json({ error: "invalid pairing code" }, 401);
		}
		log.info("hand pair", {
			hand: outcome.hand.name,
			id: outcome.hand.id,
			os: outcome.hand.os,
		});
		if (replaced !== null && replaced.id === outcome.hand.id) {
			for (const conn of [...conns.values()]) {
				if (conn.handId === outcome.hand.id) closeConn(conn, 4001, "paired again", "paired-again");
			}
		}
		return json({ id: outcome.hand.id, key: outcome.key, name: outcome.hand.name });
	}

	function handleConnect(req: Request, server: Server<WsData>): Response | undefined {
		const header = (req.headers.get("authorization") ?? "").trim();
		const match = /^Bearer\s+(\S+)$/i.exec(header);
		if (match === null) {
			log.warn("hand refused", { reason: "missing-key" });
			return json({ error: "unauthorized" }, 401);
		}
		const record = store.verifyKey(match[1] ?? "");
		if (record === null) {
			log.warn("hand refused", { reason: "bad-key" });
			return json({ error: "unauthorized" }, 401);
		}
		if (!server.upgrade(req, { data: { handId: record.id, name: record.name } })) {
			log.warn("hand refused", { reason: "not-upgrade" });
			return json({ error: "expected websocket upgrade" }, 400);
		}
		return undefined;
	}

	const exePath = deps.exePath ?? join(import.meta.dir, "..", "goblin-hand.exe");
	let publicUrl = deps.publicUrl?.replace(/\/+$/, "") ?? "";
	const server = Bun.serve<WsData>({
		hostname: "127.0.0.1",
		port: deps.port,
		idleTimeout: 255,
		websocket: {
			idleTimeout: 0,
			sendPings: false,
			maxPayloadLength: HAND_MAX_FRAME_BYTES,
			open(ws) {
				const data = ws.data;
				const conn: ConnState = {
					ws,
					handId: data.handId,
					name: data.name,
					openedAt: now(),
					lastSeen: now(),
					connectedAt: null,
					hello: null,
					closed: false,
					helloTimer: null,
					pingTimer: null,
					pending: new Map(),
				};
				conns.set(ws, conn);
				conn.helloTimer = after(timing.helloMs, "hand hello timeout", () => {
					if (conn.closed) return;
					log.warn("hand refused", { reason: "hello-timeout", hand: conn.name });
					closeConn(conn, 4000, "hello timeout", "hello-timeout");
				});
			},
			message(ws, message) {
				onMessage(ws, message);
			},
			close(ws) {
				const conn = conns.get(ws);
				if (conn !== undefined) teardown(conn, "closed");
			},
		},
		async fetch(req, srv) {
			const url = new URL(req.url);
			try {
				if (req.headers.get("origin") !== null) {
					log.warn("hand refused", {
						reason: "origin",
						path: redactHandPath(url.pathname),
					});
					return json({ error: "origin not allowed" }, 403);
				}
				const install = /^\/hand\/install\/([^/]+)$/.exec(url.pathname);
				if (install !== null) {
					if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
					let code = "";
					try {
						code = decodeURIComponent(install[1] ?? "");
					} catch (err) {
						void err;
					}
					if (!store.codeValid(code)) {
						log.warn("hand refused", { reason: "install-code" });
						return new Response("not found", { status: 404, headers: NO_STORE });
					}
					return new Response(buildHandInstallScript(publicUrl, code), {
						status: 200,
						headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" },
					});
				}
				if (url.pathname === "/hand/goblin-hand.exe") {
					if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
					const header = (req.headers.get("authorization") ?? "").trim();
					const match = /^Bearer\s+(\S+)$/i.exec(header);
					if (match === null || !store.codeValid(match[1] ?? "")) {
						log.warn("hand refused", { reason: "install-code" });
						return json({ error: "unauthorized" }, 401);
					}
					let size: number;
					try {
						const stat = statSync(exePath);
						if (!stat.isFile()) return json({ error: "not found" }, 404);
						size = stat.size;
					} catch (err) {
						if (isErrno(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
							return json({ error: "not found" }, 404);
						}
						throw err;
					}
					return new Response(Bun.file(exePath), {
						status: 200,
						headers: {
							...NO_STORE,
							"content-type": "application/octet-stream",
							"content-length": String(size),
						},
					});
				}
				if (url.pathname === "/hand/pair") {
					if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
					return await handlePair(req);
				}
				if (url.pathname === "/hand/connect") {
					if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
					return handleConnect(req, srv);
				}
				return new Response("not found", { status: 404 });
			} catch (err) {
				log.error("hand request failed", err, {
					method: req.method,
					path: redactHandPath(url.pathname),
				});
				return json({ error: "internal" }, 500);
			}
		},
	});

	const port = server.port ?? deps.port;
	if (publicUrl === "") publicUrl = `http://127.0.0.1:${port}`;
	log.info("hand listener listening", { port });
	let stopped: Promise<void> = Promise.resolve();

	const hands: HandsServer = {
		port,
		publicUrl,
		exePath,
		store,

		list() {
			return store.list().map((record) => {
				const conn = active.get(record.id);
				const online = conn !== undefined && !conn.closed && conn.hello !== null;
				const hello = online ? conn.hello : null;
				return {
					name: record.name,
					os: hello?.os ?? record.os,
					online,
					user: hello?.user ?? null,
					home: hello?.home ?? null,
				};
			});
		},

		listForApp() {
			return store.list().map((record) => {
				const conn = active.get(record.id);
				const hello = conn !== undefined && !conn.closed ? conn.hello : null;
				const online = hello !== null;
				const current = screenSessions.current(record.id);
				const screen =
					current === null || current.state === "ended"
						? undefined
						: { sessionId: current.sessionId, state: current.state };
				return {
					id: record.id,
					name: record.name,
					os: hello?.os ?? record.os,
					online,
					user: hello?.user ?? lastUser.get(record.id) ?? null,
					connectedAt:
						online && conn?.connectedAt != null
							? new Date(conn.connectedAt).toISOString()
							: null,
					pairingId: store.pairingOf(record.id),
					...(screen === undefined
						? {}
						: {
								screen: {
									sessionId: screen.sessionId,
									state: screen.state,
									cause: null,
								},
							}),
				};
			});
		},

		createPairingCode() {
			return store.mintPairingCodeWithExpiry();
		},

		async screenStart(hand, conversationId, reason, options = {}) {
			const conn = requireOnline(hand);
			if (conn.hello?.screen !== true) {
				throw new HandScreenError(
					"unsupported",
					"screen control is not available on this computer",
				);
			}
			return await screenSessions.start(
				{ id: conn.handId, name: conn.name },
				conversationId,
				reason,
				options,
			);
		},

		async screenLook(hand, conversationId, monitor, options = {}) {
			const record = store.findByName(hand);
			if (record === null) throw new HandScreenError("unknown-hand", `unknown hand "${hand}"`);
			return await screenSessions.look(
				{ id: record.id, name: record.name },
				conversationId,
				monitor,
				options,
			);
		},

		async screenAct(hand, conversationId, observationId, act, options = {}) {
			const record = store.findByName(hand);
			if (record === null) throw new HandScreenError("unknown-hand", `unknown hand "${hand}"`);
			return await screenSessions.act(
				{ id: record.id, name: record.name },
				conversationId,
				observationId,
				act,
				options,
			);
		},

		async screenEnd(hand, conversationId) {
			const record = store.findByName(hand);
			if (record === null) throw new HandScreenError("unknown-hand", `unknown hand "${hand}"`);
			await screenSessions.end({ id: record.id, name: record.name }, conversationId);
		},

		screenDecision(handId, sessionId, action) {
			return screenSessions.decide(handId, sessionId, action);
		},

		screenAttention() {
			return screenSessions.attention();
		},

		screenVersion() {
			return screenSessions.version();
		},

		screenConversationArchived(conversationId) {
			return screenSessions.conversationArchived(conversationId);
		},

		screenConversationStopped(conversationId) {
			return screenSessions.conversationStopped(conversationId);
		},
		async run(hand, command, timeoutMs, options = {}) {
			if (options.signal?.aborted === true) {
				throw new HandCallError("cancelled", "hand run cancelled before starting");
			}
			const limit = clampHandTimeout(timeoutMs);
			const parsedRun = handRunSchema.safeParse({
				type: "run",
				id: "run",
				command,
				timeoutMs: limit,
			});
			if (!parsedRun.success) {
				throw new HandCallError("hand-error", `invalid run: ${issueText(parsedRun.error)}`);
			}
			const conn = requireOnline(hand);
			return await startCall<HandRunResult>({
				conn,
				kind: "run",
				signal: options.signal,
				cancelMessage: "hand run was cancelled",
				deadline: {
					ms: limit + timing.runGraceMs,
					label: "hand run deadline",
					message: `hand "${conn.name}" did not answer the command in time`,
				},
				sendInitial: (api) => api.send({ type: "run", id: api.id, command, timeoutMs: limit }),
				handleFrame: (frame, api) => {
					if (frame.type === "result") {
						api.succeed(
							{
								exitCode: frame.exitCode,
								output: frame.output,
								timedOut: frame.timedOut,
								truncated: frame.truncated,
							},
							api.isCancelled() ? "cancelled" : frame.timedOut ? "timeout" : "ok",
						);
						return;
					}
					if (frame.type === "error") {
						const cancelled = api.isCancelled();
						api.fail(
							new HandCallError(
								cancelled ? "cancelled" : "hand-error",
								cancelled ? "hand run was cancelled" : frame.message,
							),
							cancelled ? "cancelled" : "error",
						);
						return;
					}
					api.protocolViolation("unexpected frame for run");
				},
			});
		},

		checkCopyRoom,

		async put(hand, to, data, options = {}) {
			if (options.signal?.aborted === true) {
				throw new HandCallError("cancelled", "hand put cancelled before starting");
			}
			if (data.byteLength > HAND_MAX_TRANSFER_BYTES) {
				throw new HandCallError("hand-error", "file exceeds the 100 MiB cap");
			}
			const digest = sha256Hex(data);
			const parsedPut = handPutStartSchema.safeParse({
				type: "put",
				id: "put",
				path: to,
				size: data.byteLength,
				sha256: digest,
			});
			if (!parsedPut.success) {
				throw new HandCallError("hand-error", `invalid put: ${issueText(parsedPut.error)}`);
			}
			const conn = requireOnline(hand);
			checkCopyRoom(data.byteLength);
			const chunkCount = Math.ceil(data.byteLength / HAND_CHUNK_BYTES);
			let sentIndex = -1;
			let ended = false;
			const sendChunk = (index: number, api: CallApi<void>): void => {
				const start = index * HAND_CHUNK_BYTES;
				const end = Math.min(data.byteLength, start + HAND_CHUNK_BYTES);
				sentIndex = index;
				if (
					!api.send({
						type: "put_chunk",
						id: api.id,
						index,
						data: encodeHandChunk(data.subarray(start, end)),
					})
				) {
					api.fail(
						new HandCallError("connection-lost", `connection to hand "${conn.name}" was lost`),
						"connection-lost",
					);
				}
			};
			const sendEnd = (api: CallApi<void>): void => {
				ended = true;
				if (!api.send({ type: "put_end", id: api.id })) {
					api.fail(
						new HandCallError("connection-lost", `connection to hand "${conn.name}" was lost`),
						"connection-lost",
					);
				}
			};
			heldBytes += data.byteLength;
			try {
				return await startCall<void>({
					conn,
					kind: "put",
					signal: options.signal,
					cancelMessage: "hand put was cancelled",
					deadline: {
						ms: timing.transferMs,
						label: "hand put deadline",
						message: "hand put timed out",
					},
					sendInitial: (api) => {
						if (
							!api.send({
								type: "put",
								id: api.id,
								path: to,
								size: data.byteLength,
								sha256: digest,
							})
						) {
							return false;
						}
						if (chunkCount === 0) sendEnd(api);
						else sendChunk(0, api);
						return true;
					},
					handleFrame: (frame, api) => {
						if (frame.type === "put_ack") {
							if (ended || frame.index !== sentIndex) {
								api.protocolViolation("unexpected put_ack");
								return;
							}
							if (sentIndex + 1 < chunkCount) sendChunk(sentIndex + 1, api);
							else sendEnd(api);
							return;
						}
						if (frame.type === "put_done") {
							if (api.isCancelled()) {
								api.fail(new HandCallError("cancelled", "hand put was cancelled"), "cancelled");
							} else {
								api.succeed(undefined, "ok");
							}
							return;
						}
						if (frame.type === "error") {
							const cancelled = api.isCancelled();
							api.fail(
								new HandCallError(
									cancelled ? "cancelled" : "hand-error",
									cancelled ? "hand put was cancelled" : frame.message,
								),
								cancelled ? "cancelled" : "error",
							);
							return;
						}
						api.protocolViolation("unexpected frame for put");
					},
				});
			} finally {
				heldBytes -= data.byteLength;
			}
		},

		async get(hand, from, options = {}) {
			if (options.signal?.aborted === true) {
				throw new HandCallError("cancelled", "hand get cancelled before starting");
			}
			const parsedGet = handGetSchema.safeParse({ type: "get", id: "get", path: from });
			if (!parsedGet.success) {
				throw new HandCallError("hand-error", `invalid get: ${issueText(parsedGet.error)}`);
			}
			const conn = requireOnline(hand);
			let lastChunkSeen = false;
			let expectedIndex = 0;
			let total = 0;
			const chunks: Buffer[] = [];
			const hash = createHash("sha256");
			try {
				return await startCall<Uint8Array>({
					conn,
					kind: "get",
					signal: options.signal,
					cancelMessage: "hand get was cancelled",
					deadline: {
						ms: timing.transferMs,
						label: "hand get deadline",
						message: "hand get timed out",
					},
					sendInitial: (api) => api.send({ type: "get", id: api.id, path: from }),
					handleFrame: (frame, api) => {
						if (frame.type === "get_chunk") {
							if (frame.index !== expectedIndex) {
								api.protocolViolation("unexpected get_chunk index");
								return;
							}
							let bytes: Buffer;
							try {
								bytes = Buffer.from(decodeHandChunk(frame.data));
							} catch {
								api.protocolViolation("invalid get_chunk");
								return;
							}
							if (total + bytes.byteLength > HAND_MAX_TRANSFER_BYTES) {
								api.protocolViolation("get transfer exceeds 100 MiB");
								return;
							}
							if (lastChunkSeen) {
								api.protocolViolation("get_chunk after the last chunk");
								return;
							}
							if (heldBytes + bytes.byteLength > maxHeldBytes) {
								api.send({ type: "cancel", id: api.id });
								api.fail(
									new HandCallError(
										"busy",
										TOO_MANY_COPIES,
									),
									"error",
								);
								return;
							}
							lastChunkSeen = bytes.byteLength < HAND_CHUNK_BYTES;
							heldBytes += bytes.byteLength;
							chunks.push(bytes);
							hash.update(bytes);
							total += bytes.byteLength;
							expectedIndex += 1;
							if (!api.send({ type: "get_ack", id: api.id, index: frame.index })) {
								api.fail(
									new HandCallError(
										"connection-lost",
										`connection to hand "${conn.name}" was lost`,
									),
									"connection-lost",
								);
							}
							return;
						}
						if (frame.type === "get_done") {
							if (frame.size !== total) {
								api.fail(new HandCallError("hand-error", "hand get size mismatch"), "error");
								return;
							}
							if (frame.sha256 !== hash.digest("hex")) {
								api.fail(new HandCallError("hand-error", "hand get checksum mismatch"), "error");
								return;
							}
							if (api.isCancelled()) {
								api.fail(new HandCallError("cancelled", "hand get was cancelled"), "cancelled");
							} else {
								api.succeed(Buffer.concat(chunks, total), "ok");
							}
							return;
						}
						if (frame.type === "error") {
							const cancelled = api.isCancelled();
							api.fail(
								new HandCallError(
									cancelled ? "cancelled" : "hand-error",
									cancelled ? "hand get was cancelled" : frame.message,
								),
								cancelled ? "cancelled" : "error",
							);
							return;
						}
						api.protocolViolation("unexpected frame for get");
					},
				});
			} finally {
				heldBytes -= total;
				chunks.length = 0;
			}
		},

		revoke(id) {
			const record = store.get(id);
			if (record === null) return false;
			const removed = store.revoke(record.id);
			if (!removed) return false;
			lastUser.delete(record.id);
			log.info("hand revoke", { hand: record.name, id: record.id });
			for (const conn of [...conns.values()]) {
				if (conn.handId !== record.id) continue;
				closeConn(conn, 4001, "revoked", "revoked");
			}
			return true;
		},

		get stopped() {
			return stopped;
		},

		stop() {
			for (const conn of [...conns.values()]) {
				closeConn(conn, 1001, "Goblin is shutting down.", "shutdown");
			}
			try {
				stopped = Promise.resolve(server.stop(true)).catch(() => undefined);
			} catch (err) {
				void err;
			}
		},
	};
	return hands;
}
