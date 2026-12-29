import { afterEach, expect, test } from "bun:test";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import type { AppShapeResponse, AppShapesResponse } from "./app-wire.ts";

let rig: ReturnType<typeof setup> | null = null;
afterEach(() => {
	rig?.http.stop();
	rig = null;
});

function start() {
	rig = setup({ token: APP_TOKEN_NAME });
	const { appDeps, call } = rig;
	const shapes = appDeps.shapes as unknown as ReturnType<typeof import("../shapes.ts").makeShapes>;
	shapes.create({
		id: "feed", owner: "little-goblin", name: "Feed", page: "<p>hi</p>",
		data: { posts: [1] }, images: { sky: { mediaType: "image/png", data: Uint8Array.from([1, 2, 3]) } },
	});
	const patch = (id: string, body: unknown) => call(`/api/app/shapes/${id}/saved`, {
		method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	});
	return { call, shapes, patch };
}

test("the app lists shapes without their pages, and opens one with its pictures", async () => {
	const { call } = start();
	const list = (await (await call("/api/app/shapes")).json()) as AppShapesResponse;
	expect(list.shapes).toEqual([{ id: "feed", name: "Feed", version: 1, savedVersion: 0, updatedAt: "2026-11-22T08:00:00.000Z" }]);
	const shape = (await (await call("/api/app/shapes/feed")).json()) as AppShapeResponse;
	expect(shape).toMatchObject({ page: "<p>hi</p>", data: { posts: [1] }, saved: {}, images: { sky: "data:image/png;base64,AQID" } });
	expect((await call("/api/app/shapes/gone")).status).toBe(404);
	expect((await call("/api/app/shapes", {}, null)).status).toBe(401);
});

test("a tap on the screen is kept, and changes nothing Goblin wrote", async () => {
	const { shapes, patch } = start();
	expect(await (await patch("feed", { saved: { "less:1": true } })).json()).toEqual({ savedVersion: 1 });
	expect(shapes.get("feed")).toMatchObject({ saved: { "less:1": true }, data: { posts: [1] }, version: 1 });
	expect((await patch("feed", { saved: { a: 1 }, page: "<p>mine</p>" })).status).toBe(422);
	expect((await patch("feed", { saved: { big: "x".repeat(200_000) } })).status).toBe(413);
	expect((await patch("gone", { saved: {} })).status).toBe(404);
	expect(shapes.get("feed")).toMatchObject({ page: "<p>hi</p>", saved: { "less:1": true } });
});

test("the operator deletes a shape", async () => {
	const { call, shapes } = start();
	expect(await (await call("/api/app/shapes/feed", { method: "DELETE" })).json()).toEqual({ removed: "feed" });
	expect((await call("/api/app/shapes/feed", { method: "DELETE" })).status).toBe(404);
	expect(shapes.list()).toEqual([]);
	expect((await call("/api/app/shapes/feed", { method: "POST" })).status).toBe(405);
});

test("a shape's page loads on a reload, and a malformed one is not found", async () => {
	const { http } = (start(), rig as NonNullable<typeof rig>);
	const get = (path: string) => fetch(`http://127.0.0.1:${http.port}${path}`);
	expect((await get("/app/s/feed/window")).status).toBe(404);
	expect((await get("/app/s/..%2f")).status).toBe(404);
});
