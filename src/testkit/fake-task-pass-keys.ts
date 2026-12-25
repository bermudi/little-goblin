#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTaskWrapKey } from "./prepare-fake-task-pass.ts";

const state = process.env.GOBLIN_HOME === undefined ? process.cwd() : join(process.env.GOBLIN_HOME, "state");
const session = join(state, "pass-cli-task");
const ledger = join(state, "fake-pass-keys-ledger.log");
const args = Bun.argv.slice(2);
appendFileSync(ledger, JSON.stringify({
	argv: args,
	goblinHome: "GOBLIN_HOME" in process.env,
	protonPass: Object.keys(process.env).some((key) => key.startsWith("PROTON_PASS_")),
}) + "\n");
if (args.join(" ") === "login goblin-task" && "GOBLIN_HOME" in process.env) {
	mkdirSync(session, { recursive: true, mode: 0o700 });
	if (!existsSync(join(session, fakeTaskWrapKey))) {
		writeFileSync(join(session, fakeTaskWrapKey), randomBytes(32), { mode: 0o600, flag: "wx" });
	}
	rmSync(join(session, ".ended"), { force: true });
	process.exit(0);
}
process.exit(1);
