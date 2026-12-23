import { flatLine } from "../../src/flat-line.ts";

export { flatLine };

export function flatTitle(title: string | null): string | null {
	if (title === null) return null;
	return flatLine(title) || null;
}
