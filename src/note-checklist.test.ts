import { describe, expect, test } from "bun:test";
import { checklistDetail, flatTaskLine, noteChecklist, taskProseInline, taskProseMarkdown } from "./note-checklist.ts";

const steps = (body: string) => checklistDetail(body).steps;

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

	test("accepts nested checklists under both task and plain list parents", () => {
		const nested = [
			"- [x] Hang",
			"  - [x] Hooks",
			"    - [ ] Buy wall anchors",
		].join("\n");
		expect(steps(nested)).toEqual([
			{ offset: 3, text: "Hang", done: true, start: 0, end: 10 },
			{ offset: 16, text: "Hooks", done: true, start: 11, end: 24 },
			{ offset: 32, text: "Buy wall anchors", done: false, start: 25, end: 51 },
		]);
		expect(noteChecklist(nested)).toEqual({
			total: 3,
			open: 1,
			items: [{ offset: 32, text: "Buy wall anchors" }],
		});

		const ordered = [
			"- [ ] Parent",
			"  1. [ ] Child ordered",
			"    2) [X] Grandchild ordered",
		].join("\n");
		expect(steps(ordered)).toEqual([
			{ offset: 3, text: "Parent", done: false, start: 0, end: 12 },
			{ offset: 19, text: "Child ordered", done: false, start: 13, end: 35 },
			{ offset: 44, text: "Grandchild ordered", done: true, start: 36, end: 65 },
		]);

		const parents = [
			"- Group",
			"  - [ ] Child",
			"  1. Other group",
			"     1) [x] Deep child",
		].join("\n");
		expect(steps(parents)).toEqual([
			{ offset: 13, text: "Child", done: false, start: 8, end: 21 },
			{ offset: 48, text: "Deep child", done: true, start: 39, end: 61 },
		]);

		const deep = ["- Outer", "    - Group", "        - [ ] Deep"].join("\n");
		expect(steps(deep)).toEqual([
			{ offset: 31, text: "Deep", done: false, start: 20, end: 38 },
		]);
	});

	test("ignores standalone and list code while resetting on dedented prose", () => {
		const listCode = [
			"- [ ] Parent",
			"      - [ ] code",
			"    - [ ] Nested",
			"- [ ] After",
		].join("\n");
		expect(steps(listCode)).toEqual([
			{ offset: 3, text: "Parent", done: false, start: 0, end: 29, context: "- [ ] code" },
			{ offset: 37, text: "Nested", done: false, start: 30, end: 46 },
			{ offset: 50, text: "After", done: false, start: 47, end: 58 },
		]);
		expect(noteChecklist(listCode)?.total).toBe(3);

		const reset = [
			"- [ ] Parent",
			"",
			"unrelated prose",
			"    - [ ] code",
			"- [ ] Next",
		].join("\n");
		expect(checklistDetail(reset)).toEqual({
			steps: [
				{ offset: 3, text: "Parent", done: false, start: 0, end: 12 },
				{ offset: 48, text: "Next", done: false, start: 45, end: 55 },
			],
			intro: "",
			updates: "unrelated prose\n    - [ ] code",
		});

		const standalone = ["    - [ ] indent", "\t- [ ] tab", "> - [ ] quote"].join("\n");
		expect(steps(standalone)).toEqual([]);
	});

	test("splits intro before the first step from updates after the last context", () => {
		const body = [
			"Intro first line",
			"Intro second line",
			"",
			"- [ ] One",
			"",
			"  Context one",
			"",
			"Update one",
			"",
			"Update two",
		].join("\n");
		expect(checklistDetail(body)).toEqual({
			steps: [
				{
					offset: 39,
					text: "One",
					done: false,
					start: 36,
					end: 60,
					context: "Context one",
				},
			],
			intro: "Intro first line\nIntro second line",
			updates: "Update one\n\nUpdate two",
		});
	});

	test("keeps indented step context separate from updates and nested steps", () => {
		const body = [
			"- [ ] Measure the gallery wall",
			"  Waiting for the caretaker…",
			"- [ ] Order",
		].join("\n");
		expect(steps(body)).toEqual([
			{
				offset: 3,
				text: "Measure the gallery wall",
				done: false,
				start: 0,
				end: 59,
				context: "Waiting for the caretaker…",
			},
			{ offset: 63, text: "Order", done: false, start: 60, end: 71 },
		]);
		expect(body.slice(59, 60)).toBe("\n");
		expect(noteChecklist(body)).toEqual({
			total: 2,
			open: 2,
			items: [
				{ offset: 3, text: "Measure the gallery wall" },
				{ offset: 63, text: "Order" },
			],
		});

		const multiline = [
			"- [ ] Task",
			"  First line",
			"  Second line",
			"- [ ] Next",
		].join("\n");
		expect(steps(multiline)).toEqual([
			{
				offset: 3,
				text: "Task",
				done: false,
				start: 0,
				end: 37,
				context: "First line\nSecond line",
			},
			{ offset: 41, text: "Next", done: false, start: 38, end: 48 },
		]);

		const nested = [
			"- [ ] Parent",
			"  Waiting for the caretaker…",
			"  - [ ] Child",
		].join("\n");
		const nestedSteps = steps(nested);
		expect(nestedSteps.map((step) => step.text)).toEqual(["Parent", "Child"]);
		expect(nestedSteps[0]?.context).toBe("Waiting for the caretaker…");
		expect(nestedSteps[0] && nestedSteps[1] && nestedSteps[0].end < nestedSteps[1].start).toBe(true);

		const crlf = "- [ ] Measure the gallery wall\r\n  Waiting for the caretaker…\r\n- [ ] Order";
		expect(steps(crlf)).toEqual([
			{
				offset: 3,
				text: "Measure the gallery wall",
				done: false,
				start: 0,
				end: 60,
				context: "Waiting for the caretaker…",
			},
			{ offset: 65, text: "Order", done: false, start: 62, end: 73 },
		]);

		const update = ["- [ ] Task", "An update", "- [ ] Next"].join("\n");
		expect(steps(update)).toEqual([
			{ offset: 3, text: "Task", done: false, start: 0, end: 10 },
			{ offset: 24, text: "Next", done: false, start: 21, end: 31 },
		]);
	});

	test("keeps reasons with the step and the next checkbox outside its bounds", () => {
		for (const [middle, context] of [
			["      Waiting for the quote", "Waiting for the quote"],
			["  - Waiting for the depot", "- Waiting for the depot"],
			["\n  Waiting for titles", "Waiting for titles"],
			["\tWaiting for the wall width", "Waiting for the wall width"],
			["  First line\n\n  Second paragraph", "First line\n\nSecond paragraph"],
		] as const) {
			const first = `- [ ] Frame the print\n${middle}`;
			const body = `${first}\n\n- [ ] Order`;
			const second = first.length + 2;
			expect(steps(body), middle).toEqual([
				{ offset: 3, text: "Frame the print", done: false, start: 0, end: first.length, context },
				{ offset: second + 3, text: "Order", done: false, start: second, end: body.length },
			]);
			expect(noteChecklist(body)?.items.map((item) => item.text)).toEqual(["Frame the print", "Order"]);
		}

		const nested = "- [ ] Parent\n  - Waiting for the depot\n    - [ ] Child";
		expect(steps(nested)).toEqual([
			{ offset: 3, text: "Parent", done: false, start: 0, end: 38, context: "- Waiting for the depot" },
			{ offset: 46, text: "Child", done: false, start: 39, end: 54 },
		]);
		expect(steps("1. [ ] First\n  - Separate list")[0]?.context).toBeUndefined();
	});

	test("tracks list parents across tabs and fences without changing source offsets", () => {
		for (const [prefix, context, end] of [
			["\t", undefined, 10],
			["  ```\n  wall: brick\n  ```\n    ", "```\nwall: brick\n```", 36],
			["  ```\n  - [ ] hidden\n  ```\n    ", "```\n- [ ] hidden\n```", 37],
		] as const) {
			const body = `- [x] Hang\n${prefix}- [ ] Buy anchors`;
			const offset = body.lastIndexOf("[ ]") + 1;
			expect(steps(body), body).toEqual([
				{
					offset: 3,
					text: "Hang",
					done: true,
					start: 0,
					end,
					...(context === undefined ? {} : { context }),
				},
				{ offset, text: "Buy anchors", done: false, start: body.lastIndexOf("\n") + 1, end: body.length },
			]);
			expect(noteChecklist(body)).toEqual({ total: 2, open: 1, items: [{ offset, text: "Buy anchors" }] });
		}
		const dedented = "- [ ] Parent\n```\n  wall: brick\n```\n    - [ ] code";
		expect(steps(dedented).map((step) => step.text)).toEqual(["Parent"]);

		const mixed = "- [ ] Parent\r\n\t1.\t[ ] Ordered child\r\n\t\t- [ ] Grandchild";
		expect(steps(mixed)).toEqual([
			{ offset: 3, text: "Parent", done: false, start: 0, end: 12 },
			{ offset: 19, text: "Ordered child", done: false, start: 14, end: 35 },
			{ offset: 42, text: "Grandchild", done: false, start: 37, end: 55 },
		]);
	});

	test("strips only a Markdown hard break on a continued step", () => {
		for (const newline of ["\n", "\r\n"]) {
			const body = ["* [ ] Choose frame sizes\\", "  Waiting for the wall width", "  and crop", "", "  More"].join(newline);
			expect(steps(body)).toEqual([{
				offset: 3,
				text: "Choose frame sizes",
				done: false,
				start: 0,
				end: body.length,
				context: "Waiting for the wall width\nand crop\n\nMore",
			}]);
			expect(noteChecklist(body)?.items).toEqual([{ offset: 3, text: "Choose frame sizes" }]);
		}
		for (const body of ["- [ ] Task\\", "- [ ] Task\\\n", "- [ ] Task\\\n\n  Separate paragraph"]) {
			expect(steps(body)[0]?.text).toBe("Task\\");
		}
		const trailing = "- [ ] Task\\\\\n  Context";
		const trailingDetail = checklistDetail(trailing);
		expect(trailingDetail.steps[0]).toMatchObject({ offset: 3, text: "Task\\\\" });
		expect(trailingDetail.steps.map((step) => flatTaskLine(step.text))).toEqual(["Task\\"]);
		expect(noteChecklist(trailing)?.items).toEqual([{ offset: 3, text: "Task\\" }]);
	});

	test("keeps owned code, quotes and fences as context without counting hidden checkboxes", () => {
		for (const [middle, context] of [
			["  ```\n  - [ ] hidden\n  ```", "```\n- [ ] hidden\n```"],
			["\n      code block", "    code block"],
			["  > quoted", "> quoted"],
		] as const) {
			const body = ["- [ ] Task", middle, "  - [ ] Next"].join("\n");
			const detail = checklistDetail(body);
			expect(detail.steps.map(({ text, context }) => ({ text, context }))).toEqual([
				{ text: "Task", context },
				{ text: "Next", context: undefined },
			]);
			expect(detail.updates).toBe("");
			expect(noteChecklist(body)).toEqual({
				total: 2,
				open: 2,
				items: [
					{ offset: 3, text: "Task" },
					{ offset: body.lastIndexOf("[ ]") + 1, text: "Next" },
				],
			});
		}
	});

	test("counts a child step after a fenced example under a completed step", () => {
		const body = "- [x] Hang\n  - ```\n    wall: brick\n    ```\n  - [ ] Buy picture rail";
		const offset = body.indexOf("[ ]") + 1;
		const detail = checklistDetail(body);
		expect(detail.steps.map(({ text, done, context }) => ({ text, done, context }))).toEqual([
			{ text: "Hang", done: true, context: "- ```\n  wall: brick\n  ```" },
			{ text: "Buy picture rail", done: false, context: undefined },
		]);
		expect(detail.steps[1]?.offset).toBe(offset);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("");
		expect(noteChecklist(body)).toEqual({
			total: 2,
			open: 1,
			items: [{ offset, text: "Buy picture rail" }],
		});
	});

	test("ignores a checkbox example inside a top-level fence between steps", () => {
		const body = "- [x] Sand\n- ```\n  - [ ] example in a fence\n  ```\n- [ ] Varnish the shelf";
		const offset = body.lastIndexOf("[ ]") + 1;
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => ({ offset: step.offset, text: step.text, done: step.done }))).toEqual([
			{ offset: 3, text: "Sand", done: true },
			{ offset, text: "Varnish the shelf", done: false },
		]);
		expect(detail.steps.map((step) => step.context)).toEqual([undefined, undefined]);
		expect(detail.updates).toBe("- ```\n  - [ ] example in a fence\n  ```");
		expect(noteChecklist(body)).toEqual({
			total: 2,
			open: 1,
			items: [{ offset, text: "Varnish the shelf" }],
		});
	});

	test("assigns a parent paragraph after a child step and leaves later prose as updates", () => {
		const body = "- [ ] Frame the prints\n  - [ ] Order the glass\n\n  Waiting for the framer to reopen\n\nThe gallery opens on Friday.";
		const detail = checklistDetail(body);
		expect(detail.steps.map(({ text, context }) => ({ text, context }))).toEqual([
			{ text: "Frame the prints", context: "Waiting for the framer to reopen" },
			{ text: "Order the glass", context: undefined },
		]);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("The gallery opens on Friday.");
		expect(noteChecklist(body)?.total).toBe(2);
		expect(noteChecklist(body)?.open).toBe(2);
	});

	test("keeps owned code and a following reason with the step and only later prose as updates", () => {
		const body = "- [ ] Collect the order\n\n  ```\n  ref 4417\n  ```\n\n  Waiting for the pickup text\n\nThe gallery opens on Friday.";
		const detail = checklistDetail(body);
		expect(detail.steps.map(({ offset, text, done, context }) => ({ offset, text, done, context }))).toEqual([
			{
				offset: 3,
				text: "Collect the order",
				done: false,
				context: "```\nref 4417\n```\n\nWaiting for the pickup text",
			},
		]);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("The gallery opens on Friday.");
		expect(noteChecklist(body)).toEqual({
			total: 1,
			open: 1,
			items: [{ offset: 3, text: "Collect the order" }],
		});
	});

	test("keeps plain nested bullets and parent notes as context across blank lines", () => {
		const body = [
			"- [ ] Parent",
			"  - Waiting for the depot",
			"",
			"  - [ ] Child",
			"",
			"  - Call the framer",
			"",
			"Gallery update",
		].join("\n");
		const detail = checklistDetail(body);
		expect(detail.steps.map(({ text, context }) => ({ text, context }))).toEqual([
			{ text: "Parent", context: "- Waiting for the depot\n\n- Call the framer" },
			{ text: "Child", context: undefined },
		]);
		expect(detail.steps[0]?.context).not.toContain("Child");
		expect(detail.updates).toBe("Gallery update");
		expect(noteChecklist(body)?.total).toBe(2);
		expect(noteChecklist(body)?.open).toBe(2);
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

describe("note checklist prose display", () => {
	test("turns standalone editor blank paragraphs into blank space without touching code, inline or escaped examples", () => {
		expect(taskProseMarkdown("The gallery opens on Friday.\n\n<br />\n\nExtra line.")).toBe(
			"The gallery opens on Friday.\n\n\nExtra line.",
		);
		expect(taskProseMarkdown("<br />")).toBe("");
		expect(taskProseMarkdown("```\n<br />\n```")).toBe("```\n<br />\n```");
		expect(taskProseMarkdown("Use `<br />` here.")).toBe("Use `<br />` here.");
		expect(taskProseMarkdown("The tag <br /> stays.")).toBe("The tag <br /> stays.");
		expect(taskProseMarkdown("\\<br />")).toBe("\\<br />");
	});

	test("normalizes whitespace entities only in real prose entities", () => {
		const first = "* [ ] Seal the box\n* [ ] \\\n  &#x20;Send receipt\\\n  &#x20;For the buyer\n\nPost closes at four.\n";
		const firstDetail = checklistDetail(first);
		expect(firstDetail.steps[1]?.text).toBe("Send receipt");
		expect(firstDetail.steps[1]?.context).toBe("&#x20;For the buyer");
		expect(taskProseMarkdown(firstDetail.steps[1]?.context ?? "")).toBe(" For the buyer");
		const second = "* [ ] Seal the box\\\n  &#x20;Keep a copy\\\n  &#x20;For the buyer\n\nPost closes at four.\n";
		const secondDetail = checklistDetail(second);
		expect(taskProseMarkdown(secondDetail.steps[0]?.context ?? "")).toBe(" Keep a copy  \n For the buyer");
		expect(taskProseMarkdown("A&#x20;B&#9;C&#32;D&#9;E")).toBe("A B\tC D\tE");
		expect(taskProseMarkdown("&#x20;\n\n&#9;")).toBe("");
		expect(taskProseMarkdown("&#x20;&#x20;A\n&#x9;B")).toBe("  A\n\tB");
		const fenced = "```\n&#x20;x&#9;\n```";
		expect(taskProseMarkdown(fenced)).toBe(fenced);
		const indented = "    &#x20;x";
		expect(taskProseMarkdown(indented)).toBe(indented);
		expect(taskProseMarkdown("Use `&#x20;` and &#x20;now")).toBe("Use `&#x20;` and  now");
		expect(taskProseMarkdown("[x](https://a.dev/&#x20;y)&#x20;done")).toBe("[x](https://a.dev/&#x20;y) done");
		expect(taskProseMarkdown("\\&#x20; &amp; &#x20;word")).toBe("\\&#x20; &amp;  word");
	});

	test("normalizes backslash hard breaks to trailing spaces before clipping", () => {
		expect(taskProseMarkdown("Keep a copy\\\nFor the buyer")).toBe("Keep a copy  \nFor the buyer");
		expect(taskProseMarkdown("Keep a copy  \nFor the buyer")).toBe("Keep a copy  \nFor the buyer");
		expect(taskProseMarkdown("Keep a copy   \nFor the buyer")).toBe("Keep a copy   \nFor the buyer");
		expect(taskProseMarkdown("See https://example.org/a\\\nnext")).toBe("See https://example.org/a  \nnext");
		expect(taskProseMarkdown("https\\://example.org/new")).toBe("https\\://example.org/new");
		expect(taskProseMarkdown("Waiting for the wall thickness so the\nanchors match the plaster.")).toBe(
			"Waiting for the wall thickness so the\nanchors match the plaster.",
		);
		const code = "Use `5\\*7` and\n```\nKeep a copy\\\nFor the buyer\n```";
		expect(taskProseMarkdown(code)).toBe(code);
	});

	test("tokens only valid http autolinks outside links and code", () => {
		expect(taskProseInline("See <https://example.org/new> now")).toEqual({
			text: "See \uE0000\uE001 now",
			tokens: [{ href: "https://example.org/new" }],
		});
		expect(taskProseInline("<https://example.org/photos>\\\nSecond buyer")).toEqual({
			text: "\uE0000\uE001\uE0001\uE001\nSecond buyer",
			tokens: [{ href: "https://example.org/photos" }, null],
		});
		expect(taskProseInline("See (<http://example.org/new>).")).toEqual({
			text: "See (\uE0000\uE001).",
			tokens: [{ href: "http://example.org/new" }],
		});
		expect(taskProseInline("Use `<https://example.org/code>` and <https://example.org/real>")).toEqual({
			text: "Use `<https://example.org/code>` and \uE0000\uE001",
			tokens: [{ href: "https://example.org/real" }],
		});
		const fenced = "```\n<https://example.org/code>\n```";
		expect(taskProseInline(fenced)).toEqual({ text: fenced, tokens: [] });
		expect(taskProseInline("<ftp://example.org/a> <a@b.com>")).toEqual({
			text: "<ftp://example.org/a> <a@b.com>",
			tokens: [],
		});
		expect(taskProseInline("<HTTPS://example.org/a>")).toEqual({
			text: "\uE0000\uE001",
			tokens: [{ href: "HTTPS://example.org/a" }],
		});
		expect(taskProseInline("<HtTpS://Example.org/Mixed>")).toEqual({
			text: "\uE0000\uE001",
			tokens: [{ href: "HtTpS://Example.org/Mixed" }],
		});
		expect(taskProseInline("<Http://example.org/a>")).toEqual({
			text: "\uE0000\uE001",
			tokens: [{ href: "Http://example.org/a" }],
		});
		expect(taskProseInline("<https\\://example.org/new>")).toEqual({
			text: "<https\uE0000\uE001//example.org/new>",
			tokens: [":"],
		});
		expect(taskProseInline("https://example.org/a,<HTTPS://Example.org/B>")).toEqual({
			text: "https://example.org/a, \uE0000\uE001",
			tokens: [{ href: "HTTPS://Example.org/B" }],
		});
		expect(taskProseInline("HTTPS://Example.org/A,<HtTpS://Example.org/B>")).toEqual({
			text: "HTTPS://Example.org/A, \uE0000\uE001",
			tokens: [{ href: "HtTpS://Example.org/B" }],
		});
		expect(taskProseInline("\\<https://example.org/new>")).toEqual({
			text: "\uE0000\uE001https://example.org/new>",
			tokens: ["<"],
		});
		expect(taskProseInline("https\\://example.org/new")).toEqual({
			text: "https\uE0000\uE001//example.org/new",
			tokens: [":"],
		});
		expect(taskProseInline("<https://example.org/a\\b>")).toEqual({
			text: "<https://example.org/a\\b>",
			tokens: [],
		});
		expect(taskProseInline("See [<https://example.org/new>](https://other.example)")).toEqual({
			text: "See [<https://example.org/new>](https://other.example)",
			tokens: [],
		});
		expect(taskProseInline("See [docs](https://example.org/named) and https://example.org/bare")).toEqual({
			text: "See [docs](https://example.org/named) and https://example.org/bare",
			tokens: [],
		});
	});

	test("tokenizes hard breaks and escapes while preserving soft wraps, code and literal tokens", () => {
		const soft = "Waiting for the wall thickness so the\nanchors match the plaster.";
		expect(taskProseInline(soft)).toEqual({ text: soft, tokens: [] });
		expect(taskProseInline("Keep a copy\\\nFor the buyer")).toEqual({
			text: "Keep a copy\uE0000\uE001\nFor the buyer",
			tokens: [null],
		});
		expect(taskProseInline("Keep a copy  \nFor the buyer")).toEqual({
			text: "Keep a copy\uE0000\uE001\nFor the buyer",
			tokens: [null],
		});
		expect(taskProseInline("First\\\nSecond  \nThird")).toEqual({
			text: "First\uE0000\uE001\nSecond\uE0001\uE001\nThird",
			tokens: [null, null],
		});
		expect(taskProseInline("Frame is 5\\*7, file IMG_2041 \\[draft]\n\\> 40 cm wide\n\\- 2 spare hooks\n\\# 12 on the ticket")).toEqual({
			text: "Frame is 5\uE0000\uE0017, file IMG_2041 \uE0001\uE001draft]\n\uE0002\uE001 40 cm wide\n\uE0003\uE001 2 spare hooks\n\uE0004\uE001 12 on the ticket",
			tokens: ["*", "[", ">", "-", "#"],
		});
		const code = "Use `5\\*7` and\n```\n5\\*7\\\nnext\n```";
		expect(taskProseInline(code)).toEqual({ text: code, tokens: [] });
		expect(taskProseInline("[a\\*b](https://a.dev/x\\*y)")).toEqual({
			text: "[a\uE0000\uE001b](https://a.dev/x\uE0001\uE001y)",
			tokens: ["*", "*"],
		});
		expect(taskProseInline("> line one\\\n> line two")).toEqual({
			text: "> line one\uE0000\uE001\n> line two",
			tokens: [null],
		});
		expect(taskProseInline("See https://example.com/a\\\nnext")).toEqual({
			text: "See https://example.com/a \uE0000\uE001\nnext",
			tokens: [null],
		});
		expect(taskProseInline("See https://example.com/a  \nnext")).toEqual({
			text: "See https://example.com/a \uE0000\uE001\nnext",
			tokens: [null],
		});
		const literal = "Keep \uE0000\uE001 and \uE00012\uE001 and \uE000x\uE001";
		expect(taskProseInline(literal)).toEqual({
			text: "Keep \uE0000\uE001 and \uE0001\uE001 and \uE000x\uE001",
			tokens: ["\uE0000\uE001", "\uE00012\uE001"],
		});
	});

	test("tokenizes escaped Markdown punctuation in http link destinations", () => {
		expect(taskProseInline("[x](https://example.org/search?q=a\\&b=c\\&d=e)")).toEqual({
			text: "[x](https://example.org/search?q=a\uE0000\uE001b=c\uE0001\uE001d=e)",
			tokens: ["&", "&"],
		});
		expect(taskProseInline("[x](https://example.org/a\\*b\\?c\\#d)")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b\uE0001\uE001c\uE0002\uE001d)",
			tokens: ["*", "?", "#"],
		});
		expect(taskProseInline("[x](https://example.org/a\\_b\\.html)")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b\uE0001\uE001html)",
			tokens: ["_", "."],
		});
		expect(taskProseInline("[x](https://example.org/a\\(b\\)c)")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b\uE0001\uE001c)",
			tokens: ["(", ")"],
		});
		expect(taskProseInline("[a\\_b](https://example.org/x\\&y\\*z)")).toEqual({
			text: "[a\uE0000\uE001b](https://example.org/x\uE0001\uE001y\uE0002\uE001z)",
			tokens: ["_", "&", "*"],
		});
		expect(taskProseInline("[x](HTTPS://Example.org/a\\&b)")).toEqual({
			text: "[x](HTTPS://Example.org/a\uE0000\uE001b)",
			tokens: ["&"],
		});
		expect(taskProseInline("[x](https://example.org/a\\*b) and [y](https://example.org/c\\&d)")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b) and [y](https://example.org/c\uE0001\uE001d)",
			tokens: ["*", "&"],
		});
		expect(taskProseInline("[x](https://example.org/a\\\\b)")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b)",
			tokens: ["\\"],
		});
		expect(taskProseInline("[x](https://example.org/a\\&b)\\\nnext")).toEqual({
			text: "[x](https://example.org/a\uE0000\uE001b) \uE0001\uE001\nnext",
			tokens: ["&", null],
		});
		expect(taskProseInline("[x](https://example.org/x\\by)")).toEqual({
			text: "[x](https://example.org/x\\by)",
			tokens: [],
		});
		expect(taskProseInline("[x](https://example.org/search?q=a&b=c)")).toEqual({
			text: "[x](https://example.org/search?q=a&b=c)",
			tokens: [],
		});
		expect(taskProseInline("[x](ftp://a.dev/x\\*y)")).toEqual({
			text: "[x](ftp://a.dev/x\\*y)",
			tokens: [],
		});
		expect(taskProseInline("<https://example.org/a\\*b>")).toEqual({
			text: "<https://example.org/a\\*b>",
			tokens: [],
		});
		expect(taskProseInline("`[x](https://example.org/a\\*b)`")).toEqual({
			text: "`[x](https://example.org/a\\*b)`",
			tokens: [],
		});
	});

	test("keeps original autolink delimiters in step text and strips them in display", () => {
		expect(noteChecklist("- [ ] **Buy <https://example.org/foo>**\n- [ ] *See https://example.org/new*")?.items.map((item) => item.text)).toEqual([
			"Buy https://example.org/foo",
			"See https://example.org/new",
		]);
		const saved = "* [ ] Order from <https://example.org/new> today\n* [x] Read <https://example.org/done> first\n\nEdit this line";
		const detail = checklistDetail(saved);
		expect(detail.steps.map(({ offset, text, done }) => ({ offset, text, done }))).toEqual([
			{ offset: 3, text: "Order from <https://example.org/new> today", done: false },
			{ offset: saved.indexOf("[x]") + 1, text: "Read <https://example.org/done> first", done: true },
		]);
		expect(detail.steps.map((step) => flatTaskLine(step.text))).toEqual([
			"Order from https://example.org/new today",
			"Read https://example.org/done first",
		]);
		expect(noteChecklist(saved)).toEqual({
			total: 2,
			open: 1,
			items: [{ offset: 3, text: "Order from https://example.org/new today" }],
		});
		const plain = "- [ ] Order from https://example.org/new today\n- [x] Read https://example.org/done first\n\nEdit this line";
		expect(noteChecklist(plain)?.items.map((item) => item.text)).toEqual([
			"Order from https://example.org/new today",
		]);
		const body = [
			"- [ ] Use `<https://example.org/code>` and \\<https://example.org/escape>",
			"- [ ] Read [docs](https://example.org/frames)",
			"- [ ] Upper <HtTpS://Example.org/Up> today",
			"- [ ] Star <https://example.org/a*b*c> today",
			"- [ ] Double <https://example.org/__init__/x> today",
			"- [ ] Tail <https://example.org/dir/_draft_> today",
			"- [ ] Paren <https://en.example.org/wiki/Frame_(art)> today",
			"- [ ] Escaped colon <https\\://example.org/plain> today",
		].join("\n");
		const steps = checklistDetail(body).steps;
		expect(steps.map((step) => step.text)).toEqual([
			"Use `<https://example.org/code>` and \\<https://example.org/escape>",
			"Read [docs](https://example.org/frames)",
			"Upper <HtTpS://Example.org/Up> today",
			"Star <https://example.org/a*b*c> today",
			"Double <https://example.org/__init__/x> today",
			"Tail <https://example.org/dir/_draft_> today",
			"Paren <https://en.example.org/wiki/Frame_(art)> today",
			"Escaped colon <https\\://example.org/plain> today",
		]);
		expect(steps.map((step) => flatTaskLine(step.text))).toEqual([
			"Use <https://example.org/code> and <https://example.org/escape>",
			"Read docs",
			"Upper HtTpS://Example.org/Up today",
			"Star https://example.org/a*b*c today",
			"Double https://example.org/__init__/x today",
			"Tail https://example.org/dir/_draft_ today",
			"Paren https://en.example.org/wiki/Frame_(art) today",
			"Escaped colon <https://example.org/plain> today",
		]);
		expect(steps.map((step) => step.offset)).toEqual(
			[...body.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		const urls = "- [ ] Star <https://example.org/a*b*c> today\n- [ ] Double <https://example.org/__init__/x> today\n- [ ] Tail <https://example.org/dir/_draft_> today\n- [ ] Photo <https://example.org/photo_2026> today";
		expect(noteChecklist(urls)?.items.map((item) => item.text)).toEqual([
			"Star https://example.org/a*b*c today",
			"Double https://example.org/__init__/x today",
			"Tail https://example.org/dir/_draft_ today",
		]);
		expect(noteChecklist("- [ ] Read [docs](https://example.org/frames)")?.items).toEqual([
			{ offset: 3, text: "Read docs" },
		]);
		expect(noteChecklist("- [ ] Use `<https://example.org/code>` and \\<https://example.org/escape>")?.items).toEqual([
			{ offset: 3, text: "Use <https://example.org/code> and <https://example.org/escape>" },
		]);
	});

	test("keeps emphasis and strikethrough around task label URLs plain with trailing punctuation", () => {
		const cases = [
			["**Buy <https://example.org/foo>**", "Buy https://example.org/foo"],
			["**Buy <https://example.org/foo>**.", "Buy https://example.org/foo."],
			["Order the **frames at <https://example.org/foo>**, then call", "Order the frames at https://example.org/foo, then call"],
			["*See <https://example.org/new>*.", "See https://example.org/new."],
			["_See <https://example.org/new>_:", "See https://example.org/new:"],
			["~~Skip <https://example.org/new>~~!", "Skip https://example.org/new!"],
			["(**<https://example.org/new>**)", "(https://example.org/new)"],
			["**Buy https://example.org/foo**?", "Buy https://example.org/foo?"],
			["__Buy <https://example.org/foo>__.", "Buy https://example.org/foo."],
			["**<https://example.org/foo>**/<https://example.org/bar>", "https://example.org/foo/https://example.org/bar"],
			["(**<https://example.org/a*b*c>**), next", "(https://example.org/a*b*c), next"],
			["**Buy <HtTpS://Example.org/Upper>**.", "Buy HtTpS://Example.org/Upper."],
			["*See <HTTPS://Example.org/Mixed>*, next", "See HTTPS://Example.org/Mixed, next"],
			["Use **<https://example.org/__init__/x>**?", "Use https://example.org/__init__/x?"],
		];
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("keeps emphasis and strikethrough around task label URLs plain across saved forms and punctuation", () => {
		const wrappers = [
			["**", "**"],
			["*", "*"],
			["_", "_"],
			["~~", "~~"],
			["__", "__"],
			["***", "***"],
			["**_", "_**"],
			["~~**", "**~~"],
		] as const;
		const suffixes = [".", ",", "?", ":", ";", "!", ")", " — then", "—then", "…", "\"", "'s", "]"] as const;
		const cases: { text: string; expected: string }[] = [];
		for (const [open, close] of wrappers) {
			for (const suffix of suffixes) {
				for (const saved of [false, true]) {
					const url = saved ? "<https://example.org/foo>" : "https://example.org/foo";
					cases.push({
						text: `- [ ] ${open}Buy ${url}${close}${suffix}`,
						expected: `Buy https://example.org/foo${suffix}`,
					});
				}
			}
		}
		expect(cases).toHaveLength(208);
		expect(cases.map(({ text }) => noteChecklist(text)?.items[0]?.text)).toEqual(
			cases.map(({ expected }) => expected),
		);
	});

	test("preserves starred, struck and underscored URL path literals in styled labels", () => {
		const cases = [
			["*Buy <https://example.org/a*b*c>*—then", "Buy https://example.org/a*b*c—then"],
			["*Buy https://example.org/a*b*c*;", "Buy https://example.org/a*b*c;"],
			["~~Buy <https://example.org/dir/a~~b~~c>~~;", "Buy https://example.org/dir/a~~b~~c;"],
			["***Buy <https://example.org/a*b*c>***?", "Buy https://example.org/a*b*c?"],
			["~~**Buy <https://example.org/dir/a~~b~~c>**~~.", "Buy https://example.org/dir/a~~b~~c."],
			["**Buy <https://example.org/a*b*c>**.", "Buy https://example.org/a*b*c."],
			["**Buy <https://example.org/__init__/x>**;", "Buy https://example.org/__init__/x;"],
			["__Buy <https://example.org/__init__/x>__;", "Buy https://example.org/__init__/x;"],
			["**Buy <https://example.org/dir/_draft_>**—today", "Buy https://example.org/dir/_draft_—today"],
			["_Buy <https://example.org/dir/_draft_>_—then", "Buy https://example.org/dir/_draft_—then"],
			["**Buy <https://example.org/photo_2026>**…", "Buy https://example.org/photo_2026…"],
			["~~Buy <https://example.org/photo_2026>~~;", "Buy https://example.org/photo_2026;"],
			["**_Send <https://example.org/baz>_**;", "Send https://example.org/baz;"],
			["_**Send <https://example.org/baz>**_;", "Send https://example.org/baz;"],
			["~~**Skip <https://example.org/old>**~~;", "Skip https://example.org/old;"],
			["Use `https://example.org/a*b*c` and **Buy <https://example.org/foo>**;", "Use https://example.org/a*b*c and Buy https://example.org/foo;"],
			["Read [docs](https://example.org/frames) and *See <https://example.org/new>*…", "Read docs and See https://example.org/new…"],
		];
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("keeps raw step text and offsets while plain labels flatten styled URLs", () => {
		const body = [
			"* [ ] *Buy <https://example.org/a*b*c>*—then",
			"* [ ] ~~Buy <https://example.org/dir/a~~b~~c>~~;",
			"* [ ] **Read <https://example.org/done>**'s page",
			"* [ ] **Tail <https://example.org/dir/_draft>\\_**",
		].join("\n");
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => step.text)).toEqual([
			"*Buy <https://example.org/a*b*c>*—then",
			"~~Buy <https://example.org/dir/a~~b~~c>~~;",
			"**Read <https://example.org/done>**'s page",
			"**Tail <https://example.org/dir/_draft>\\_**",
		]);
		expect(detail.steps.map((step) => step.offset)).toEqual(
			[...body.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		expect(detail.steps.map((step) => flatTaskLine(step.text))).toEqual([
			"Buy https://example.org/a*b*c—then",
			"Buy https://example.org/dir/a~~b~~c;",
			"Read https://example.org/done's page",
			"Tail https://example.org/dir/_draft_",
		]);
		expect(noteChecklist(body)?.items.map((item) => item.text)).toEqual([
			"Buy https://example.org/a*b*c—then",
			"Buy https://example.org/dir/a~~b~~c;",
			"Read https://example.org/done's page",
		]);
	});

	test("drops editor-saved link underscore escapes from plain step labels without touching code", () => {
		const cases = [
			["**Tail <https://example.org/dir/_draft>\\_**", "Tail https://example.org/dir/_draft_"],
			["_Path <https://example.org/dir/_draft>_\\_", "Path https://example.org/dir/_draft_"],
			["Tail <https://example.org/dir/_draft>\\_ today", "Tail https://example.org/dir/_draft_ today"],
			["Use `<https://example.org/dir/_draft>\\_`", "Use <https://example.org/dir/_draft>\\_"],
		];
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const body = "* [ ] **Tail <https://example.org/dir/_draft>\\_**\n\nEdit this line";
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => step.text)).toEqual([
			"**Tail <https://example.org/dir/_draft>\\_**",
		]);
		expect(detail.steps[0]?.offset).toBe(3);
		expect(flatTaskLine(detail.steps[0]?.text ?? "")).toBe("Tail https://example.org/dir/_draft_");
	});

	test("keeps escaped Markdown punctuation literal in labels with and without URLs", () => {
		const cases = [
			["Rate \\*best <https://example.org/glob/*.js> today", "Rate *best https://example.org/glob/*.js today"],
			["Rate *best <https://example.org/glob/*.js> today", "Rate *best https://example.org/glob/*.js today"],
			["Rate \\*best https://example.org/glob/*.js today", "Rate *best https://example.org/glob/*.js today"],
			["Rate \\*best frame", "Rate *best frame"],
			["Rate *best frame", "Rate *best frame"],
			["\\_Draft \\*notes\\* \\& more", "_Draft *notes* & more"],
			["**Frame \\*A\\* order**", "Frame *A* order"],
			["**\\*bold\\***", "*bold*"],
			["[Frame \\*A\\* order](https://example.org/orders/view?id=1\\&n=2) after", "Frame *A* order after"],
			["[IMG\\_2041](https://example.org/a) after", "IMG_2041 after"],
			["[https://example.org/search?q=a\\&b=c](https://example.org/search?q=a&b=c)", "https://example.org/search?q=a&b=c"],
			["[https://example.org/a\\_b?q=c\\&d=e](https://example.org/a_b?q=c&d=e)", "https://example.org/a_b?q=c&d=e"],
			["Use `5\\*7` and `C:\\temp` and Rate \\*best", "Use 5\\*7 and C:\\temp and Rate *best"],
			["Plain C:\\temp and Task\\", "Plain C:\\temp and Task\\"],
			["Task\\\\", "Task\\"],
		];
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const labels = [
			"Rate \\*best <https://example.org/glob/*.js> today",
			"Rate \\*best frame",
			"[Frame \\*A\\* order](https://example.org/orders/view?id=1\\&n=2) after",
			"[https://example.org/search?q=a\\&b=c](https://example.org/search?q=a&b=c)",
		];
		const body = labels.map((label) => `- [ ] ${label}`).join("\n");
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => step.text)).toEqual(labels);
		expect(detail.steps.map((step) => step.offset)).toEqual(
			[...body.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		expect(detail.steps.map((step) => flatTaskLine(step.text))).toEqual([
			"Rate *best https://example.org/glob/*.js today",
			"Rate *best frame",
			"Frame *A* order after",
			"https://example.org/search?q=a&b=c",
		]);
	});

	test("protects parsed escapes before flattening task code and links", () => {
		const slashes = (count: number) => "\\".repeat(count);
		const cases: [string, string][] = [
			["Use \\`literal\\`", "Use `literal`"],
			["Read \\[docs](https://example.org)", "Read [docs](https://example.org)"],
			["Use `real` and \\`literal\\`", "Use real and `literal`"],
			["Read [real](https://example.org) and \\[docs](https://example.org)", "Read real and [docs](https://example.org)"],
			[
				"Use `C:\\\\temp` and `5\\*7` and \\`literal\\` and \\*best",
				"Use C:\\\\temp and 5\\*7 and `literal` and *best",
			],
			[
				`Use ${slashes(2)}\`literal${slashes(2)}\``,
				`Use ${slashes(1)}literal${slashes(2)}`,
			],
			[
				`Use ${slashes(3)}\`literal${slashes(3)}\``,
				`Use ${slashes(1)}\`literal${slashes(1)}\``,
			],
			[`Read ${slashes(2)}[docs](https://example.org)`, `Read ${slashes(1)}docs`],
			[
				`Read ${slashes(3)}[docs](https://example.org)`,
				`Read ${slashes(1)}[docs](https://example.org)`,
			],
			[
				`Read ${slashes(4)}[docs](https://example.org)`,
				`Read ${slashes(2)}docs`,
			],
		];
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(cases.map(([, expected]) => expected));
		expect(flatTaskLine("Use \\`literal\\` and [docs](https://example.org)")).toBe(
			"Use `literal` and docs",
		);

		const body = [
			"* [ ] Use \\`literal\\`",
			"* [ ] Read \\[docs](https://example.org)",
			"* [ ] Mix `real` and \\`literal\\` and [docs](https://example.org) and \\[mail](https://example.org)",
			"* [ ] Code `C:\\\\temp` and \\*best",
		].join("\n");
		const expected = [
			"Use `literal`",
			"Read [docs](https://example.org)",
			"Mix real and `literal` and docs and [mail](https://example.org)",
			"Code C:\\\\temp and *best",
		];
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => flatTaskLine(step.text))).toEqual(expected);
		expect(noteChecklist(body)?.items.map((item) => item.text)).toEqual(expected.slice(0, 3));
	});

	test("preserves multi-backtick inline code as literal task label text", () => {
		const cases: [string, string][] = [
			["Use ``a`b``", "Use a`b"],
			["Use ```a``b```", "Use a``b"],
			["**Use ``a *x* ` b``** and [docs](https://example.org) and \\`literal\\`", "Use a *x* ` b and docs and `literal`"],
			["`` ` [brackets](https://example.org) **x** ``", "` [brackets](https://example.org) **x**"],
			["```` `` ````", "``"],
			["``a\\`b``", "a\\`b"],
			["`code` at start", "code at start"],
			["``a`b`` at start", "a`b at start"],
			["Use `` code `` and ```  spaced  ```", "Use code and spaced"],
			["a ``   `` b", "a b"],
			["See [ ``a`b`` ](https://example.org) after", "See a`b after"],
		];
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(cases.map(([, expected]) => expected));

		const body = [
			"* [ ] Use ``a`b``",
			"* [ ] Use ```a``b```",
			"* [ ] **Mix** ``a *x* ` b`` and [docs](https://example.org) and \\`literal\\`",
		].join("\n");
		const expected = [
			"Use a`b",
			"Use a``b",
			"Mix a *x* ` b and docs and `literal`",
		];
		expect(checklistDetail(body).steps.map((step) => flatTaskLine(step.text))).toEqual(expected);
		expect(noteChecklist(body)?.items.map((item) => item.text)).toEqual(expected);
	});

	test("preserves literal unmatched backtick runs of any length beside task inline code", () => {
		const cases: [string, string][] = [
			["Type ``` `ts` to open a TypeScript block", "Type ``` ts to open a TypeScript block"],
			["Type ``` ``a`b`` here", "Type ``` a`b here"],
			["Type ``` `ts`!", "Type ``` ts!"],
			["``` `ts` to open a TypeScript block", "``` ts to open a TypeScript block"],
			["Type ```abc`x` here", "Type ```abcx here"],
			["Type ``` now", "Type ``` now"],
			["Type ``` \\`now", "Type ``` `now"],
			["Type ``` `*x*` and `y`", "Type ``` *x* and y"],
			["Use ````` `ok` here", "Use ````` ok here"],
			["Type ````\t`ts` here", "Type ```` ts here"],
			["Type ``` , `ts` here", "Type ``` , ts here"],
			["Type **``` `ts`** here", "Type ``` ts here"],
			["Type ``` \\`ts\\` here", "Type ``` `ts` here"],
			["Type ``` ``a\\`b`` here", "Type ``` a\\`b here"],
			["Use `` to quote `code`", "Use `` to quote code"],
			["Type `` `ts` here", "Type `` ts here"],
			["Type ` ``a`b`` here", "Type ``ab`` here"],
			["Use ` before ``code``", "Use ` before code"],
			["Use `` `ts` ``` here", "Use `` ts ``` here"],
			["Type `` before \\`x\\`", "Type `` before `x`"],
			["Label `` in **bold**", "Label `` in bold"],
			["Type ` now", "Type ` now"],
			["Type `` now", "Type `` now"],
			["Type \\`now", "Type `now"],
			["Type `x` and `` literal", "Type x and `` literal"],
			["Type `` literal and `x`", "Type `` literal and x"],
		];
		for (let length = 1; length <= 9; length++) {
			const run = "`".repeat(length);
			const delimiter = "`".repeat((length % 3) + 1);
			cases.push([`Type ${run} ${delimiter}x${delimiter} here`, `Type ${run} x here`]);
			cases.push([`Type ${delimiter}x${delimiter} ${run} here`, `Type x ${run} here`]);
		}
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(cases.map(([, expected]) => expected));
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const body = cases.map(([label]) => `- [ ] ${label}`).join("\n");
		expect(checklistDetail(body).steps.map((step) => flatTaskLine(step.text))).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("keeps literal backticks inside task URLs and beside emphasis and code", () => {
		const cases: [string, string][] = [
			["Open https://example.com/a`b/__init__.py now", "Open https://example.com/a`b/__init__.py now"],
			["Open https://example.com/`/**bold**/end", "Open https://example.com/`/**bold**/end"],
			["Open https://example.com/q?a=`&b=*x*", "Open https://example.com/q?a=`&b=*x*"],
			["**Go https://example.com/a**`then`", "Go https://example.com/athen"],
			["**Go https://example.com/a**<https://example.org/b>", "Go https://example.com/ahttps://example.org/b"],
			["Open https://example.com/a``b/__init__.py now", "Open https://example.com/a``b/__init__.py now"],
			["Open https://example.com/a\\`b/__init__.py now", "Open https://example.com/a`b/__init__.py now"],
			["**Open https://example.com/a`b/__init__.py** now", "Open https://example.com/a`b/__init__.py now"],
			["Open <https://example.com/a`b/__init__.py> now", "Open https://example.com/a`b/__init__.py now"],
			["Open https://example.com/a```b/__init__.py now", "Open https://example.com/a```b/__init__.py now"],
		];
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(cases.map(([, expected]) => expected));
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const body = cases.map(([label]) => `- [ ] ${label}`).join("\n");
		expect(checklistDetail(body).steps.map((step) => flatTaskLine(step.text))).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("keeps task links and emphasis after protecting code and escapes", () => {
		const cases: [string, string][] = [
			["Paste \\`<https://example.com/docs>\\` into the field", "Paste `https://example.com/docs` into the field"],
			["Rename \\`*snake_case*\\` per https://example.com/guide", "Rename `snake_case` per https://example.com/guide"],
			["Open https://example.com/a\\`b/__init__.py now", "Open https://example.com/a`b/__init__.py now"],
			["\\`\\`\\` <https://example.com/guide>", "``` https://example.com/guide"],
			["Use \\`~~foo_bar~~\\` per https://example.com/list", "Use `foo_bar` per https://example.com/list"],
			["Paste `<https://example.com/docs>` into the field", "Paste <https://example.com/docs> into the field"],
			["Rename *snake_case* per docs", "Rename snake_case per docs"],
			["Rename *snake_case* per [docs](https://example.com)", "Rename snake_case per docs"],
			["Rename *snake_case* per https://example.com/guide", "Rename snake_case per https://example.com/guide"],
			["Rename \\`*snake_case*\\` per docs", "Rename `snake_case` per docs"],
			["Rename \\`*snake_case*\\` per [docs](https://example.com)", "Rename `snake_case` per docs"],
			["Rename \\`_snake_case_\\` per docs", "Rename `snake_case` per docs"],
			["Use `*snake_case*` per docs", "Use *snake_case* per docs"],
			["Use `~~foo_bar~~` per https://example.com/list", "Use ~~foo_bar~~ per https://example.com/list"],
			["Paste \\`[docs](https://example.com)\\` here", "Paste `docs` here"],
			["Plain **bold** and ~~strike~~ and *snake_case*", "Plain bold and strike and snake_case"],
		];
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(cases.map(([, expected]) => expected));
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const body = cases.map(([label]) => `- [ ] ${label}`).join("\n");
		expect(checklistDetail(body).steps.map((step) => flatTaskLine(step.text))).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("removes one escape layer from typed and doubled backslashes in labels", () => {
		const typedSource = `Delete ${"\\".repeat(3)}*.tmp and C:${"\\".repeat(3)}_old`;
		const typedDisplay = "Delete \\*.tmp and C:\\_old";
		const backSource = `Back up C:${"\\".repeat(2)}temp before Friday`;
		const backDisplay = "Back up C:\\temp before Friday";
		const cases: [string, string][] = [
			[typedSource, typedDisplay],
			[backSource, backDisplay],
			[`Type ${"\\".repeat(4)} twice`, `Type ${"\\".repeat(2)} twice`],
			[`Match ${"\\".repeat(2)}*.tmp and ${"\\".repeat(2)}_old today`, "Match \\*.tmp and \\_old today"],
			["Open C:\\temp\\new today", "Open C:\\temp\\new today"],
			["Use `C:\\\\temp` and `5\\*7` and Rate \\*best", "Use C:\\\\temp and 5\\*7 and Rate *best"],
		];
		expect(cases.map(([label]) => flatTaskLine(label))).toEqual(
			cases.map(([, expected]) => expected),
		);
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const body = `- [ ] ${typedSource}\n\nEdit this line`;
		const detail = checklistDetail(body);
		expect(detail.steps.map((step) => step.text)).toEqual([typedSource]);
		expect(detail.steps.map((step) => step.offset)).toEqual(
			[...body.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		expect(detail.steps.map((step) => flatTaskLine(step.text))).toEqual([typedDisplay]);
	});

	test("bounds a preview after resolving the full address and enclosing emphasis", () => {
		const url = `https://example.org/path/${"a".repeat(600)}`;
		for (const source of [url, `<${url}>`]) {
			const body = `- [ ] *See ${source}*—then`;
			expect(noteChecklist(body)?.items[0]?.text).toBe(`See ${url}`.slice(0, 160));
		}
	});

	test("formats wildcard, archive, unmatched and adjacent styled URLs in checklist previews", () => {
		const cases = [
			["*See <https://example.org/glob/*.js>*—then", "See https://example.org/glob/*.js—then"],
			["*See https://example.org/glob/*.js*—then", "See https://example.org/glob/*.js—then"],
			["*Find <https://example.org/search?q=*&n=1>*…", "Find https://example.org/search?q=*&n=1…"],
			["*Find https://example.org/search?q=*&n=1*…", "Find https://example.org/search?q=*&n=1…"],
			["*See <https://example.org/search?q=*>*…", "See https://example.org/search?q=*…"],
			["_Open <https://example.org/a/_/b>_;", "Open https://example.org/a/_/b;"],
			["_Open https://example.org/a/_/b_;", "Open https://example.org/a/_/b;"],
			["*Check <https://web.archive.org/web/*/example.org>*;", "Check https://web.archive.org/web/*/example.org;"],
			["*Check https://web.archive.org/web/*/example.org*;", "Check https://web.archive.org/web/*/example.org;"],
			["Rate *best <https://example.org/glob/*.js> today", "Rate *best https://example.org/glob/*.js today"],
			["Rate *best https://example.org/glob/*.js today", "Rate *best https://example.org/glob/*.js today"],
			["**Old <https://example.org/a>**—**new <https://example.org/b>**;", "Old https://example.org/a—new https://example.org/b;"],
			["**Old https://example.org/a**—**new https://example.org/b**;", "Old https://example.org/a—new https://example.org/b;"],
			["*<https://example.org/c>*…*<https://example.org/d>*", "https://example.org/c…https://example.org/d"],
			["*https://example.org/c*…*https://example.org/d*", "https://example.org/c…https://example.org/d"],
			["~~<https://example.org/e>~~—~~<https://example.org/f>~~;", "https://example.org/e—https://example.org/f;"],
			["~~https://example.org/e~~—~~https://example.org/f~~;", "https://example.org/e—https://example.org/f;"],
			["**<https://example.org/a>**/**<https://example.org/b>**", "https://example.org/a/https://example.org/b"],
			["**https://example.org/a**/**https://example.org/b**", "https://example.org/a/https://example.org/b"],
			["[~~https://example.org/e~~](https://example.org/e)", "https://example.org/e"],
			["[~~https://example.org/e~~](https://example.org/e)—[~~https://example.org/f~~](https://example.org/f);", "https://example.org/e—https://example.org/f;"],
		];
		expect(cases.map(([label]) => noteChecklist(`- [ ] ${label}`)?.items[0]?.text)).toEqual(
			cases.map(([, expected]) => expected),
		);
	});

	test("preserves Markdown and offsets for raw and saved wildcard and adjacent links", () => {
		const rawLabels = [
			"*See https://example.org/glob/*.js*—then",
			"**Old https://example.org/a**—**new https://example.org/b**;",
			"Rate *best https://example.org/glob/*.js today",
		];
		const raw = rawLabels.map((label) => `* [ ] ${label}`).join("\n");
		const rawDetail = checklistDetail(raw);
		expect(rawDetail.steps.map((step) => step.text)).toEqual(rawLabels);
		expect(rawDetail.steps.map((step) => step.offset)).toEqual(
			[...raw.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		expect(rawDetail.steps.map((step) => flatTaskLine(step.text))).toEqual([
			"See https://example.org/glob/*.js—then",
			"Old https://example.org/a—new https://example.org/b;",
			"Rate *best https://example.org/glob/*.js today",
		]);
		expect(noteChecklist(raw)?.items).toEqual([
			{ offset: 3, text: "See https://example.org/glob/*.js—then" },
			{ offset: raw.indexOf("[ ] **Old") + 1, text: "Old https://example.org/a—new https://example.org/b;" },
			{ offset: raw.indexOf("[ ] Rate") + 1, text: "Rate *best https://example.org/glob/*.js today" },
		]);

		const savedLabels = [
			"*See <https://example.org/glob/*.js>*—then",
			"**Old <https://example.org/a>**—**new <https://example.org/b>**;",
			"[~~https://example.org/e~~](https://example.org/e)—[~~https://example.org/f~~](https://example.org/f);",
			"*Check <https://web.archive.org/web/*/example.org>*;",
		];
		const saved = savedLabels.map((label, index) => `${index === 3 ? "* [x]" : "* [ ]"} ${label}`).join("\n");
		const savedDetail = checklistDetail(saved);
		expect(savedDetail.steps.map((step) => step.text)).toEqual(savedLabels);
		expect(savedDetail.steps.map((step) => step.offset)).toEqual(
			[...saved.matchAll(/\[[ xX]\]/g)].map((match) => match.index + 1),
		);
		expect(savedDetail.steps.map((step) => flatTaskLine(step.text))).toEqual([
			"See https://example.org/glob/*.js—then",
			"Old https://example.org/a—new https://example.org/b;",
			"https://example.org/e—https://example.org/f;",
			"Check https://web.archive.org/web/*/example.org;",
		]);
		expect(noteChecklist(saved)).toEqual({
			total: 4,
			open: 3,
			items: [
				{ offset: 3, text: "See https://example.org/glob/*.js—then" },
				{ offset: saved.indexOf("[ ] **Old") + 1, text: "Old https://example.org/a—new https://example.org/b;" },
				{ offset: saved.indexOf("[ ] [~~") + 1, text: "https://example.org/e—https://example.org/f;" },
			],
		});
	});

	test("turns list-item blank paragraphs and bullet fences into clean fenced code", () => {
		expect(taskProseMarkdown("* <br />\n  ```\n  - [ ] example in a fence\n  ```")).toBe(
			"  ```\n  - [ ] example in a fence\n  ```",
		);
		expect(taskProseMarkdown("- ```\n  - [ ] example in a fence\n  ```")).toBe(
			"  ```\n  - [ ] example in a fence\n  ```",
		);
		expect(taskProseMarkdown("- ```\n  wall: brick\n  ```")).toBe("  ```\n  wall: brick\n  ```");
		expect(taskProseMarkdown("1. ```\n   code\n   ```")).toBe("   ```\n   code\n   ```");
		expect(taskProseMarkdown("> - ```\n>   quoted sample\n>   ```")).toBe(
			">   ```\n>   quoted sample\n>   ```",
		);
		expect(taskProseMarkdown("> ```\n> quoted sample\n> ```")).toBe("> ```\n> quoted sample\n> ```");
		expect(taskProseMarkdown("* <br />")).toBe("");
		expect(taskProseMarkdown("- [ ] ```\n  code\n  ```")).toBe("- [ ] ```\n  code\n  ```");
		expect(taskProseMarkdown("* <br />\n  text")).toBe("* <br />\n  text");
		expect(taskProseMarkdown("The gallery opens on Friday.")).toBe("The gallery opens on Friday.");
	});
});

describe("note checklist placeholder rows", () => {
	test("ignores editor blank checkbox rows across placement, nesting, state and CRLF", () => {
		const editor = "* [ ] Collect the order\n* [ ] <br />\n\nThe gallery opens on Friday.\n";
		expect(checklistDetail(editor)).toEqual({
			steps: [{ offset: 3, text: "Collect the order", done: false, start: 0, end: 23 }],
			intro: "",
			updates: "The gallery opens on Friday.",
		});
		expect(noteChecklist(editor)).toEqual({
			total: 1,
			open: 1,
			items: [{ offset: 3, text: "Collect the order" }],
		});

		const leading = "* [ ] <br />\n* [ ] Real\n  Context";
		expect(checklistDetail(leading)).toEqual({
			steps: [{
				offset: leading.indexOf("[ ] Real") + 1,
				text: "Real",
				done: false,
				start: leading.indexOf("* [ ] Real"),
				end: leading.length,
				context: "Context",
			}],
			intro: "",
			updates: "",
		});

		const trailing = "* [x] Done\n* [ ] <br />\n";
		expect(checklistDetail(trailing)).toEqual({
			steps: [{ offset: 3, text: "Done", done: true, start: 0, end: 10 }],
			intro: "",
			updates: "",
		});
		expect(noteChecklist(trailing)).toEqual({ total: 1, open: 0, items: [] });

		const nested = [
			"* [ ] Parent",
			"  * [ ] <br />",
			"  * [x] Done",
			"  * [x] <br />",
			"  * [ ] Child",
			"    Child context",
			"",
			"  Parent context",
			"",
			"Outside update",
		].join("\n");
		const detail = checklistDetail(nested);
		expect(detail.steps.map((step) => step.offset)).toEqual([
			nested.indexOf("[ ] Parent") + 1,
			nested.indexOf("[x] Done") + 1,
			nested.indexOf("[ ] Child") + 1,
		]);
		expect(detail.steps.map(({ text, done, context }) => ({ text, done, context }))).toEqual([
			{ text: "Parent", done: false, context: "Parent context" },
			{ text: "Done", done: true, context: undefined },
			{ text: "Child", done: false, context: "Child context" },
		]);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("Outside update");
		expect(noteChecklist(nested)).toEqual({
			total: 3,
			open: 2,
			items: [
				{ offset: nested.indexOf("[ ] Parent") + 1, text: "Parent" },
				{ offset: nested.indexOf("[ ] Child") + 1, text: "Child" },
			],
		});

		const crlf = "* [ ] <br />\r\n* [ ] Real\r\n  Context\r\n";
		expect(checklistDetail(crlf)).toEqual({
			steps: [{
				offset: crlf.indexOf("[ ] Real") + 1,
				text: "Real",
				done: false,
				start: crlf.indexOf("* [ ] Real"),
				end: crlf.lastIndexOf("\r\n"),
				context: "Context",
			}],
			intro: "",
			updates: "",
		});
		expect(noteChecklist(crlf)).toEqual({
			total: 1,
			open: 1,
			items: [{ offset: crlf.indexOf("[ ] Real") + 1, text: "Real" }],
		});
	});

	test("ignores only exact blank labels and keeps code-like labels and examples", () => {
		const body = [
			"- [ ] `<br />`",
			"- [ ] <br /> read",
			"- [ ] \t<br />  ",
			"- [x] <br />",
			"```",
			"- [ ] <br />",
			"```",
			"> - [ ] <br />",
		].join("\n");
		expect(noteChecklist(body)).toEqual({
			total: 2,
			open: 2,
			items: [
				{ offset: body.indexOf("[ ] `<br />`") + 1, text: "<br />" },
				{ offset: body.indexOf("[ ] <br /> read") + 1, text: "<br /> read" },
			],
		});
		const detail = checklistDetail(body);
		expect(detail.steps.map(({ offset, text, done }) => ({ offset, text, done }))).toEqual([
			{ offset: body.indexOf("[ ] `<br />`") + 1, text: "`<br />`", done: false },
			{ offset: body.indexOf("[ ] <br /> read") + 1, text: "<br /> read", done: false },
		]);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("```\n- [ ] <br />\n```\n> - [ ] <br />");
		expect(noteChecklist("* [ ] <br />\n* [x] <br />")).toBeUndefined();
		expect(checklistDetail("* [ ] <br />\n* [x] <br />")).toEqual({ steps: [], intro: "", updates: "" });
	});
});

describe("note checklist hard-break-only rows", () => {
	test("skips editor rows with only hard breaks and leaves later prose", () => {
		const first = "* [ ] Seal the box\n* [ ] \\\n   \n\nPost closes at four.\n";
		const seal = { offset: 3, text: "Seal the box", done: false, start: 0, end: 18 };
		expect(checklistDetail(first)).toEqual({
			steps: [seal],
			intro: "",
			updates: "Post closes at four.",
		});
		expect(noteChecklist(first)).toEqual({
			total: 1,
			open: 1,
			items: [{ offset: 3, text: "Seal the box" }],
		});
		const third = "* [ ] Seal the box\n* [ ] \\\n   \n";
		expect(checklistDetail(third)).toEqual({ steps: [seal], intro: "", updates: "" });
		const repeated = "* [ ] \\\n  \\\n   \n";
		expect(checklistDetail(repeated)).toEqual({ steps: [], intro: "", updates: "" });
		expect(noteChecklist(repeated)).toBeUndefined();
		const crlf = "* [ ] \\\r\n   \\\r\n   \r\n* [ ] Real\r\n";
		const crlfDetail = checklistDetail(crlf);
		expect(crlfDetail.steps.map(({ offset, text }) => ({ offset, text }))).toEqual([
			{ offset: crlf.indexOf("[ ] Real") + 1, text: "Real" },
		]);
		expect(crlfDetail.intro).toBe("");
		expect(crlfDetail.updates).toBe("");
	});

	test("uses the first typed continuation line as the label and keeps later context", () => {
		const filled = "* [ ] Seal the box\n* [ ] \\\n   \\\n  Book pickup\\\n  After lunch\n\nPost closes at four.\n";
		const detail = checklistDetail(filled);
		expect(detail.steps.map(({ offset, text, done, start, context }) => ({ offset, text, done, start, context }))).toEqual([
			{ offset: 3, text: "Seal the box", done: false, start: 0, context: undefined },
			{ offset: 22, text: "Book pickup", done: false, start: 19, context: "After lunch" },
		]);
		expect(detail.intro).toBe("");
		expect(detail.updates).toBe("Post closes at four.");
		expect(noteChecklist(filled)).toEqual({
			total: 2,
			open: 2,
			items: [
				{ offset: 3, text: "Seal the box" },
				{ offset: 22, text: "Book pickup" },
			],
		});
		const simple = "* [ ] Seal the box\n* [ ] \\\n  Book pickup\n";
		expect(checklistDetail(simple).steps.map(({ offset, text, context }) => ({ offset, text, context }))).toEqual([
			{ offset: 3, text: "Seal the box", context: undefined },
			{ offset: 22, text: "Book pickup", context: undefined },
		]);
		expect(noteChecklist(simple)).toEqual({
			total: 2,
			open: 2,
			items: [
				{ offset: 3, text: "Seal the box" },
				{ offset: 22, text: "Book pickup" },
			],
		});
		const repeated = "* [ ] \\\n  \\\n  Real\n  Context\n* [ ] Next\n";
		const nextOffset = repeated.indexOf("[ ] Next") + 1;
		expect(checklistDetail(repeated).steps.map(({ offset, text, context }) => ({ offset, text, context }))).toEqual([
			{ offset: 3, text: "Real", context: "Context" },
			{ offset: nextOffset, text: "Next", context: undefined },
		]);
		expect(noteChecklist(repeated)).toEqual({
			total: 2,
			open: 2,
			items: [
				{ offset: 3, text: "Real" },
				{ offset: nextOffset, text: "Next" },
			],
		});
		const crlf = "* [ ] \\\r\n   \\\r\n  Book pickup\r\n  After lunch\r\n* [ ] Next\r\n";
		expect(checklistDetail(crlf).steps.map(({ offset, text, context }) => ({ offset, text, context }))).toEqual([
			{ offset: 3, text: "Book pickup", context: "After lunch" },
			{ offset: crlf.indexOf("[ ] Next") + 1, text: "Next", context: undefined },
		]);
	});

	test("uses the editor's first visible label and preserves its original range", () => {
		const row = "* [ ] \\\n  &#x20;Send receipt";
		const body = row + "\n\n  Keep a copy\\\n  For the buyer\n\nPost closes at four.";
		const detail = checklistDetail(body);
		expect(noteChecklist(body)?.items).toEqual([{ offset: 3, text: "Send receipt" }]);
		expect(checklistDetail(row).steps[0]?.end).toBe(row.length);
		expect(taskProseMarkdown(detail.steps[0]?.context ?? "")).toBe("Keep a copy  \nFor the buyer");
		expect(detail.updates).toBe("Post closes at four.");
		expect(steps("* [ ] \\\n  `&#x20;`")[0]?.text).toBe("`&#x20;`");
		expect(steps("* [ ] Send receipt\\\n   \n")[0]?.text).toBe("Send receipt");
		const code = "```\nKeep a copy\\\nFor the buyer\n```";
		expect(taskProseMarkdown(code)).toBe(code);
	});

	test("does not promote later blocks or filter examples and quotes", () => {
		const separate = "* [ ] \\\n\n  Later paragraph\n* [ ] After\n";
		expect(checklistDetail(separate).steps.map(({ text, context }) => ({ text, context }))).toEqual([
			{ text: "After", context: undefined },
		]);
		const nested = "* [ ] \\\n  - nested\n* [ ] After\n";
		expect(checklistDetail(nested).steps.map(({ text }) => text)).toEqual(["After"]);
		const prose = "* [ ] \\\nFollowing prose\n* [ ] After\n";
		expect(checklistDetail(prose).steps.map(({ text }) => text)).toEqual(["After"]);
		const source = [
			"* [ ] \\",
			"  \\",
			"  Real",
			"",
			"```",
			"* [ ] \\",
			"   ",
			"```",
			"> * [ ] \\",
			">    ",
			"",
			"* [ ] Next",
		].join("\n");
		const detail = checklistDetail(source);
		expect(detail.steps.map(({ offset, text }) => ({ offset, text }))).toEqual([
			{ offset: 3, text: "Real" },
			{ offset: source.indexOf("[ ] Next") + 1, text: "Next" },
		]);
		expect(detail.updates).toBe("```\n* [ ] \\\n\n```\n> * [ ] \\\n>");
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
