import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proposalFingerprint } from "./skill-fingerprint.ts";
import { tmpDir } from "./testkit.ts";

function draft(files: Record<string, string>, links: Record<string, string> = {}): string {
	const proposed = tmpDir("goblin-fp-");
	const root = join(proposed, "note");
	mkdirSync(root);
	for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
	for (const [name, target] of Object.entries(links)) symlinkSync(target, join(root, name));
	const fingerprint = proposalFingerprint(proposed, "note");
	if (fingerprint === null) throw new Error("no fingerprint");
	return fingerprint;
}

describe("proposalFingerprint", () => {
	test("text shown inside one file is not the same draft as a second file holding it", () => {
		expect(draft({ "SKILL.md": "steps\nF run.sh\nrm -r work" })).not.toBe(
			draft({ "SKILL.md": "steps", "run.sh": "rm -r work" }),
		);
	});

	test("a link is told apart from a link whose name swallows part of its target", () => {
		expect(draft({}, { a: "b -> c" })).not.toBe(draft({}, { "a -> b": "c" }));
	});

	test("the same draft keeps its fingerprint", () => {
		expect(draft({ "SKILL.md": "steps" })).toBe(draft({ "SKILL.md": "steps" }));
		expect(draft({ "SKILL.md": "steps" })).not.toBe(draft({ "SKILL.md": "other" }));
	});
});
