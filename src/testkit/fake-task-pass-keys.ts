#!/usr/bin/env bun
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const state = process.cwd();
const ledger = join(state, "fake-pass-keys-ledger.log");
const args = Bun.argv.slice(2);
appendFileSync(ledger, JSON.stringify({
	argv: args,
	goblinHome: "GOBLIN_HOME" in process.env,
	protonPass: Object.keys(process.env).some((key) => key.startsWith("PROTON_PASS_")),
}) + "\n");
if (args.join(" ") === "login goblin-task" && "GOBLIN_HOME" in process.env) {
	rmSync(join(state, "pass-cli-task", ".ended"), { force: true });
	process.exit(0);
}
process.exit(1);
