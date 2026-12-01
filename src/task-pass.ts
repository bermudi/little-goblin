import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { deadline } from "./timing.ts";

const passId = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);
export const taskVaultShareId = passId;

const agentInfo = z.object({ personal_access_token_name: z.literal("[Agent] goblin-dev") });

export interface TaskPass {
	prepare(shareId: string): Promise<{
		create(title: string, value: string): Promise<string | null>;
	} | null>;
}

export function makeTaskPass(stateDir: string): TaskPass {
	const sessionDir = join(stateDir, "pass-cli-key-form");
	async function run(args: string[], stdin?: string): Promise<string | null> {
		const env: Record<string, string> = { PROTON_PASS_SESSION_DIR: sessionDir };
		for (const key of ["HOME", "PATH", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_DATA_HOME"]) {
			const value = process.env[key];
			if (value !== undefined) env[key] = value;
		}
		if (stdin !== undefined) env.PROTON_PASS_AGENT_REASON = "Save an API key submitted by the operator in the Goblin app";
		using limit = deadline(20_000);
		try {
			const child = Bun.spawn(["pass-cli", ...args], {
				cwd: stateDir,
				env,
				stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
				stdout: "pipe",
				stderr: "ignore",
				signal: limit.signal,
				killSignal: "SIGKILL",
			});
			const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			return code === 0 && !limit.expired() ? output : null;
		} catch {
			return null;
		}
	}
	return {
		async prepare(shareId) {
			if (!passId.safeParse(shareId).success) return null;
			try {
				const session = lstatSync(sessionDir);
				if (!session.isDirectory() || session.uid !== process.getuid?.() || (session.mode & 0o077) !== 0) return null;
				const info = await run(["info", "--output", "json"]);
				if (info === null || !agentInfo.safeParse(JSON.parse(info)).success) return null;
			} catch {
				return null;
			}
			return {
				async create(title, value) {
					const result = await run(
						["item", "create", "custom", "--share-id", shareId, "--from-template", "-"],
						JSON.stringify({ title, extra_fields: [{ kind: "hidden", title: "api_key", value }] }),
					);
					const item = passId.safeParse(result?.trim());
					if (!item.success || item.data === value.trim()) return null;
					return `pass://${shareId}/${item.data}/api_key`;
				},
			};
		},
	};
}
