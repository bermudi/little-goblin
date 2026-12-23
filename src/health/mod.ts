import { resolve } from "node:path";
import { authCheck, cacheContracts, configCheck, operatorIds } from "./config-auth.ts";
import { providerReadiness } from "./providers.ts";
import { installation } from "./installation.ts";
import { snapshots } from "./keys.ts";
import { memory } from "./memory.ts";
import { desktopImage, sandbox } from "./sandbox.ts";
import { t3Health } from "./t3.ts";
import { capacity, healthReportSchema } from './shared.ts';
import type { HealthReport, ProbeContext } from './shared.ts';
import { sqlite } from "./sqlite.ts";
import { workspace } from "./workspace.ts";

export async function runHealth(options: {
	home: string;
	checkout: string;
	phase: "preflight" | "installed";
	signal?: AbortSignal;
	probe?: Pick<ProbeContext, "processGroup">;
	t3Runner?: Parameters<typeof t3Health>[4];
}): Promise<HealthReport> {
	const home = resolve(options.home),
		checkout = resolve(options.checkout);
	const checkedAt = new Date().toISOString();
	const config = configCheck(home);
	const auth = authCheck(home, config.config);
	const local = [
		config.finding,
		operatorIds(config.config, home),
		cacheContracts(config.config, home),
		...auth.findings,
		...providerReadiness(config.config, auth.names),
		...workspace(home, options.phase),
		capacity(home, "storage.home", `caller-home:${home}`),
	];
	const probe: ProbeContext = {
		...options.probe,
		...(options.signal ? { signal: options.signal } : {}),
	};
	const [db, install, keys, mem, sbx, desk, t3] = await Promise.all([
		sqlite(home, options.phase, probe, config.config),
		installation(checkout, options.phase, probe, config.config?.delegation !== undefined, home),
		snapshots(auth.profiles, options.phase, probe, auth.blocked),
		memory(config.config, checkout, options.phase, probe),
		sandbox(config.config, probe),
		desktopImage(config.config, probe),
		t3Health(config.config, home, options.phase, probe, options.t3Runner),
	]);
	return healthReportSchema.parse({
		version: 1,
		checkedAt,
		phase: options.phase,
		target: { home, checkout },
		results: [...local, ...db, ...install, ...keys, ...mem, ...sbx, ...desk, t3],
	});
}
