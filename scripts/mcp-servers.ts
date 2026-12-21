import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSON5 from "json5";
import { z } from "zod";
import { paths } from "../src/home-layout.ts";
import { checkMcpConfig } from "./check-mcp-config.ts";

const MAX_TEXT = 200;
const MAX_CHECKS = 3;
const MAX_TOOLS = 40;
const CHECK_TIMEOUT_MS = 20_000;

const configSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()) });
const entrySchema = z.object({ description: z.string().optional() });
const checkSchema = z.object({
	status: z.enum(["ok", "offline", "auth", "http", "error"]),
	issue: z.object({ statusCode: z.number().int().min(100).max(599).optional(), rawMessage: z.string().optional() }).optional(),
	error: z.string().optional(),
	tools: z.array(z.object({ name: z.string() })).default([]),
});

export interface McpServer {
	name: string;
	description: string;
	line: string;
}

export type McpServerList = { ok: true; servers: McpServer[] } | { ok: false; reason: string };

function oneLine(value: string): string {
	const flat = value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
	return flat.length <= MAX_TEXT ? flat : `${flat.slice(0, MAX_TEXT)}…`;
}

export function listMcpServers(config: string): McpServerList {
	const checked = checkMcpConfig(config);
	if (!checked.ok) return checked;
	const parsed = configSchema.safeParse(JSON5.parse(config));
	if (!parsed.success) return { ok: false, reason: "mcporter.json must carry an mcpServers object" };
	const servers = Object.entries(parsed.data.mcpServers).map(([name, raw]) => {
		const entry = entrySchema.safeParse(raw);
		if (!entry.success) return { name, description: "", line: `${oneLine(name)} (malformed entry)` };
		const description = oneLine(entry.data.description ?? "");
		return { name, description, line: `${oneLine(name)} — ${description === "" ? "no description" : description}` };
	});
	return { ok: true, servers };
}

export function matchServers(servers: readonly McpServer[], words: readonly string[]): McpServer[] {
	const wanted = words.flatMap((word) => word.toLowerCase().split(/\s+/)).filter((word) => word !== "");
	return servers
		.filter((server) => !server.name.startsWith("-"))
		.filter((server) => wanted.some((word) => (server.name.toLowerCase().includes(word) || server.description.toLowerCase().includes(word))))
		.sort((a, b) => Number(wanted.includes(b.name.toLowerCase())) - Number(wanted.includes(a.name.toLowerCase())));
}

const MISSING_KEY = /unresolved env placeholder|environment variable\(s\).*must be set for MCP header substitution/i;

export function describeCheck(server: string, stdout: string, stderr: string, configured: readonly McpServer[] = []): string {
	let raw: unknown = null;
	try {
		raw = JSON.parse(stdout);
	} catch {
		raw = null;
	}
	const parsed = checkSchema.safeParse(raw);
	const name = oneLine(server);
	if (!parsed.success) {
		if (MISSING_KEY.test(stderr)) return `Could not check ${name}: a configured key is not set`;
		if (/missing a baseUrl\/url or command definition|"code"\s*:\s*"invalid_(type|union)"/i.test(stderr)) {
			const pathName = /"path"\s*:\s*\[\s*"mcpServers"\s*,\s*("(?:[^"\\]|\\.)*")/.exec(stderr)?.[1];
			const bad = configured.find(entry =>
				stderr.includes(`Server '${entry.name}' is missing a baseUrl/url or command definition`) ||
				pathName === JSON.stringify(entry.name),
			);
			const detail = bad ? `invalid entry for ${oneLine(bad.name)}` : "an invalid entry may affect every server";
			return `Could not check ${name}: MCP configuration error — ${detail}`;
		}
		const reason = /pass-keys.*locked/i.test(stderr) ? "pass-keys: locked" : "no readable connection result";
		return `Check of ${name} failed: ${reason}`;
	}
	const { status, issue, error, tools } = parsed.data;
	if (status !== "ok") {
		const detail = issue?.rawMessage ?? error ?? "";
		if (MISSING_KEY.test(detail)) return `Check of ${name} failed: a configured key is not set`;
		if (status === "http" && issue?.statusCode !== undefined) return `Check of ${name} failed: HTTP ${issue.statusCode}`;
		const hint = /\bENOENT\b/.test(detail) ? " — executable or path missing"
			: /timeout|timed out/i.test(detail) ? " — timed out" : "";
		return `Check of ${name} failed: ${status}${hint}`;
	}
	const names = tools.slice(0, MAX_TOOLS).map((tool) => oneLine(tool.name));
	const more = tools.length > MAX_TOOLS ? `, and ${tools.length - MAX_TOOLS} more` : "";
	return [
		`Check of ${name} passed: it connected and offers ${names.length === 0 ? "no tools" : `${names.join(", ")}${more}`}.`,
		`Account access has not been verified. To use it: ${JSON.stringify(paths.mcpShim())} call <server>.<tool>`,
	].join("\n");
}

async function check(server: McpServer, configured: readonly McpServer[]): Promise<string> {
	const child = Bun.spawn(
		[join(import.meta.dir, "mcp"), "list", server.name, "--json", "--timeout", String(CHECK_TIMEOUT_MS)],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [out, err] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return describeCheck(server.name, out, err, configured);
}

if (import.meta.main) {
	const listed = listMcpServers(readFileSync(paths.mcporter(), "utf8"));
	if (!listed.ok) {
		process.stderr.write(`${listed.reason}\n`);
		process.exit(1);
	}
	const words = process.argv.slice(2);
	const lines = listed.servers.length === 0
		? ["No MCP servers are set up."]
		: ["MCP servers set up:", ...listed.servers.map((server) => `- ${server.line}`)];
	process.stdout.write(`${lines.join("\n")}\n`);
	const matches = matchServers(listed.servers, words);
	if (matches.length > 0) {
		process.stdout.write(`\n${(await Promise.all(matches.slice(0, MAX_CHECKS).map(server => check(server, listed.servers)))).join("\n\n")}\n`);
		if (matches.length > MAX_CHECKS) {
			process.stdout.write(`Only ${MAX_CHECKS} of ${matches.length} matches were checked. The rest are unverified.\n`);
		}
	} else if (listed.servers.length > 0) {
		process.stdout.write(
			`${words.length === 0 ? "None was checked" : "None matches by name or description, so none was checked"}. To check one: ${JSON.stringify(paths.mcpShim())} list <name>\n`,
		);
	}
}
