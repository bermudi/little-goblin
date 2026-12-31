import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "./config.ts";

const base = {
	providers: { test: { kind: "codex", webSearch: "live" } },
	model: "test/m",
	operators: [7],
	allowedUsers: [7],
};

describe("config hands block", () => {
	test("absent means no hand listener or tool", () => {
		expect(parseConfig(base).hands).toBeUndefined();
	});

	test("accepts https urls and loopback http urls", () => {
		expect(
			parseConfig({ ...base, hands: { port: 8788, publicUrl: "https://goblin.example" } }).hands,
		).toEqual({ port: 8788, publicUrl: "https://goblin.example" });
		expect(
			parseConfig({ ...base, hands: { port: 8788, publicUrl: "http://127.0.0.1:8788" } }).hands,
		).toEqual({ port: 8788, publicUrl: "http://127.0.0.1:8788" });
		expect(
			parseConfig({ ...base, hands: { port: 8788, publicUrl: "http://[::1]:8788" } }).hands
				?.publicUrl,
		).toBe("http://[::1]:8788");
		expect(
			parseConfig({ ...base, hands: { port: 8788, publicUrl: "http://localhost:8788" } }).hands
				?.publicUrl,
		).toBe("http://localhost:8788");
	});

	test("refuses hands.port equal to http.port and the example uses 8790", () => {
		const example = readFileSync(join(import.meta.dir, "..", "goblin.json5.example"), "utf8");
		expect(example).toContain("port: 8790");
		expect(example).not.toContain("port: 8788");
		expect(() =>
			parseConfig({ ...base, hands: { port: 8787, publicUrl: "https://goblin.example" } }),
		).toThrow("hands.port must differ from http.port");
		expect(() =>
			parseConfig({
				...base,
				http: { port: 9000 },
				hands: { port: 9000, publicUrl: "https://goblin.example" },
			}),
		).toThrow("hands.port must differ from http.port");
		expect(
			parseConfig({
				...base,
				http: { port: 9000 },
				hands: { port: 9001, publicUrl: "https://goblin.example" },
			}).hands?.port,
		).toBe(9001);
	});

	test("rejects plain http off loopback, bad ports, missing fields and extra keys", () => {
		const bad = [
			{ ...base, hands: { port: 8788, publicUrl: "http://goblin.example" } },
			{ ...base, hands: { port: 8788, publicUrl: "https://user:pass@goblin.example" } },
			{ ...base, hands: { port: 8788, publicUrl: "https://goblin.example?x=1" } },
			{ ...base, hands: { port: 0, publicUrl: "https://goblin.example" } },
			{ ...base, hands: { port: 65536, publicUrl: "https://goblin.example" } },
			{ ...base, hands: { port: 8788 } },
			{ ...base, hands: { publicUrl: "https://goblin.example" } },
			{ ...base, hands: { port: 8788, publicUrl: "https://goblin.example", extra: true } },
		];
		for (const value of bad) expect(() => parseConfig(value)).toThrow();
	});
});
