import { describe, expect, test } from "bun:test";
import { artifactOf, presentationsOf } from "./artifact-schema.ts";

const artifact = {
	path: "/store/a.pdf",
	name: "a.pdf",
	mediaType: "application/pdf",
	size: 3,
	source: { target: "workspace" as const, path: "a.pdf" },
};

describe("reading a tool result as a file card", () => {
	test("only a complete artifact becomes a card", () => {
		expect(artifactOf({ artifact })).toEqual(artifact);
		const { source: _source, ...partial } = artifact;
		for (const output of [null, "text", {}, { artifact: partial }, { artifact: "a.pdf" }]) {
			expect(artifactOf(output)).toBeNull();
		}
	});

	test("one broken publication from a script leaves no half-made cards", () => {
		const good = { call: "c/1", artifact };
		expect(presentationsOf({ presentations: [good] })).toEqual([good]);
		for (const output of [null, {}, { presentations: "no" }, { presentations: [good, { call: "c/2" }] }]) {
			expect(presentationsOf(output)).toEqual([]);
		}
	});
});
