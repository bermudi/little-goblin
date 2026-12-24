import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSON5 from "json5";
import { parseConfigValue } from "./config.ts";

const source = readFileSync(join(import.meta.dir, "..", "goblin.json5.example"), "utf8");

interface Block {
	indent: number;
	line: number;
	key: string;
	body: string;
}

function depthChange(line: string): number {
	const bare = line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\/.*$/, "");
	return [...bare].reduce((sum, ch) => sum + (ch === "{" || ch === "[" ? 1 : ch === "}" || ch === "]" ? -1 : 0), 0);
}

function commentedBlocks(text: string): Block[] {
	const lines = text.split("\n");
	const blocks: Block[] = [];
	for (let at = 0; at < lines.length; at++) {
		const head = /^( +)\/\/ ([A-Za-z][A-Za-z0-9]*): [{[]/.exec(lines[at] ?? "");
		if (head === null) continue;
		const [, indent = "", key = ""] = head;
		const prefix = new RegExp(`^${indent}// ?`);
		const body: string[] = [];
		let depth = 0;
		let end = at;
		do {
			const inner = (lines[end] ?? "").replace(prefix, "");
			body.push(inner);
			depth += depthChange(inner);
			end++;
		} while (depth > 0 && end < lines.length);
		blocks.push({ indent: indent.length, line: at + 1, key, body: body.join("\n") });
		at = end - 1;
	}
	return blocks;
}

const record = (value: unknown): Record<string, unknown> => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
	return { ...value };
};

const blocks = commentedBlocks(source);
const providerBlocks = blocks.filter((block) => block.indent === 4);
const topBlocks = blocks.filter((block) => block.indent === 2);

function base(): Record<string, unknown> {
	const example = record(JSON5.parse(source));
	const providers = record(example.providers);
	for (const block of providerBlocks) Object.assign(providers, record(JSON5.parse(`{${block.body}\n}`)));
	return { ...example, providers };
}

describe("goblin.json5.example", () => {
	test("loads as shipped", () => {
		expect(() => parseConfigValue(JSON5.parse(source))).not.toThrow();
	});

	test("shows optional blocks to uncomment", () => {
		expect(providerBlocks.map((block) => block.key)).toEqual(["logfare", "codex", "claude"]);
		expect(topBlocks.map((block) => block.key)).toContain("delegation");
	});

	for (const block of topBlocks) {
		test(`the ${block.key} block on line ${block.line} loads when uncommented`, () => {
			expect(() => parseConfigValue({ ...base(), ...record(JSON5.parse(`{${block.body}\n}`)) })).not.toThrow();
		});
	}
});
