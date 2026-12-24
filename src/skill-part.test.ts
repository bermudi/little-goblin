import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { paths } from "./home-layout.ts";
import { isCachedSkillPath, skillPartDataSchema } from "./skill-part.ts";
import { useHome } from "./testkit.ts";

describe("skillPartDataSchema", () => {
	test("a catalog reference parses, with or without inline", () => {
		expect(skillPartDataSchema.safeParse({ name: "demo" }).success).toBe(true);
		expect(skillPartDataSchema.safeParse({ name: "demo", inline: true }).success).toBe(true);
	});

	test("a part that mixes the two shapes is refused, not read as the first one", () => {
		const hybrid = {
			name: "demo",
			url: "https://github.com/a/b/tree/main/demo",
			path: "/nowhere/SKILL.md",
		};
		expect(skillPartDataSchema.safeParse(hybrid).success).toBe(false);
		expect(skillPartDataSchema.safeParse({ name: "demo", extra: 1 }).success).toBe(false);
	});
});

describe("a temp skill reference", () => {
	test("may only name the SKILL.md of one cached download, over https", () => {
		useHome("goblin-skill-part-");
		const entry = join(paths.skillcache(), "a".repeat(64), "demo");
		const good = join(entry, "SKILL.md");
		expect(isCachedSkillPath(good)).toBe(true);
		for (const bad of [
			join(entry, "notes.md"),
			join(entry, "extra", "SKILL.md"),
			join(good, "notes.md"),
			join(paths.skillcache(), "not-a-digest", "demo", "SKILL.md"),
			join(paths.skillcache(), "..", "a".repeat(64), "demo", "SKILL.md"),
		]) {
			expect(isCachedSkillPath(bad)).toBe(false);
		}
		const part = (url: string) => skillPartDataSchema.safeParse({ url, path: good }).success;
		expect(part("https://example.test/demo")).toBe(true);
		expect(part("http://example.test/demo")).toBe(false);
	});
});
