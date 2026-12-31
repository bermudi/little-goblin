import { join } from "node:path";
import { z } from "zod";
import type { PassOperation } from "./pass-broker.ts";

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
				"/usr/bin/timeout", "--signal=KILL", `${operationTimeoutSeconds}s`, executable, "run", "--", ...op.command,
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
