import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SHAPE_DATA_MAX_BYTES, SHAPE_IMAGE_MAX_BYTES, SHAPE_IMAGES_MAX_BYTES, SHAPE_PAGE_MAX_BYTES, SHAPE_SAVED_MAX_BYTES, SHAPES_MAX, makeShapes } from "./shapes.ts";

function rig() {
	const db = new Database(":memory:");
	let clock = Date.parse("2026-12-29T08:00:00.000Z");
	const now = () => new Date((clock += 1000));
	return { db, now, shapes: makeShapes(db, now) };
}
const base = { id: "feed", owner: "little-goblin", name: "Feed", page: "<p>one</p>" };
const picture = (bytes: number) => ({ mediaType: "image/png", data: new Uint8Array(bytes) });

test("a shape survives a restart with its data, pictures and saved taps", () => {
	const { db, now, shapes } = rig();
	shapes.create({ ...base, data: { title: "Today" }, images: { sky: picture(3) }, origins: ["tool:fetch"] });
	shapes.save("feed", { "did:report": "tomorrow" });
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
	shapes.save("feed", { a: 1, b: 2 });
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
	shapes.save("feed", { "less:1": true });
	shapes.save("feed", { "less:2": true });
	expect(shapes.save("feed", { "less:1": null })).toMatchObject({ shape: { savedVersion: 3, version: 1 } });
	expect(shapes.get("feed")?.saved).toEqual({ "less:2": true });
});

test("a key named like a built-in property is stored as an ordinary key", () => {
	const { shapes } = rig();
	shapes.create(base);
	shapes.save("feed", JSON.parse('{"__proto__":{"x":1},"constructor":2}'));
	expect(JSON.stringify(shapes.get("feed")?.saved)).toContain('"constructor":2');
	expect(({} as { x?: number }).x).toBeUndefined();
});

test("a refused write leaves the shape as it was", () => {
	const { shapes } = rig();
	shapes.create({ ...base, images: { sky: picture(5) } });
	const before = shapes.get("feed");
	const refused = [
		shapes.update("feed", { page: "x".repeat(SHAPE_PAGE_MAX_BYTES + 1) }),
		shapes.update("feed", { data: { big: "x".repeat(SHAPE_DATA_MAX_BYTES) } }),
		shapes.update("feed", { name: "New", images: { big: picture(SHAPE_IMAGE_MAX_BYTES + 1) } }),
		shapes.update("feed", {
			images: Object.fromEntries(
				Array.from({ length: SHAPE_IMAGES_MAX_BYTES / SHAPE_IMAGE_MAX_BYTES }, (_, i) => [`p${i}`, picture(SHAPE_IMAGE_MAX_BYTES)]),
			),
		}),
		shapes.save("feed", { big: "x".repeat(SHAPE_SAVED_MAX_BYTES) }),
	];
	expect(refused.map((r) => "code" in r && r.code)).toEqual(Array(5).fill("refused"));
	expect(shapes.get("feed")).toEqual(before);
	expect(Object.keys(shapes.images("feed"))).toEqual(["sky"]);
	expect(shapes.create(base)).toMatchObject({ code: "exists" });
	expect(shapes.update("nope", {})).toMatchObject({ code: "missing" });
	expect(shapes.save("nope", {})).toMatchObject({ code: "missing" });
});

test("a removed shape takes its pictures with it, and frees its place", () => {
	const { shapes } = rig();
	for (let i = 0; i < SHAPES_MAX; i++) shapes.create({ ...base, id: `s${i}`, images: { sky: picture(1) } });
	expect(shapes.create(base)).toMatchObject({ code: "refused" });
	expect(shapes.remove("s0")).toBe(true);
	expect(shapes.remove("s0")).toBe(false);
	expect(shapes.create({ ...base, id: "s0" })).toHaveProperty("shape");
	expect(shapes.images("s0")).toEqual({});
	expect(shapes.list()[0]?.id).toBe("s0");
});
