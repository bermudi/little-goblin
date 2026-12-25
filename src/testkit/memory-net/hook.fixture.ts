import { beforeEach, describe, expect, test } from "bun:test";
import { allocateForever } from "./runaway.ts";

test("first", () => {
	expect(true).toBe(true);
});

describe("hooked", () => {
	beforeEach(() => {
		allocateForever();
	});

	test("victim", () => {
		expect(true).toBe(true);
	});
});
