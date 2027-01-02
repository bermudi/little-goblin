import { afterEach, expect, test } from "bun:test";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import type { AppShapeResponse, AppShapesResponse } from "./app-wire.ts";

let rig: ReturnType<typeof setup> | null = null;
afterEach(() => {
	rig?.http.stop();
	rig = null;
});

const CREATED_AT = "2026-11-22T08:00:00.000Z";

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
	const save = (id: string, saved: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		patch(id, { saves: [saved], createdAt: CREATED_AT, screen: "screen-a", seq: 1, ...extra });
	const del = (id: string, createdAt: string = CREATED_AT) =>
		call(`/api/app/shapes/${id}?createdAt=${encodeURIComponent(createdAt)}`, { method: "DELETE" });
	return { call, shapes, patch, save, del };
}

test("the app lists shapes without their pages, and opens one with its pictures", async () => {
	const { call } = start();
	const list = (await (await call("/api/app/shapes")).json()) as AppShapesResponse;
	expect(list.shapes).toEqual([{
		id: "feed", name: "Feed", version: 1, savedVersion: 0, createdAt: CREATED_AT, updatedAt: CREATED_AT,
	}]);
	const shape = (await (await call("/api/app/shapes/feed")).json()) as AppShapeResponse;
	expect(shape).toMatchObject({
		createdAt: CREATED_AT, page: "<p>hi</p>", data: { posts: [1] }, saved: {}, images: { sky: "data:image/png;base64,AQID" },
	});
	expect((await call("/api/app/shapes/gone")).status).toBe(404);
	expect((await call("/api/app/shapes", {}, null)).status).toBe(401);
});

test("a tap on the screen is kept, and changes nothing Goblin wrote", async () => {
	const { shapes, patch, save } = start();
	expect(await (await save("feed", { "less:1": true })).json()).toEqual({ savedVersion: 1, tooBig: null });
	expect(shapes.get("feed")).toMatchObject({ saved: { "less:1": true }, data: { posts: [1] }, version: 1 });
	expect((await patch("feed", { saves: [{ a: 1 }], page: "<p>mine</p>" })).status).toBe(422);
	expect((await patch("feed", { saves: [{ a: 1 }] })).status).toBe(422);
	expect(await (await save("feed", { big: "x".repeat(200_000) })).json()).toEqual({
		savedVersion: 1, tooBig: "what this shape saved is 195 KiB; the limit is 128 KiB",
	});
	expect((await save("gone", {})).status).toBe(404);
	expect(shapes.get("feed")).toMatchObject({ page: "<p>hi</p>", saved: { "less:1": true } });
});

test("a save or delete with another createdAt is refused as missing", async () => {
	const { shapes, save, del } = start();
	expect((await save("feed", { a: 1 }, { createdAt: "2026-12-01T00:00:00.000Z" })).status).toBe(404);
	expect(shapes.get("feed")?.saved).toEqual({});
	expect((await del("feed", "2026-12-01T00:00:00.000Z")).status).toBe(404);
	expect(shapes.get("feed")).not.toBeNull();
});

test("older seq is skipped per key through the route", async () => {
	const { shapes, save } = start();
	expect((await save("feed", { a: 2, b: 2 }, { seq: 2 })).status).toBe(200);
	expect((await save("feed", { a: 1, b: 1, c: 1 }, { seq: 1 })).status).toBe(200);
	expect(shapes.get("feed")?.saved).toEqual({ a: 2, b: 2, c: 1 });
});

test("the operator deletes a shape", async () => {
	const { call, shapes, del } = start();
	expect(await (await del("feed")).json()).toEqual({ removed: "feed" });
	expect((await del("feed")).status).toBe(404);
	expect((await call("/api/app/shapes/feed?createdAt=x", { method: "DELETE" })).status).toBe(404);
	expect((await call("/api/app/shapes/feed", { method: "DELETE" })).status).toBe(400);
	expect(shapes.list()).toEqual([]);
	expect((await call("/api/app/shapes/feed", { method: "POST" })).status).toBe(405);
});

test("a shape's page loads on a reload, and a malformed one is not found", async () => {
	const { http } = (start(), rig as NonNullable<typeof rig>);
	const get = (path: string) => fetch(`http://127.0.0.1:${http.port}${path}`);
	expect((await get("/app/s/feed/window")).status).toBe(404);
	expect((await get("/app/s/..%2f")).status).toBe(404);
});
