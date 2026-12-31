import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleHandsRoute } from "./app-hands.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import { startHandsServer } from "../hands.ts";
import type { HandsServer } from "../hands.ts";
import { openHandsStore } from "../hands-store.ts";
import type { HandStore } from "../hands-store.ts";
import { tmpDir, waitUntil } from "../testkit.ts";
import type { AppHandsResponse, AppHandCodeResponse } from "./app-wire.ts";

const servers: HandsServer[] = [];
const https: Array<{ stop(): void }> = [];

afterEach(async () => {
	for (const http of https.splice(0)) http.stop();
	for (const server of servers.splice(0)) {
		server.stop();
		await server.stopped;
	}
});

function rig() {
	const dir = tmpDir("goblin-app-hands-");
	const exePath = join(dir, "goblin-hand.exe");
	writeFileSync(exePath, "exe");
	const store = openHandsStore(join(dir, "hands.json"));
	const server = startHandsServer({
		store,
		port: 0,
		publicUrl: "https://goblin.example",
		exePath,
	});
	servers.push(server);
	return { dir, store, server, exePath };
}

async function call(
	hands: HandsServer | undefined,
	method: string,
	path: string,
): Promise<Response> {
	return await callWith(hands, path, { method });
}

async function callWith(
	hands: HandsServer | undefined,
	path: string,
	init: RequestInit,
): Promise<Response> {
	const url = new URL(`http://goblin.test${path}`);
	const res = await handleHandsRoute(new Request(url.toString(), init), url, hands);
	if (res === null) throw new Error(`no route for ${path}`);
	return res;
}

async function pairInStore(store: HandStore, name: string) {
	const outcome = store.pair({
		code: store.mintPairingCode(),
		name,
		os: "windows",
	});
	if (!outcome.ok) throw new Error("pair failed");
	return outcome;
}

describe("app hands routes", () => {
	test("unconfigured answers list as not configured and refuses mutations", async () => {
		expect((await call(undefined, "GET", "/api/app/hands")).status).toBe(200);
		expect(await (await call(undefined, "GET", "/api/app/hands")).json()).toEqual({
			configured: false,
			hands: [],
		} satisfies AppHandsResponse);
		expect((await call(undefined, "POST", "/api/app/hands/code")).status).toBe(503);
		expect((await call(undefined, "DELETE", "/api/app/hands/abc")).status).toBe(503);
		expect(
			(
				await callWith(undefined, "/api/app/hands/abc/screen", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId: "s1", action: "allow" }),
				})
			).status,
		).toBe(503);
		const url = new URL("http://goblin.test/api/app/other");
		expect(await handleHandsRoute(new Request(url.toString()), url, undefined)).toBeNull();
	});

	test("lists hands, mints the install command and expires codes", async () => {
		const { store, server } = rig();
		const outcome = await pairInStore(store, "desk");
		const listed = (await (await call(server, "GET", "/api/app/hands")).json()) as AppHandsResponse;
		expect(listed).toEqual({
			configured: true,
			hands: [
				{
					id: outcome.hand.id,
					name: "desk",
					os: "windows",
					online: false,
					user: null,
					connectedAt: null,
					pairingId: store.pairingOf(outcome.hand.id),
				},
			],
		});
		const codeRes = await call(server, "POST", "/api/app/hands/code");
		expect(codeRes.status).toBe(200);
		const codeBody = (await codeRes.json()) as AppHandCodeResponse;
		const match = /^irm 'https:\/\/goblin\.example\/hand\/install\/([A-Z0-9]{20})' \| iex$/.exec(
			codeBody.command,
		);
		expect(match).not.toBeNull();
		const code = match?.[1] ?? "";
		expect(store.codeValid(code)).toBe(true);
		expect(codeBody.command).not.toContain(codeBody.pairingId);
		const next = (await (await call(server, "POST", "/api/app/hands/code")).json()) as AppHandCodeResponse;
		const nextCode = /install\/([A-Z0-9]{20})/.exec(next.command)?.[1] ?? "";
		expect(store.pair({ code: nextCode, name: "second", os: "windows" }).ok).toBe(true);
		const paired = (await (await call(server, "GET", "/api/app/hands")).json()) as AppHandsResponse;
		expect(paired.hands.filter((hand) => hand.pairingId === next.pairingId).map((hand) => hand.name)).toEqual(["second"]);
		expect(paired.hands.some((hand) => hand.pairingId === codeBody.pairingId)).toBe(false);
		expect(Date.parse(codeBody.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
		const script = await fetch(`http://127.0.0.1:${server.port}/hand/install/${code}`);
		expect(script.status).toBe(200);
		expect(await script.text()).toContain("https://goblin.example");
		expect((await call(server, "POST", "/api/app/hands")).status).toBe(405);
		expect((await call(server, "GET", "/api/app/hands/code")).status).toBe(405);
	});

	test("delete removes the hand and closes its live socket", async () => {
		const { store, server } = rig();
		const outcome = await pairInStore(store, "live");
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/hand/connect`, {
			headers: { Authorization: `Bearer ${outcome.key}` },
		});
		let closed: { code: number } | null = null;
		ws.addEventListener("close", (event) => {
			closed = { code: event.code };
		});
		await waitUntil(() => ws.readyState === WebSocket.OPEN, "hand open", 3000);
		ws.send(
			JSON.stringify({
				type: "hello",
				protocol: 1,
				os: "windows",
				user: "op",
				hostname: "desk",
				home: "C:\\Users\\op",
			}),
		);
		await waitUntil(
			async () => {
				const res = (await (await call(server, "GET", "/api/app/hands")).json()) as AppHandsResponse;
				return res.hands.some((hand) => hand.online && hand.user === "op");
			},
			"hand online",
			3000,
		);
		const del = await call(server, "DELETE", `/api/app/hands/${encodeURIComponent(outcome.hand.id)}`);
		expect(del.status).toBe(200);
		expect(await del.json()).toEqual({ ok: true });
		await waitUntil(() => closed !== null, "socket closed", 3000);
		expect(store.list()).toEqual([]);
		const after = (await (await call(server, "GET", "/api/app/hands")).json()) as AppHandsResponse;
		expect(after.hands).toEqual([]);
		expect((await call(server, "DELETE", `/api/app/hands/${outcome.hand.id}`)).status).toBe(404);
		ws.close();
	});

	test("screen decisions validate the hand and session, and only the first racing decision wins", async () => {
		const dir = tmpDir("goblin-app-hands-screen-");
		const store = openHandsStore(join(dir, "hands.json"));
		const paired = store.pair({ code: store.mintPairingCode(), name: "desk", os: "windows" });
		if (!paired.ok) throw new Error("pair failed");
		let current: string | null = "s1";
		let calls = 0;
		const fake = {
			store: { get: (id: string) => (id === paired.hand.id ? paired.hand : null) },
			screenDecision: (id: string, sessionId: string, action: string) => {
				calls += 1;
				if (id !== paired.hand.id || sessionId !== current) {
					return { ok: false as const, reason: "stale" as const };
				}
				current = null;
				return { ok: true as const, state: action === "deny" ? ("ended" as const) : ("active" as const) };
			},
		} as unknown as HandsServer;
		const path = `/api/app/hands/${paired.hand.id}/screen`;
		const init = (body: unknown): RequestInit => ({
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect((await callWith(fake, "/api/app/hands/nope/screen", init({ sessionId: "s1", action: "allow" }))).status).toBe(404);
		expect((await callWith(fake, path, init({ sessionId: "old", action: "allow" }))).status).toBe(409);
		expect((await callWith(fake, path, init({ sessionId: "s1", action: "bogus" }))).status).toBe(422);
		current = "s1";
		const allow = await callWith(fake, path, init({ sessionId: "s1", action: "allow" }));
		expect(allow.status).toBe(200);
		expect(await allow.json()).toEqual({ ok: true, state: "active" });
		expect((await callWith(fake, path, init({ sessionId: "s1", action: "deny" }))).status).toBe(409);

		current = "s2";
		calls = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				await gate;
				controller.enqueue(
					new TextEncoder().encode(JSON.stringify({ sessionId: "s2", action: "allow" })),
				);
				controller.close();
			},
		});
		const held = callWith(fake, path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stream,
		});
		await Bun.sleep(10);
		const winner = await callWith(fake, path, init({ sessionId: "s2", action: "deny" }));
		expect(winner.status).toBe(200);
		expect(await winner.json()).toEqual({ ok: true, state: "ended" });
		release();
		const late = await held;
		expect(late.status).toBe(409);
		expect(calls).toBe(2);
	});

	test("POST code refuses with 503 and mints no code when the exe is missing", async () => {
		const { server, exePath } = rig();
		const minted = spyOn(server, "createPairingCode");
		rmSync(exePath);
		const res = await call(server, "POST", "/api/app/hands/code");
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({
			error: "This Goblin release has no Windows hand program.",
		});
		expect(minted).not.toHaveBeenCalled();
		minted.mockRestore();
	});

	test("requires app auth and refuses trust-mode foreign origins", async () => {
		const { store, server } = rig();
		await pairInStore(store, "authed");
		const authed = setup({ token: APP_TOKEN_NAME, hands: server });
		https.push(authed.http);
		expect((await authed.call("/api/app/hands", {}, null)).status).toBe(401);
		expect((await authed.call("/api/app/hands", {}, "wrong-token")).status).toBe(401);
		expect((await authed.call("/api/app/hands")).status).toBe(200);
		authed.store.close();

		const trust = setup({ token: undefined, hands: server });
		https.push(trust.http);
		expect(
			(
				await trust.call(
					"/api/app/hands/code",
					{ method: "POST", headers: { origin: "https://evil.example" } },
					null,
				)
			).status,
		).toBe(403);
		expect(
			(
				await trust.call(
					"/api/app/hands/whatever",
					{ method: "DELETE", headers: { origin: "https://evil.example" } },
					null,
				)
			).status,
		).toBe(403);
		expect(
			(
				await trust.call(
					"/api/app/hands/whatever/screen",
					{
						method: "POST",
						headers: { origin: "https://evil.example", "content-type": "application/json" },
						body: JSON.stringify({ sessionId: "s1", action: "allow" }),
					},
					null,
				)
			).status,
		).toBe(403);
		expect((await trust.call("/api/app/hands", {}, null)).status).toBe(200);
		expect(
			(
				await authed.call(
					"/api/app/hands/whatever/screen",
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId: "s1", action: "allow" }),
					},
					null,
				)
			).status,
		).toBe(401);
		expect(
			(
				await authed.call(
					"/api/app/hands/whatever/screen",
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId: "s1", action: "allow" }),
					},
				)
			).status,
		).toBe(404);
		trust.store.close();
	});
});
