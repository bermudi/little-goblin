import { afterEach, describe, expect, jest, test } from "bun:test";
import type { Server } from "bun";
import type { AgentChild } from "../agent-children.ts";
import { BoundaryError } from "../boundary-error.ts";
import { DesktopLeaseError, type Desktops } from "../desktops.ts";
import { LEASE_TTL_MS, leaseHeldBy, type DesktopRow, type LeaseHolder } from "../desktops-store.ts";
import type { LiveViewMode } from "../desktops-cua.ts";
import type { PodmanStream } from "../podman.ts";
import type { DevelopmentInput } from "../wake-store.ts";
import { handleDesktopsRoute } from "./app-desktops.ts";
import type { AppDesktopsDeps } from "./app-shared.ts";
import { makeDesktopStreams, type DesktopStreams, type StreamData } from "./desktop-streams.ts";
import { DESKTOP_STREAM_CLOSE, type AppDesktopTicket, type AppDesktopView } from "./app-wire.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const OPERATOR: LeaseHolder = { kind: "operator" };
const CHILD_ID = "app/child-1";
const PARENT_ID = "app/parent-1";

function row(over: Partial<DesktopRow> = {}): DesktopRow {
	return {
		name: "d1",
		container: "goblin-desk-d1",
		image: "localhost/goblin-desktop:2",
		network: false,
		reserved: false,
		leaseKind: "conversation",
		leaseId: CHILD_ID,
		leaseExpiresAt: NOW.getTime() + LEASE_TTL_MS,
		lastObsId: null,
		lastObsUsed: false,
		lastObsHash: null,
		lastActSig: null,
		lastActFrameHash: null,
		shotSeq: 0,
		createdAt: 1,
		lastUsedAt: 1,
		...over,
	};
}

function child(over: Partial<AgentChild> = {}): AgentChild {
	return {
		conversationId: CHILD_ID,
		parentConversationId: PARENT_ID,
		type: "computer",
		status: "needs-input",
		task: "sign in",
		tools: [],
		settlements: 1,
		createdAt: NOW.toISOString(),
		startedAt: NOW.toISOString(),
		settledAt: null,
		desktop: "d1",
		...over,
	};
}

interface EchoStream {
	stream: PodmanStream;
	written: Uint8Array[];
	killed: () => boolean;
}

function echoStream(greeting: string): EchoStream {
	const written: Uint8Array[] = [];
	let killed = false;
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	const exit = Promise.withResolvers<{ exitCode: number | null; stderr: string }>();
	const stream: PodmanStream = {
		stdout: new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
				c.enqueue(new TextEncoder().encode(greeting));
			},
		}),
		write(chunk) {
			if (killed) return false;
			written.push(chunk);
			controller?.enqueue(chunk);
			return true;
		},
		endInput() {},
		kill() {
			if (killed) return;
			killed = true;
			controller?.close();
			exit.resolve({ exitCode: null, stderr: "" });
		},
		exited: exit.promise,
	};
	return { stream, written, killed: () => killed };
}

function rig(initial: DesktopRow | null = row(), kids: AgentChild[] = [child()]) {
	let current = initial;
	const clock = { at: NOW };
	const opened: { mode: LiveViewMode; echo: EchoStream }[] = [];
	const records: DevelopmentInput[] = [];
	const refuse = (): never => {
		throw new Error("not in this rig");
	};
	const pool: Desktops = {
		close: () => {},
		allocate: refuse,
		list: () => (current === null ? [] : [current]),
		get: (name) => (current !== null && current.name === name ? { ...current } : null),
		claim: async (_name, holder) => {
			if (current === null) throw new DesktopLeaseError("no desktop");
			if (!leaseHeldBy(current, holder, NOW.getTime())) throw new DesktopLeaseError("controlled by someone else");
			return { ...current };
		},
		release: async (_name, holder) => {
			if (current === null || !leaseHeldBy(current, holder, clock.at.getTime())) {
				throw new DesktopLeaseError("only the holder can release");
			}
			current = { ...current, leaseKind: null, leaseId: null, leaseExpiresAt: null };
		},
		handoff: refuse,
		takeControl: async () => {
			if (current === null) throw new DesktopLeaseError("no desktop");
			current = {
				...current,
				leaseKind: "operator",
				leaseId: null,
				leaseExpiresAt: NOW.getTime() + LEASE_TTL_MS,
				lastObsUsed: true,
			};
			return { ...current };
		},
		renewControl: async () => {
			if (current === null || !leaseHeldBy(current, OPERATOR, NOW.getTime())) {
				throw new DesktopLeaseError("the operator no longer controls desktop d1");
			}
			current = { ...current, leaseExpiresAt: NOW.getTime() + LEASE_TTL_MS };
		},
		openLiveView: async (_name, mode) => {
			if (current === null) throw new DesktopLeaseError("no desktop");
			if (mode === "control" && !leaseHeldBy(current, OPERATOR, NOW.getTime())) {
				throw new DesktopLeaseError("the operator does not control desktop d1 — take control first");
			}
			const echo = echoStream("RFB 003.008\n");
			opened.push({ mode, echo });
			return echo.stream;
		},
		reserve: refuse,
		setNetwork: refuse,
		destroy: refuse,
		screenshot: refuse,
		inspect: refuse,
		act: refuse,
		cpIn: refuse,
		catFile: refuse,
	};
	const streams = makeDesktopStreams({ pool, now: () => clock.at });
	const deps: AppDesktopsDeps = {
		pool,
		children: { get: (id) => kids.find((k) => k.conversationId === id) ?? null },
		record: (input) => {
			records.push(input);
			return null;
		},
		streams,
		now: () => clock.at,
	};
	return { deps, streams, opened, records, clock, pool, current: () => current };
}

async function call(
	deps: AppDesktopsDeps | undefined,
	method: string,
	path: string,
	body?: unknown,
): Promise<Response> {
	const url = new URL(`http://goblin.test${path}`);
	const init: RequestInit =
		body === undefined
			? { method }
			: { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } };
	const req = new Request(url.toString(), init);
	const res = await handleDesktopsRoute(req, url, deps);
	if (res === null) throw new Error(`no route for ${path}`);
	return res;
}

const servers: Server<StreamData>[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) void server.stop(true);
});

function serve(streams: DesktopStreams): string {
	const server = Bun.serve<StreamData>({
		hostname: "127.0.0.1",
		port: 0,
		websocket: streams.websocket,
		fetch(req, srv) {
			const url = new URL(req.url);
			if (streams.isStreamPath(url.pathname)) return streams.upgrade(req, url, srv);
			return new Response("not found", { status: 404 });
		},
	});
	servers.push(server);
	return `ws://127.0.0.1:${server.port}`;
}

async function ticket(deps: AppDesktopsDeps, mode: LiveViewMode): Promise<string> {
	const res = await call(deps, "POST", "/api/app/desktops/d1/ticket", { mode });
	expect(res.status).toBe(200);
	return ((await res.json()) as AppDesktopTicket).ticket;
}

interface Socket {
	ws: WebSocket;
	frames: string[];
	closed: Promise<{ code: number; reason: string }>;
	opened: Promise<void>;
}

function connect(base: string, path: string): Socket {
	const ws = new WebSocket(`${base}${path}`);
	ws.binaryType = "arraybuffer";
	const frames: string[] = [];
	const opened = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<{ code: number; reason: string }>();
	ws.onopen = () => opened.resolve();
	ws.onmessage = (event: MessageEvent) => {
		frames.push(new TextDecoder().decode(new Uint8Array(event.data as ArrayBuffer)));
	};
	ws.onclose = (event: CloseEvent) => {
		opened.reject(new Error(`closed before open: ${event.code}`));
		closed.resolve({ code: event.code, reason: event.reason });
	};
	opened.promise.catch(() => undefined);
	return { ws, frames, closed: closed.promise, opened: opened.promise };
}

async function until(what: string, pred: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		if (pred()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe("desktop routes", () => {
	test("the view names who controls the desktop and the card's child status", async () => {
		const { deps } = rig();
		const res = await call(deps, "GET", `/api/app/desktops/d1?child=${encodeURIComponent(CHILD_ID)}`);
		expect(res.status).toBe(200);
		expect((await res.json()) as AppDesktopView).toEqual({
			name: "d1",
			controller: "agent",
			child: { id: CHILD_ID, status: "needs-input" },
		});
	});

	test("an unknown desktop is a 404 and an unwired pool is a 503", async () => {
		const { deps } = rig(null);
		expect((await call(deps, "GET", "/api/app/desktops/d1")).status).toBe(404);
		expect((await call(deps, "GET", "/api/app/desktops/BAD!")).status).toBe(404);
		expect((await call(undefined, "GET", "/api/app/desktops/d1")).status).toBe(503);
	});

	test("taking control makes the operator the controller", async () => {
		const { deps, current } = rig();
		const res = await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		expect(res.status).toBe(200);
		expect(((await res.json()) as AppDesktopView).controller).toBe("operator");
		expect(current()!.leaseKind).toBe("operator");
	});

	test("a control ticket needs the operator's lease; a view ticket does not", async () => {
		const { deps } = rig();
		const refused = await call(deps, "POST", "/api/app/desktops/d1/ticket", { mode: "control" });
		expect(refused.status).toBe(409);
		expect(await ticket(deps, "view")).toMatch(/^[A-Za-z0-9_-]{32}$/);
	});

	test("handing back releases the lease and tells the conversation that started the child", async () => {
		const { deps, current, records } = rig();
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		const res = await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return", child: CHILD_ID });
		expect(res.status).toBe(200);
		expect(((await res.json()) as AppDesktopView).controller).toBeNull();
		expect(current()!.leaseKind).toBeNull();
		expect(records).toHaveLength(1);
		expect(records[0]!.conversationId).toBe(PARENT_ID);
		expect(records[0]!.kind).toBe("desktop");
		expect(records[0]!.text).toContain("handed it back");
		expect(records[0]!.text).toContain(`send verb (id ${CHILD_ID})`);
	});

	test("handing back without having control changes nothing and tells no one", async () => {
		const { deps, current, records } = rig();
		const res = await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return", child: CHILD_ID });
		expect(res.status).toBe(200);
		expect(current()!.leaseKind).toBe("conversation");
		expect(records).toHaveLength(0);
	});
});

describe("desktop live view stream", () => {
	test("a view ticket opens one stream that carries bytes both ways, and only once", async () => {
		const { deps, streams, opened } = rig();
		const base = serve(streams);
		const path = `/api/app/desktops/d1/stream?ticket=${await ticket(deps, "view")}`;
		const socket = connect(base, path);
		await socket.opened;
		await until("the server greeting", () => socket.frames.join("") === "RFB 003.008\n");
		socket.ws.send(new TextEncoder().encode("RFB 003.008\n"));
		await until("the echo", () => socket.frames.length === 2);
		expect(opened.map((o) => o.mode)).toEqual(["view"]);
		expect(new TextDecoder().decode(opened[0]!.echo.written[0]!)).toBe("RFB 003.008\n");

		const reused = await fetch(`${base.replace("ws:", "http:")}${path}`, { headers: { upgrade: "websocket" } });
		expect(reused.status).toBe(401);

		socket.ws.close();
		await socket.closed;
		await until("the stream killed", () => opened[0]!.echo.killed());
	});

	test("a stream with no ticket is refused", async () => {
		const { streams } = rig();
		const base = serve(streams);
		const res = await fetch(`${base.replace("ws:", "http:")}/api/app/desktops/d1/stream?ticket=nope`);
		expect(res.status).toBe(401);
	});

	test("handing back closes the operator's control stream at once", async () => {
		const { deps, streams, opened } = rig();
		const base = serve(streams);
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		const control = connect(base, `/api/app/desktops/d1/stream?ticket=${await ticket(deps, "control")}`);
		const view = connect(base, `/api/app/desktops/d1/stream?ticket=${await ticket(deps, "view")}`);
		await control.opened;
		await view.opened;
		await until("both streams attached", () => opened.length === 2);
		const controlEcho = opened.find((o) => o.mode === "control")!.echo;
		const viewEcho = opened.find((o) => o.mode === "view")!.echo;

		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return", child: CHILD_ID });

		expect(controlEcho.killed()).toBe(true);
		expect(controlEcho.stream.write(new Uint8Array([5, 0, 0, 1, 0, 1]))).toBe(false);
		expect((await control.closed).code).toBe(DESKTOP_STREAM_CLOSE.controlEnded);
		expect(viewEcho.killed()).toBe(false);
		view.ws.close();
		await view.closed;
	});

	test("a control ticket minted before the hand-back cannot open a control stream after it", async () => {
		const { deps, streams, opened } = rig();
		const base = serve(streams);
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		const minted = await ticket(deps, "control");
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return" });

		const late = connect(base, `/api/app/desktops/d1/stream?ticket=${minted}`);
		const closed = await late.closed;
		expect(closed.code).toBe(DESKTOP_STREAM_CLOSE.refused);
		expect(closed.reason).toContain("take control first");
		expect(opened).toHaveLength(0);
	});
});

describe("desktop live view limits and failures", () => {
	const path = async (deps: AppDesktopsDeps, mode: LiveViewMode = "view") =>
		`/api/app/desktops/d1/stream?ticket=${await ticket(deps, mode)}`;
	const plain = (base: string, target: string) =>
		fetch(`${base.replace("ws:", "http:")}${target}`, { headers: { upgrade: "websocket" } });

	test("a ticket that has aged out, or that was made for another desktop, opens nothing", async () => {
		const { deps, streams, clock, opened } = rig();
		const base = serve(streams);
		const elsewhere = await ticket(deps, "view");
		expect((await plain(base, `/api/app/desktops/d2/stream?ticket=${elsewhere}`)).status).toBe(401);
		const old = await path(deps);
		clock.at = new Date(NOW.getTime() + 30_000);
		expect((await plain(base, old)).status).toBe(401);
		expect(opened).toHaveLength(0);
	});

	test("one desktop takes four live views, and a closed one frees its place", async () => {
		const { deps, streams } = rig();
		const base = serve(streams);
		const views: Socket[] = [];
		for (let i = 0; i < 4; i++) {
			const view = connect(base, await path(deps));
			await view.opened;
			views.push(view);
		}
		expect((await plain(base, await path(deps))).status).toBe(429);
		views[0]!.ws.close();
		await views[0]!.closed;
		const again = connect(base, await path(deps));
		await again.opened;
		for (const view of [...views.slice(1), again]) view.ws.close();
	});

	function held() {
		const made = rig();
		const gate = Promise.withResolvers<void>();
		const open = made.pool.openLiveView;
		made.pool.openLiveView = async (...args) => {
			await gate.promise;
			return open(...args);
		};
		const received = Promise.withResolvers<void>();
		const gone = Promise.withResolvers<void>();
		const { message, close } = made.streams.websocket;
		made.streams.websocket.message = (ws, data) => {
			void message?.(ws, data);
			received.resolve();
		};
		made.streams.websocket.close = (ws, code, reason) => {
			void close?.(ws, code, reason);
			gone.resolve();
		};
		return { ...made, release: gate.resolve, received: received.promise, gone: gone.promise };
	}

	test("keys pressed while the view is still starting reach the desktop", async () => {
		const { deps, streams, opened, release, received } = held();
		const base = serve(streams);
		const socket = connect(base, await path(deps));
		await socket.opened;
		socket.ws.send(new TextEncoder().encode("early"));
		await received;
		release();
		await until("the early bytes", () => opened[0]?.echo.written.length === 1);
		expect(new TextDecoder().decode(opened[0]!.echo.written[0]!)).toBe("early");
		socket.ws.close();
		await socket.closed;
	});

	test("a view closed while it was starting leaves no stream running", async () => {
		const { deps, streams, opened, release, gone } = held();
		const base = serve(streams);
		const socket = connect(base, await path(deps));
		await socket.opened;
		socket.ws.close();
		await gone;
		release();
		await until("the late stream killed", () => opened[0]?.echo.killed() === true);
	});

	test("a desktop image without a live view says to rebuild it", async () => {
		const { deps, streams, pool } = rig();
		pool.openLiveView = async () => ({
			stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
			write: () => false,
			endInput: () => {},
			kill: () => {},
			exited: Promise.resolve({ exitCode: 127, stderr: 'executable file "x11vnc" not found in $PATH' }),
		});
		const base = serve(streams);
		const socket = connect(base, await path(deps));
		const closed = await socket.closed;
		expect(closed.code).toBe(DESKTOP_STREAM_CLOSE.noLiveView);
		expect(closed.reason).toContain("Rebuild");
	});

	test("shutting down ends every live view", async () => {
		const { deps, streams, opened } = rig();
		const base = serve(streams);
		const socket = connect(base, await path(deps));
		await socket.opened;
		await until("the stream attached", () => opened.length === 1);
		streams.stop();
		expect(opened[0]!.echo.killed()).toBe(true);
		expect((await socket.closed).code).toBe(1001);
	});

	test("control stays renewed while the view is open, and ends when it is lost", async () => {
		const { deps, streams, pool, opened } = rig();
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		const minted = await path(deps, "control");
		const base = serve(streams);
		let renewals = 0;
		const renew = pool.renewControl;
		pool.renewControl = async (...args) => {
			renewals++;
			if (renewals === 2) throw new DesktopLeaseError("the operator no longer controls desktop d1");
			return renew(...args);
		};
		jest.useFakeTimers();
		try {
			const socket = connect(base, minted);
			await socket.opened;
			jest.advanceTimersByTime(60_000);
			expect(renewals).toBe(1);
			jest.advanceTimersByTime(60_000);
			expect((await socket.closed).code).toBe(DESKTOP_STREAM_CLOSE.controlEnded);
			expect(opened.every((o) => o.echo.killed())).toBe(true);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("desktop hand-back and view details", () => {
	test("handing back after the lease ran out still tells the conversation", async () => {
		const { deps, clock, records } = rig();
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		clock.at = new Date(NOW.getTime() + LEASE_TTL_MS + 1);
		const res = await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return", child: CHILD_ID });
		expect(res.status).toBe(200);
		expect(((await res.json()) as AppDesktopView).controller).toBeNull();
		expect(records).toHaveLength(1);
	});

	test("a child working on another desktop is not shown or told", async () => {
		const { deps, records } = rig(row(), [child({ desktop: "d2" })]);
		const view = await call(deps, "GET", `/api/app/desktops/d1?child=${encodeURIComponent(CHILD_ID)}`);
		expect(((await view.json()) as AppDesktopView).child).toBeNull();
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		await call(deps, "POST", "/api/app/desktops/d1/control", { action: "return", child: CHILD_ID });
		expect(records).toHaveLength(0);
	});

	test("a desktop that cannot be taken says why", async () => {
		const { deps, pool } = rig();
		const take = () => call(deps, "POST", "/api/app/desktops/d1/control", { action: "take" });
		pool.takeControl = async () => {
			throw new DesktopLeaseError("someone else holds it");
		};
		expect((await take()).status).toBe(409);
		for (const [kind, status] of [["missing", 404], ["transient", 503]] as const) {
			pool.takeControl = async () => {
				throw new BoundaryError("podman", kind, "engine said no");
			};
			expect((await take()).status).toBe(status);
		}
	});
});
