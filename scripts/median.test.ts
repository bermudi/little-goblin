import { expect, test } from "bun:test";
import { median } from "./median.ts";

test("an even count averages the two middle values", () => {
	expect(median([0.1, 0.9])).toBeCloseTo(0.5);
	expect(median([4, 1, 3, 2])).toBe(2.5);
});

test("an odd count takes the middle value", () => {
	expect(median([9, 1, 5])).toBe(5);
});

test("no values gives NaN", () => {
	expect(median([])).toBeNaN();
});
