import { expect, test } from "bun:test";
import { flatLine, flatTitle } from "./flatText.ts";

test("a name with underscores keeps them in a title", () => {
	expect(flatTitle("Rotate OPENROUTER_API_KEY")).toBe("Rotate OPENROUTER_API_KEY");
});

test("a table in a search hit reads as words", () => {
	expect(flatLine("| Item | Price |\n|---|---|\n| Milk | 20 |")).toBe("Item · Price Milk · 20");
});
