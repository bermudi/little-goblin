import { describe, expect, test } from "bun:test";
import { beforeFirst } from "./before-first.ts";

describe("beforeFirst", () => {
	test("returns the text before the first separator", () => {
		expect(beforeFirst("text/plain; charset=utf-8", ";")).toBe("text/plain");
		expect(beforeFirst("a/b/c", "/")).toBe("a");
	});
	test("returns the whole text when the separator is absent", () => {
		expect(beforeFirst("openai", ".")).toBe("openai");
		expect(beforeFirst("", "#")).toBe("");
	});
	test("returns empty text when the separator leads", () => {
		expect(beforeFirst("/abs", "/")).toBe("");
	});
	test("an empty separator matches at the start, unlike split", () => {
		expect(beforeFirst("abc", "")).toBe("");
		expect(beforeFirst("", "")).toBe("");
	});
});
