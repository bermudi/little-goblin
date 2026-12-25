import { z } from "zod";

type Issue = z.core.$ZodIssue;

interface Found {
	path: PropertyKey[];
	issue: Issue;
	values?: unknown[];
}

export function schemaWords(schema: z.ZodType): Set<string> {
	const words = new Set<string>();
	const walk = (node: unknown): void => {
		if (typeof node !== "object" || node === null) return;
		for (const [key, value] of Object.entries(node)) {
			const child: unknown = value;
			if (key === "properties" && typeof child === "object" && child !== null) {
				for (const word of Object.keys(child)) words.add(word);
			}
			walk(child);
		}
	};
	walk(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
	return words;
}

const wrongShape = (issue: Issue): boolean =>
	issue.path.length === 0 && (issue.code === "invalid_type" || issue.code === "invalid_value");

function deepest(issue: Issue, prefix: PropertyKey[]): Found[] {
	const path = [...prefix, ...issue.path];
	if (issue.code !== "invalid_union") return [{ path, issue }];
	const branches = issue.errors.filter((branch) => !branch.every(wrongShape));
	const fewest = Math.min(...branches.map((branch) => branch.length));
	const tied = branches.filter((branch) => branch.length === fewest).map((branch) => branch.flatMap((inner) => deepest(inner, path)));
	const [first, ...rest] = tied;
	if (first === undefined) return [{ path, issue }];
	return first.map((found) => {
		if (found.issue.code !== "invalid_value") return found;
		const alike = rest.flat().flatMap((other) =>
			other.issue.code === "invalid_value" && other.path.join(".") === found.path.join(".") ? other.values ?? other.issue.values : [],
		);
		return { ...found, values: [...new Set([...(found.values ?? found.issue.values), ...alike])] };
	});
}

function describe(found: Found): string {
	const { issue } = found;
	switch (issue.code) {
		case "invalid_type":
			return `invalid_type (expected ${issue.expected})`;
		case "too_small":
			return `too_small (minimum ${String(issue.minimum)})`;
		case "too_big":
			return `too_big (maximum ${String(issue.maximum)})`;
		case "invalid_value":
			return `invalid_value (expected ${(found.values ?? issue.values).map(String).join(", ")})`;
		case "invalid_union":
			return "options" in issue && Array.isArray(issue.options)
				? `invalid_value (expected ${issue.options.map(String).join(", ")})`
				: issue.code;
		case "custom":
		case "invalid_format":
			return `${issue.code} (${issue.message})`;
		default:
			return issue.code;
	}
}

export function configIssueLines(
	issues: readonly Issue[],
	words: ReadonlySet<string>,
	lineNumbers: (keys: readonly string[]) => number[],
): string[] {
	const lines = issues.flatMap((top) => deepest(top, [])).map((found) => {
		const field = found.path
			.map((part) => (typeof part === "number" || (typeof part === "string" && words.has(part)) ? part : "*"))
			.join(".") || "config";
		const { issue } = found;
		if (issue.code === "unrecognized_keys") {
			const at = lineNumbers(issue.keys);
			return `${field}: ${issue.code}${at.length === 0 ? "" : ` at ${at.length === 1 ? "line" : "lines"} ${at.join(", ")}`}`;
		}
		if (issue.code === "custom" && issue.params?.public === true) return `${found.path.join(".")}: ${issue.message}`;
		return `${field}: ${describe(found)}`;
	});
	return [...new Set(lines)];
}
