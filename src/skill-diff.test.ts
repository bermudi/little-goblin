import { describe, expect, test } from "bun:test";
import { diffSkill } from "./skill-diff.ts";
import type { SkillTreeFile } from "./skill-diff.ts";

const tree = (files: Record<string, SkillTreeFile | string>): Map<string, SkillTreeFile> =>
	new Map(
		Object.entries(files).map(([path, f]) => [path, typeof f === "string" ? Buffer.from(f) : f]),
	);

describe("what a skill update shows before it is approved", () => {
	test("a byte that is not UTF-8 changing is still a visible line change", () => {
		const diff = diffSkill(
			tree({ "run.sh": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]) }),
			tree({ "run.sh": Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a]) }),
		);
		expect(diff.files[0]).toMatchObject({ status: "changed", added: 1, removed: 1 });
		expect(diff.files[0]?.lines).toEqual([
			{ op: "del", text: "café" },
			{ op: "add", text: "cafè" },
		]);
	});

	test("a binary file on either side alone gets no line diff", () => {
		const diff = diffSkill(
			tree({ "gone.bin": "a\0b", "now-text": "a\0b", "was-text": "plain" }),
			tree({ "new.bin": "a\0b", "now-text": "plain", "was-text": "a\0b" }),
		);
		expect(diff.files.map((f) => [f.path, f.status, f.binary, f.lines.length])).toEqual([
			["gone.bin", "removed", true, 0],
			["new.bin", "added", true, 0],
			["now-text", "changed", true, 0],
			["was-text", "changed", true, 0],
		]);
	});

	test("a file too large to read is reported by size whichever side it is on", () => {
		const diff = diffSkill(
			tree({ shrunk: { tooLarge: 5_000_000 }, dropped: { tooLarge: 3_000_000 } }),
			tree({ shrunk: "small now" }),
		);
		expect(diff.files.map((f) => [f.path, f.status, f.tooLarge, f.lines.length])).toEqual([
			["dropped", "removed", 3_000_000, 0],
			["shrunk", "changed", 5_000_000, 0],
		]);
	});
});
