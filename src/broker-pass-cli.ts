import { join } from "node:path";
import { z } from "zod";
import type { PassOperation } from "./pass-broker.ts";
import { within } from "./timing.ts";

const info = z.object({ personal_access_token_name: z.literal("[Agent] goblin-broker") });

export function brokerPassCli(
	home: string,
	executable: string,
	{ operationTimeoutSeconds = 120, stateLockFd }: { operationTimeoutSeconds?: number; stateLockFd?: number } = {},
) {
	const env = {
		HOME: home,
		PATH: "/usr/bin:/bin",
		PROTON_PASS_SESSION_DIR: join(home, ".goblin-pass", "session"),
		...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
	};
	return {
		async ready() {
			const child = Bun.spawn([executable, "info", "--output", "json"], {
				env, cwd: home, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10000,
			});
			const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			if (code !== 0) return false;
			try {
				return info.safeParse(JSON.parse(output)).success;
			} catch {
				return false;
			}
		},
		async run(op: PassOperation) {
			const child = Bun.spawn([
				process.execPath, "--no-env-file", import.meta.path,
				String(operationTimeoutSeconds * 1_000), executable, "run", "--", ...op.command,
			], {
				env: {
					...env,
					PROTON_PASS_AGENT_REASON: "Goblin approved operation " + op.name,
					GOBLIN_SECRET: `pass://${op.share}/${op.item}/${op.field}`,
				},
				cwd: home,
				detached: true,
				stdio: ["ignore", "ignore", "ignore", ...(stateLockFd === undefined ? [] : [stateLockFd])],
			});
			return await child.exited === 0;
		},
	};
}

if (import.meta.main) {
	const [timeout, ...argv] = process.argv.slice(2);
	const timeoutMs = z.coerce.number().int().positive().max(120_000).parse(timeout);
	const command = z.tuple([z.string().startsWith("/")], z.string()).parse(argv);
	const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const result = await within(child.exited, timeoutMs);
	process.exitCode = result.kind === "settled" && result.value === 0 ? 0 : 1;
	if (result.kind === "timeout") process.kill(-process.pid, "SIGKILL");
}
