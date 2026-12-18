import { describe, expect, test } from "bun:test";
import {
	PUBLIC_BRIEF_MAX,
	checkPublicBrief,
	checkPublicQuery,
	parsePublicLookupArgs,
} from "./public-brief.ts";

describe("checkPublicBrief", () => {
	test("accepts ordinary briefs", () => {
		for (const text of [
			"Attention Is All You Need (Vaswani et al., 2017): find the arXiv page and the official code repository.",
			'Müller 2021 "Graph Networks" GitHub repo',
			"x".repeat(PUBLIC_BRIEF_MAX),
			"line one\nline two\nline three\nline four\nline five\nline six",
			"Café",
		]) {
			expect(checkPublicBrief(text), JSON.stringify(text.slice(0, 40))).toEqual({ ok: true, text });
		}
	});

	test("rejects hidden, control and misleading characters with position and code point", () => {
		const cases: [string, string][] = [
			["ab\u0007cd", "U+0007 at position 2"],
			["ab\rcd", "U+000D at position 2"],
			["ab\tcd", "U+0009 at position 2"],
			["ab\u200bcd", "U+200B at position 2"],
			["ab\u202ecd", "U+202E at position 2"],
			["ab\u2066cd", "U+2066 at position 2"],
			["ab\u{e0041}cd", "U+E0041 at position 2"],
			["ab\ufe0fcd", "U+FE0F at position 2"],
			["ab\u180bcd", "U+180B at position 2"],
			["ab\u180ccd", "U+180C at position 2"],
			["ab\u180dcd", "U+180D at position 2"],
			["ab\u180fcd", "U+180F at position 2"],
			["ab\u{e0100}cd", "U+E0100 at position 2"],
			["ab\u00a0cd", "U+00A0 at position 2"],
			["ab\ufffcc", "U+FFFC at position 2"],
			["ab\u3164cd", "U+3164 at position 2"],
			["ab\u034fcd", "U+034F at position 2"],
			["ab\u2800cd", "U+2800 at position 2"],
			["ab\ufffdcd", "U+FFFD at position 2"],
		];
		for (const [text, tail] of cases) {
			const result = checkPublicBrief(text);
			expect(result.ok, JSON.stringify([...text].map((c) => c.codePointAt(0)))).toBe(false);
			if (!result.ok) expect(result.reason).toContain(tail);
		}
	});

	test("rejects shape problems and never repairs them", () => {
		const bad: unknown[] = [
			"Cafe\u0301",
			"x".repeat(601),
			"one\ntwo\nthree\nfour\nfive\nsix\nseven",
			"",
			" brief",
			"brief\n",
			"brief ",
			"\u0301starts with a mark",
			"mark after \u0301 space",
			"mark after newline\n\u0301x",
			"!!! ???",
			123,
			null,
			["brief"],
		];
		for (const value of bad) {
			expect(checkPublicBrief(value), String(value).slice(0, 30)).toMatchObject({ ok: false });
		}
		expect(checkPublicBrief("Cafe\u0301")).toEqual({ ok: false, reason: "brief is not in NFC form" });
		expect(checkPublicBrief("x".repeat(601))).toEqual({
			ok: false,
			reason: "brief is longer than 600 characters",
		});
	});

	test("rejects lone surrogates", () => {
		expect(checkPublicBrief("ab\ud800cd")).toMatchObject({ ok: false });
		expect(checkPublicBrief("ab\udc00cd")).toMatchObject({ ok: false });
		const result = checkPublicBrief("ab\ud800cd");
		if (!result.ok) expect(result.reason).toContain("position 2");
	});
});

describe("checkPublicQuery", () => {
	test("rejects variation selectors but permits ordinary combining marks", () => {
		for (const selector of ["\u180b", "\u180c", "\u180d", "\u180f", "\ufe0f", "\u{e0100}"]) {
			expect(checkPublicQuery(`paper${selector}`)).toMatchObject({ ok: false });
		}
		expect(checkPublicQuery("q\u0301").ok).toBe(true);
		expect(checkPublicBrief("q\u0301").ok).toBe(true);
	});
	test("accepts a one-line query and rejects newlines and overlength", () => {
		expect(checkPublicQuery("Vaswani 2017 arXiv")).toEqual({ ok: true, text: "Vaswani 2017 arXiv" });
		expect(checkPublicQuery("two\nlines")).toMatchObject({ ok: false });
		expect(checkPublicQuery("x".repeat(301))).toEqual({
			ok: false,
			reason: "query is longer than 300 characters",
		});
		expect(checkPublicQuery("x".repeat(300)).ok).toBe(true);
	});
});

describe("mixed alphabets in one word", () => {
	test("rejects a word mixing Latin, Greek or Cyrillic letters", () => {
		for (const [text, at] of [
			["p\u0430per", 1],
			["\u03b1lpha", 1],
			["word \u041f\u0440\u0438vet", 8],
		] as const) {
			const result = checkPublicBrief(text);
			expect(result.ok, text).toBe(false);
			if (!result.ok) expect(result.reason).toBe(`brief mixes alphabets in one word at position ${at}`);
		}
		expect(checkPublicQuery("p\u0430per")).toMatchObject({ ok: false });
	});

	test("ordinary multilingual text passes", () => {
		for (const text of ["Müller", "Ελληνικά", "日本語 paper", "Привет world", "Graph Networks 2021"]) {
			expect(checkPublicBrief(text), text).toEqual({ ok: true, text });
		}
	});
});

describe("parsePublicLookupArgs", () => {
	test("is the one strict schema for public args", () => {
		expect(parsePublicLookupArgs({ brief: "Attention arXiv" })).toEqual({
			ok: true,
			brief: "Attention arXiv",
		});
		expect(parsePublicLookupArgs({ brief: "Attention arXiv", extra: 1 }).ok).toBe(false);
		expect(parsePublicLookupArgs({}).ok).toBe(false);
		expect(parsePublicLookupArgs("Attention arXiv").ok).toBe(false);
		expect(parsePublicLookupArgs({ brief: "bad\u202e" })).toEqual({
			ok: false,
			reason: "brief contains an invisible or control character U+202E at position 3",
		});
	});
});
