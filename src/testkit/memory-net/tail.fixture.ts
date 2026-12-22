import { describe, expect, test } from "bun:test";
import { allocateForever } from "./runaway.ts";

// Concise arrows make each registration a tail call: JavaScriptCore drops the
// caller's frame, so the net cannot read this file's line from the stack.
function row(value: number): void {
	if (value === 1) {
		expect(value).toBe(1);
		return;
	}

	allocateForever();
}

describe("outer", () => describe("inner", () => test.each([[1], [2]])("case %i", row)));
