import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

function printLine(line: string): void {
	process.stdout.write(line + "\n");
}

const phrases = z.array(z.string().trim().min(1)).min(1);
const fixtureSchema = z.object({
	rule: z.string().min(1),
	groups: z.record(z.string(), z.object({
		label: z.enum(["skip", "keep", "unscored"]),
		en: phrases,
		es: phrases,
	}).strict()),
}).strict();

type Lang = "en" | "es";
interface Result {
	group: string;
	label: "skip" | "keep" | "unscored";
	lang: Lang;
	text: string;
	skipped: boolean;
}

function skipRate(rows: Result[]): string {
	const n = rows.length;
	const hits = rows.filter((row) => row.skipped).length;
	const p = hits / n;
	const z2 = 1.96 ** 2;
	const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
	const half = (1.96 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
	const pct = (value: number): string => `${Math.round(value * 100)}%`;
	return `${hits}/${n} ${pct(p)} [${pct(mid - half)}-${pct(mid + half)}]`;
}

function row(name: string, rows: Result[]): string {
	const byLang = (lang: Lang): string => skipRate(rows.filter((r) => r.lang === lang)).padEnd(23);
	return `${name.padEnd(24)}${byLang("en")}${byLang("es")}${skipRate(rows)}`;
}

const { values } = parseArgs({
	options: {
		policy: { type: "string", default: resolve(import.meta.dir, "../src/memory/recall-policy.ts") },
		sample: { type: "string", default: "cases" },
		misses: { type: "boolean", default: false },
	},
});

const sample = z.enum(["cases", "mobile", "holdout"]).parse(values.sample);
const casesPath = resolve(import.meta.dir, `recall-policy-eval.${sample}.json`);
const source = readFileSync(casesPath, "utf8");
const fixture = fixtureSchema.parse(JSON.parse(source));
const seen = new Set<string>();
for (const text of Object.values(fixture.groups).flatMap((group) => [...group.en, ...group.es])) {
	const key = text.normalize("NFKC").toLowerCase();
	if (seen.has(key)) throw new Error(`duplicate case: ${text}`);
	seen.add(key);
}

const policyPath = resolve(values.policy);
if (!existsSync(policyPath)) throw new Error(`recall policy not found: ${policyPath}`);
const loaded: unknown = await import(pathToFileURL(policyPath).href);
const policy: unknown = (loaded as Record<string, unknown>).shouldSkipAutomaticRecall;
if (typeof policy !== "function") throw new Error(`${policyPath} does not export shouldSkipAutomaticRecall`);

const results: Result[] = [];
for (const [group, { label, en, es }] of Object.entries(fixture.groups)) {
	for (const [lang, texts] of [["en", en], ["es", es]] as const) {
		for (const text of texts) {
			const skipped: unknown = policy(text);
			if (typeof skipped !== "boolean") throw new Error(`policy returned a non-boolean for: ${text}`);
			results.push({ group, label, lang, text, skipped });
		}
	}
}

printLine(`fixture sha256 ${createHash("sha256").update(source).digest("hex")}`);
printLine("Share of messages the policy SKIPPED, with 95% Wilson intervals.\n");
for (const [label, title] of [
	["skip", "SHOULD SKIP (higher is better)"],
	["keep", "SHOULD KEEP (lower is better; every skip loses a wanted recall)"],
	["unscored", "UNSCORED (no right answer)"],
] as const) {
	const rows = results.filter((r) => r.label === label);
	if (rows.length === 0) continue;
	printLine(`${title}\n${"group".padEnd(24)}${"en".padEnd(23)}${"es".padEnd(23)}both`);
	for (const group of new Set(rows.map((r) => r.group))) {
		printLine(row(group, rows.filter((r) => r.group === group)));
	}
	if (label !== "unscored") printLine(row("TOTAL", rows));
	printLine("");
}

if (values.misses) {
	printLine("MISSES: once you tune against these, this fixture is no longer held out.");
	for (const r of results) {
		if (r.label !== "unscored" && r.skipped !== (r.label === "skip")) {
			printLine(`${r.skipped ? "wrong skip" : "wrong keep"}\t${r.group}\t${r.lang}\t${r.text}`);
		}
	}
}
