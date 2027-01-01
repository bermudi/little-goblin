import { expect, test } from "bun:test";
import { CONSERVATIVE_POLICY, EXTRA_POLICY, TOOL_NAMES, TOOL_POLICY, policyOf, rejectedCallLogError, toolLogArgument } from "./tool-policy.ts";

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
			"hand",
			"hand_screen",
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
			"shape",
			"speak",
		].sort(),
	);
	expect(names((p) => p.output === "untrusted")).toEqual(["fetch", "hand", "hand_screen", "mailbox", "search", "web_search"]);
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
	expect(policyOf("hand_screen").rule({ action: "look" })).toEqual({
		read: "untrusted",
		acts: false,
	});
	expect(policyOf("hand_screen").rule({ action: "start" })).toEqual({ read: "none", acts: true });
	expect(policyOf("hand_screen").rule({ action: "act" })).toEqual({ read: "none", acts: true });
	expect(policyOf("hand_screen").rule({ action: "end" })).toEqual({ read: "none", acts: false });
	expect(policyOf("hand_screen").rule({ action: "unknown" })).toEqual({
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
		{ tool: "hand", actions: ["list", "run", "put", "get"] },
		{ tool: "handover", actions: ["list", "send"] },
		{ tool: "history_search", actions: ["search", "days", "context"] },
		{ tool: "mail", actions: ["send"] },
		{ tool: "mailbox", actions: ["search", "read", "watch", "draft"] },
		{ tool: "note", actions: ["list", "read", "create", "append", "replace", "replace_range", "history", "diff"] },
		{ tool: "program", actions: ["list", "create", "update", "delete", "toggle", "hook", "review", "report"] },
		{ tool: "sandbox", actions: ["exec", "import", "export", "network", "reset"] },
		{ tool: "shape", actions: ["list", "read", "create", "update"] },
		{ tool: "watch", actions: ["add", "list", "cancel"] },
	];

	for (const { tool, actions } of cases) {
		for (const action of actions) {
			const input = { action };
			const rule = policyOf(tool).rule(input);
			const shouldBeMixed =
				(tool === "watch" && action === "add") ||
				(tool === "sandbox" && action === "exec") ||
				(tool === "hand" && (action === "run" || action === "get"));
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

const acting = { read: "none", acts: true } as const;
const reading = { read: "untrusted", acts: false } as const;

test("an action named like a built-in property is treated as unknown", () => {
	for (const tool of ["note", "mail", "mailbox", "sandbox", "delegate", "desktop", "hand", "ask", "handover", "history_search", "agent", "bot", "shape"]) {
		for (const action of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
			expect(policyOf(tool).rule({ action }), `${tool}.${action}`).toEqual({ read: "untrusted", acts: true });
		}
	}
});

test("input that is not an action object is treated as risky", () => {
	for (const input of ["list", null, [], {}, { action: 1 }]) {
		expect(policyOf("note").rule(input)).toEqual({ read: "untrusted", acts: true });
	}
});

test("every call that changes something counts as acting", () => {
	const plain = ["edit_file", "write_file", "speak", "generate_image", "send_file", "artifact", "post", "ui", "request_secret"];
	for (const tool of plain) expect(policyOf(tool).rule({}), tool).toEqual(acting);
	const byAction = {
		note: ["create", "append", "replace", "replace_range", "archive", "restore"],
		watch: ["cancel"],
		handover: ["send"],
		shape: ["create", "update"],
		sandbox: ["import", "export", "network", "reset"],
		desktop: ["new", "claim", "release", "handoff", "reserve", "network", "import", "export", "destroy"],
		hand: ["put"],
	};
	for (const [tool, actions] of Object.entries(byAction)) {
		for (const action of actions) expect(policyOf(tool).rule({ action }), `${tool}.${action}`).toEqual(acting);
	}
});

test("every call that brings in outside words marks the chat", () => {
	expect(policyOf("web_search").rule({})).toEqual(reading);
	expect(policyOf("desktop").rule({ action: "shot" })).toEqual(reading);
	expect(policyOf("mail").rule({ action: "waiting" })).toEqual(reading);
	expect(policyOf("mailbox").rule({ action: "waiting" })).toEqual(reading);
});

test("these calls can not be filed for approval once the chat is marked", () => {
	const unfiled = [
		...TOOL_NAMES.filter((n) => TOOL_POLICY[n].approvable === false),
		...Object.keys(EXTRA_POLICY).filter((n) => policyOf(n).approvable === false),
	].sort();
	expect(unfiled).toEqual(
		["act", "agent", "ask", "bash", "bot", "generate_image", "hand", "hand_screen", "handover", "launch", "mail", "program", "request_secret", "send_file", "shape", "speak", "ui"],
	);
});

test.each([
	["the mail tool", "mail", { action: "send", to: ["a@example.com"], subject: "S", body: "private words" }],
	["bash", "bash", { command: "cd /tmp\ngoblin mail send --to a@example.com --body 'private words'" }],
	["bash with the command split over lines", "bash", { command: "goblin \\\nmail send --to a@example.com --body 'private words'" }],
	["a script", "script", { code: "await tools.bash({ command: \"goblin mail send --body 'private words'\" })" }],
])("the log keeps nothing of a draft written through %s", (_name, tool, input) => {
	expect(toolLogArgument(tool, input)).toBe("[omitted]");
});

test("the log keeps the short line of a shell command that writes no mail", () => {
	for (const command of ["goblin note list", "gws gmail list", "ls mail"]) {
		expect(toolLogArgument("bash", { command })).toBe(JSON.stringify({ command }));
	}
});

test("the log keeps the kind of a screen action and nothing else", () => {
	const input = { action: "act", hand: "desk", observation_id: "o1", input: { type: "type", text: "private words" } };
	expect(toolLogArgument("hand_screen", input)).toBe('{"action":"act","input":"type"}');
	expect(toolLogArgument("hand_screen", { action: "start", hand: "desk", reason: "private words" })).toBe('{"action":"start"}');
	expect(toolLogArgument("hand_screen", { action: "private words" })).toBe("{}");
	expect(toolLogArgument("hand_screen", { action: "secret", input: { type: "secret" } })).toBe("{}");
	expect(rejectedCallLogError("hand_screen", input, "bad private words")).toBe("[omitted]");
});

test("the log keeps a short line per call and nothing of the mailbox", () => {
	expect(toolLogArgument("mailbox", { action: "read", id: "private" })).toBe("[omitted]");
	expect(toolLogArgument("fetch", { url: "u".repeat(500) })).toHaveLength(200);
	expect(toolLogArgument("fetch", undefined)).toBe("null");
});
