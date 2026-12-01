#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const share = "verify-share-1011";
const item = "verify-item-1011";
const state = process.cwd();
const log = join(state, "fake-task-pass.log");
const modePath = join(state, "fake-task-pass-mode");
const mode = existsSync(modePath) ? readFileSync(modePath, "utf8").trim() : "";
const args = Bun.argv.slice(2);

if (process.env.PROTON_PASS_SESSION_DIR !== join(state, "pass-cli-key-form")) process.exit(15);
if (Object.keys(process.env).some((key) => key.startsWith("PROTON_PASS_") &&
	key !== "PROTON_PASS_SESSION_DIR" && key !== "PROTON_PASS_AGENT_REASON")) process.exit(16);
if (args.join(" ") === "info --output json") {
	appendFileSync(log, "info\n");
	process.stdout.write(JSON.stringify({
		personal_access_token_name: mode === "owner" ? "goblin-dev" :
			mode === "other" ? "[Agent] another-agent" : "[Agent] goblin-dev",
	}));
	process.exit(0);
}
if (args.join(" ") !== `item create custom --share-id ${share} --from-template -` ||
	!process.env.PROTON_PASS_AGENT_REASON?.startsWith("Save an API key submitted")) process.exit(17);
const input = z.strictObject({
	title: z.string().min(1),
	extra_fields: z.tuple([z.strictObject({
		kind: z.literal("hidden"), title: z.literal("api_key"), value: z.string().min(1),
	})]),
}).safeParse(JSON.parse(await Bun.stdin.text()));
if (!input.success) process.exit(18);
appendFileSync(log, `create ${input.data.title}\n`);
const value = input.data.extra_fields[0].value;
if (mode === "failed") {
	process.stderr.write(value);
	process.stdout.write(value);
	process.exit(19);
}
if (mode === "echo") process.stdout.write(value);
else process.stdout.write(`${item}\n`);
