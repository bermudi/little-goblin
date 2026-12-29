// Boot-pinned config keys: these blocks bind at boot — adapters,
// endpoints, auth refs and pool limits are one snapshot — so a mid-run
// change is a warn + restart, never a hot-apply. One comparison serves
// the config-write log warns and the status card's restart hints.

import type { ConfigRef } from "./config.ts";
import type { Config } from "./config-schema.ts";
import { log, setLogLevel } from "./log.ts";

export interface BootPins {
	memory: Config["memory"];
	// Resolved auth name — the appToken name, not the secret.
	appToken: string | undefined;
	telegramEnabled: boolean;
	apiRoot: Config["telegram"]["apiRoot"];
	delegation: Config["delegation"];
	desktops: Config["desktops"];
	hands: Config["hands"];
	// Bun.serve binds the port once at boot — a mid-run edit rewrites the
	// file and applies nothing, so it warns like the other pins.
	http: Config["http"];
	reviewer: Config["reviewer"];
	system1: Config["system1"];
}

const eq = (a: unknown, b: unknown): boolean =>
	JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function bootPinnedDiffs(pins: BootPins, cur: Config): string[] {
	const diffs: string[] = [];
	if (!eq(cur.memory, pins.memory)) diffs.push("memory");
	if (cur.appToken !== pins.appToken) diffs.push("appToken");
	if (cur.telegram.enabled !== pins.telegramEnabled) diffs.push("telegram.enabled");
	if (cur.telegram.apiRoot !== pins.apiRoot) diffs.push("telegram.apiRoot");
	if (!eq(cur.delegation, pins.delegation)) diffs.push("delegation");
	if (!eq(cur.desktops, pins.desktops)) diffs.push("desktops");
	if (!eq(cur.hands, pins.hands)) diffs.push("hands");
	if (!eq(cur.http, pins.http)) diffs.push("http");
	if (!eq(cur.reviewer, pins.reviewer)) diffs.push("reviewer");
	if (!eq(cur.system1, pins.system1)) diffs.push("system1");
	return diffs;
}

// Warn-line labels for the diff keys — the diff returns bare keys; the
// log line names the block.
const PIN_LABEL: Record<string, string> = {
	memory: "memory config",
	delegation: "delegation config",
	desktops: "desktops config",
	hands: "hands config",
	http: "http config",
	reviewer: "reviewer config",
	system1: "system1 config",
};

export const sandboxConfigured = (c: Config): boolean => typeof c.sandbox === "object";

// ---------- the post-write reconcile ----------

// One post-write path for every config door: hot-apply what's live,
// warn on what's boot-pinned. Search/transcription flips redraw the
// registered tool set — a cache boundary — so each flip gets its own
// log line; the sandbox flip warns about stranded containers (a removed
// block can't reap them).
export interface ConfigWriteDeps {
	configRef: ConfigRef;
	// Boot snapshot — the flip baselines and the pin diffs read against it.
	boot: Config;
	pins: BootPins;
	syncMenuButton(): void;
	warnStrandedSandboxes(): void;
}

export interface ConfigWrite {
	onConfigWritten(): void;
	restartHints: () => string[];
}

export function wireConfigWrite(deps: ConfigWriteDeps): ConfigWrite {
	const { configRef, boot, pins } = deps;
	let searchInSet = boot.search !== undefined;
	let transcribeInSet = boot.transcription !== undefined;
	let sandboxInSet = sandboxConfigured(boot);
	return {
		onConfigWritten() {
			const cur = configRef.current;
			setLogLevel(cur.logLevel);
			deps.syncMenuButton();
			const searchNow = cur.search !== undefined;
			if (searchNow !== searchInSet) {
				log.info(
					searchNow
						? "search tool enabled — joins the set next turn"
						: "search tool disabled — leaves the set next turn",
				);
				searchInSet = searchNow;
			}
			const transcribeNow = cur.transcription !== undefined;
			if (transcribeNow !== transcribeInSet) {
				log.info(
					transcribeNow
						? "transcribe tool enabled — joins the set next turn"
						: "transcribe tool disabled — leaves the set next turn",
				);
				transcribeInSet = transcribeNow;
			}
			const sandboxNow = sandboxConfigured(cur);
			if (sandboxInSet && !sandboxNow) deps.warnStrandedSandboxes();
			sandboxInSet = sandboxNow;
			// Memory is a boot-time snapshot (queue rows bind to the
			// endpoint+bank hash); delegation and desktops are boot-frozen
			// adapters and pool limits. Reviewer wiring (including presence,
			// gate thresholds and evidence limits) is also boot-bound — a
			// save never creates, replaces or removes the running reviewer.
			// All are warned by the shared pin diff.
			for (const key of bootPinnedDiffs(pins, cur)) {
				log.warn(`${PIN_LABEL[key] ?? key} changed — restart to apply`);
			}
		},
		restartHints: () => bootPinnedDiffs(pins, configRef.current),
	};
}
