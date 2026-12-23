import { describe, expect, test } from "bun:test";
import { allocateForever } from "./runaway.ts";

describe("runaway", () => {
	test("a calm test passes first", () => {
		expect(true).toBe(true);
	});

	test("allocates forever in synchronous code", () => {
		allocateForever();
	});
});
