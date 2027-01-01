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

describe("reminders table", () => {
	test("cell labels stay inline with their value", () => {
		expect(css).toMatch(/\.reminders-table \.dt-cell small\s*\{\s*display:\s*block;\s*\}/);
		expect(css).not.toMatch(/\.reminders-table \.dt-cell\[data-label\]\s*\{[^}]*flex-direction/);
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

describe("text contrast tokens", () => {
	type Rgba = { rgb: [number, number, number]; a: number };
	const lin = (c: number): number => {
		const x = c / 255;
		return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
	};
	const unlin = (x: number): number => {
		const c = Math.max(0, Math.min(1, x));
		return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
	};
	const toLab = ([r, g, b]: [number, number, number]): [number, number, number] => {
		const [lr, lg, lb] = [lin(r), lin(g), lin(b)];
		const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
		const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
		const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
		return [
			0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
			1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
			0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
		];
	};
	const fromLab = ([L, a, b]: [number, number, number]): [number, number, number] => {
		const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
		const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
		const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
		return [
			unlin(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
			unlin(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
			unlin(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
		];
	};
	const luminance = ([r, g, b]: [number, number, number]): number =>
		0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	const contrast = (a: [number, number, number], b: [number, number, number]): number => {
		const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
		return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
	};

	const block = (source: string): Map<string, string> => {
		const tokens = new Map<string, string>();
		for (const [, name, value] of source.matchAll(/(--app-[a-z0-9-]+):\s*([^;]+);/g)) {
			if (name !== undefined && value !== undefined) tokens.set(name, value.trim());
		}
		return tokens;
	};
	const base = block(/(?:^|\n):root \{([^}]*)\}/.exec(css)?.[1] ?? "");
	const light = new Map([
		...base,
		...block(/prefers-color-scheme: light\) \{\s*:root \{([^}]*)\}/.exec(css)?.[1] ?? ""),
	]);

	const split = (args: string): string[] => {
		const parts: string[] = [];
		let depth = 0;
		let from = 0;
		for (let i = 0; i < args.length; i++) {
			if (args[i] === "(") depth++;
			else if (args[i] === ")") depth--;
			else if (args[i] === "," && depth === 0) {
				parts.push(args.slice(from, i).trim());
				from = i + 1;
			}
		}
		parts.push(args.slice(from).trim());
		return parts;
	};
	const resolve = (tokens: Map<string, string>, expr: string): Rgba => {
		const hex = /^#([0-9a-f]{6})$/i.exec(expr);
		if (hex?.[1] !== undefined) {
			const n = Number.parseInt(hex[1], 16);
			return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], a: 1 };
		}
		if (expr === "transparent") return { rgb: [0, 0, 0], a: 0 };
		const ref = /^var\((--app-[a-z0-9-]+)\)$/.exec(expr);
		if (ref?.[1] !== undefined) return resolve(tokens, tokens.get(ref[1]) ?? "");
		const mixed = /^color-mix\(in oklab,(.*)\)$/s.exec(expr);
		if (mixed?.[1] === undefined) throw new Error(`cannot resolve ${expr}`);
		const [first, second] = split(mixed[1]);
		const [one, pct] = /^(.*)\s+(\d+)%$/s.exec(first ?? "")?.slice(1) ?? [];
		const p = Number(pct) / 100;
		const a = resolve(tokens, one ?? "");
		const b = resolve(tokens, second ?? "");
		const alpha = p * a.a + (1 - p) * b.a;
		const [la, lb] = [toLab(a.rgb), toLab(b.rgb)];
		const lab = la.map((x, i) => (p * a.a * x + (1 - p) * b.a * (lb[i] ?? 0)) / alpha);
		return { rgb: fromLab(lab as [number, number, number]), a: alpha };
	};
	const flatten = (top: Rgba, under: [number, number, number]): [number, number, number] =>
		top.rgb.map((c, i) => top.a * c + (1 - top.a) * (under[i] ?? 0)) as [number, number, number];

	const texts = ["fg", "fg-muted", "fg-subtle", "accent", "danger", "success", "warning"];
	const surfaces = ["bg", "gray-50", "gray-100", "gray-200", "control-bg", "bubble-user"];

	test.each([
		["dark", base],
		["light", light],
	] as const)("%s: text reads at 4.5:1 on every resting surface and 3:1 when hovered or pressed", (_name, tokens) => {
		const token = (name: string) => resolve(tokens, `var(--app-${name})`);
		const page = token("bg").rgb;
		const resting = surfaces.map((name) => [name, flatten(token(name), page)] as const);
		const pressed = ["bg", "gray-200"].flatMap((name) => {
			const under = flatten(token(name), page);
			return (["hover", "active"] as const).map(
				(state) => [`${state} on ${name}`, flatten(token(state), under)] as const,
			);
		});
		const low: string[] = [];
		const check = (list: typeof resting, floor: number) => {
			for (const text of texts) {
				for (const [surface, rgb] of list) {
					const ratio = contrast(flatten(token(text), rgb), rgb);
					if (ratio < floor) low.push(`${text} on ${surface}: ${ratio.toFixed(2)} < ${floor}`);
				}
			}
		};
		check(resting, 4.5);
		check(pressed, 3);
		expect(low).toEqual([]);
	});

	test.each([
		["dark", base],
		["light", light],
	] as const)("%s: the text levels stay apart", (_name, tokens) => {
		const page = resolve(tokens, "var(--app-bg)").rgb;
		const ratio = (name: string) => contrast(resolve(tokens, `var(--app-${name})`).rgb, page);
		expect(ratio("fg")).toBeGreaterThan(ratio("fg-muted") + 2);
		expect(ratio("fg-muted")).toBeGreaterThan(ratio("fg-subtle") + 0.7);
	});
});

describe("approval card title", () => {
	test("a long name wraps in full, so the operator reads what they approve", () => {
		const rule = /\n\.approval-card \.op-item-title \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/white-space:\s*normal/);
		expect(rule).toMatch(/overflow:\s*visible/);
		expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
	});
});

describe("message actions on touch", () => {
	const touch = [...css.matchAll(/@media \(hover: none\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)]
		.map(([, body]) => body ?? "")
		.join("\n");

	test("a reply's buttons and a prompt's both show, so no tap lands on an unseen one", () => {
		expect(touch).toMatch(/(?:^|\n)\s*\.msg \.msg-actions \{\s*opacity:\s*1/);
	});
});

describe("fixed bot settings", () => {
	test("a field's name reads differently from its value", () => {
		expect(css).toMatch(/\n\.bot-settings-fields dt \{\s*color:\s*var\(--app-fg-muted\)/);
	});
});

describe("tables fit the narrowest width that still shows columns", () => {
	const STACKS_AT = 40;
	const PADDING = 1.7;
	const tracks = (cols: string) => cols.match(/minmax\([^)]*\)|[\d.]+rem/g) ?? [];
	const floor = (track: string) => {
		const min = /^minmax\(\s*([\d.]+)/.exec(track)?.[1] ?? /^([\d.]+)rem$/.exec(track)?.[1];
		return Number(min);
	};
	const sources = [...new Bun.Glob("*.tsx").scanSync({ cwd: import.meta.dir })]
		.filter((file) => !file.endsWith(".test.tsx"))
		.flatMap((file) => {
			const source = readFileSync(join(import.meta.dir, file), "utf8");
			return [...source.matchAll(/"--dt-cols"\s*:\s*"([^"]+)"/g)].map(([, cols]) => ({ file, cols: cols ?? "" }));
		});
	const narrowed = /@container \(40rem < width < 57rem\) \{[^}]*grid-template-columns:\s*([^;]+) 1rem;/.exec(css)?.[1] ?? "";

	test("every table's columns add up to less than the stacking width", () => {
		expect(sources.length).toBeGreaterThan(8);
		const tooWide = sources.flatMap(({ file, cols }) => {
			const columns = tracks(file === "ProgramsView.tsx" ? narrowed : cols);
			const chevron = file === "ArchiveView.tsx" ? 0 : 1;
			const need = columns.reduce((sum, track) => sum + floor(track), 0) + (columns.length - 1 + chevron) + chevron + PADDING;
			return need > STACKS_AT ? [`${file}: ${need.toFixed(1)}rem for ${cols}`] : [];
		});
		expect(tooWide).toEqual([]);
	});
});

describe("tap targets on touch and narrow screens", () => {
	const block = /@media \(pointer: coarse\), \(max-width: 720px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	const sized = (selector: string) =>
		[...block.matchAll(/\n\t([^\t{}][^{}]*?)\s*\{([^}]*)\}/g)].some(
			([, list, body]) =>
				(list ?? "").includes(selector) && /height:\s*2\.25rem|padding-block|inset:\s*-0\.[56]rem/.test(body ?? ""),
		);

	test("small controls grow to a thumb's size", () => {
		const small = [
			".title-trigger",
			".approval-actions button",
			".ui-choice",
			".goblin-profile-header nav a",
			".log-controls",
			".log-fold",
			".status-raw summary",
			".ask-dismiss",
			".codeblock-btn",
			".user-fold-toggle",
			".status-part-go",
			".note-list-title",
			".note-select",
			".msg-edit-tools button",
			".msg-edit-actions button",
			".queue-btn",
			"details.unlanded-note summary",
			".note-fmt .note-fmt-btn",
			".note-fmt .note-fmt-block",
			".note-edit-reason",
		];
		expect(small.filter((selector) => !sized(selector))).toEqual([]);
	});
});

describe("notes table columns", () => {
	test("the owner column has a length the fixed table layout can use", () => {
		const widths = [...css.matchAll(/\.notes-table th:nth-child\(3\) \{\s*width:\s*([^;]+);/g)].map((m) => m[1]);
		expect(widths).toEqual(["10rem", "7rem"]);
	});
});

describe("message actions in a narrow chat column", () => {
	const rule = (selector: string) => new RegExp(`(?:^|\\n)\\${selector} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";

	test("the row wraps between buttons and never inside a word", () => {
		expect(rule(".msg-actions")).toContain("flex-wrap: wrap");
		expect(rule(".msg-actions button")).toContain("white-space: nowrap");
	});
});

describe("a failed question or key request", () => {
	test("its tool row is not drawn as a bulleted list", () => {
		const rule = /(?:^|\n)\.ask-tool-error \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/list-style:\s*none/);
		expect(rule).toMatch(/padding:\s*0/);
	});
});

describe("a voice note in the chat", () => {
	test("the card wraps inside a narrow bubble and its title ellipsizes", () => {
		const pill = /(?:^|\n)\.attachment\.audio \{([^}]*)\}/.exec(css)?.[1] ?? "";
		const card = /(?:^|\n)\.audio-card \{([^}]*)\}/.exec(css)?.[1] ?? "";
		const title = /(?:^|\n)\.audio-card-title \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(pill).toMatch(/flex-wrap:\s*wrap/);
		expect(card).toMatch(/max-width:\s*100%/);
		expect(card).not.toMatch(/vw/);
		expect(title).toMatch(/text-overflow:\s*ellipsis/);
		expect(title).toMatch(/white-space:\s*nowrap/);
	});
});

describe("a very long name with no spaces", () => {
	test("it wraps inside the Needs you card and inside a program card", () => {
		for (const selector of ["goblin-need-row", "approval-card"]) {
			const rules = [...css.matchAll(new RegExp(`(?:^|\\n)\\.${selector} \\{([^}]*)\\}`, "g"))].map((m) => m[1]).join("");
			expect(rules, selector).toMatch(/overflow-wrap:\s*anywhere/);
		}
	});
});

describe("a model row in Settings on a phone", () => {
	test("the model name wraps, so two similar refs can be told apart", () => {
		const rule = /(?:^|\n)\.chain-head \.fav-name,\n\.chain-head \.fav-ref \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/white-space:\s*normal/);
		expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
	});
});

describe("the confirm question", () => {
	test("its sheet is as tall as the question, not stretched by the dialog's full inset", () => {
		const rule = /(?:^|\n)\.confirm-sheet \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/height:\s*fit-content/);
	});
});

describe("a phone on its side with the keyboard open", () => {
	test("the chat drops its header so the message box and Send stay on screen", () => {
		const block = /@media \(max-height: 240px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
		expect(block).toMatch(/main > header:has\(\+ \.chat\),[^{]*\{\s*display:\s*none/);
		expect(block).toMatch(/\.chat > \.transcript \{\s*padding-block:\s*0/);
		expect(block).toMatch(/\.chat > \.composer \{\s*margin-block:\s*0/);
	});
});

describe("steer row spacing", () => {
	const rule = /(?:^|\n)\.steer-row \{([^}]*)\}/.exec(css)?.[1] ?? "";

	test("the steer bubble starts with the transcript's message gap", () => {
		const msg = /(?:^|\n)\.msg \{([^}]*)\}/.exec(css)?.[1] ?? "";
		const gap = /margin-bottom:\s*([0-9.]+rem)/.exec(msg)?.[1];
		expect(gap).toBeDefined();
		expect(rule).toMatch(new RegExp(`margin-top:\\s*${gap ?? ""}`));
	});
});
