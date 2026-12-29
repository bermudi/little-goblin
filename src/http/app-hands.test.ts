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
	const url = new URL(`http://goblin.test${path}`);
	const res = await handleHandsRoute(
		new Request(url.toString(), { method }),
		url,
		hands,
	);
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
				{ id: outcome.hand.id, name: "desk", os: "windows", online: false, user: null },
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
		expect((await trust.call("/api/app/hands", {}, null)).status).toBe(200);
		trust.store.close();
	});
});
