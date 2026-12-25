import { describe, expect, test } from "bun:test";
import { allocateForever } from "./runaway.ts";

describe("outer", () => {
	describe("inner", () => {
		test.each([[1], [2]] as const)("case %i", (value) => {
			if (value === 1) {
				expect(value).toBe(1);
				return;
			}

			allocateForever();
		});
	});
});
