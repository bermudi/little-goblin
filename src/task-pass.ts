import { lstatSync, mkdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { constants } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { goblinHome } from "./goblin-home.ts";
import { log } from "./log.ts";
import { deadline } from "./timing.ts";

const passId = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);
export const taskVaultShareId = passId;

const agentInfo = z.object({ personal_access_token_name: z.literal("[Agent] goblin-dev") });

type Failure =
	| "invalid-share-id" | "session-stat-failed" | "session-create-failed" | "session-not-directory" | "session-owner-mismatch" | "session-not-private"
	| "spawn-failed" | "timed-out" | "nonzero-exit" | "read-or-wait-failed"
	| "invalid-json" | "wrong-agent" | "invalid-item-id"
	| "login-spawn-failed" | "login-timed-out" | "login-failed";

function errnoCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined;
	return Object.hasOwn(constants.errno, error.code) ? error.code : undefined;
}

function failed(
	operation: "prepare" | "info" | "create" | "login",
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
	const sessionDir = join(stateDir, "pass-cli-task");
	let loginFlight: Promise<boolean> | null = null;
	function childEnv(fixed: Record<string, string>, pass: string[] = []): Record<string, string> {
		const env: Record<string, string> = { ...fixed };
		for (const key of ["HOME", "PATH", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", ...pass]) {
			const value = process.env[key];
			if (value !== undefined) env[key] = value;
		}
		return env;
	}
	async function run(operation: "info" | "create", args: string[], stdin?: string): Promise<{ output: string } | { failure: Failure }> {
		const env = childEnv({ PROTON_PASS_SESSION_DIR: sessionDir });
		if (stdin !== undefined) env.PROTON_PASS_AGENT_REASON = "Save an API key submitted by the operator in the Goblin app";
		const fail = (reason: Failure, detail?: { code?: string | undefined; exitCode?: number }): { failure: Failure } => {
			failed(operation, reason, detail);
			return { failure: reason };
		};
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
			return fail("spawn-failed", { code: errnoCode(error) });
		}
		try {
			const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			if (limit.expired()) return fail("timed-out");
			if (code !== 0) return fail("nonzero-exit", { exitCode: code });
			return { output };
		} catch (error) {
			return limit.expired() ? fail("timed-out") : fail("read-or-wait-failed", { code: errnoCode(error) });
		}
	}
	async function login(): Promise<boolean> {
		const env = childEnv({ GOBLIN_HOME: goblinHome() }, ["XDG_CONFIG_HOME", "PASS_KEYS_CONFIG"]);
		using limit = deadline(60_000);
		let child: Bun.Subprocess;
		try {
			child = Bun.spawn(["pass-keys", "login", "goblin-task"], {
				cwd: stateDir, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
				signal: limit.signal, killSignal: "SIGKILL",
			});
		} catch (error) {
			failed("login", "login-spawn-failed", { code: errnoCode(error) });
			return false;
		}
		try {
			const code = await child.exited;
			if (limit.expired()) {
				failed("login", "login-timed-out");
				return false;
			}
			if (code !== 0) {
				failed("login", "login-failed", { exitCode: code ?? 0 });
				return false;
			}
			log.info("task Pass session renewed");
			return true;
		} catch (error) {
			failed("login", limit.expired() ? "login-timed-out" : "login-failed", { code: errnoCode(error) });
			return false;
		}
	}
	async function renew(): Promise<boolean> {
		if (loginFlight === null) {
			const flight = login();
			loginFlight = flight;
			void flight.finally(() => {
				if (loginFlight === flight) loginFlight = null;
			});
		}
		return loginFlight;
	}
	function sessionStat(): Stats | null {
		try {
			return lstatSync(sessionDir);
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") return failed("prepare", "session-stat-failed", { code: errnoCode(error) });
		}
		try {
			mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
			return lstatSync(sessionDir);
		} catch (error) {
			return failed("prepare", "session-create-failed", { code: errnoCode(error) });
		}
	}
	async function infoCheck(): Promise<"ok" | "renew" | "fail"> {
		const result = await run("info", ["info", "--output", "json"]);
		if ("failure" in result) return result.failure === "nonzero-exit" ? "renew" : "fail";
		let info: unknown;
		try {
			info = JSON.parse(result.output);
		} catch {
			failed("info", "invalid-json");
			return "fail";
		}
		if (!agentInfo.safeParse(info).success) {
			failed("info", "wrong-agent");
			return "renew";
		}
		return "ok";
	}
	return {
		async prepare(shareId) {
			if (!passId.safeParse(shareId).success) return failed("prepare", "invalid-share-id");
			const session = sessionStat();
			if (session === null) return null;
			if (!session.isDirectory()) return failed("prepare", "session-not-directory");
			if (session.uid !== process.getuid?.()) return failed("prepare", "session-owner-mismatch");
			if ((session.mode & 0o077) !== 0) return failed("prepare", "session-not-private");
			const check = await infoCheck();
			if (check === "fail") return null;
			if (check === "renew") {
				if (!(await renew())) return null;
				if ((await infoCheck()) !== "ok") return null;
			}
			return {
				async create(title, value) {
					const result = await run(
						"create",
						["item", "create", "custom", "--share-id", shareId, "--from-template", "-"],
						JSON.stringify({ title, extra_fields: [{ kind: "hidden", title: "api_key", value }] }),
					);
					if ("failure" in result) return null;
					const item = passId.safeParse(result.output.trim());
					if (!item.success || item.data === value.trim()) return failed("create", "invalid-item-id");
					return `pass://${shareId}/${item.data}/api_key`;
				},
			};
		},
	};
}
