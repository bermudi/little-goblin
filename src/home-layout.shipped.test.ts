import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHomeLayout, paths, recordShippedFeedPage } from "./home-layout.ts";
import { openTestSources, useHome } from "./testkit.ts";
import { shapeTool } from "./agent/tools/shape.ts";
import { readFileTool } from "./agent/tools/read.ts";
import { makeShapes } from "./shapes.ts";
import { Database } from "bun:sqlite";

test("the shipped feed page is trusted by exact bytes, and changed page bytes stay unknown", async () => {
	useHome("goblin-shipped-");
	ensureHomeLayout();
	const { sources, close } = openTestSources();
	try {
		recordShippedFeedPage(sources);
		const shapes = makeShapes(new Database(":memory:"), () => new Date("2026-12-29T08:00:00.000Z"));
		const reads: { trust: string; origins: string[] }[] = [];
		const tool = shapeTool({
			shapes,
			workspace: paths.workspace(),
			owner: "little-goblin",
			conversationId: "app/clean",
			reaches: () => true,
			sources,
		});
		const run = async (input: unknown) => {
			const parsed = tool.input.safeParse(input);
			if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
			return tool.execute!(parsed.data as never, {
				toolCallId: "c",
				noteRead: (source: { trust: string; origins: string[] }) => reads.push(source),
			});
		};
		expect(await run({
			action: "create", id: "feed", name: "Feed", page_path: "skills/feed/feed.html", data: { title: "v1" },
		})).toHaveProperty("shown");
		expect(shapes.get("feed")?.origins).toEqual([]);
		expect(await run({ action: "read", id: "feed" })).toHaveProperty("data");
		expect(reads.at(-1)).toEqual({ trust: "trusted", origins: [] });
		expect(await run({ action: "update", id: "feed", data: { title: "v2" } })).toHaveProperty("shown");
		expect(shapes.get("feed")?.data).toEqual({ title: "v2" });
		expect(shapes.get("feed")?.origins).toEqual([]);

		const reader = readFileTool(paths.workspace(), false, undefined, undefined, sources);
		await reader.execute!({ path: "skills/feed/SKILL.md" }, {
			toolCallId: "c",
			noteRead: (source: { trust: string; origins: string[] }) => reads.push(source),
		} as never);
		expect(reads.at(-1)).toEqual({ trust: "untrusted", origins: ["unknown"] });

		const pagePath = join(paths.skills(), "feed", "feed.html");
		writeFileSync(pagePath, `${readFileSync(pagePath, "utf8")} `);
		expect(await run({
			action: "create", id: "feed2", name: "Feed2", page_path: "skills/feed/feed.html",
		})).toHaveProperty("shown");
		expect(shapes.get("feed2")?.origins).toEqual(["unknown"]);
		expect(await run({ action: "read", id: "feed2" })).toHaveProperty("data");
		expect(reads.at(-1)).toEqual({ trust: "untrusted", origins: ["unknown"] });
	} finally {
		close();
	}
});
