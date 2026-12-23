import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = import.meta.dir;

function views(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return views(path);
		return path.endsWith(".tsx") && !path.endsWith(".test.tsx") ? [path] : [];
	});
}

const silent = (opening: RegExp) =>
	views(root).flatMap((path) =>
		readFileSync(path, "utf8")
			.split("\n")
			.flatMap((line, index) =>
				opening.test(line) && !line.includes("role=") ? [`${path.slice(root.length + 1)}:${index + 1}`] : [],
			),
	);

test("an error message is announced to a screen reader when it appears", () => {
	expect(silent(/<\w+ className="(error|err-inline|ask-error|doc-err)"/)).toEqual([]);
});

test("the answer to a decision or a save is announced when it appears", () => {
	expect(silent(/className=\{`approval-result /)).toEqual([]);
});
