import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillUnderPath } from "./skill-attribution.ts";

const ROOT = "/ws";

test("skill paths resolve only a valid direct-child skill directory", () => {
	expect(skillUnderPath([join(ROOT, "skills")], join(ROOT, "skills/demo/SKILL.md"))).toBe("demo");
	expect(skillUnderPath([join(ROOT, "skills-proposed")], join(ROOT, "skills-proposed/open-source-check/helper.md"))).toBe("open-source-check");
	expect(skillUnderPath([join(ROOT, "skills")], join(ROOT, "skills/notes.md"))).toBeNull();
	expect(skillUnderPath([join(ROOT, "skills")], join(ROOT, "skills/notes"))).toBeNull();
	expect(skillUnderPath([join(ROOT, "skills")], join(ROOT, "skills/NotASkill/SKILL.md"))).toBeNull();
	expect(skillUnderPath([join(ROOT, "skills")], join(ROOT, "outside/demo/SKILL.md"))).toBeNull();
});

test("skill paths resolve symlinked roots and written paths", () => {
	const root = mkdtempSync(join(tmpdir(), "goblin-skill-attribution-"));
	const skills = join(root, "skills");
	mkdirSync(join(skills, "demo"), { recursive: true });
	const target = join(skills, "demo", "SKILL.md");
	writeFileSync(target, "---\nname: demo\n---\n");
	const outside = join(root, "outside");
	mkdirSync(outside);
	const alias = join(outside, "SKILL.md");
	symlinkSync(target, alias);
	expect(skillUnderPath([skills], alias)).toBe("demo");

	const rootAlias = join(root, "root-alias");
	symlinkSync(skills, rootAlias);
	expect(skillUnderPath([rootAlias], target)).toBe("demo");
});

test("a symlinked skill directory still attributes writes inside it", () => {
	const root = mkdtempSync(join(tmpdir(), "goblin-skill-attribution-"));
	const skills = join(root, "skills");
	const external = join(root, "external-demo");
	mkdirSync(skills);
	mkdirSync(external);
	const target = join(external, "SKILL.md");
	writeFileSync(target, "---\nname: demo\n---\n");
	symlinkSync(external, join(skills, "demo"));
	expect(skillUnderPath([skills], join(skills, "demo", "SKILL.md"))).toBe("demo");
});
