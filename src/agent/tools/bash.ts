import { z } from "zod";
import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, relative, sep } from "node:path";
import { defineTool } from "../../tool.ts";
import { boundedRun, spawnProc } from "../../proc.ts";
import type { BoundedProc } from "../../proc.ts";
import { paths } from "../../home-layout.ts";
import { log } from "../../log.ts";
import { skillNameSchema } from "../../skill-provenance.ts";
import { truncatedFooter, trySpill, windowText } from "./truncate.ts";
import { commandBindingFor, commandRuntime } from "./goblin-channel.ts";
import { TOOL_NAMES, policyOf } from "../tool-policy.ts";
import { isErrno } from "../../errno.ts";
import { errorMessage } from "../../narrow.ts";

export const MAX_CAPTURE = 4 * 1024 * 1024;
const OUTPUT_BUDGET = 15_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

export const BASH_FILE_WORK_DESCRIPTION =
	" It is also the file tool: read with cat or sed -n, and write or edit with heredocs, sed or a short script.";

const COMMAND_SENTENCE = ` Some of Goblin's tools run as commands here: ${TOOL_NAMES.filter((name) => policyOf(name).command).join(", ")}. \`goblin --help\` shows how to call them.`;

export interface SkillWrites {
	dirs: string[];
	conversation: string;
	record(skill: string): void;
	wroteByCall?(skill: string, dir: string): void;
}

type Fingerprint = string;

const isMissing = (err: unknown): boolean => isErrno(err) && err.code === "ENOENT";

async function skillSnapshot(dirs: string[]): Promise<Map<string, Fingerprint>> {
	const snapshot = new Map<string, Fingerprint>();
	for (const [dirIndex, dir] of dirs.entries()) {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch (err) {
			if (isMissing(err)) continue;
			throw err;
		}
		for (const name of names) {
			if (!skillNameSchema.safeParse(name).success) continue;
			const root = join(dir, name);
			try {
				if (!(await lstat(root)).isDirectory()) continue;
			} catch (err) {
				if (isMissing(err)) continue;
				throw err;
			}
			const files: [string, number, number][] = [];
			const walk = async (path: string): Promise<boolean> => {
				let entries: string[];
				try {
					entries = await readdir(path);
				} catch (err) {
					if (isMissing(err)) return false;
					throw err;
				}
				for (const entry of entries) {
					const abs = join(path, entry);
					let stat;
					try {
						stat = await lstat(abs);
					} catch (err) {
						if (isMissing(err)) continue;
						throw err;
					}
					if (stat.isSymbolicLink()) continue;
					const rel = relative(root, abs).split(sep).join("/");
					if (stat.isDirectory()) await walk(abs);
					else if (stat.isFile()) files.push([rel, stat.size, stat.mtimeMs]);
				}
				return true;
			};
			if (!(await walk(root))) continue;
			files.sort(([a], [b]) => a.localeCompare(b));
			snapshot.set(`${dirIndex}/${name}`, JSON.stringify(files));
		}
	}
	return snapshot;
}

function namesSkill(command: string, skill: string): boolean {
	return command.split(/[^a-z0-9-]+/i).includes(skill);
}

function recordSkillWrites(
	before: Map<string, Fingerprint>,
	after: Map<string, Fingerprint>,
	writes: SkillWrites,
	toolCallId: string,
	command: string,
): void {
	const names = new Set<string>();
	for (const [key, fingerprint] of after) {
		const previous = before.get(key);
		if (previous === fingerprint) continue;
		const slash = key.indexOf("/");
		const name = key.slice(slash + 1);
		const root = writes.dirs[Number(key.slice(0, slash))];
		if (root !== undefined && namesSkill(command, name)) writes.wroteByCall?.(name, join(root, name));
		if (previous === undefined && key.startsWith("0/")) continue;
		names.add(name);
	}
	for (const name of names) {
		try {
			writes.record(name);
			log.info("skill write attributed", { conversation: writes.conversation, tool: "bash", toolCallId, skill: name });
		} catch (err) {
			log.error("skill provenance record failed", err, { tool: "bash", toolCallId, skill: name });
		}
	}
}

function skillReadCandidates(command: string, cwd: string): string[] {
	const found = new Set<string>();
	for (const match of command.matchAll(/"([^"]*SKILL\.md)"|'([^']*SKILL\.md)'|[^\s'"`;|&<>()]*SKILL\.md/g)) {
		const candidate = match[1] ?? match[2] ?? match[0];
		const expanded = candidate.startsWith("~/") ? join(homedir(), candidate.slice(2)) : candidate;
		found.add(resolve(cwd, expanded));
	}
	return [...found];
}

export const bashTool = (
	cwd: string,
	descriptionCwd = cwd,
	hooks: {
		onRead?: (abs: string) => void;
		skillWrites?: SkillWrites;
		legacyFileTools?: boolean;
		commands?: boolean;
	} = {},
) => {
	const commands = hooks.commands === true;
	let bashToolRef: object;
	const tool = defineTool({
		description:
			(descriptionCwd === paths.workspace()
				? "Run a shell command in the deployment workspace — the fixed working directory shared by every conversation. Use `cd` inside the command to work elsewhere. Returns combined stdout/stderr and the exit code. For dependency health checks, run `../doctor --json`; diagnosis does not authorize repairs or restarts."
				: `Run a shell command in this conversation's working directory — the project directory the environment line names. Use \`cd\` inside the command to work elsewhere. Returns combined stdout/stderr and the exit code. For dependency health checks, run \`${paths.doctorShim()} --json\`; diagnosis does not authorize repairs or restarts.`) +
			(hooks.legacyFileTools === true ? "" : BASH_FILE_WORK_DESCRIPTION) +
			(commands ? COMMAND_SENTENCE : ""),
		input: z.object({
			command: z.string(),
			timeout_ms: z.number().int().positive().optional(),
		}),
		execute: async ({ command, timeout_ms }, options) => {
			const { abortSignal, toolCallId } = options;
			let before: Map<string, Fingerprint> | undefined;
			try {
				if (hooks.skillWrites !== undefined) before = await skillSnapshot(hooks.skillWrites.dirs);
			} catch (err) {
				log.error("skill write snapshot failed", err, { tool: "bash", toolCallId, phase: "before" });
			}
			if (abortSignal?.aborted === true) {
				log.info("bash cancelled before spawn", { toolCallId });
				return { error: "bash cancelled before starting" };
			}
			const binding = commands ? commandBindingFor(bashToolRef) : undefined;
			const nested = commands ? new AbortController() : undefined;
			const forwardAbort = (): void => nested?.abort(abortSignal?.reason);
			if (nested !== undefined) abortSignal?.addEventListener("abort", forwardAbort, { once: true });
			const runtime = commands
				? commandRuntime({
						tools: binding?.tools ?? {},
						dispatch: binding?.dispatch ?? (() => ({ error: "goblin command dispatch is not bound" })),
						toolCallId,
						context: options,
						...(binding?.conversation === undefined ? {} : { conversation: binding.conversation }),
						...(nested === undefined ? {} : { abortSignal: nested.signal }),
					})
				: undefined;
			let proc: Bun.ReadableSubprocess;
			try {
				proc = spawnProc(
					["/bin/bash", "-c", command],
					cwd,
					undefined,
					"new",
					runtime === undefined
						? undefined
						: (message: unknown, child: Bun.Subprocess) =>
								runtime.handle(message, (reply) => child.send(reply)),
					runtime?.env,
				);
			} catch (err) {
				abortSignal?.removeEventListener("abort", forwardAbort);
				runtime?.close();
				if (!existsSync(cwd)) {
					return { error: `the command did not run: the working folder ${cwd} does not exist. No command can run in this chat until it is back; tell the operator.` };
				}
				return { error: `spawn failed: ${errorMessage(err)}` };
			}
			const limitMs = Math.min(timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
			let result: BoundedProc;
			let finished = false;
			try {
				result = await boundedRun(proc, {
					timeoutMs: limitMs,
					maxOutput: MAX_CAPTURE,
					...(abortSignal ? { abortSignal } : {}),
				});
				finished = !result.timedOut && !result.killed;
			} finally {
				if (!finished) nested?.abort(new Error("bash call was killed or timed out"));
				try {
					if (runtime !== undefined) {
						await runtime.settle();
						proc.disconnect();
						runtime.close();
					}
				} finally {
					abortSignal?.removeEventListener("abort", forwardAbort);
				}
				if (before !== undefined && hooks.skillWrites !== undefined) {
					try {
						recordSkillWrites(before, await skillSnapshot(hooks.skillWrites.dirs), hooks.skillWrites, toolCallId, command);
					} catch (err) {
						log.error("skill write snapshot or record failed", err, { tool: "bash", toolCallId, phase: "after" });
					}
				}
			}
			if (hooks.onRead !== undefined) {
				for (const abs of skillReadCandidates(command, cwd)) {
					try {
						hooks.onRead(abs);
					} catch (err) {
						log.error("skill read record failed", err, { tool: "bash", toolCallId, path: abs });
					}
				}
			}
			const combined = result.stdout + result.stderr;
			let output = combined;
			let truncated = result.truncated;
			if (combined.length > OUTPUT_BUDGET) {
				const window = windowText(combined, OUTPUT_BUDGET, 0.25).window;
				const file = trySpill(paths.bashcache(), combined);
				if (file !== null) {
					log.info("bash output spilled", {
						file,
						chars: combined.length,
						captureCut: result.truncated,
					});
				}
				output = window + truncatedFooter(file, combined.length, { text: combined, pageWithBash: true });
				truncated = true;
			}
			if (result.outputCapped === true) {
				output +=
					"\n\n[the command printed more than the 4 MiB capture cap and was stopped — the output above and any saved file are incomplete. Send large output to a file and read parts of it.]";
			} else if (result.truncated) {
				output +=
					"\n\n[a process the command started still held its output open, so later output is not captured and that process may still be running. To keep a background job's output, redirect it to a file.]";
			}
			if (result.timedOut) {
				output += `\n\n[the command was stopped after ${limitMs / 1000} s, its time limit. For longer work pass timeout_ms (at most ${MAX_TIMEOUT_MS}), or start it in the background with its output in a file and check that file.]`;
			}
			return {
				exit_code: result.timedOut ? null : result.exitCode,
				timed_out: result.timedOut || undefined,
				truncated: truncated || undefined,
				output,
				...(runtime && runtime.outputCalls().length > 0 ? { calls: runtime.outputCalls() } : {}),
			};
		},
	});
	bashToolRef = tool;
	return tool;
};
