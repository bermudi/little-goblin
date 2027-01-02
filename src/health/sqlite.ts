import { statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config-schema.ts";
import { sqliteProbeSchema } from "../health-sqlite.ts";
import { command, failure, ProbeError, result } from './shared.ts';
import type { HealthReport, HealthResult, ProbeContext } from './shared.ts';

// Feature tables join the expectation only while their config block
// exists — delegations needs `delegation`, memory_outage needs
// `memory`, and the telegram channel tables need the boot-pinned
// `telegram.enabled` (startBot, which creates them, is gated on it).
export function expectedTables(config: Config | undefined): string[] {
	const boot = [
		"projects",
		"notes",
		"note_versions",
		"notes_fts",
		"notes_word_fts",
		"events_fts",
		"events_word_fts",
		"memory_outbox",
		"memory_blocked_notices",
		"memory_contexts",
		"memory_suppressions",
		"memory_destinations",
		"programs",
		"program_proposals",
		"mail_outbox",
		"sandboxes",
		"tg_pings",
		"model_cache_calls",
		"event_projections",
		"app_push_subscriptions",
		"app_push_deliveries",
		"app_push_notices",
		"app_android_push_devices",
		"app_android_push_deliveries",
		"turn_runs",
		"turn_tool_calls",
		"app_pending_input",
		"context_windows",
		"context_window_state",
		"conversation_epoch_hwm",
		"work_events",
		"wake_deliveries",
		"wake_events",
		"skill_sources",
		"cache_pruning_suspensions",
		"action_requests",
		"agent_children",
		"app_roll_highwater",
		"app_rolls",
		"ask_dismissals",
		"asks",
		"boot_notices",
		"boot_rings",
		"input_stops",
		"bot_chats",
		"bot_proposals",
		"bots",
		"chat_note_pin_deliveries",
		"chat_note_pins",
		"claude_sessions",
		"compactions",
		"conversations",
		"dm_roll_highwater",
		"dm_rolls",
		"events",
		"handover_calls",
		"handover_chains",
		"journal_opens",
		"last_turn_tools",
		"mailbox_watches",
		"memory_recall_state",
		"note_edits",
		"posts",
		"program_run_alerts",
		"program_runs",
		"project_retirements",
		"prompt_snapshots",
		"public_grants",
		"raw_tool_results",
		"repeating_reminders",
		"self_wakes",
		"reply_ratings",
		"shape_images",
		"shapes",
		"smtp_outbox",
		"source_records",
		"task_secret_requests",
		"telegram_deliveries",
		"watches",
	];
	if (config?.telegram.enabled) boot.push("tg_inbox", "tg_inbox_archives", "guest_dedup");
	if (config?.delegation !== undefined) boot.push("delegations");
	if (config?.memory !== undefined) boot.push("memory_outage");
	return boot;
}

export async function sqlite(
	home: string,
	phase: HealthReport["phase"],
	probe: ProbeContext = {},
	config?: Config,
): Promise<HealthResult[]> {
	const start = performance.now(),
		scope = `caller-home:${home};diagnostic-revision`,
		id = "sqlite";
	if (phase === "preflight")
		return [
			result(
				id,
				scope,
				"skip",
				"Database and additive schema initialized at first boot; not required preflight",
				start,
			),
			result("sqlite.subsystems", scope, "skip", "Blocked by sqlite", start),
		];
	try {
		const path = join(home, "state/goblin.sqlite");
		if (!statSync(path).isFile()) throw new ProbeError("not-regular-file");
		const raw = await command(
			[
				process.execPath,
				"--no-install",
				join(import.meta.dir, "..", "health-sqlite.ts"),
				path,
				JSON.stringify(expectedTables(config)),
			],
			5000,
			probe,
		);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ProbeError("invalid-worker-JSON");
		}
		const report = sqliteProbeSchema.safeParse(parsed);
		if (!report.success) throw new ProbeError("invalid-worker-schema");
		const base = result(
			id,
			scope,
			report.data.status,
			report.data.category === "compatible"
				? "Read-only WAL-aware quick_check and required base structure compatible with diagnostic revision; installed revision unverified; SHM bookkeeping permitted"
				: `Diagnostic-revision compatibility/integrity: ${report.data.category}; not a claim of installed-schema corruption`,
			start,
		);
		if (report.data.status !== "pass")
			return [base, result("sqlite.subsystems", scope, "skip", "Blocked by sqlite", start)];
		const missing = report.data.missingExpected ?? [];
		return [
			base,
			result(
				"sqlite.subsystems",
				scope,
				missing.length ? "warn" : "pass",
				missing.length
					? `Boot-created subsystem tables absent under this diagnostic revision's expectations: ${missing.join(", ")} — the expected list tracks the diagnostic revision, so a store predating it is the ordinary explanation; next boot creates them. Absence alone is not evidence of corruption or store loss`
					: "All expected subsystem tables present; row contents unverified",
				start,
			),
		];
	} catch (error) {
		return [
			failure(id, scope, error, start, "Read-only SQLite worker"),
			result("sqlite.subsystems", scope, "skip", "Blocked by sqlite", start),
		];
	}
}
