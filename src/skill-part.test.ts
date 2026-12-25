import { describe, expect, test } from "bun:test";
import { skillPartDataSchema } from "./skill-part.ts";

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
