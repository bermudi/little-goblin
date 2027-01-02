// Declared per-tool policy: one descriptor per tool, read by every consumer
// that used to match tool names against its own list (retry guard, script
// composition, guest filtering, taint marking, skill attribution, nested-call
// expansion). A new tool must add a row here — `TOOL_POLICY` is typed over
// `ToolName`, and src/agent/tools/mod.test.ts fails if a tool mounted by its
// fixture has no row (coverage is only the tools that fixture mounts).
//
// Unknown names (dynamic/foreign tools; none exist today) get CONSERVATIVE:
// replay-unsafe, untrusted, not scriptable, not offered to any guest.

import { z } from "zod";
import { isObject } from "../narrow.ts";
import { parsePublicLookupArgs } from "../public-brief.ts";
import type { ToolPolicyContext } from "../tool.ts";

export interface ToolPolicy {
	// "safe": a re-asked call after a crash/resume may simply execute again
	// (the observed value is only meaningful fresh). "unsafe": potentially
	// effectful — a historical execution refuses as an unowned repeat.
	replay: "safe" | "unsafe";
	// "untrusted": output carries remote content (taints a script's output).
	output: "trusted" | "untrusted";
	// Composes other tools; its output carries nested call records.
	composes: boolean;
	// Callable from inside a `script`.
	scriptable: boolean;
	command: boolean;
	approvable?: boolean;
	alwaysApprove?: boolean;
	ownChatDelivery?: boolean;
	// Mounted for the sandboxed guest persona (the sandbox ruling: search only).
	guestSandbox: boolean;
	// Mounted on guest-channel turns for a non-sandbox persona.
	guestChannel: boolean;
	rule(input: unknown, context?: ToolPolicyContext): ToolRule;
}

export interface ToolRule {
	read: "none" | "untrusted" | "lookup";
	acts: boolean;
}

const NONE: ToolRule = { read: "none", acts: false };
const FAIL_CLOSED: ToolRule = { read: "untrusted", acts: true };
const actionInput = z.object({ action: z.string().min(1) }).passthrough();

const fixedRule = (rule: ToolRule) => (_input: unknown): ToolRule => rule;
const actionRule = (
	actions: Record<string, ToolRule>,
	fallback: ToolRule = FAIL_CLOSED,
) => (input: unknown): ToolRule => {
	const parsed = actionInput.safeParse(input);
	if (!parsed.success) return FAIL_CLOSED;
	return (Object.hasOwn(actions, parsed.data.action) ? actions[parsed.data.action] : undefined) ?? fallback;
};
const sourceLookup: ToolRule = { read: "lookup", acts: false };
const untrustedRead: ToolRule = { read: "untrusted", acts: false };
const action: ToolRule = { read: "none", acts: true };
const boundedOutsideAction: ToolRule = { read: "untrusted", acts: true };

export const CONSERVATIVE_POLICY: ToolPolicy = {
	replay: "unsafe",
	output: "untrusted",
	composes: false,
	scriptable: false,
	command: false,
	guestSandbox: false,
	guestChannel: false,
	rule: () => FAIL_CLOSED,
};

const BASE: ToolPolicy = {
	replay: "unsafe",
	output: "trusted",
	composes: false,
	scriptable: false,
	command: false,
	guestSandbox: false,
	guestChannel: true,
	rule: () => FAIL_CLOSED,
};

const P = (over: Partial<ToolPolicy>): ToolPolicy => ({ ...BASE, ...over });

export const TOOL_NAMES = [
	"read_file",
	"write_file",
	"edit_file",
	"bash",
	"speak",
	"transcribe",
	"vision",
	"generate_image",
	"program",
	"bot",
	"watch",
	"post",
	"shape",
	"delegate",
	"mail",
	"mailbox",
	"send_file",
	"artifact",
	"memory_search",
	"memory_reflect",
	"fetch",
	"search",
	"web_search",
	"history_search",
	"note",
	"sandbox",
	"desktop",
	"hand",
	"hand_screen",
	"ui",
	"ask",
	"request_secret",
	"handover",
	"script",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const PUBLIC_TOOL_NAMES = ["search", "fetch"] as const satisfies readonly ToolName[];

export const TOOL_POLICY: Record<ToolName, ToolPolicy> = {
	read_file: P({ scriptable: true, rule: fixedRule(sourceLookup) }),
	write_file: P({ scriptable: true, rule: fixedRule(action) }),
	edit_file: P({ scriptable: true, rule: fixedRule(action) }),
	bash: P({
		scriptable: true, composes: true, approvable: false,
		rule: fixedRule(boundedOutsideAction),
	}),
	speak: P({ guestChannel: false, command: true, approvable: false, rule: fixedRule(action) }),
	transcribe: P({
		scriptable: true, command: true,
		rule: (_input, context) => ({ read: "untrusted", acts: context?.destination !== "local" }),
	}),
	vision: P({
		rule: (_input, context) => ({ read: "untrusted", acts: context?.destination !== "local" }),
	}),
	generate_image: P({ guestChannel: false, approvable: false, rule: fixedRule(action) }),
	program: P({
		guestChannel: false, command: true, approvable: false,
		rule: (input, context) => {
			const parsed = z.object({
				action: z.enum(["list", "create", "update", "delete", "toggle", "hook", "review", "withdraw", "report"]),
			}).passthrough().safeParse(input);
			if (!parsed.success) return FAIL_CLOSED;
			if (parsed.data.action === "list") return untrustedRead;
			if (parsed.data.action === "withdraw") return NONE;
			if (parsed.data.action === "report") return "message" in parsed.data ? action : NONE;
			if (
				(parsed.data.action === "create" || parsed.data.action === "update") &&
				context?.approvalOnly === true
			) return NONE;
			return action;
		},
	}),
	bot: P({ guestChannel: false, approvable: false, rule: actionRule({ propose: NONE }) }),
	watch: P({
		command: true,
		rule: (input) => {
			const parsed = actionInput.safeParse(input);
			if (!parsed.success) return FAIL_CLOSED;
			if (parsed.data.action === "list") return untrustedRead;
			if (parsed.data.action === "cancel") return action;
			if (parsed.data.action === "add") {
				const details = z.object({ at: z.string().optional(), cron: z.string().optional() }).passthrough().safeParse(input);
				return details.success && (details.data.at !== undefined || details.data.cron !== undefined) ? action : boundedOutsideAction;
			}
			return FAIL_CLOSED;
		},
	}),
	post: P({ guestChannel: false, command: true, rule: fixedRule(action) }),
	shape: P({
		guestChannel: false, approvable: false,
		rule: actionRule({ list: sourceLookup, read: sourceLookup, create: action, update: action }),
	}),
	delegate: P({
		guestChannel: false,
		rule: actionRule({
			start: action,
			list: untrustedRead,
			read: untrustedRead,
			send: action,
			answer: action,
			stop: action,
		}),
	}),
	mail: P({ guestChannel: false, command: true, approvable: false, rule: actionRule({ send: NONE, cancel: NONE, waiting: untrustedRead }) }),
	mailbox: P({
		guestChannel: false, output: "untrusted",
		rule: actionRule({
			search: untrustedRead,
			read: untrustedRead,
			watch: action,
			draft: NONE,
			cancel: NONE,
			waiting: untrustedRead,
		}),
	}),
	send_file: P({
		guestChannel: false, approvable: false, ownChatDelivery: true,
		rule: fixedRule(action),
	}),
	artifact: P({ scriptable: true, rule: fixedRule(action) }),
	memory_search: P({
		replay: "safe", scriptable: true, guestChannel: false, command: true,
		rule: (_input, context) => context?.destination === "local"
			? sourceLookup
			: { read: "untrusted", acts: true },
	}),
	memory_reflect: P({
		guestChannel: false, command: true,
		rule: (_input, context) => context?.destination === "local"
			? untrustedRead
			: { read: "untrusted", acts: true },
	}),
	fetch: P({ output: "untrusted", scriptable: true, rule: fixedRule(boundedOutsideAction) }),
	search: P({ output: "untrusted", scriptable: true, guestSandbox: true, rule: fixedRule(boundedOutsideAction) }),
	// Provider-executed (codex hosted search): the model runs it, so a script
	// cannot call it; guests keep it exactly like local search.
	web_search: P({ output: "untrusted", guestSandbox: true, rule: fixedRule(untrustedRead) }),
	history_search: P({
		replay: "safe", scriptable: true, guestChannel: false, command: true,
		rule: actionRule({ search: sourceLookup, days: sourceLookup, context: sourceLookup }),
	}),
	note: P({
		guestChannel: false, command: true,
		rule: actionRule({
			list: sourceLookup, read: sourceLookup, history: sourceLookup, diff: sourceLookup,
			create: action, append: action, replace: action, replace_range: action,
			archive: action, restore: action,
		}),
	}),
	sandbox: P({
		scriptable: true,
		rule: actionRule({
			exec: boundedOutsideAction,
			import: action,
			export: action,
			network: action,
			reset: action,
		}),
	}),
	desktop: P({
		guestChannel: false,
		rule: actionRule({
			list: NONE, shot: untrustedRead,
			new: action, claim: action, release: action, handoff: action, reserve: action,
			network: action, import: action, export: action, destroy: action,
		}),
	}),
	hand: P({
		guestChannel: false,
		approvable: false,
		output: "untrusted",
		rule: actionRule({
			list: NONE,
			run: boundedOutsideAction,
			get: boundedOutsideAction,
			put: action,
		}),
	}),
	hand_screen: P({
		guestChannel: false,
		approvable: false,
		output: "untrusted",
		rule: actionRule({
			start: action,
			look: untrustedRead,
			act: action,
			end: NONE,
		}),
	}),
	ui: P({ approvable: false, rule: fixedRule(action) }),
	ask: P({
		guestChannel: false, approvable: false,
		rule: actionRule({ open: action, list: untrustedRead, close: action }),
	}),
	request_secret: P({ guestChannel: false, approvable: false, rule: fixedRule(action) }),
	handover: P({
		guestChannel: false, approvable: false, rule: actionRule({ list: NONE, send: action }),
	}),
	script: P({ composes: true, rule: fixedRule(NONE) }),
};

const agentRule = actionRule({
	list: untrustedRead,
	read: untrustedRead,
	spawn: action,
	send: action,
	stop: action,
});

const publicLookupRule = (input: unknown): ToolRule => parsePublicLookupArgs(input).ok ? action : NONE;

export const EXTRA_POLICY: Record<string, ToolPolicy> = {
	public_lookup: P({
		guestChannel: false,
		guestSandbox: false,
		alwaysApprove: true,
		rule: publicLookupRule,
	}),
	agent: P({ guestChannel: false, approvable: false, rule: agentRule }),
	inspect: P({ rule: fixedRule(untrustedRead) }),
	act: P({ approvable: false, rule: fixedRule(action) }),
	launch: P({ approvable: false, rule: fixedRule(action) }),
	screenshot: P({ rule: fixedRule(untrustedRead) }),
	ask_operator: P({ rule: fixedRule(NONE) }),
	request_login: P({ rule: fixedRule(NONE) }),
};

function isToolName(name: string): name is ToolName {
	return Object.hasOwn(TOOL_POLICY, name);
}

export function policyOf(name: string): ToolPolicy {
	if (isToolName(name)) return TOOL_POLICY[name];
	return (Object.hasOwn(EXTRA_POLICY, name) ? EXTRA_POLICY[name] : undefined) ?? CONSERVATIVE_POLICY;
}

const OMITTED = "[omitted]";

function carriesMail(name: string, text: string): boolean {
	if (name === "mail" || name === "mailbox") return true;
	return (name === "bash" || name === "script") && /\bgoblin\b.*\bmail\b/.test(text.replace(/\\+[nrt]/g, " "));
}

const SCREEN_LOG_ACTIONS = new Set(["start", "look", "act", "end"]);
const SCREEN_LOG_INPUTS = new Set(["click", "move", "drag", "scroll", "type", "key", "wait"]);

function screenLogArgument(input: unknown): string {
	if (!isObject(input)) return OMITTED;
	const known = (names: ReadonlySet<string>, value: unknown) =>
		typeof value === "string" && names.has(value) ? value : undefined;
	return JSON.stringify({
		action: known(SCREEN_LOG_ACTIONS, input.action),
		input: isObject(input.input) ? known(SCREEN_LOG_INPUTS, input.input.type) : undefined,
	});
}

export function toolLogArgument(name: string, input: unknown): string {
	if (name === "hand_screen") return screenLogArgument(input);
	const text = JSON.stringify(input ?? null);
	return carriesMail(name, text) ? OMITTED : text.slice(0, 200);
}

export function rejectedCallLogError(name: string, input: unknown, errorText: string): string {
	return name === "hand_screen" || carriesMail(name, JSON.stringify(input ?? null)) ? OMITTED : errorText.slice(0, 300);
}
