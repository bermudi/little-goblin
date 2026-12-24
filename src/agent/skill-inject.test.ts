import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../home-layout.ts";
import { useHome } from "../testkit.ts";
import { resolveSkillRef } from "./skill-inject.ts";

const skillMd = "---\nname: demo\ndescription: d\n---\nBody text";

function cachedDemo(): { url: string; path: string } {
	useHome("goblin-skill-inject-");
	const digest = join(paths.skillcache(), "d".repeat(64));
	mkdirSync(join(digest, "demo"), { recursive: true });
	const url = "https://example.test/demo";
	writeFileSync(
		join(digest, "skill.json"),
		JSON.stringify({
			name: "demo",
			description: "d",
			sourceUrl: url,
			fetchedAt: "2026-10-21T00:00:00Z",
			previewed: true,
			verdict: { status: "clean", injection: 0, severity: 0 },
		}),
	);
	return { url, path: join(digest, "demo", "SKILL.md") };
}

describe("resolveSkillRef", () => {
	test("an earlier turn's invocation carries the name only", () => {
		const temp = cachedDemo();
		writeFileSync(temp.path, skillMd);
		mkdirSync(join(paths.skills(), "demo"), { recursive: true });
		writeFileSync(join(paths.skills(), "demo", "SKILL.md"), skillMd);
		expect(resolveSkillRef(temp, false)).toEqual({ name: "demo", body: null });
		expect(resolveSkillRef({ name: "demo" }, false)).toEqual({ name: "demo", body: null });
	});

	test("a cached copy that has been cleaned away leaves the turn standing", () => {
		expect(resolveSkillRef(cachedDemo())).toEqual({ name: "demo", body: null });
	});
});
