import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { neutralizeTags, tagNeutralizer } from "./neutralize-tags.ts";

type Exec = (regex: RegExp, text: string) => RegExpExecArray | null;
type Cut = (text: string, start: number, end?: number) => string;
type Lower = (text: string) => string;

function ordinaryExec(regex: RegExp, text: string): RegExpExecArray | null {
	return RegExp.prototype.exec.call(regex, text);
}

function ordinaryCut(text: string, start: number, end?: number): string {
	return String.prototype.slice.call(text, start, end);
}

function ordinaryLower(text: string): string {
	return String.prototype.toLowerCase.call(text);
}

function rebuild(source: string): (html: string) => string {
	const make = new Function(
		"exec",
		"cut",
		"lower",
		"return (" + source + ")(exec, cut, lower);",
	) as (exec: Exec, cut: Cut, lower: Lower) => (html: string) => string;
	return make(ordinaryExec, ordinaryCut, ordinaryLower);
}

function scriptBody(html: string): string {
	const match = /<script[^>]*>([\s\S]*?)<\/script>/i.exec(html);
	return match?.[1] ?? "";
}

const table: Array<[string, string]> = [
	[
		'<script>const a="</scriptx><link>";</script>',
		'<script>const a="</scriptx><\\u006cink>";</script>',
	],
	[
		'<script type="text/java&#115;cript">const a="<link>";</script>',
		'<script type="text/java&#115;cript">const a="<\\u006cink>";</script>',
	],
	['<link rel="preconnect" href="x">', '<bgsound rel="preconnect" href="x">'],
	["<LINK/rel=x><template t=1>", "<bgsound/rel=x><template shadowrootmode=x t=1>"],
	["<!--<link><template>-->", "<!--<bgsound><template shadowrootmode=x>-->"],
	[
		'<script>const a="<link><template>";</script>',
		'<script>const a="<\\u006cink><\\u0074emplate>";</script>',
	],
	[
		'<script>"<ns:link> <ns:LINK> <TEMPLATE> <!entity >"</script>',
		'<script>"<ns:\\u006cink> <ns:\\u004cINK> <\\u0054EMPLATE> <!\\u0065ntity >"</script>',
	],
	['<style>a{content:"<link>"}</style>', '<style>a{content:"<\\00006cink>"}</style>'],
	[
		"<style><LINK><template><!entity></style>",
		"<style><\\00004cINK><\\000074emplate><!\\000065ntity></style>",
	],
	[
		"<textarea><link><template></textarea>",
		"<textarea>&lt;link>&lt;template></textarea>",
	],
	["<title><link><template></title>", "<title>&lt;link>&lt;template></title>"],
	[
		'<div data-x="<link>" title=\'<template>\'><!entity></div>',
		'<div data-x="&lt;link>" title=\'&lt;template>\'><!x></div>',
	],
	['<div data-x="<!entity >">', '<div data-x="&lt;!entity >">'],
	[
		'<script type="text/html"><style><link></style></script>',
		'<script type="text/html"><style><bgsound></style></script>',
	],
	["<svg><style><link x></style>", "<svg><style><\\00006cink x></style>"],
	["<script><link x>", "<script><\\u006cink x>"],
	['<div title="<link x>', '<div title="&lt;link x>'],
	['<!--"<link>-->', '<!--"<bgsound>-->'],
	["<!--<script><link></script>-->", "<!--<script><bgsound></script>-->"],
];

function expectSafeTags(output: string): void {
	expect(output.toLowerCase()).not.toContain("<link");
	expect(output.replace(/<template shadowrootmode=x/gi, "").toLowerCase()).not.toContain(
		"<template",
	);
}

describe("neutralizeTags", () => {
	test("replaces every table row by where it sits", () => {
		for (const [input, expected] of table) {
			expect(neutralizeTags(input)).toBe(expected);
			expectSafeTags(neutralizeTags(input));
		}
	});

	test("a name prefix may hold any character but html spaces", () => {
		for (const c of ["\u00a0", "\u1680", "\u2003", "\u2028", "\u3000", "\ufeff", "a:b"]) {
			expect(neutralizeTags(`<${c}:link rel=x>`)).toBe("<bgsound rel=x>");
		}
	});

	test("classifies script text by type", () => {
		for (const attr of [
			"",
			' type=""',
			' type="module"',
			' type="text/javascript"',
			' type="TEXT/JAVASCRIPT; charset=utf-8"',
			' type="application/javascript"',
			' type="application/ld+json"',
			' type="application/json"',
			' type="importmap"',
			' type="speculationrules"',
		]) {
			const out = neutralizeTags(`<script${attr}><link><template></script>`);
			expect(out).toContain("<\\u006cink><\\u0074emplate>");
		}
		for (const attr of [' type="text/html"', ' type="text/template"', ' type="application/xml"']) {
			const out = neutralizeTags(`<script${attr}><link><template></script>`);
			expect(out).toContain("<bgsound><template shadowrootmode=x>");
		}
	});

	test("JS string, regex and template literal values survive", () => {
		const jsInput =
			'<script>const s="<link><template>";const r=/<link><template>/;const t=`<link><template>`;return JSON.stringify([s,r.test("<link><template>"),t]);</script>';
		const out = neutralizeTags(jsInput);
		expect(out).toContain("<\\u006cink><\\u0074emplate>");
		const evaluated = new Function(scriptBody(out))() as string;
		expect(evaluated).toBe(JSON.stringify(["<link><template>", true, "<link><template>"]));
	});

	test("wrong guesses stay safe", () => {
		for (const input of [
			"<svg><style><link x></style>",
			"<script><link x>",
			'<div title="<link x>',
			'<!--"<link>-->',
			"<!--<script><link></script>-->",
			"<svg><style><template></style>",
		]) {
			expectSafeTags(neutralizeTags(input));
		}
	});

	test("hostile input stays linear", () => {
		for (const unit of ["<script>", '<a "', "<!--"]) {
			const hostile = unit.repeat(Math.ceil((100 * 1024) / unit.length));
			const started = performance.now();
			expect(neutralizeTags(hostile)).toBe(hostile);
			expect(performance.now() - started).toBeLessThan(200);
		}
	});

	test("the function source rebuilds identically and has no script close", () => {
		const source = tagNeutralizer.toString();
		expect(source).not.toContain("</script");
		const rebuilt = rebuild(source);
		for (const [input, expected] of table) {
			expect(rebuilt(input)).toBe(neutralizeTags(input));
			expect(rebuilt(input)).toBe(expected);
		}
	});

	test("the minified source from Bun.build stays self-contained", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-neutralize-"));
		try {
			const modulePath = fileURLToPath(new URL("./neutralize-tags.ts", import.meta.url));
			const entry = join(dir, "entry.ts");
			writeFileSync(
				entry,
				`import { tagNeutralizer } from ${JSON.stringify(modulePath)};\nexport const source = tagNeutralizer.toString();\n`,
			);
			const result = await Bun.build({
				entrypoints: [entry],
				outdir: join(dir, "out"),
				minify: true,
				target: "browser",
				format: "esm",
			});
			expect(result.success).toBe(true);
			const output = result.outputs[0];
			expect(output).toBeDefined();
			const text = await output!.text();
			const url = "data:text/javascript;base64," + Buffer.from(text).toString("base64");
			const built = (await import(url)) as { source: string };
			expect(built.source).not.toContain("</script");
			const rebuilt = rebuild(built.source);
			for (const [input, expected] of table) {
				expect(rebuilt(input)).toBe(neutralizeTags(input));
				expect(rebuilt(input)).toBe(expected);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
