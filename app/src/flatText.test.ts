import { expect, test } from "bun:test";
import { flatLine, flatTitle } from "./flatText.ts";

test("a name with underscores keeps them in a title", () => {
	expect(flatTitle("Rotate OPENROUTER_API_KEY")).toBe("Rotate OPENROUTER_API_KEY");
});

test("a table in a search hit reads as words", () => {
	expect(flatLine("| Item | Price |\n|---|---|\n| Milk | 20 |")).toBe("Item · Price Milk · 20");
});

test("a very long blank run does not stall a preview", () => {
	const started = performance.now();
	expect(flatLine(" ".repeat(40_000) + "x")).toBe("x");
	expect(performance.now() - started).toBeLessThan(500);
});
