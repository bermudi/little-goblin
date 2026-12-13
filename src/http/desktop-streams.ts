import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { DesktopLeaseError } from '../desktops.ts';
import type { Desktops } from '../desktops.ts';
import { ownedReader } from "../dispose.ts";
import type { LiveViewMode } from "../desktops-cua.ts";
import { log } from "../log.ts";
import type { PodmanStream } from "../podman.ts";
import { every } from '../timing.ts';
import type { Timer } from '../timing.ts';
import { DESKTOP_STREAM_CLOSE } from "./app-wire.ts";
import { matchGroup } from "../match-group.ts";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const STREAM_RE = /^\/api\/app\/desktops\/([^/]+)\/stream$/;
const TICKET_TTL_MS = 30_000;
const MAX_STREAMS_PER_DESKTOP = 4;
const RENEW_EVERY_MS = 60_000;
const MISSING_BINARY_RE = /No such file or directory|not found in \$PATH|executable file .* not found/i;
const NO_STORE = { "cache-control": "no-store" };

export interface StreamData {
	id: number;
	desktop: string;
	mode: LiveViewMode;
	openedAt: number;
	stream: PodmanStream | null;
	pending: Uint8Array[];
	drained: (() => void) | null;
	closed: boolean;
	bytesIn: number;
	bytesOut: number;
}

export interface DesktopStreams {
	mint(desktop: string, mode: LiveViewMode): string;
	isStreamPath(pathname: string): boolean;
	upgrade(req: Request, url: URL, server: Server<StreamData>): Response | undefined;
	websocket: WebSocketHandler<StreamData>;
	closeControl(desktop: string, reason: string): void;
	stop(): void;
}

export interface DesktopStreamsDeps {
	pool: Desktops;
	now(): Date;
}

function json(body: unknown, status: number): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

export function desktopNameOf(segment: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch {
		return null;
	}
	return NAME_RE.test(decoded) ? decoded : null;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function closeReason(text: string): string {
	return text.length <= 120 ? text : `${text.slice(0, 119)}…`;
}

export function makeDesktopStreams(deps: DesktopStreamsDeps): DesktopStreams {
	const tickets = new Map<string, { desktop: string; mode: LiveViewMode; expiresAt: number }>();
	const sockets = new Map<string, Set<ServerWebSocket<StreamData>>>();
	let renewTimer: Timer | null = null;
	let nextId = 0;

	const nowMs = (): number => deps.now().getTime();

	function controlDesktops(): string[] {
		return [...sockets]
			.filter(([, set]) => [...set].some((ws) => ws.data.mode === "control" && !ws.data.closed))
			.map(([name]) => name);
	}

	function endControl(ws: ServerWebSocket<StreamData>, reason: string): void {
		const data = ws.data;
		if (data.closed) return;
		data.closed = true;
		data.stream?.kill();
		data.drained?.();
		data.drained = null;
		ws.close(DESKTOP_STREAM_CLOSE.controlEnded, closeReason(reason));
	}

	function closeControl(desktop: string, reason: string): void {
		let closed = 0;
		for (const ws of sockets.get(desktop) ?? []) {
			if (ws.data.mode !== "control" || ws.data.closed) continue;
			endControl(ws, reason);
			closed += 1;
		}
		if (closed > 0) log.info("desktop control streams closed", { desktop, reason, streams: closed });
	}

	async function renewAll(): Promise<void> {
		const desktops = controlDesktops();
		if (desktops.length === 0) {
			renewTimer?.cancel();
			renewTimer = null;
			return;
		}
		for (const desktop of desktops) {
			if (!controlDesktops().includes(desktop)) continue;
			try {
				await deps.pool.renewControl(desktop, nowMs());
			} catch (err) {
				log.warn("desktop control renewal failed — closing control streams", err, { desktop });
				closeControl(desktop, "You no longer control this desktop.");
			}
		}
	}

	function ensureRenewal(): void {
		if (renewTimer !== null) return;
		renewTimer = every(RENEW_EVERY_MS, "desktop control renewal", renewAll, { unref: true });
	}

	async function attach(ws: ServerWebSocket<StreamData>): Promise<void> {
		const data = ws.data;
		let stream: PodmanStream;
		try {
			stream = await deps.pool.openLiveView(data.desktop, data.mode, nowMs());
		} catch (err) {
			const refused = err instanceof DesktopLeaseError;
			log.warn("desktop stream could not start", err, { desktop: data.desktop, mode: data.mode, stream: data.id });
			if (!data.closed) {
				data.closed = true;
				ws.close(refused ? DESKTOP_STREAM_CLOSE.refused : 1011, closeReason(errorText(err)));
			}
			return;
		}
		if (data.closed) {
			stream.kill();
			return;
		}
		data.stream = stream;
		for (const chunk of data.pending) stream.write(chunk);
		data.pending = [];
		try {
			await using owner = ownedReader(stream.stdout);
			for (;;) {
				const { value, done } = await owner.reader.read();
				if (done || data.closed) break;
				data.bytesOut += value.byteLength;
				const sent = ws.send(value);
				if (sent === 0) break;
				if (sent === -1) {
					await new Promise<void>((resolve) => {
						data.drained = resolve;
					});
				}
			}
		} catch (err) {
			log.warn("desktop stream read failed", err, { desktop: data.desktop, mode: data.mode, stream: data.id });
		}
		stream.kill();
		const exit = await stream.exited;
		if (data.closed) return;
		data.closed = true;
		const missing = data.bytesOut === 0 && MISSING_BINARY_RE.test(exit.stderr);
		if (missing) {
			log.warn("desktop live view unavailable — the desktop image lacks x11vnc or socat", {
				desktop: data.desktop,
				stderr: exit.stderr.trim().slice(0, 300),
			});
			ws.close(
				DESKTOP_STREAM_CLOSE.noLiveView,
				"This desktop's image has no live view. Rebuild the desktop image and recreate the desktop.",
			);
			return;
		}
		ws.close(1011, "The live view ended.");
	}

	return {
		mint(desktop, mode) {
			const now = nowMs();
			for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
			const ticket = randomBytes(24).toString("base64url");
			tickets.set(ticket, { desktop, mode, expiresAt: now + TICKET_TTL_MS });
			log.info("desktop stream ticket minted", { desktop, mode });
			return ticket;
		},

		isStreamPath(pathname) {
			return STREAM_RE.test(pathname);
		},

		upgrade(req, url, server) {
			const match = STREAM_RE.exec(url.pathname);
			const desktop = match === null ? null : desktopNameOf(matchGroup(match, 1));
			if (desktop === null) return json({ error: "no such desktop" }, 404);
			const raw = url.searchParams.get("ticket") ?? "";
			const ticket = tickets.get(raw);
			tickets.delete(raw);
			if (ticket === undefined || ticket.expiresAt <= nowMs() || ticket.desktop !== desktop) {
				log.warn("desktop stream refused — missing, used or expired ticket", { desktop });
				return json({ error: "unauthorized" }, 401);
			}
			const open = [...(sockets.get(desktop) ?? [])].filter((ws) => !ws.data.closed).length;
			if (open >= MAX_STREAMS_PER_DESKTOP) {
				log.warn("desktop stream refused — too many open streams", { desktop, open });
				return json({ error: `desktop ${desktop} already has ${open} live views open` }, 429);
			}
			const data: StreamData = {
				id: ++nextId,
				desktop,
				mode: ticket.mode,
				openedAt: nowMs(),
				stream: null,
				pending: [],
				drained: null,
				closed: false,
				bytesIn: 0,
				bytesOut: 0,
			};
			if (!server.upgrade(req, { data })) {
				log.warn("desktop stream refused — not a websocket upgrade", { desktop });
				return json({ error: "expected a websocket upgrade" }, 400);
			}
			return undefined;
		},

		websocket: {
			open(ws) {
				const data = ws.data;
				const set = sockets.get(data.desktop) ?? new Set();
				set.add(ws);
				sockets.set(data.desktop, set);
				log.info("desktop stream opened", { desktop: data.desktop, mode: data.mode, stream: data.id });
				if (data.mode === "control") ensureRenewal();
				void attach(ws);
			},
			message(ws, message) {
				if (typeof message === "string") return;
				const data = ws.data;
				if (data.closed) return;
				const bytes = new Uint8Array(message);
				data.bytesIn += bytes.byteLength;
				if (data.stream === null) data.pending.push(bytes);
				else data.stream.write(bytes);
			},
			drain(ws) {
				const resolve = ws.data.drained;
				ws.data.drained = null;
				resolve?.();
			},
			close(ws, code, reason) {
				const data = ws.data;
				data.closed = true;
				data.stream?.kill();
				data.drained?.();
				data.drained = null;
				const set = sockets.get(data.desktop);
				set?.delete(ws);
				if (set !== undefined && set.size === 0) sockets.delete(data.desktop);
				log.info("desktop stream closed", {
					desktop: data.desktop,
					mode: data.mode,
					stream: data.id,
					code,
					...(reason === "" ? {} : { reason }),
					bytesIn: data.bytesIn,
					bytesOut: data.bytesOut,
					ms: nowMs() - data.openedAt,
				});
			},
		},

		closeControl,

		stop() {
			renewTimer?.cancel();
			renewTimer = null;
			for (const set of sockets.values()) {
				for (const ws of set) {
					ws.data.closed = true;
					ws.data.stream?.kill();
					ws.close(1001, "Goblin is shutting down.");
				}
			}
			sockets.clear();
			tickets.clear();
		},
	};
}
