#!/usr/bin/env bun
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { fakeTaskShare, fakeTaskWrapKey } from "./prepare-fake-task-pass.ts";

const state = process.env.GOBLIN_HOME === undefined ? process.cwd() : join(process.env.GOBLIN_HOME, "state");
const session = join(state, "pass-cli-task");
const log = join(state, "fake-task-pass.log");
const modePath = join(state, "fake-task-pass-mode");
const mode = existsSync(modePath) ? readFileSync(modePath, "utf8").trim() : "";
const args = Bun.argv.slice(2);
const ref = new RegExp(`^pass://${fakeTaskShare}/([A-Za-z0-9_-]{16,256}={0,2})/api_key$`);
const wrapKey = () => readFileSync(join(session, fakeTaskWrapKey));
const itemPath = (id: string) => join(session, `item-${id}`);

function run(command: string[]): number {
	if (mode === "owner" || mode === "other" || !process.env.PROTON_PASS_AGENT_REASON?.trim()) return 20;
	const env = { ...process.env };
	const values = new Set<string>();
	try {
		for (const [name, candidate] of Object.entries(env)) {
			if (!candidate?.startsWith("pass://")) continue;
			const id = ref.exec(candidate)?.[1];
			if (id === undefined) return 21;
			const stored = readFileSync(itemPath(id));
			const decipher = createDecipheriv("aes-256-gcm", wrapKey(), stored.subarray(0, 12));
			decipher.setAuthTag(stored.subarray(12, 28));
			const value = Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]).toString("utf8");
			if (value.length === 0) return 21;
			env[name] = value;
			values.add(value);
		}
		appendFileSync(log, "run\n");
		const result = Bun.spawnSync(command, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const maskOrder = [...values].sort((a, b) => b.length - a.length);
		const mask = (text: string) => {
			for (const value of maskOrder) text = text.replaceAll(value, "[REDACTED]");
			return text;
		};
		process.stdout.write(mask(result.stdout.toString("utf8")));
		process.stderr.write(mask(result.stderr.toString("utf8")));
		return result.exitCode ?? 1;
	} catch {
		return 21;
	}
}

async function main(): Promise<number> {
	if (process.env.PROTON_PASS_SESSION_DIR !== session) return 15;
	if (Object.keys(process.env).some((key) => key.startsWith("PROTON_PASS_") &&
		key !== "PROTON_PASS_SESSION_DIR" && key !== "PROTON_PASS_AGENT_REASON")) return 16;
	const plainInfo = args.join(" ") === "info";
	if (plainInfo || args.join(" ") === "info --output json") {
		appendFileSync(log, "info\n");
		if (existsSync(join(session, ".ended")) || !existsSync(join(session, fakeTaskWrapKey))) return 14;
		const name = mode === "owner" ? "goblin-dev" : mode === "other" ? "[Agent] another-agent" : "[Agent] goblin-dev";
		process.stdout.write(plainInfo ? `Personal Access Token: ${name}\n` : JSON.stringify({ personal_access_token_name: name }));
		return 0;
	}
	if (args.join(" ") === `item list --share-id ${fakeTaskShare} --filter-type custom --filter-state active --output json`) {
		if (!process.env.PROTON_PASS_AGENT_REASON?.trim()) return 20;
		appendFileSync(log, "list\n");
		const items = readdirSync(session).filter((name) => name.startsWith("title-")).map((name) => ({
			id: name.slice(6), share_id: fakeTaskShare, item_type: "custom", title: readFileSync(join(session, name), "utf8"),
		}));
		process.stdout.write(JSON.stringify({ items }));
		return 0;
	}
	if (args[0] === "run" && args[1] === "--" && args.length > 2) return run(args.slice(2));
	if (args.join(" ") !== `item create custom --share-id ${fakeTaskShare} --from-template -` ||
		!process.env.PROTON_PASS_AGENT_REASON?.startsWith("Save an API key submitted")) return 17;
	const input = z.strictObject({
		title: z.string().min(1),
		extra_fields: z.tuple([z.strictObject({
			kind: z.literal("hidden"), title: z.literal("api_key"), value: z.string().min(1),
		})]),
	}).safeParse(JSON.parse(await Bun.stdin.text()));
	if (!input.success) return 18;
	appendFileSync(log, `create ${input.data.title}\n`);
	const value = input.data.extra_fields[0].value;
	if (mode === "failed") {
		process.stderr.write(value);
		process.stdout.write(value);
		return 19;
	}
	if (mode === "echo") {
		process.stdout.write(value);
		return 0;
	}
	const id = randomBytes(64).toString("base64url") + "==";
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", wrapKey(), iv);
	const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
	writeFileSync(itemPath(id), Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600, flag: "wx" });
	writeFileSync(join(session, `title-${id}`), input.data.title, { mode: 0o600, flag: "wx" });
	process.stdout.write(`${id}\n`);
	return 0;
}

process.exitCode = await main().catch(() => 18);
