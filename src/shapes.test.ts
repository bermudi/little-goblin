import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SHAPE_DATA_MAX_BYTES, SHAPE_IMAGE_MAX_BYTES, SHAPE_IMAGES_MAX_BYTES, SHAPE_PAGE_MAX_BYTES, SHAPES_MAX, makeShapes } from "./shapes.ts";
import { SHAPE_SAVED_MAX_BYTES } from "./shape-limits.ts";

function rig() {
	const db = new Database(":memory:");
	let clock = Date.parse("2026-12-29T08:00:00.000Z");
	const now = () => new Date((clock += 1000));
	return { db, now, shapes: makeShapes(db, now) };
}
const base = { id: "feed", owner: "little-goblin", name: "Feed", page: "<p>one</p>" };
const picture = (bytes: number) => ({ mediaType: "image/png", data: new Uint8Array(bytes) });
const order = { screen: "test", seq: 1 };

test("a shape survives a restart with its data, pictures and saved taps", () => {
	const { db, now, shapes } = rig();
	shapes.create({ ...base, data: { title: "Today" }, images: { sky: picture(3) }, origins: ["tool:fetch"] });
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ "did:report": "tomorrow" }], createdAt, order);
	const again = makeShapes(db, now);
	expect(again.get("feed")).toMatchObject({
		name: "Feed", page: "<p>one</p>", data: { title: "Today" }, saved: { "did:report": "tomorrow" },
		version: 1, pageVersion: 1, savedVersion: 1, origins: ["tool:fetch"],
	});
	expect(again.images("feed")).toEqual({ sky: picture(3) });
});

test("an update changes only the keys it names and never the saved taps", () => {
	const { shapes } = rig();
	shapes.create({ ...base, data: { title: "Today", posts: [1] }, images: { sky: picture(1), sea: picture(2) } });
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ a: 1, b: 2 }], createdAt, order);
	shapes.update("feed", { data: { posts: [2], title: null }, images: { sky: null }, forget: ["a", "never-there"], origins: ["tool:search"] });
	expect(shapes.get("feed")).toMatchObject({ data: { posts: [2] }, saved: { b: 2 }, version: 2, pageVersion: 1, savedVersion: 2, origins: ["tool:search"] });
	expect(shapes.get("feed")?.data).not.toHaveProperty("title");
	expect(Object.keys(shapes.images("feed"))).toEqual(["sea"]);
	shapes.update("feed", { page: "<p>two</p>" });
	expect(shapes.get("feed")).toMatchObject({ pageVersion: 2, savedVersion: 2, origins: ["tool:search"] });
});

test("two screens that save different keys both keep their tap", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ "less:1": true }], createdAt, order);
	shapes.save("feed", [{ "less:2": true }], createdAt, order);
	expect(shapes.save("feed", [{ "less:1": null }], createdAt, order)).toMatchObject({ shape: { savedVersion: 3, version: 1 } });
	expect(shapes.get("feed")?.saved).toEqual({ "less:2": true });
});

test("a key named like a built-in property is stored as an ordinary key", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [JSON.parse('{"__proto__":{"x":1},"constructor":2}')], createdAt, order);
	expect(JSON.stringify(shapes.get("feed")?.saved)).toContain('"constructor":2');
	expect(({} as { x?: number }).x).toBeUndefined();
});

test("a refused write leaves the shape as it was", () => {
	const { shapes } = rig();
	shapes.create({ ...base, images: { sky: picture(5) } });
	const before = shapes.get("feed");
	const createdAt = before!.createdAt;
	const refused = [
		shapes.update("feed", { page: "x".repeat(SHAPE_PAGE_MAX_BYTES + 1) }),
		shapes.update("feed", { data: { big: "x".repeat(SHAPE_DATA_MAX_BYTES) } }),
		shapes.update("feed", { name: "New", images: { big: picture(SHAPE_IMAGE_MAX_BYTES + 1) } }),
		shapes.update("feed", {
			images: Object.fromEntries(
				Array.from({ length: SHAPE_IMAGES_MAX_BYTES / SHAPE_IMAGE_MAX_BYTES }, (_, i) => [`p${i}`, picture(SHAPE_IMAGE_MAX_BYTES)]),
			),
		}),
	];
	expect(refused.map((r) => "code" in r && r.code)).toEqual(Array(4).fill("refused"));
	expect(shapes.save("feed", [{ big: "x".repeat(SHAPE_SAVED_MAX_BYTES) }], createdAt, order)).toMatchObject({ tooBig: expect.stringContaining("the limit is") });
	expect(shapes.get("feed")).toEqual(before);
	expect(Object.keys(shapes.images("feed"))).toEqual(["sky"]);
	expect(shapes.create(base)).toMatchObject({ code: "exists" });
	expect(shapes.update("nope", {})).toMatchObject({ code: "missing" });
	expect(shapes.save("nope", [{}], createdAt, order)).toMatchObject({ code: "missing" });
});

test("a removed shape takes its pictures with it, and frees its place", () => {
	const { shapes } = rig();
	for (let i = 0; i < SHAPES_MAX; i++) shapes.create({ ...base, id: `s${i}`, images: { sky: picture(1) } });
	const at0 = shapes.get("s0")!.createdAt;
	expect(shapes.create(base)).toMatchObject({ code: "refused" });
	expect(shapes.remove("s0", at0)).toBe(true);
	expect(shapes.remove("s0", at0)).toBe(false);
	expect(shapes.create({ ...base, id: "s0" })).toHaveProperty("shape");
	expect(shapes.images("s0")).toEqual({});
	expect(shapes.list()[0]?.id).toBe("s0");
});

test("a shape identity is its id and createdAt", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	expect(shapes.save("feed", [{ a: 1 }], "2026-01-01T00:00:00.000Z", order)).toMatchObject({ code: "missing" });
	expect(shapes.remove("feed", "2026-01-01T00:00:00.000Z")).toBe(false);
	expect(shapes.get("feed")?.saved).toEqual({});
	expect(shapes.get("feed")?.createdAt).toBe(createdAt);
});

test("an older seq is skipped per key, other keys are kept, and a refused write does not burn its seq", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	expect(shapes.save("feed", [{ a: 1, b: 1 }], createdAt, { screen: "one", seq: 2 })).toHaveProperty("shape");
	expect(shapes.save("feed", [{ a: "old", b: "old", c: "kept" }], createdAt, { screen: "one", seq: 1 })).toMatchObject({
		shape: { savedVersion: 2 },
	});
	expect(shapes.get("feed")?.saved).toEqual({ a: 1, b: 1, c: "kept" });
	expect(shapes.save("feed", [{ big: "x".repeat(SHAPE_SAVED_MAX_BYTES) }], createdAt, { screen: "one", seq: 5 })).toMatchObject({ shape: { savedVersion: 2 }, tooBig: expect.any(String) });
	expect(shapes.save("feed", [{ a: 3 }], createdAt, { screen: "one", seq: 3 })).toHaveProperty("shape");
	expect(shapes.get("feed")?.saved.a).toBe(3);
	expect(shapes.save("feed", [{ a: "stale" }], createdAt, { screen: "one", seq: 2 })).toMatchObject({ shape: { savedVersion: 3 } });
	expect(shapes.get("feed")?.saved.a).toBe(3);
});

test("an undo that arrives before its own tap still wins", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ k1: null }], createdAt, { screen: "one", seq: 2 });
	shapes.save("feed", [{ k1: 1, k2: 1 }], createdAt, { screen: "one", seq: 1 });
	expect(shapes.get("feed")?.saved).toEqual({ k2: 1 });
});

test("a screen that deletes endless made-up keys only keeps the order of the newest", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	const gone = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`k${i}`, null]));
	shapes.save("feed", [gone], createdAt, { screen: "one", seq: 5 });
	shapes.save("feed", [{ k0: 1, k2000: 1 }], createdAt, { screen: "one", seq: 1 });
	expect(shapes.get("feed")?.saved).toEqual({ k0: 1 });
});

test("saves that fit together are applied together, whatever their order", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ log: "L".repeat(100_000) }], createdAt, { screen: "one", seq: 1 });
	expect(shapes.save("feed", [{ archive: "A".repeat(40_000) }, { log: "L".repeat(70_000) }], createdAt, { screen: "one", seq: 2 })).toMatchObject({ tooBig: null });
	expect(Object.values(shapes.get("feed")!.saved).map((v) => String(v).length).sort()).toEqual([40_000, 70_000]);
});

test("when saves are too big together, each one is kept whole or dropped whole", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ inbox: "i", archive: "item" }], createdAt, { screen: "one", seq: 1 });
	const result = shapes.save("feed", [
		{ tick: 1 }, { inbox: "x".repeat(SHAPE_SAVED_MAX_BYTES), archive: null }, { tock: 2 },
	], createdAt, { screen: "one", seq: 2 });
	expect(result).toMatchObject({ shape: { savedVersion: 2 }, tooBig: expect.any(String) });
	expect(shapes.get("feed")?.saved).toEqual({ inbox: "i", archive: "item", tick: 1, tock: 2 });
	shapes.save("feed", [{ inbox: "j" }], createdAt, { screen: "one", seq: 1 });
	expect(shapes.get("feed")?.saved.inbox).toBe("j");
});

test("a late save that does not fit is dropped whole, even when a newer one replaced its big key", () => {
	const { shapes } = rig();
	shapes.create(base);
	const createdAt = shapes.get("feed")!.createdAt;
	shapes.save("feed", [{ archive: "item", log: "L".repeat(100_000) }], createdAt, { screen: "old", seq: 1 });
	shapes.save("feed", [{ inbox: "" }], createdAt, { screen: "one", seq: 4 });
	expect(shapes.save("feed", [{ inbox: "x".repeat(40_000), archive: "" }], createdAt, { screen: "one", seq: 2 })).toMatchObject({
		shape: { savedVersion: 2 }, tooBig: expect.any(String),
	});
	expect(shapes.get("feed")?.saved).toMatchObject({ archive: "item", inbox: "" });
	expect(shapes.save("feed", [{ inbox: "small", archive: "" }], createdAt, { screen: "one", seq: 2 })).toMatchObject({ tooBig: null });
	expect(shapes.get("feed")?.saved).toMatchObject({ archive: "", inbox: "" });
});

test("calls that fit together end as if each was applied in turn, with or without other saved text", () => {
	const ends = ["", "L".repeat(100_000)].map((log) => {
		const { shapes } = rig();
		shapes.create(base);
		const createdAt = shapes.get("feed")!.createdAt;
		shapes.save("feed", [{ archive: "item", log }], createdAt, { screen: "one", seq: 1 });
		const result = shapes.save("feed", [{ inbox: `item${"x".repeat(40_000)}`, archive: "" }, { inbox: "" }], createdAt, { screen: "one", seq: 2 });
		expect(result).toMatchObject({ tooBig: null });
		const { archive, inbox } = shapes.get("feed")!.saved;
		return { archive, inbox };
	});
	expect(ends).toEqual([{ archive: "", inbox: "" }, { archive: "", inbox: "" }]);
});
