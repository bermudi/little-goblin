import { describe, expect, test } from "bun:test";
import { checklistSteps, noteChecklist } from "./note-checklist.ts";

const steps = (body: string) => [...checklistSteps(body)];

describe("note checklist parsing", () => {
	test("yields every real checkbox line with exact bounds, mark offsets and raw labels", () => {
		const body = [
			"head",
			"- [ ] one",
			"  * [x] two",
			"1. [X] three",
			"2) [ ] one",
			"> - [ ] quote",
			"    - [ ] indent",
			"\t- [ ] tab",
			"- [ ] ",
			"- [ ]",
			"- [ ]no space",
		].join("\n");
		expect(steps(body)).toEqual([
			{ offset: 8, text: "one", done: false, start: 5, end: 14 },
			{ offset: 20, text: "two", done: true, start: 15, end: 26 },
			{ offset: 31, text: "three", done: true, start: 27, end: 39 },
			{ offset: 44, text: "one", done: false, start: 40, end: 50 },
		]);
	});

	test("keeps CRLF line bounds and UTF-16 offsets across astral characters", () => {
		const body = "🎒 Trip\r\n- [ ] First\r\n  * [X] Second\r\n";
		expect(steps(body)).toEqual([
			{ offset: 12, text: "First", done: false, start: 9, end: 20 },
			{ offset: 27, text: "Second", done: true, start: 22, end: 36 },
		]);
		expect(body.slice(9, 20)).toBe("- [ ] First");
		expect(body.slice(22, 36)).toBe("  * [X] Second");
	});

	test("keeps repeated labels and full long labels in steps while bounding previews", () => {
		const long = "x".repeat(2000);
		const body = ["- [ ] Same", "- [ ] Same", `- [ ] ${long}`].join("\n");
		expect(steps(body)).toEqual([
			{ offset: 3, text: "Same", done: false, start: 0, end: 10 },
			{ offset: 14, text: "Same", done: false, start: 11, end: 21 },
			{ offset: 25, text: long, done: false, start: 22, end: 2028 },
		]);
		expect(noteChecklist(body)).toEqual({
			total: 3,
			open: 3,
			items: [
				{ offset: 3, text: "Same" },
				{ offset: 14, text: "Same" },
				{ offset: 25, text: "x".repeat(160) },
			],
		});
	});

	test("ignores checkboxes inside fences closed only by a matching fence", () => {
		const body = [
			"```",
			"- [ ] a",
			"```~~~",
			"- [ ] b",
			"~~~```",
			"- [ ] c",
			"~~~",
			"- [ ] d",
			"```",
			"- [ ] e",
		].join("\n");
		expect(steps(body)).toEqual([
			{ offset: 61, text: "e", done: false, start: 58, end: 65 },
		]);
		const longer = [
			"````",
			"- [ ] a",
			"```",
			"- [ ] b",
			"````",
			"- [ ] c",
		].join("\n");
		expect(steps(longer)).toEqual([
			{ offset: 33, text: "c", done: false, start: 30, end: 37 },
		]);
		const tilde = ["~~~md", "- [ ] a", "~~~~", "- [ ] b"].join("\n");
		expect(steps(tilde)).toEqual([
			{ offset: 22, text: "b", done: false, start: 19, end: 26 },
		]);
		expect(steps("```\n- [ ] unfinished")).toEqual([]);
	});
});

describe("note checklist summary", () => {
	test("counts every item but previews only the first three open labels", () => {
		const body = [
			"- [x] packed",
			"- [ ] **Book** a train",
			"- [ ] Buy tea",
			"- [ ] Fourth",
			"- [ ] Fifth",
			"- [ ] Sixth",
		].join("\n");
		expect(noteChecklist(body)).toEqual({
			total: 6,
			open: 5,
			items: [
				{ offset: 16, text: "Book a train" },
				{ offset: 39, text: "Buy tea" },
				{ offset: 53, text: "Fourth" },
			],
		});
	});

	test("returns undefined without real checkboxes and counts closed boxes", () => {
		expect(
			noteChecklist("> - [ ] quote\n    - [ ] indent\n```\n- [ ] fenced\n```"),
		).toBeUndefined();
		expect(noteChecklist("- [x] done\n- [X] also done")).toEqual({ total: 2, open: 0, items: [] });
	});
});
