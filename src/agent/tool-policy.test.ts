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
			"pass_fill",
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

test("unknown (dynamic) tools get the conservative default", () => {
	expect(policyOf("mcp__x")).toEqual(CONSERVATIVE_POLICY);
	expect(policyOf("toString")).toEqual(CONSERVATIVE_POLICY);
});
