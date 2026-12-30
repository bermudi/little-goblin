import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { exportBytes, readImport, resolveImport } from "../../box-files.ts";
import {
	HAND_DEFAULT_TIMEOUT_MS,
	HAND_MAX_TIMEOUT_MS,
	handNameSchema,
} from "../../hand-protocol.ts";
import { HandCallError } from "../../hands.ts";
import type { HandRunResult, Hands } from "../../hands.ts";
import { paths } from "../../home-layout.ts";
import { log } from "../../log.ts";
import { defineTool } from "../../tool.ts";
import { truncatedFooter, trySpill, windowText } from "./truncate.ts";

const OUTPUT_BUDGET = 15_000;

export interface HandToolDeps {
	workspace: string;
	hands: Hands;
}

const listSchema = z.object({ action: z.literal("list") });
const runSchema = z.object({
	action: z.literal("run"),
	hand: handNameSchema,
	command: z.string().min(1),
	timeout_ms: z.number().int().positive().optional(),
});
const putSchema = z.object({
	action: z.literal("put"),
	hand: handNameSchema,
	from: z.string().min(1),
	to: z.string().min(1),
});
const getSchema = z.object({
	action: z.literal("get"),
	hand: handNameSchema,
	from: z.string().min(1),
	to: z.string().min(1).optional(),
});

const actionSchema = z.discriminatedUnion("action", [
	listSchema,
	runSchema,
	putSchema,
	getSchema,
]);

export const handInputSchema = z
	.object({
		action: z.enum(["list", "run", "put", "get"]),
		hand: handNameSchema.optional(),
		command: z.string().min(1).optional(),
		timeout_ms: z.number().int().positive().optional(),
		from: z.string().min(1).optional(),
		to: z.string().min(1).optional(),
	})
	.superRefine((value, ctx) => {
		const result = actionSchema.safeParse(value);
		if (!result.success) {
			for (const issue of result.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
			}
		}
	});

const HAND_TOOL_DESCRIPTION =
	"Run commands and move files on the operator's other computers through an installed hand. Use PowerShell on Windows hands: commands run as the operator's normal user with no administrator rights, and file work is done with commands (put copies a workspace file to a path on the hand, get copies a hand file into the workspace, and run executes a command in the user's home directory). list shows each hand, its system and whether it is online; relative paths and ~ start at the user's home directory. A run whose connection drops may have run and must not be blindly repeated. On Windows exit_code 0 does not prove success: a PowerShell cmdlet that fails prints its error in output and the script goes on, so read output, or add -ErrorAction Stop to make a failure stop the command with exit_code 1. To see or control the screen use hand_screen, never a command.";

function splitRemoteBase(path: string): string | null {
	const parts = path.split(/[\\/]+/).filter((part) => part.length > 0);
	const last = parts.at(-1);
	return last === undefined ? null : last;
}

function knownOs(os: string): "windows" | "macos" | "linux" | "unknown" {
	if (/^win/i.test(os)) return "windows";
	if (/^(darwin|mac)/i.test(os)) return "macos";
	return /^linux/i.test(os) ? "linux" : "unknown";
}

function handErrorText(action: "list" | "run" | "put" | "get", err: HandCallError): string {
	if (action === "run" && err.code === "connection-lost") {
		return "the connection to the hand was lost while the command was running — the command may have run and must not be blindly repeated";
	}
	if (action === "run" && err.code === "timeout") {
		return `${err.message} — the command may have run and must not be blindly repeated`;
	}
	if ((action === "put" || action === "get") && err.code === "connection-lost") {
		return "the connection to the hand was lost during the file transfer — the file may have moved; check the hand before retrying";
	}
	return err.message;
}

function formatRun(result: HandRunResult, limitMs: number): {
	exit_code: number | null;
	timed_out: true | undefined;
	truncated: true | undefined;
	output: string;
} {
	let output = result.output;
	let truncated = result.truncated !== null;
	if (output.length > OUTPUT_BUDGET) {
		const window = windowText(output, OUTPUT_BUDGET, 0.25).window;
		const file = trySpill(paths.bashcache(), output);
		if (file !== null) {
			log.info("hand output spilled", {
				file,
				chars: output.length,
				captureCut: result.truncated,
			});
		}
		output = window + truncatedFooter(file, output.length, { text: output, pageWithBash: true });
		truncated = true;
	}
	if (result.truncated === "cap") {
		output +=
			"\n\n[the hand cut off output at its 4 MiB capture cap — the output above is incomplete. Send large output to a file and read parts of it.]";
	} else if (result.truncated === "pipe-held") {
		output +=
			"\n\n[a process the command started still held its output open, so later output is not captured and that process may still be running. To keep a background job's output, redirect it to a file.]";
	}
	if (result.timedOut) {
		output += `\n\n[the command was stopped after ${limitMs / 1000} s, its time limit. For longer work pass timeout_ms (at most ${HAND_MAX_TIMEOUT_MS}), or start it in the background with its output in a file and check that file.]`;
	}
	return {
		exit_code: result.timedOut ? null : result.exitCode,
		timed_out: result.timedOut || undefined,
		truncated: truncated || undefined,
		output,
	};
}

export const handTool = (deps: HandToolDeps) =>
	defineTool({
		description: HAND_TOOL_DESCRIPTION,
		input: handInputSchema,
		execute: async (raw, context) => {
			const { abortSignal } = context;
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success) {
				return {
					error: `invalid hand call: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
				};
			}
			const input = parsed.data;
			const options = abortSignal === undefined ? undefined : { signal: abortSignal };
			try {
				switch (input.action) {
					case "list":
						return {
							hands: deps.hands
								.list()
								.map((hand) => ({ name: hand.name, os: knownOs(hand.os), online: hand.online })),
						};
					case "run": {
						const limitMs = Math.min(
							input.timeout_ms ?? HAND_DEFAULT_TIMEOUT_MS,
							HAND_MAX_TIMEOUT_MS,
						);
						const result = await deps.hands.run(
							input.hand,
							input.command,
							input.timeout_ms,
							options,
						);
						return formatRun(result, limitMs);
					}
					case "put": {
						const source = resolveImport(deps.workspace, input.from);
						if ("error" in source) return { error: `put ${source.error}` };
						deps.hands.checkCopyRoom(source.bytes);
						const resolved = readImport(deps.workspace, input.from);
						if ("error" in resolved) return { error: `put ${resolved.error}` };
						await deps.hands.put(input.hand, input.to, resolved.data, options);
						return { path: input.to, bytes: resolved.data.byteLength };
					}
					case "get": {
						const remoteBase = splitRemoteBase(input.from);
						const rel = input.to ?? (remoteBase === null ? null : join("hand-in", remoteBase));
						if (rel === null) {
							return { error: "get needs a file name in from" };
						}
						const data = await deps.hands.get(input.hand, input.from, options);
						const out = exportBytes(deps.workspace, dirname(rel), basename(rel), data);
						if ("error" in out) return { error: `get ${out.error}` };
						return { path: out.rel, bytes: data.byteLength };
					}
				}
			} catch (err) {
				if (err instanceof HandCallError) {
					if (err.code === "hand-error") context.noteRead?.({ trust: "untrusted", origins: ["hand"] });
					return { error: handErrorText(input.action, err) };
				}
				throw err;
			}
		},
	});
