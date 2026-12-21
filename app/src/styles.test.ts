import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Fold-arrow invariant (regression): the ▸/▾ content
// switchers lived on descendant selectors — `.worked[open] summary::before`
// — so an open Worked row restyled EVERY nested tool-run/Thought summary
// to the open arrow, whatever their own state. The switchers must pin the
// fold's own summary with a child combinator. Pseudo-element cascades
// aren't observable in happy-dom, so the test guards the stylesheet
// itself: every triangle rule must carry `> summary::before`.
const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");

const arrowRule = /([^{}\n]+summary::before)\s*\{[^}]*content:\s*"(▸|▾)"/g;

describe("fold arrow selectors", () => {
	test("every triangle rule targets the fold's own summary", () => {
		const offenders = [...css.matchAll(arrowRule)]
			.map(([, selector]) => selector ?? "")
			.map((selector) => selector.trim())
			.filter((selector) => !selector.includes("> summary::before"));
		expect(offenders).toEqual([]);
	});

	test("all three fold families switch both states", () => {
		const rules = [...css.matchAll(arrowRule)].map(([, selector, arrow]) => ({
			selector: (selector ?? "").trim(),
			arrow: arrow ?? "",
		}));
		for (const fold of ["worked", "tool-run", "reasoning-fold"]) {
			const closed = rules.find((r) => r.selector.startsWith(`.${fold} `) && r.arrow === "▸");
			const open = rules.find((r) => r.selector.startsWith(`.${fold}[open]`) && r.arrow === "▾");
			expect(closed, `.${fold} closed arrow`).toBeDefined();
			expect(open, `.${fold} open arrow`).toBeDefined();
		}
		// And nothing else flips triangles through summary::before.
		expect(rules.length).toBe(6);
	});
});

// Composer boundary invariant (regression): the input box once carried
// the page background and the near-invisible --app-border hairline, so
// it disappeared into the transcript and typed draft text read as one
// more conversation line (operator screenshot 2026-10-20). Rendered
// contrast isn't observable in happy-dom, so the test guards the
// stylesheet: the box must sit on a raised surface with a visible
// hairline — the design language's background-shift-or-divider rule.
describe("composer box separation", () => {
	const rule = /(?:^|\n)\.composer \{([^}]*)\}/.exec(css)?.[1] ?? "";

	test("the box sits on a raised surface, not the page background", () => {
		expect(rule).not.toBe("");
		expect(rule).not.toMatch(/background:\s*var\(--app-bg\)/);
		expect(rule).toMatch(/background:\s*var\(--app-gray-200\)/);
	});

	test("the box edge is a visible hairline, not the invisible border token", () => {
		expect(rule).not.toBe("");
		expect(rule).toMatch(/border:\s*1px solid var\(--app-divider\)/);
		expect(rule).not.toMatch(/var\(--app-border\)/);
	});
});

describe("transcript scroll anchoring", () => {
	const rule = /(?:^|\n)\.transcript \{([^}]*)\}/.exec(css)?.[1] ?? "";

		test("the transcript turns browser scroll anchoring off", () => {
			expect(rule).not.toBe("");
			expect(rule).toMatch(/overflow-anchor:\s*none/);
		});
});

describe("worked list cap", () => {
	const rule = /(?:^|\n)\.worked ul \{([^}]*)\}/.exec(css)?.[1] ?? "";

	test("an open worked list is capped and scrolls inside itself", () => {
		expect(rule).not.toBe("");
		expect(rule).toMatch(/max-height:\s*40vh/);
		expect(rule).toMatch(/overflow-y:\s*auto/);
	});
});

describe("touch conversation actions", () => {
	test("touch styles suppress row buttons and link previews", () => {
		const touch = /@media\s*\(hover:\s*none\)\s*\{([^{}]|\{[^{}]*\})*\}/g;
		const rules = [...css.matchAll(touch)].map(([rule]) => rule);
		expect(rules.some((rule) => /\.conv\.current\s+\.conv-actions/.test(rule))).toBe(false);
		expect(rules.some((rule) => /\.conv-main\s*\{[^}]*-webkit-touch-callout:\s*none/s.test(rule))).toBe(
			true,
		);
	});
});

describe("trajectory row time label", () => {
	test("desktop label track fits a 16-character time at 10px mono", () => {
		const rule = /(?:^|\n)\.win-traj-row \{([^}]*)\}/.exec(css)?.[1] ?? "";
		const track = /grid-template-columns:\s*([0-9.]+)rem/.exec(rule)?.[1];
		expect(track).toBeDefined();
		expect(Number(track) * 16).toBeGreaterThanOrEqual(16 * 10 * 0.6);
	});
});

describe("trajectory bar width", () => {
	const bar = /(?:^|\n)\.win-traj-call,\n\.win-traj-tool \{([^}]*)\}/.exec(css)?.[1] ?? "";
	const label =
		/(?:^|\n)\.win-traj-call > span,\n\.win-traj-tool > span \{([^}]*)\}/.exec(css)?.[1] ?? "";
	const dropsAt = (kind: string) =>
		Number(
			new RegExp(
				`@container \\(max-width: ([\\d.]+)rem\\) \\{\\s*\\.win-traj-${kind} > span \\{\\s*display: none;`,
			).exec(css)?.[1],
		);

	test("the bar has no padding, so a short bar is only as wide as its time", () => {
		expect(bar).not.toBe("");
		expect(bar).not.toMatch(/padding/);
		expect(bar).toMatch(/min-width:\s*2px/);
	});

	test("the label carries the space around the text", () => {
		expect(label).toMatch(/padding:\s*0 0\.35rem/);
	});

	test("a label drops out at the same bar width as before the space moved", () => {
		expect(label).not.toBe("");
		const space = 2 * Number(/padding:\s*0 ([\d.]+)rem/.exec(label)?.[1]);
		expect(dropsAt("call") - space).toBeCloseTo(6.5);
		expect(dropsAt("tool") - space).toBeCloseTo(4);
	});
});

describe("space table width", () => {
	test("the table has no width cap and gives the bars the rest of the line on a wide screen", () => {
		const rule = /(?:^|\n)\.win-break \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).not.toContain("max-width");
		expect(css).toMatch(
			/@media \(min-width: 60rem\) \{[\s\S]*?\.win-break tr > :last-child \{\s*width: 100%;/,
		);
	});
});

describe("system notices", () => {
	const rule = (selector: string): string => {
		const escaped = selector.replace(/[.\\]/g, "\\$&");
		return new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
	};

	test("a notice reads at the size and colour of a reply, with a rule beside it", () => {
		const notice = rule(".msg.system.notice");
		expect(notice).toMatch(/font-size:\s*15px/);
		expect(notice).toMatch(/color:\s*var\(--app-fg\)/);
		expect(notice).toMatch(/text-align:\s*left/);
		expect(notice).toMatch(/border-left:/);
	});

	test("an event line stays small and muted", () => {
		const event = rule(".msg.system");
		expect(event).toMatch(/font-size:\s*13px/);
		expect(event).toMatch(/color:\s*var\(--app-fg-muted\)/);
	});
});
