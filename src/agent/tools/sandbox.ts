import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { readImport, resolveExport, writeExportBytes } from "../../box-files.ts";
import { imageRefSchema } from "../../config-schema.ts";
import { BoundaryError } from "../../boundary-error.ts";
import { SandboxError } from "../../sandboxes.ts";
import type { Sandboxes } from "../../sandboxes.ts";
import { truncateTail } from "./truncate.ts";
import { isErrno } from "../../errno.ts";
import { errorMessage } from "../../narrow.ts";

const MAX_OUTPUT = 100 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

export interface SandboxToolDeps {
	conversation: string;
	workspace: string;
	sandboxes: Sandboxes;
}

const execSchema = z.object({
	action: z.literal("exec"),
	command: z.string().min(1),
	timeout_ms: z.number().int().positive().optional(),
});
const importSchema = z.object({
	action: z.literal("import"),
	from: z.string().min(1),
	to: z.string().min(1),
});
const exportSchema = z.object({
	action: z.literal("export"),
	from: z.string().min(1),
	to: z.string().min(1).optional(),
});
const networkSchema = z.object({
	action: z.literal("network"),
	enabled: z.boolean(),
});
const resetSchema = z.object({
	action: z.literal("reset"),
	image: imageRefSchema.optional(),
});

const actionSchema = z.discriminatedUnion("action", [
	execSchema,
	importSchema,
	exportSchema,
	networkSchema,
	resetSchema,
]);

export const sandboxInputSchema = z
	.object({
		action: z.enum(["exec", "import", "export", "network", "reset"]),
		command: execSchema.shape.command.optional(),
		timeout_ms: execSchema.shape.timeout_ms,
		from: importSchema.shape.from.optional(),
		to: importSchema.shape.to.optional(),
		enabled: networkSchema.shape.enabled.optional(),
		image: resetSchema.shape.image,
	})
	.superRefine((value, ctx) => {
		const result = actionSchema.safeParse(value);
		if (!result.success)
			for (const issue of result.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
			}
	});

export const sandboxTool = (deps: SandboxToolDeps) =>
	defineTool({
		description:
			"Run things in a disposable Linux sandbox — one container per conversation, kept until reset or idle. This is NOT the host: nothing here touches the operator's machine, files, or services, and no host filesystem is shared — files cross only via import/export. You are root inside. The default image is alpine (apk add to install). Network is OFF until enabled; when on, the sandbox reaches the internet AND the operator's LAN/tailnet — the pattern for untrusted code is: enable → download → disable → run it. exec runs /bin/sh -c; state (installed packages, files under /work and everywhere) persists between calls until reset or the idle reap.",
		input: sandboxInputSchema,
		execute: async (raw, context) => {
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const where =
					issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
				return {
					error: `invalid arguments — ${where}${issue?.message ?? "does not match any action"}`,
				};
			}
			const input = parsed.data;
			context.abortSignal?.throwIfAborted();
			const conv = deps.conversation;
			try {
				switch (input.action) {
					case "exec": {
						const exec = deps.sandboxes.execNetworkOff;
						if (exec === undefined) {
							return { error: "this call's effects can't be bounded; the operator must do it" };
						}
						const { result, note } = await exec.call(deps.sandboxes, conv, input.command, {
							timeoutMs: Math.min(input.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
							maxOutput: MAX_OUTPUT,
							...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
						});
						context?.noteRead?.({ trust: "untrusted", origins: ["sandbox"] });
						const combined = result.stdout + result.stderr;
						const tail = truncateTail(combined, MAX_OUTPUT);
						const truncated = result.truncated || tail.truncated;
						return {
							exit_code: result.timedOut ? null : result.exitCode,
							timed_out: result.timedOut || undefined,
							truncated: truncated || undefined,
							output: tail.content,
							...(note !== undefined ? { note } : {}),
						};
					}
					case "import": {
						const stage = await mkdtemp(join(tmpdir(), "goblin-sbx-imp-"));
						try {
							context.abortSignal?.throwIfAborted();
							const source = readImport(deps.workspace, input.from);
							if ("error" in source) return { error: `import ${source.error}` };
							const staged = join(stage, basename(source.path));
							await writeFile(staged, source.data);
							const { note } = await deps.sandboxes.cpIn(conv, staged, input.to, {
								...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
							});
							return { imported: input.to, ...(note !== undefined ? { note } : {}) };
						} finally {
							await rm(stage, { recursive: true, force: true });
						}
					}
					case "export": {
						const rel = input.to ?? join("sandbox-out", basename(input.from));
						const early = resolveExport(deps.workspace, rel);
						if ("error" in early) return { error: early.error };
						const { data, note } = await deps.sandboxes.catFile(conv, input.from, {
							...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
						});
						context.abortSignal?.throwIfAborted();
						const written = writeExportBytes(deps.workspace, rel, data);
						if ("error" in written) return { error: written.error };
						return {
							exported: rel,
							bytes: data.byteLength,
							...(note !== undefined ? { note } : {}),
						};
					}
					case "network": {
						const { note } = await deps.sandboxes.setNetwork(conv, input.enabled, {
							...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
						});
						return {
							enabled: input.enabled,
							...(input.enabled
								? {
										warning:
											"network on — the sandbox can now reach the internet AND the operator's LAN/tailnet; disable it before running downloaded code",
									}
								: {}),
							...(note !== undefined ? { note } : {}),
						};
					}
					case "reset": {
						const { note } = await deps.sandboxes.reset(conv, input.image, {
							...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
						});
						return { reset: true, ...(note !== undefined ? { note } : {}) };
					}
				}
			} catch (err) {
				if (err instanceof BoundaryError) {
					return { error: `${err.kind} ${err.boundary} error${err.kind === "transient" ? " (retry may succeed)" : ""}: ${err.message}` };
				}
				if (err instanceof SandboxError) {
					return { error: err.message };
				}
				const code = isErrno(err) ? err.code : undefined;
				if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR" || code === "ENOTEMPTY") {
					return { error: errorMessage(err) };
				}
				throw err;
			}
		},
	});
