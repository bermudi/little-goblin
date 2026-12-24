import { expect, test } from "bun:test";
import { CONSERVATIVE_POLICY, TOOL_NAMES, TOOL_POLICY, policyOf } from "./tool-policy.ts";

const names = (pick: (p: (typeof TOOL_POLICY)[keyof typeof TOOL_POLICY]) => boolean): string[] =>
	TOOL_NAMES.filter((n) => pick(TOOL_POLICY[n])).sort();

test("descriptors pin the tool policy lists", () => {
	expect(names((p) => p.replay === "safe")).toEqual([
		"history_search",
		"memory_search",
	]);
	expect(names((p) => p.scriptable)).toEqual(
		[
			"bash",
			"fetch",
			"search",
			"memory_search",
			"history_search",
			"transcribe",
			"sandbox",
			"artifact",
			"edit_file",
			"read_file",
			"write_file",
		].sort(),
	);
	expect(names((p) => p.guestSandbox)).toEqual(["search", "web_search"]);
	expect(names((p) => !p.guestChannel)).toEqual(
		[
			"ask",
			"bot",
			"delegate",
			"desktop",
			"generate_image",
			"handover",
			"history_search",
			"mail",
			"mailbox",
			"memory_reflect",
			"memory_search",
			"note",
			"post",
			"program",
			"request_secret",
			"send_file",
			"speak",
		].sort(),
	);
	expect(names((p) => p.output === "untrusted")).toEqual(["fetch", "mailbox", "search", "web_search"]);
	expect(names((p) => p.composes)).toEqual(["bash", "script"]);
	expect(names((p) => p.command)).toEqual([
		"history_search",
		"mail",
		"memory_reflect",
		"memory_search",
		"note",
		"post",
		"program",
		"speak",
		"transcribe",
		"watch",
	]);
});

test("public_lookup is never scriptable, a command, or a guest tool", () => {
	const lookup = policyOf("public_lookup");
	expect(lookup).toMatchObject({
		scriptable: false,
		command: false,
		guestChannel: false,
		guestSandbox: false,
		alwaysApprove: true,
	});
	expect(lookup.rule({ brief: "Attention Is All You Need arXiv" })).toEqual({ read: "none", acts: true });
	expect(lookup.rule({ brief: "bad\u202e" })).toEqual({ read: "none", acts: false });
	expect(lookup.rule({ brief: "ok", extra: 1 })).toEqual({ read: "none", acts: false });
	expect(lookup.rule("ok")).toEqual({ read: "none", acts: false });
});

test("unknown (dynamic) tools get the conservative default", () => {
	expect(policyOf("mcp__x")).toEqual(CONSERVATIVE_POLICY);
	expect(policyOf("toString")).toEqual(CONSERVATIVE_POLICY);
});

test("Rule of Two classifications distinguish reads, lookups, actions, and invalid input", () => {
	expect(policyOf("fetch").rule({ url: "https://example.test" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("search").rule({ query: "x" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("memory_search").rule({}, { destination: "local" })).toEqual({
		read: "lookup",
		acts: false,
	});
	expect(policyOf("memory_search").rule({}, { destination: "remote" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("memory_reflect").rule({}, { destination: "local" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("memory_reflect").rule({}, { destination: "remote" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("write_file").rule({ path: "x", content: "y" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("note").rule({ action: "read", id: "n1" })).toEqual({
		read: "lookup",
		acts: false,
	});
	expect(policyOf("note").rule({ action: "replace", id: "n1", body: "x" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("note").rule({ action: "unknown" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("mcp__x").rule({})).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("vision").rule({}, { destination: "local" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("vision").rule({}, { destination: "remote" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("transcribe").rule({}, { destination: "remote" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("sandbox").rule({ action: "exec" })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("sandbox").rule({ action: "import" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("watch").rule({ action: "add", at: "2026-12-13T00:00:00Z" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("watch").rule({ action: "add", cron: "0 8 * * 1-5", until: "2026-12-31T23:00:00Z" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("watch").rule({ action: "add", pr: { repository: "org/repo", number: 1 } })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("delegate").rule({ action: "read" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("delegate").rule({ action: "list" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("agent").rule({ action: "list" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("handover").rule({ action: "list" })).toEqual({
		read: "none",
		acts: false,
	});
	expect(policyOf("desktop").rule({ action: "list" })).toEqual({
		read: "none",
		acts: false,
	});
	expect(policyOf("watch").rule({ action: "add", at: "2026-12-12T20:00:00Z" })).toEqual({
		read: "none",
		acts: true,
	});
	expect(policyOf("watch").rule({ action: "add", pr: { repository: "a/b", number: 1 } })).toEqual({
		read: "untrusted",
		acts: true,
	});
	expect(policyOf("inspect").rule({})).toEqual({ read: "untrusted", acts: false });
	expect(policyOf("act").rule({})).toEqual({ read: "none", acts: true });
	expect(policyOf("launch").rule({})).toEqual({ read: "none", acts: true });
	expect(policyOf("screenshot").rule({})).toEqual({ read: "untrusted", acts: false });
	expect(policyOf("ask_operator").rule({})).toEqual({ read: "none", acts: false });
	expect(policyOf("request_login").rule({})).toEqual({ read: "none", acts: false });
	expect(policyOf("agent").rule({ action: "read" })).toEqual({ read: "untrusted", acts: false });
	expect(policyOf("mail").rule({ action: "send" })).toEqual({ read: "none", acts: false });
	expect(policyOf("mailbox").rule({ action: "search" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("mailbox").rule({ action: "read" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("mailbox").rule({ action: "watch" })).toEqual({ read: "none", acts: true });
	expect(policyOf("mailbox").rule({ action: "draft" })).toEqual({ read: "none", acts: false });
	expect(policyOf("bot").rule({ action: "propose" })).toEqual({ read: "none", acts: false });
	expect(policyOf("program").rule({ action: "create" }, { approvalOnly: true })).toEqual({
		read: "none",
		acts: false,
	});
	expect(policyOf("program").rule({ action: "update" }, { approvalOnly: true })).toEqual({
		read: "none",
		acts: false,
	});
	expect(policyOf("program").rule({ action: "hook" }, { approvalOnly: true })).toEqual({
		read: "none",
		acts: true,
	});
});

test("every action value in each multi-action policy has a bounded classification", () => {
	const cases: Array<{ tool: string; actions: string[] }> = [
		{ tool: "agent", actions: ["spawn", "list", "read", "send", "stop"] },
		{ tool: "ask", actions: ["open", "list", "close"] },
		{ tool: "bot", actions: ["propose"] },
		{ tool: "delegate", actions: ["start", "list", "read", "send", "answer", "stop"] },
		{ tool: "desktop", actions: ["new", "list", "shot", "claim", "release", "handoff", "reserve", "network", "import", "export", "destroy"] },
		{ tool: "handover", actions: ["list", "send"] },
		{ tool: "history_search", actions: ["search", "days", "context"] },
		{ tool: "mail", actions: ["send"] },
		{ tool: "mailbox", actions: ["search", "read", "watch", "draft"] },
		{ tool: "note", actions: ["list", "read", "create", "append", "replace", "replace_range", "history", "diff"] },
		{ tool: "program", actions: ["list", "create", "update", "delete", "toggle", "hook", "review", "report"] },
		{ tool: "sandbox", actions: ["exec", "import", "export", "network", "reset"] },
		{ tool: "watch", actions: ["add", "list", "cancel"] },
	];

	for (const { tool, actions } of cases) {
		for (const action of actions) {
			const input = { action };
			const rule = policyOf(tool).rule(input);
			const shouldBeMixed =
				(tool === "watch" && action === "add") ||
				(tool === "sandbox" && action === "exec");
			expect(rule.read === "untrusted" && rule.acts, `${tool}.${action} classification`)
				.toBe(shouldBeMixed);
		}
	}
	for (const action of ["start", "send", "answer", "stop"]) {
		expect(policyOf("delegate").rule({ action })).toEqual({ read: "none", acts: true });
	}
	for (const action of ["open", "close"]) {
		expect(policyOf("ask").rule({ action })).toEqual({ read: "none", acts: true });
	}
});

test("an action named like a built-in property is treated as unknown", () => {
	for (const tool of ["note", "mail", "mailbox", "sandbox", "delegate", "desktop", "ask", "handover", "history_search", "agent", "bot"]) {
		for (const action of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
			expect(policyOf(tool).rule({ action }), `${tool}.${action}`).toEqual({ read: "untrusted", acts: true });
		}
	}
});
