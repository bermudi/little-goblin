import { afterEach, describe, expect, test } from "bun:test";
import { tmpDir, waitUntil } from "../src/testkit.ts";
import { isUnauthorizedMessage, startHandClient } from "./client.ts";
import type { HandClient } from "./client.ts";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const clients: HandClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) {
		await client.stop();
	}
	for (const server of servers.splice(0)) {
		await server.stop(true);
	}
});

interface FakeServer {
	url: string;
	connections: number[];
	pongs: number;
	hellos: unknown[];
	stop(): void;
}

function fakeServer(onConnection?: (ws: Bun.ServerWebSocket<undefined>, connections: number) => void): FakeServer {
	const connections: number[] = [];
	const state = { pongs: 0, hellos: [] as unknown[] };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, srv) {
			if (srv.upgrade(req)) return undefined;
			return new Response("bad", { status: 400 });
		},
		websocket: {
			open(ws) {
				const index = connections.length + 1;
				connections.push(Date.now());
				onConnection?.(ws, index);
			},
			message(ws, message) {
				if (typeof message !== "string") return;
				const frame = JSON.parse(message) as { type?: string };
				if (frame.type === "hello") state.hellos.push(frame);
				if (frame.type === "pong") state.pongs += 1;
			},
			close() {},
		},
	});
	servers.push(server);
	return {
		url: `ws://127.0.0.1:${server.port}/hand/connect`,
		connections,
		get pongs() {
			return state.pongs;
		},
		get hellos() {
			return state.hellos;
		},
		stop() {
			void server.stop(true);
		},
	};
}

function startClient(
	url: string,
	silentMs: number,
	lines: string[],
): HandClient {
	const client = startHandClient({
		url: new URL(url),
		key: "test-key",
		home: tmpDir("goblin-hand-client-"),
		os: "linux",
		user: "tester",
		hostname: "fake",
		silentMs,
		log: (line) => lines.push(line),
	});
	clients.push(client);
	return client;
}

describe("hand client behavior", () => {
	test("401 detection matches only Bun's status code text", () => {
		expect(
			isUnauthorizedMessage(
				"WebSocket connection to 'ws://127.0.0.1:8788/hand/connect' failed: Expected 101 status code: 401",
			),
		).toBe(true);
		expect(isUnauthorizedMessage("connect ECONNREFUSED 401.example:443")).toBe(false);
		expect(isUnauthorizedMessage("request failed with 401")).toBe(false);
		expect(isUnauthorizedMessage("Expected 101 status code: 404")).toBe(false);
		expect(isUnauthorizedMessage("")).toBe(false);
	});

	test("server ping frames get pong replies and count as server frames", async () => {
		const targets: Bun.ServerWebSocket<undefined>[] = [];
		const fake = fakeServer((ws) => {
			targets.push(ws);
		});
		const lines: string[] = [];
		const client = startClient(fake.url, 200, lines);
		await waitUntil(() => fake.hellos.length === 1, "hello sent", 2000);
		expect(fake.hellos[0]).toMatchObject({ type: "hello", protocol: 1, os: "linux" });
		targets[0]?.send(JSON.stringify({ type: "ping" }));
		for (let count = 1; count <= 10; count++) {
			await waitUntil(() => fake.pongs === count, "pong sent", 2000);
			await Bun.sleep(50);
			targets[0]?.send(JSON.stringify({ type: "ping" }));
		}
		expect(targets[0]?.readyState).toBe(WebSocket.OPEN);
		expect(lines.some((line) => line.includes("server silent"))).toBe(false);
		expect(fake.connections).toHaveLength(1);
		expect(fake.hellos).toHaveLength(1);
		await client.stop();
	});

	test("a server that accepts and goes silent sees a second connection after the silence bound", async () => {
		const fake = fakeServer();
		const lines: string[] = [];
		const client = startClient(fake.url, 120, lines);
		await waitUntil(() => fake.connections.length >= 2, "second connection", 4000);
		expect(fake.connections.length).toBeGreaterThanOrEqual(2);
		expect(lines.some((line) => line.includes("server silent"))).toBe(true);
		await client.stop();
	});

	test("reconnect backoff grows when the server never sends a frame", async () => {
		const fake = fakeServer();
		const lines: string[] = [];
		const client = startClient(fake.url, 40, lines);
		await waitUntil(() => fake.connections.length >= 3, "third connection", 8000);
		const first = fake.connections[1]! - fake.connections[0]!;
		const second = fake.connections[2]! - fake.connections[1]!;
		expect(first).toBeGreaterThanOrEqual(900);
		expect(first).toBeLessThan(1800);
		expect(second).toBeGreaterThan(1800);
		await client.stop();
	}, 15_000);

	test("close code 4002 logs takeover and exits without reconnecting", async () => {
		const fake = fakeServer((ws) => {
			ws.close(4002, "replaced");
		});
		const lines: string[] = [];
		const client = startClient(fake.url, 5000, lines);
		expect(await client.done).toBe(1);
		expect(lines.some((line) => line.includes("another copy") && line.includes("took over"))).toBe(
			true,
		);
		await Bun.sleep(1300);
		expect(fake.connections).toHaveLength(1);
	});

	test("a screen-capable hand sends screen:true and answers an unsupported screen start", async () => {
		let hello: Record<string, unknown> | null = null;
		let state: Record<string, unknown> | null = null;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) {
				if (srv.upgrade(req)) return undefined;
				return new Response("bad", { status: 400 });
			},
			websocket: {
				open() {},
				message(ws, message) {
					if (typeof message !== "string") return;
					const frame = JSON.parse(message) as Record<string, unknown>;
					if (frame.type === "hello") {
						hello = frame;
						ws.send(JSON.stringify({ type: "screen_start", sessionId: "s1", reason: "look" }));
					}
					if (frame.type === "screen_state") state = frame;
				},
				close() {},
			},
		});
		servers.push(server);
		const lines: string[] = [];
		const client = startHandClient({
			url: new URL(`ws://127.0.0.1:${server.port}/hand/connect`),
			key: "test-key",
			home: tmpDir("goblin-hand-client-"),
			os: "linux",
			user: "tester",
			hostname: "fake",
			name: "desk",
			screen: true,
			log: (line) => lines.push(line),
		});
		clients.push(client);
		await waitUntil(() => state !== null, "unsupported screen state", 3000);
		expect(hello).toMatchObject({ type: "hello", screen: true });
		expect(state as Record<string, unknown> | null).toEqual({
			type: "screen_state",
			sessionId: "s1",
			state: "ended",
			cause: "screen control is not available on this computer",
		});
		await client.stop();
	});

	test("a 401 handshake error stops with exit code 1", async () => {
		let attempts = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				attempts += 1;
				return new Response("no", { status: 401 });
			},
		});
		servers.push(server);
		const lines: string[] = [];
		const client = startClient(`ws://127.0.0.1:${server.port}/hand/connect`, 5000, lines);
		expect(await client.done).toBe(1);
		expect(lines.some((line) => line.includes("authentication failed (401)"))).toBe(true);
		await Bun.sleep(200);
		expect(attempts).toBe(1);
	});
});
