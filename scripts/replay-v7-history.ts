// One-shot migration check (run manually): replays every conversation's
// stored UIMessage history through the v7 SDK read path — history() →
// convertToModelMessages (plus validateUIMessages for the strict pass).
// Refuses to run while goblin.service is active: the copy below is a
// raw cpSync, and a raw copy taken across a WAL checkpoint can tear the
// database (docs/operations.md → Backups). Stop the unit first — on a
// stopped unit the copy reads the service's own files without opening
// them, and the copy is what gets opened.

import { convertToModelMessages, safeValidateUIMessages } from "ai";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { paths } from "../src/home-layout.ts";
import { openStore } from "../src/conversation.ts";
import { boundedRun, spawnProc } from "../src/proc.ts";

const live = paths.db();
// Anything but a clean stop refuses: `failed` and `activating` units
// come back (Restart=on-failure), and an unreportable state proves
// nothing. Only `inactive` is a stopped service.
let state: string;
try {
	const proc = spawnProc(
		["systemctl", "--user", "is-active", "goblin.service"],
		resolve(import.meta.dir, ".."),
	);
	const result = await boundedRun(proc, { timeoutMs: 5000, maxOutput: 64 * 1024 });
	state = result.stdout.trim();
} catch (error) {
	process.stderr.write(`replay-v7-history: cannot verify goblin.service is stopped: ${String(error)}\n`);
	process.exit(2);
}
if (state !== "inactive") {
	process.stderr.write(
		`replay-v7-history: goblin.service is ${state === "" ? "unreportable" : state} — stop it first; a raw copy taken while it runs can tear the database (docs/operations.md → Backups)\n`,
	);
	process.exit(2);
}
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
	process.on(signal, () => {
		rmSync(dir, { recursive: true, force: true });
		process.exit(code);
	});
}
const dir = mkdtempSync(join(tmpdir(), "goblin-replay-"));
let messages = 0;
let failures = 0;
let ids: string[] = [];
try {
	for (const suffix of ["", "-wal", "-shm"]) {
		try {
			cpSync(live + suffix, join(dir, "db.sqlite" + suffix));
		} catch (err) {
			if (suffix !== "" && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw new Error(`cannot copy ${live + suffix} for history replay: ${String(err)}`, {
				cause: err,
			});
		}
	}
	const store = openStore(join(dir, "db.sqlite"));
	ids = store.db
		.query<{ id: string }, []>("SELECT id FROM conversations")
		.all()
		.map((r) => r.id);

	for (const id of ids) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		const history = store.history(id);
		messages += history.length;
		// The strict pass goblin never called on v5 — cheap to prove now.
		const validated = await safeValidateUIMessages({ messages: history });
		if (!validated.success) {
			failures++;
			process.stderr.write(`[strict] ${id}: ${validated.error.message.slice(0, 200)}\n`);
			continue;
		}
		try {
			// The exact shape the turn loop sends (runtime.ts): tools omitted
			// here differ only by tool-part validation, covered by the suite.
			const model = await convertToModelMessages(validated.data, {
				ignoreIncompleteToolCalls: true,
			});
			process.stdout.write(`ok ${id}: ${history.length} ui → ${model.length} model messages\n`);
		} catch (err) {
			failures++;
			process.stderr.write(`[convert] ${id}: ${String(err).slice(0, 300)}\n`);
		}
	}
	store.close();
} finally {
	rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(`\n${ids.length} conversations, ${messages} messages, ${failures} failures\n`);
process.exit(failures > 0 ? 1 : 0);
