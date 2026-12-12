// Declared per-tool policy: one descriptor per tool, read by every consumer
// that used to match tool names against its own list (retry guard, script
// composition, guest filtering, taint marking, skill attribution, nested-call
// expansion). A new tool must add a row here — `TOOL_POLICY` is typed over
// `ToolName`, and src/agent/tools/mod.test.ts fails if a tool mounted by its
// fixture has no row (coverage is only the tools that fixture mounts).
//
// Unknown names (dynamic/foreign tools; none exist today) get CONSERVATIVE:
// replay-unsafe, untrusted, not scriptable, not offered to any guest.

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
	// Mounted for the sandboxed guest persona (the sandbox ruling: search only).
	guestSandbox: boolean;
	// Mounted on guest-channel turns for a non-sandbox persona.
	guestChannel: boolean;
}

export const CONSERVATIVE_POLICY: ToolPolicy = {
	replay: "unsafe",
	output: "untrusted",
	composes: false,
	scriptable: false,
	command: false,
	guestSandbox: false,
	guestChannel: false,
};

const BASE: ToolPolicy = {
	replay: "unsafe",
	output: "trusted",
	composes: false,
	scriptable: false,
	command: false,
	guestSandbox: false,
	guestChannel: true,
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
	"ui",
	"ask",
	"request_secret",
	"handover",
	"script",
	"pass_fill",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_POLICY: Record<ToolName, ToolPolicy> = {
	read_file: P({ scriptable: true }),
	write_file: P({ scriptable: true }),
	edit_file: P({ scriptable: true }),
	bash: P({ scriptable: true, composes: true }),
	speak: P({ guestChannel: false, command: true }),
	transcribe: P({ scriptable: true, command: true }),
	vision: P({}),
	generate_image: P({ guestChannel: false }),
	program: P({ guestChannel: false, command: true }),
	bot: P({ guestChannel: false }),
	watch: P({ command: true }),
	post: P({ guestChannel: false, command: true }),
	delegate: P({ guestChannel: false }),
	mail: P({ guestChannel: false, command: true }),
	mailbox: P({ guestChannel: false, output: "untrusted" }),
	send_file: P({ guestChannel: false }),
	artifact: P({ scriptable: true }),
	memory_search: P({ replay: "safe", scriptable: true, guestChannel: false, command: true }),
	memory_reflect: P({ guestChannel: false, command: true }),
	fetch: P({ output: "untrusted", scriptable: true }),
	search: P({ output: "untrusted", scriptable: true, guestSandbox: true }),
	// Provider-executed (codex hosted search): the model runs it, so a script
	// cannot call it; guests keep it exactly like local search.
	web_search: P({ output: "untrusted", guestSandbox: true }),
	history_search: P({ replay: "safe", scriptable: true, guestChannel: false, command: true }),
	note: P({ guestChannel: false, command: true }),
	sandbox: P({ scriptable: true }),
	desktop: P({ guestChannel: false }),
	ui: P({}),
	ask: P({ guestChannel: false }),
	request_secret: P({ guestChannel: false }),
	handover: P({ guestChannel: false }),
	script: P({ composes: true }),
	pass_fill: P({ guestChannel: false }),
};

export function policyOf(name: string): ToolPolicy {
	return Object.hasOwn(TOOL_POLICY, name) ? TOOL_POLICY[name as ToolName] : CONSERVATIVE_POLICY;
}

export function toolLogArgument(name: string, input: unknown): string {
	return name === "mailbox" ? "[omitted]" : JSON.stringify(input ?? null).slice(0, 200);
}
