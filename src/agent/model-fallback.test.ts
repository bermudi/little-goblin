import { describe, expect, test } from "bun:test";
import { candidateRefs, failureClass, missReason } from "./model-fallback.ts";
import { ProviderError } from "./provider-errors.ts";

describe("what the model fallback notice says", () => {
	test("a model listed twice, or already the chat's own, is tried once", () => {
		expect(candidateRefs("a/one", ["b/two", "a/one", "b/two"])).toEqual(["a/one", "b/two"]);
	});

	test("a reason is one short line and never empty", () => {
		expect(missReason(new Error("first line\nsecond line"))).toBe("first line");
		expect(missReason(new Error(""))).toBe("failed");
		expect(missReason("")).toBe("failed");
		const long = missReason(new Error("x".repeat(500)));
		expect(long).toHaveLength(120);
		expect(long.endsWith("…")).toBe(true);
	});

	test("a quota wall is not filed as a passing failure", () => {
		const quota = new ProviderError("Usage limit exceeded.", { status: 429 });
		expect(missReason(quota)).toBe("quota exhausted");
		expect(failureClass(quota)).toBe("quota");
		expect(failureClass(new ProviderError("down", { status: 503 }))).toBe("transient");
		expect(failureClass(new Error("bad request"))).toBe("other");
	});
});
