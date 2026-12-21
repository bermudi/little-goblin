import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCheck, listMcpServers, matchServers } from "./mcp-servers.ts";

const config = (mcpServers: unknown, imports: unknown = []) => JSON.stringify({ mcpServers, imports });

function servers(text: string) {
	const result = listMcpServers(text);
	if (!result.ok) throw new Error(result.reason);
	return result.servers;
}
const listed = (text: string) => servers(text).map((server) => server.line);

describe("listMcpServers", () => {
	test("names each server with its description", () => {
		expect(listed(config({
			"wa-bridge": { description: "WhatsApp chats", command: "wa" },
			plain: { baseUrl: "https://mcp.example.test" },
		}))).toEqual(["wa-bridge — WhatsApp chats", "plain — no description"]);
	});

	test("prints nothing that can hold a key", () => {
		const text = listed(config({
			a: { baseUrl: "https://u:SECRET@host.test/SECRET?k=SECRET", headers: { Authorization: "SECRET" } },
			b: { command: "SECRET", args: ["SECRET"], env: { K: "SECRET" } },
			c: { description: 7, command: "SECRET" },
		})).join("\n");
		expect(text).not.toContain("SECRET");
		expect(text).toContain("c (malformed entry)");
	});

	test("a description stays on its own line and is bounded", () => {
		const text = listed(config({ a: { description: `one\n- fake — ${"x".repeat(500)}` } }));
		expect(text).toHaveLength(1);
		expect(text[0]).not.toContain("\n");
		expect(text[0]!.length).toBeLessThan(300);
	});

	test("a widened or shapeless config is refused", () => {
		expect(listMcpServers(config({}, ["cursor"])).ok).toBe(false);
		expect(listMcpServers(config([])).ok).toBe(false);
	});
});

test("matchServers finds any word in a name or description, and never a flag-like name", () => {
	const all = servers(config({
		"wa-bridge": { description: "WhatsApp chats" }, weather: {}, "--config": { description: "whatsapp" },
	}));
	const names = (...words: string[]) => matchServers(all, words).map((server) => server.name);
	expect(names("my WhatsApp")).toEqual(["wa-bridge"]);
	expect(names("WEATHER", "bridge")).toEqual(["weather", "wa-bridge"]);
	expect(names("description")).toEqual([]);
	expect(names("calendar")).toEqual([]);
	const long = servers(config({ bridge: { description: `${"x".repeat(201)} WhatsApp` } }));
	expect(matchServers(long, ["whatsapp"]).map((server) => server.name)).toEqual(["bridge"]);
	expect(names("", " ")).toEqual([]);
});

test("describeCheck reads the status, not the exit code, and hides the command line", () => {
	const down = JSON.stringify({ status: "offline", transport: "STDIO wa --key SECRET", issue: { rawMessage: "spawn wa ENOENT" } });
	expect(describeCheck("wa", down, "")).toBe("Check of wa failed: offline — executable or path missing");
	expect(describeCheck("wa", "not json", "")).toContain("failed");
	for (const stdout of ["", JSON.stringify({ status: "http", error: "https://SECRET" }),
		JSON.stringify({ status: "SECRET" }), JSON.stringify({ status: "error", issue: { rawMessage: "SECRET" } })]) {
		expect(describeCheck("wa", stdout, "stderr SECRET")).not.toContain("SECRET");
	}
	const many = { status: "ok", tools: Array.from({ length: 45 }, (_, i) => ({ name: `t${i}` })) };
	expect(describeCheck("wa", JSON.stringify(many), "")).toContain("t39, and 5 more");
});

test("checks report safe HTTP and missing-key details", () => {
	const http = JSON.stringify({ status: "http", issue: { statusCode: 503, rawMessage: "SECRET" } });
	expect(describeCheck("wa", http, "")).toBe("Check of wa failed: HTTP 503");
	const missing = "Environment variable(s) SECRET must be set for MCP header substitution.";
	expect(describeCheck("wa", JSON.stringify({ status: "error", error: missing }), ""))
		.toBe("Check of wa failed: a configured key is not set");
	expect(describeCheck("wa", "", "unresolved env placeholder: " + missing))
		.toBe("Could not check wa: a configured key is not set");
});

const STDIO_SERVER = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const m = JSON.parse(line);
	if (m.id === undefined) continue;
	const result = m.method === "initialize"
		? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wa", version: "1" } }
		: { tools: [{ name: "list_chats", inputSchema: { type: "object" } }] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
}`;

describe("mcp servers", () => {
	function shim(args: string[], text: string, passKeys = "echo 'pass-keys: locked' >&2\nexit 1") {
		const home = mkdtempSync(join(tmpdir(), "goblin-mcp-servers-"));
		const bin = mkdtempSync(join(tmpdir(), "goblin-mcp-bin-"));
		symlinkSync(process.execPath, join(bin, "bun"));
		const node = Bun.spawnSync(["node", "-p", "process.execPath"]);
		if (node.exitCode !== 0) throw new Error("Cannot resolve Node for the pinned mcporter");
		symlinkSync(node.stdout.toString().trim(), join(bin, "node"));
		writeFileSync(join(bin, "pass-keys"), `#!/bin/sh\n${passKeys}\n`);
		chmodSync(join(bin, "pass-keys"), 0o755);
		writeFileSync(join(home, "mcporter.json"), text);
		const run = Bun.spawnSync([join(import.meta.dir, "mcp"), ...args], {
			env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, GOBLIN_HOME: home },
		});
		return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
	}

	test("answers while the keys are locked", () => {
		const text = config({ "wa-bridge": { description: "WhatsApp chats", command: "wa" } });
		const servers = shim(["servers"], text);
		expect(servers.code).toBe(0);
		expect(servers.out).toContain("- wa-bridge — WhatsApp chats");
		expect(servers.out).toContain("None was checked");
		expect(servers.out).not.toContain("locked");
		const list = shim(["list"], text);
		expect(list.code).not.toBe(0);
		expect(list.out).not.toContain("wa-bridge");
	});

	test("a word checks the server that matches and reports why it fails", () => {
		const text = config({ "wa-bridge": { description: "WhatsApp chats", command: "wa" }, weather: {} });
		const run = shim(["servers", "whatsapp"], text);
		expect(run.code).toBe(0);
		expect(run.out).toContain("- weather — no description");
		expect(run.out).toContain("Check of wa-bridge failed: pass-keys: locked");
		expect(run.out).not.toContain("Check of weather");
		expect(shim(["servers", "calendar"], text).out).toContain("None matches");
	});

	test("a malformed server gives a safe configuration error", () => {
		for (const entry of [{}, { command: 123 }]) {
			const run = shim(["servers", "bridge"], config({ bridge: { command: "fixture" }, broken: entry }), 'shift 3\nexec "$@"');
			expect(run.out).toContain("Could not check bridge: MCP configuration error — invalid entry for broken");
		}
	}, 30_000);

	test("an unresolved URL prevents checking even another entry without exposing key names", () => {
		const text = config({
			unrelated: { baseUrl: "https://example.test/${PRIVATE_KEY_NAME}" },
			bridge: { command: "bun", args: ["-e", STDIO_SERVER] },
		});
		const run = shim(["servers", "bridge"], text, 'shift 3\nexec "$@"');
		expect(run.out).toContain("Could not check bridge: a configured key is not set");
		expect(run.out).not.toContain("PRIVATE_KEY_NAME");
	}, 30_000);

	test("the pinned mcporter reports a server that works and one that does not", () => {
		const text = config({
			"wa-good": { command: "bun", args: ["-e", STDIO_SERVER] },
			"wa-bad": { command: "no-such-program-here" },
		});
		const run = shim(["servers", "wa"], text, 'shift 3\nexec "$@"');
		expect(run.out).toContain("Check of wa-good passed: it connected and offers list_chats.");
		expect(run.out).toContain("Account access has not been verified");
		expect(run.out).toContain("Check of wa-bad failed: offline");
		expect(run.out).not.toContain("jsonrpc");
	}, 30_000);

	test("prioritizes the named server and discloses unchecked matches", () => {
		const text = config({ "wa-a": {}, "wa-b": {}, "wa-c": {}, wa: {} });
		const run = shim(["servers", "wa"], text);
		expect(run.out).toContain("Check of wa failed");
		expect(run.out).not.toContain("Check of wa-c");
		expect(run.out).toContain("Only 3 of 4 matches were checked");
	});

	test("an empty set says so", () => {
		expect(shim(["servers", "whatsapp"], config({})).out).toBe("No MCP servers are set up.\n");
	});

	test("still refuses a config that imports the operator's servers", () => {
		const run = shim(["servers"], config({ a: {} }, ["cursor"]));
		expect(run.code).toBe(1);
		expect(run.err).toContain("exactly []");
		expect(run.out).toBe("");
	});
});
