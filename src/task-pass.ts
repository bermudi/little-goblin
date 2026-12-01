import { lstatSync, type Stats } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { log } from "./log.ts";
import { deadline } from "./timing.ts";

const passId = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);
export const taskVaultShareId = passId;

const agentInfo = z.object({ personal_access_token_name: z.literal("[Agent] goblin-dev") });

type Failure =
	| "invalid-share-id" | "session-stat-failed" | "session-not-directory" | "session-owner-mismatch" | "session-not-private"
	| "spawn-failed" | "timed-out" | "nonzero-exit" | "read-or-wait-failed"
	| "invalid-json" | "wrong-agent" | "invalid-item-id";

function errnoCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined;
	return Object.hasOwn(constants.errno, error.code) ? error.code : undefined;
}

function failed(
	operation: "prepare" | "info" | "create",
	reason: Failure,
	detail?: { code?: string | undefined; exitCode?: number },
): null {
	log.warn("task secret Pass boundary failed", { operation, reason, ...detail });
	return null;
}

export interface TaskPass {
	prepare(shareId: string): Promise<{
		create(title: string, value: string): Promise<string | null>;
	} | null>;
}

export function makeTaskPass(stateDir: string): TaskPass {
	const sessionDir = join(stateDir, "pass-cli-key-form");
	async function run(operation: "info" | "create", args: string[], stdin?: string): Promise<string | null> {
		const env: Record<string, string> = { PROTON_PASS_SESSION_DIR: sessionDir };
		for (const key of ["HOME", "PATH", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_DATA_HOME"]) {
			const value = process.env[key];
			if (value !== undefined) env[key] = value;
		}
		if (stdin !== undefined) env.PROTON_PASS_AGENT_REASON = "Save an API key submitted by the operator in the Goblin app";
		using limit = deadline(20_000);
		let child: Bun.Subprocess<"ignore" | Blob, "pipe", "ignore">;
		try {
			child = Bun.spawn(["pass-cli", ...args], {
				cwd: stateDir,
				env,
				stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
				stdout: "pipe",
				stderr: "ignore",
				signal: limit.signal,
				killSignal: "SIGKILL",
			});
		} catch (error) {
			return failed(operation, "spawn-failed", { code: errnoCode(error) });
		}
		try {
			const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			if (limit.expired()) return failed(operation, "timed-out");
			if (code !== 0) return failed(operation, "nonzero-exit", { exitCode: code });
			return output;
		} catch (error) {
			return limit.expired() ? failed(operation, "timed-out")
				: failed(operation, "read-or-wait-failed", { code: errnoCode(error) });
		}
	}
	return {
		async prepare(shareId) {
			if (!passId.safeParse(shareId).success) return failed("prepare", "invalid-share-id");
			let session: Stats;
			try {
				session = lstatSync(sessionDir);
			} catch (error) {
				return failed("prepare", "session-stat-failed", { code: errnoCode(error) });
			}
			if (!session.isDirectory()) return failed("prepare", "session-not-directory");
			if (session.uid !== process.getuid?.()) return failed("prepare", "session-owner-mismatch");
			if ((session.mode & 0o077) !== 0) return failed("prepare", "session-not-private");
			const output = await run("info", ["info", "--output", "json"]);
			if (output === null) return null;
			let info: unknown;
			try {
				info = JSON.parse(output);
			} catch {
				return failed("info", "invalid-json");
			}
			if (!agentInfo.safeParse(info).success) return failed("info", "wrong-agent");
			return {
				async create(title, value) {
					const result = await run(
						"create",
						["item", "create", "custom", "--share-id", shareId, "--from-template", "-"],
						JSON.stringify({ title, extra_fields: [{ kind: "hidden", title: "api_key", value }] }),
					);
					if (result === null) return null;
					const item = passId.safeParse(result.trim());
					if (!item.success || item.data === value.trim()) return failed("create", "invalid-item-id");
					return `pass://${shareId}/${item.data}/api_key`;
				},
			};
		},
	};
}
