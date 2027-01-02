import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { makeShapes } from "../../shapes.ts";
import { shapeOf } from "./shape-schema.ts";
import { shapeTool } from "./shape.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function rig(options: { bot?: string; marked?: string[]; trustedFiles?: boolean } = {}) {
	const workspace = mkdtempSync(join(tmpdir(), "goblin-shape-"));
	const shapes = makeShapes(new Database(":memory:"), () => new Date("2026-12-29T08:00:00.000Z"));
	const reads: { trust: string; origins: string[] }[] = [];
	const toolFor = (bot: string) => shapeTool({
		shapes, workspace, owner: bot, conversationId: "app/one",
		reaches: (owner) => bot === "little-goblin" || bot === owner,
		sources: {
			isMarked: () => options.marked !== undefined,
			originsOf: () => options.marked ?? [],
			lookup: () => options.trustedFiles === false ? { trust: "untrusted", origins: ["unknown"] } : { trust: "trusted", origins: [] },
		},
	});
	const run = async (input: unknown, bot = options.bot ?? "little-goblin") => {
		const tool = toolFor(bot);
		const parsed = tool.input.safeParse(input);
		if (!parsed.success) return { invalid: parsed.error.issues[0]?.message };
		return tool.execute(parsed.data as never, { toolCallId: "c", noteRead: (source) => reads.push(source) });
	};
	return { workspace, shapes, run, reads };
}

test("Goblin makes a shape from files and gets back only what the card needs", async () => {
	const { workspace, shapes, run } = rig();
	writeFileSync(join(workspace, "feed.html"), "<p>hi</p>");
	writeFileSync(join(workspace, "sky.png"), PNG);
	const output = await run({ action: "create", id: "feed", name: "Feed", page_path: "feed.html", images: { sky: "sky.png" }, data: { posts: [] } });
	expect(shapeOf(output)).toEqual({ id: "feed", name: "Feed" });
	expect(shapes.get("feed")?.page).toBe("<p>hi</p>");
	expect(shapes.images("feed")).toEqual({ sky: { mediaType: "image/png", data: PNG } });
	shapes.save("feed", [{ "less:1": true }], shapes.get("feed")!.createdAt, { screen: "test", seq: 1 });
	const read = await run({ action: "read", id: "feed" });
	expect(read).toMatchObject({ data: { posts: [] }, saved: { "less:1": true }, images: ["sky"] });
	expect(read).not.toHaveProperty("page");
	expect(await run({ action: "read", id: "feed", include_page: true })).toMatchObject({ page: "<p>hi</p>" });
});

test("a file outside the working directory, a secret file, or a non-picture is refused and changes nothing", async () => {
	const { workspace, shapes, run } = rig();
	const outside = mkdtempSync(join(tmpdir(), "goblin-shape-out-"));
	writeFileSync(join(outside, "page.html"), "secret");
	mkdirSync(join(workspace, "sub"));
	symlinkSync(join(outside, "page.html"), join(workspace, "sub", "link.html"));
	writeFileSync(join(workspace, "auth.jsonl"), "{}");
	writeFileSync(join(workspace, "note.txt"), "words");
	for (const input of [
		{ page_path: join(outside, "page.html") },
		{ page_path: "sub/link.html" },
		{ page_path: "auth.jsonl" },
		{ page: "<p>x</p>", images: { a: "note.txt" } },
		{ page: "<p>x</p>", page_path: "note.txt" },
		{},
	]) expect(await run({ action: "create", id: "feed", name: "Feed", ...input }), JSON.stringify(input)).toHaveProperty("error");
	expect(shapes.list()).toEqual([]);
});

test("a bot reaches only its own shapes, and Goblin reaches all", async () => {
	const { shapes, run } = rig();
	await run({ action: "create", id: "feed", name: "Feed", page: "<p>x</p>" });
	await run({ action: "create", id: "stock", name: "Stock", page: "<p>x</p>" }, "bot-1");
	expect(await run({ action: "list" }, "bot-1")).toMatchObject({ shapes: [{ id: "stock" }] });
	expect(await run({ action: "read", id: "feed" }, "bot-1")).toHaveProperty("error");
	expect(await run({ action: "update", id: "feed", name: "Taken" }, "bot-1")).toHaveProperty("error");
	expect(shapes.get("feed")?.name).toBe("Feed");
	expect(await run({ action: "update", id: "stock", name: "Stockroom" })).toMatchObject({ shown: { name: "Stockroom" } });
	expect(shapes.get("stock")?.owner).toBe("bot-1");
});

test("a read reports where the shape's words came from", async () => {
	const clean = rig();
	await clean.run({ action: "create", id: "feed", name: "Feed", page: "<p>x</p>" });
	await clean.run({ action: "read", id: "feed" });
	await clean.run({ action: "list" });
	expect(clean.reads.map((r) => r.trust)).toEqual(["trusted", "trusted"]);

	const marked = rig({ marked: ["tool:fetch"] });
	await marked.run({ action: "create", id: "feed", name: "Feed", page: "<p>x</p>" });
	await marked.run({ action: "read", id: "feed" });
	await marked.run({ action: "list" });
	expect(marked.reads).toEqual([
		{ trust: "untrusted", origins: ["tool:fetch"] },
		{ trust: "untrusted", origins: ["tool:fetch"] },
	]);

	const file = rig({ trustedFiles: false });
	writeFileSync(join(file.workspace, "p.html"), "<p>x</p>");
	await file.run({ action: "create", id: "feed", name: "Feed", page_path: "p.html" });
	await file.run({ action: "read", id: "feed" });
	expect(file.reads).toEqual([{ trust: "untrusted", origins: ["unknown"] }]);
});

test("a wrong call says what is wrong", async () => {
	const { run } = rig();
	expect(await run({ action: "create", id: "My Feed", name: "Feed", page: "x" })).toEqual({ invalid: "use 1 to 40 lowercase letters, digits and dashes" });
	expect(await run({ action: "read" })).toHaveProperty("invalid");
	expect(await run({ action: "delete", id: "feed" })).toHaveProperty("invalid");
});
