import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");

test("a table cell that is only a number or a date says its column to a screen reader", () => {
	for (const [file, column] of [
		["SkillsView.tsx", "Files"],
		["DelegationsView.tsx", "Harness"],
		["ProgramsView.tsx", "Max lateness"],
	] as const) {
		expect(read(file)).toContain(`dt-hide-m" data-label="${column}"`);
	}
	const beforeNarrow = read("styles.css").split("@container (max-width: 40rem)")[0] ?? "";
	const rule = /\.dt-cell\[data-label\]:not\(:first-child\)::before \{([^}]*)\}/.exec(beforeNarrow)?.[1] ?? "";
	expect(rule).toContain("content: attr(data-label)");
	expect(rule).toContain("clip-path: inset(50%)");
});
