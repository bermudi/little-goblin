#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const state = process.cwd();
const session = join(state, "pass-cli-task");
const args = Bun.argv.slice(2);
const modePath = join(state, "fake-pass-mode");
const itemsPath = join(state, "fake-pass-items.json");
const argvLog = join(state, "fake-pass-argv.log");
const createdLog = join(state, "fake-pass-created.jsonl");

function fail(message: string, code: number): never {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

function mode(): string {
	return existsSync(modePath) ? readFileSync(modePath, "utf8").trim() : "";
}

function items(): Array<Record<string, unknown>> {
	if (!existsSync(itemsPath)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(itemsPath, "utf8"));
	} catch {
		fail(`${itemsPath} is not valid JSON`, 65);
	}
	if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "object" || item === null || Array.isArray(item))) {
		fail(`${itemsPath} must be a JSON array of items`, 65);
	}
	return parsed as Array<Record<string, unknown>>;
}

function stringField(item: Record<string, unknown>, key: string): string | undefined {
	const value = item[key];
	return typeof value === "string" ? value : undefined;
}

function shareOf(item: Record<string, unknown>): string {
	return stringField(item, "share_id") ?? "verify-share-1011";
}

function publicItem(item: Record<string, unknown>): Record<string, unknown> {
	const urls = Array.isArray(item["urls"]) ? item["urls"].filter((url) => typeof url === "string") : [];
	return {
		share_id: shareOf(item),
		id: stringField(item, "id") ?? "",
		title: stringField(item, "title") ?? "",
		username: stringField(item, "username") ?? "",
		urls,
		has_totp: item["has_totp"] === true || typeof item["totp"] === "string",
	};
}

function refItem(ref: string): { share: string; id: string; field?: string } | null {
	const parsed = /^pass:\/\/([A-Za-z0-9_-]{16,256})\/([A-Za-z0-9_-]{16,256})(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(ref);
	if (parsed === null) return null;
	const share = parsed[1];
	const id = parsed[2];
	const field = parsed[3];
	if (share === undefined || id === undefined) return null;
	return field === undefined ? { share, id } : { share, id, field };
}

function findItem(share: string, id: string): Record<string, unknown> | undefined {
	return items().find((candidate) => stringField(candidate, "id") === id && shareOf(candidate) === share);
}

if (process.env.PROTON_PASS_SESSION_DIR !== session) fail("wrong task session directory", 15);
const extraPassEnv = Object.keys(process.env).filter(
	(key) => key.startsWith("PROTON_PASS_") && key !== "PROTON_PASS_SESSION_DIR" && key !== "PROTON_PASS_AGENT_REASON",
);
if (extraPassEnv.length > 0) fail(`unexpected PROTON_PASS environment: ${extraPassEnv.join(", ")}`, 16);

appendFileSync(argvLog, `${JSON.stringify(args)}\n`);

const joined = args.join(" ");
if (joined === "info --output json") {
	process.stdout.write(`${JSON.stringify({ personal_access_token_name: "[Agent] goblin-dev" })}\n`);
	process.exit(0);
}

if (joined === "item list --filter-type login --output json") {
	if (mode() === "list-fail") fail("forced list failure", 5);
	process.stdout.write(`${JSON.stringify(items().map(publicItem))}\n`);
	process.exit(0);
}

if (args[0] === "item" && args[1] === "view" && args.length === 3) {
	const ref = refItem(args[2] ?? "");
	if (ref === null || ref.field === undefined) fail("invalid login ref", 2);
	const item = findItem(ref.share, ref.id);
	if (item === undefined) fail("unknown login", 4);
	if (ref.field === "urls") {
		const urls = Array.isArray(item["urls"]) ? item["urls"].filter((url) => typeof url === "string") : [];
		process.stdout.write(`${(urls as string[]).join("\n")}\n`);
		process.exit(0);
	}
	const value = stringField(item, ref.field);
	if (value === undefined) fail(`unknown field ${ref.field}`, 4);
	process.stdout.write(`${value}\n`);
	process.exit(0);
}

if (args[0] === "item" && args[1] === "totp" && args.length === 3) {
	const ref = refItem(args[2] ?? "");
	if (ref === null || ref.field !== undefined) fail("invalid login ref", 2);
	const item = findItem(ref.share, ref.id);
	if (item === undefined) fail("unknown login", 4);
	const code = stringField(item, "totp") ?? (item["has_totp"] === true ? "482915" : undefined);
	if (code === undefined || !/^\d{6,10}$/.test(code)) fail("no totp", 4);
	process.stdout.write(`${code}\n`);
	process.exit(0);
}

const shareId = args[4];
if (
	args[0] === "item" && args[1] === "create" && args[2] === "login" &&
	args[3] === "--share-id" && shareId !== undefined && args[5] === "--from-template" &&
	args[6] === "-" && args.length === 7
) {
	const stdin = await Bun.stdin.text();
	if (mode() === "create-fail") fail("forced create failure", 6);
	let payload: unknown;
	try {
		payload = JSON.parse(stdin);
	} catch {
		fail("invalid create payload", 18);
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) fail("invalid create payload", 18);
	appendFileSync(createdLog, `${JSON.stringify({ shareId, ...(payload as Record<string, unknown>) })}\n`);
	process.stdout.write(`${randomUUID().replaceAll("-", "")}\n`);
	process.exit(0);
}

fail(`unsupported fake pass command: ${joined}`, 64);
