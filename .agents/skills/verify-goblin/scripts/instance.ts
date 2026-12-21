#!/usr/bin/env bun

// Throwaway goblin instances for verifying a branch. Each one gets its own
// home, HOME, port and scripted fake model, and never sees the real home,
// the checkout's .env, the systemd service or Telegram.
//
//   bun run try [name]          start one and print its URL
//   bun run try [name] --real [conversation]
//                               same, on a scrubbed copy of the real database;
//                               prints that conversation's URL when given
//   bun run try status [name]   read-only: is it worth driving?
//   bun run try down [name]     stop what we started, keep the evidence
//   bun run try list            show every instance from this machine

import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { nextLogName, startupAction, withNameLock } from "./coordination.ts";
import { hcSessionForHome, stopHcCore } from "../../../../src/hc.ts";
import { fakeTaskShare, prepareFakeTaskPass } from "../../../../src/testkit/prepare-fake-task-pass.ts";
import { prepareFakeGws } from "./fake-gws-bin.ts";
import { fakeMailboxAddress, fixtureCa, fixturePorts, fixturePortsSchema, prepareFakeMailbox } from "./fake-mailbox.ts";

const REPO = resolve(import.meta.dir, "../../../..");
const SCRATCH = join(tmpdir(), "goblin-verify");
const EVIDENCE = join(homedir(), ".cache", "goblin-verify", "evidence");
const READY_TIMEOUT_MS = 60_000;

const stateSchema = z.object({
	name: z.string(),
	repo: z.string(),
	commit: z.string(),
	dirty: z.boolean().default(false),
	home: z.string(),
	port: z.number().int().positive(),
	url: z.string(),
	goblinPid: z.number().int().positive(),
	fakePid: z.number().int().positive(),
	hcSession: z.string().optional(),
	fakeMail: z.boolean().default(false),
	fakeMailbox: z.boolean().default(false),
	fakeTaskPass: z.boolean().default(false),
	desktops: z.boolean().default(false),
	realModel: z.boolean().default(false),
	realMailbox: z.boolean().default(false),
});
type State = z.infer<typeof stateSchema>;
const promptInputListSchema = z.object({
	inputs: z.array(z.object({
		key: z.string().min(1),
		sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
		trust: z.enum(["trusted", "untrusted"]),
	})),
});
const fakeMail = process.env.GOBLIN_VERIFY_MAIL === "1";
const fakeMailbox = process.env.GOBLIN_VERIFY_MAILBOX === "1";

type FetchLike = (input: URL | string, init?: RequestInit) => Promise<Response>;

function note(message: string): void {
	process.stderr.write(`[verify-goblin] ${message}\n`);
}

function fail(message: string): never {
	note(`error: ${message}`);
	process.exit(1);
}

function checkName(name: string): string {
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) fail(`bad instance name: ${name}`);
	return name;
}

const stateFile = (name: string): string => join(SCRATCH, name, "instance.json");
const lockFile = (name: string): string => join(SCRATCH, `${name}.lock`);
const evidenceDir = (name: string): string => join(EVIDENCE, name);

function readState(name: string): State | null {
	if (!existsSync(stateFile(name))) return null;
	return stateSchema.parse(JSON.parse(readFileSync(stateFile(name), "utf8")));
}

export function readInstanceUrl(name: string, scratchRoot: string = SCRATCH): string {
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error(`bad instance name: ${name}`);
	const path = join(scratchRoot, name, "instance.json");
	if (!existsSync(path)) throw new Error(`no instance named ${name} at ${path} — start it with: bun run try ${name}`);
	try {
		return stateSchema.parse(JSON.parse(readFileSync(path, "utf8"))).url;
	} catch (error) {
		throw new Error(`instance ${name} state at ${path} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function run(argv: string[], cwd = REPO): string {
	const result = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) {
		throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString().slice(0, 2000)}`);
	}
	return result.stdout.toString().trim();
}

function checkoutIdentity(): { repo: string; commit: string; dirty: boolean } {
	return {
		repo: resolve(REPO),
		commit: run(["git", "rev-parse", "HEAD"]),
		dirty: run(["git", "status", "--porcelain"]) !== "",
	};
}

function newestMtime(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "dist" || entry.name === "node_modules") continue;
		const path = join(dir, entry.name);
		const mtime = entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs;
		if (mtime > newest) newest = mtime;
	}
	return newest;
}

function prepareCheckout(): void {
	if (!existsSync(join(REPO, "node_modules"))) {
		note("installing dependencies");
		run(["bun", "install", "--frozen-lockfile"]);
	}
	const built = join(REPO, "app/dist/index.html");
	if (!existsSync(built) || statSync(built).mtimeMs < newestMtime(join(REPO, "app"))) {
		note("building the app");
		run(["bun", "run", "app:build"]);
	}
}

// Only goblin's own processes count: a recycled pid must never get signalled.
function ownsPid(pid: number, marker: string): boolean {
	try {
		return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
	} catch {
		return false;
	}
}

interface IsolationFlags {
	fakeMail: boolean;
	fakeMailbox: boolean;
	fakeTaskPass: boolean;
	delegation: boolean;
	desktops: boolean;
	realModel: boolean;
	realMailbox: boolean;
}

export function isolatedEnv(
	home: string, name: string, flags: IsolationFlags, source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const fakeBins = [
		...(flags.fakeMail ? [join(home, "fake-gws-bin")] : []),
		...(flags.fakeTaskPass ? [join(home, "fake-task-bin")] : []),
	];
	return {
		PATH: [...fakeBins, source.PATH ?? "/usr/bin"].join(":"),
		HOME: join(home, "user-home"),
		GOBLIN_HOME: home,
		GOBLIN_VERIFY_INSTANCE: name,
		TMPDIR: join(home, "tmp"),
		...(flags.fakeMail ? { GOBLIN_VERIFY_MAIL: "1" } : {}),
		...(flags.fakeMailbox ? { GOBLIN_VERIFY_MAILBOX: "1", NODE_EXTRA_CA_CERTS: fixtureCa(home) } : {}),
		...(flags.delegation
			? { CODEX_HOME: join(home, "user-home", ".codex") }
			: {}),
		// Rootless podman keys its store on XDG_DATA_HOME/HOME — the
		// throwaway HOME would hide the desktop image. Only the
		// desktops flag needs the real store; containers it creates are
		// still named goblin-desk-* and cleaned up by hand.
		...(flags.desktops ? { XDG_DATA_HOME: source.XDG_DATA_HOME ?? join(homedir(), ".local/share") } : {}),
		...(flags.delegation || flags.realModel || flags.realMailbox
			? {
					...(source.DBUS_SESSION_BUS_ADDRESS !== undefined
						? { DBUS_SESSION_BUS_ADDRESS: source.DBUS_SESSION_BUS_ADDRESS }
						: {}),
					...(source.XDG_RUNTIME_DIR !== undefined
						? { XDG_RUNTIME_DIR: source.XDG_RUNTIME_DIR }
						: {}),
				}
			: {}),
	};
}

const modeFlags = [
	{ key: "fakeMail", env: "GOBLIN_VERIFY_MAIL", label: "fake mail mode" },
	{ key: "fakeMailbox", env: "GOBLIN_VERIFY_MAILBOX", label: "mailbox fixture mode" },
	{ key: "fakeTaskPass", env: "GOBLIN_TRY_TASK_SECRETS", label: "fake Proton Pass mode" },
	{ key: "desktops", env: "GOBLIN_TRY_DESKTOPS", label: "desktop mode" },
	{ key: "realModel", env: "GOBLIN_TRY_MODEL", label: "real model mode" },
	{ key: "realMailbox", env: "GOBLIN_TRY_MAILBOX", label: "real mailbox opt-in" },
] as const;
type Modes = Record<(typeof modeFlags)[number]["key"], boolean>;

export function modeChanges(recorded: Modes, wanted: Modes): string[] {
	return modeFlags.flatMap(({ key, env, label }) =>
		recorded[key] === wanted[key]
			? []
			: [recorded[key]
				? `${label} changed: it started with ${env} set, this shell does not set it`
				: `${label} changed: it started without ${env}, this shell sets it`]);
}

function seedHome(home: string, fakePort: number, realMailbox: boolean): void {
	for (const dir of ["user-home", "tmp", "workspace", "state"]) {
		mkdirSync(join(home, dir), { recursive: true });
	}
	const config: Record<string, unknown> = {
		providers: {
			fake: { kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fakePort}/v1`, auth: "fake" },
		},
		model: "fake/verify-model",
		system1: { auth: "fake-system1", baseUrl: `http://127.0.0.1:${fakePort}` },
		// GOBLIN_VERIFY_DELEGATION=1 enables a throwaway hc-backed delegate
		// run. The codex/gpt-6-luna pair is the operator-named test harness.
		...(process.env.GOBLIN_VERIFY_DELEGATION === "1"
			? {
					delegation: {
						harnesses: { codex: { kind: "codex", args: ["--model", "gpt-6-luna"] } },
					},
				}
			: {}),
		...(process.env.GOBLIN_TRY_REVIEWER === "1" ? { reviewer: { auth: "fake-system1" } } : {}),
		operators: [],
		telegram: { enabled: false, dmGapMinutes: 1 },
		tts: "",
		http: { port: 0 },
		logLevel: "info",
		...(fakeMail ? { mail: {
			clientId: "fixture-client",
			clientSecretAuth: "fixture-client-secret",
			sendAuth: "fixture-send-refresh",
		} } : {}),
	};
	if (fakeMailbox) {
		const ports = fixturePortsSchema.parse(JSON.parse(readFileSync(fixturePorts(home), "utf8")));
		config.mailbox = {
			address: fakeMailboxAddress,
			login: fakeMailboxAddress,
			passwordAuth: "fixture-mailbox-password",
			imap: { host: "localhost", port: ports.imap, encryption: "tls" },
			smtp: { host: "localhost", port: ports.smtp, encryption: "tls" },
		};
	}
	if (process.env.GOBLIN_TRY_TASK_SECRETS === "1") {
		prepareFakeTaskPass(home);
		config.taskSecretVaultShareId = fakeTaskShare;
	}
	// GOBLIN_TRY_DESKTOPS=1 seeds the desktop pool (issue #605's
	// computer-agent verification) — the pool is lazy, nothing boots
	// until a desktop is claimed.
	if (process.env.GOBLIN_TRY_DESKTOPS === "1") {
		config.desktops = {};
	}
	// GOBLIN_TRY_MODEL=<provider>/<model> swaps the fake model for a real
	// one (issue #606's screenshot E2E needs an image-capable sanctioned
	// model). Only the two provider kinds a real-model check can use are
	// seeded; auth stays goblin's own mechanism — command refs, never
	// key values.
	const tryModel = process.env.GOBLIN_TRY_MODEL;
	let tryAuthRecord: Record<string, string> | null = null;
	if (tryModel !== undefined) {
		const provider = tryModel.split("/")[0] ?? "";
		if (provider === "openrouter") {
			(config.providers as Record<string, unknown>).openrouter = {
				kind: "openrouter",
				auth: "openrouter",
			};
			tryAuthRecord = {
				name: "openrouter",
				value: "!pass-keys get goblin-dev OPENROUTER_API_KEY",
			};
		} else if (provider === "codex") {
			(config.providers as Record<string, unknown>).codex = {
				kind: "codex",
				authFile: join(homedir(), ".codex", "auth.json"),
			};
		} else {
			fail(`GOBLIN_TRY_MODEL supports openrouter/… and codex/… — got ${tryModel}`);
		}
		config.model = tryModel;
	}
	if (tryModel !== undefined || realMailbox) {
		// pass-keys resolves profiles from ~/.config/pass-keys/config.json
		// — profile metadata only (snapshots live in the OS store). Seed
		// it so `!pass-keys get` auth records resolve under the
		// throwaway HOME.
		const pkConfig = join(homedir(), ".config", "pass-keys", "config.json");
		if (existsSync(pkConfig)) {
			const dest = join(home, "user-home", ".config", "pass-keys");
			mkdirSync(dest, { recursive: true });
			writeFileSync(join(dest, "config.json"), readFileSync(pkConfig));
		}
	}
	writeFileSync(join(home, "goblin.json5"), `${JSON.stringify(config, null, 2)}\n`);
	const authLines = [
		JSON.stringify({ name: "fake", value: "not-a-secret" }),
		JSON.stringify({ name: "fake-system1", value: "not-a-secret" }),
		...(fakeMail ? [
			JSON.stringify({ name: "fixture-client-secret", value: "fixture-client-secret" }),
			JSON.stringify({ name: "fixture-send-refresh", value: "fixture-send-refresh" }),
		] : []),
		...(fakeMailbox ? [JSON.stringify({ name: "fixture-mailbox-password", value: `!${join(home, "pass-keys")} get fake-mailbox PASSWORD` })] : []),
		...(tryAuthRecord !== null ? [JSON.stringify(tryAuthRecord)] : []),
	];
	writeFileSync(join(home, "auth.jsonl"), `${authLines.join("\n")}\n`, {
		mode: 0o600,
	});
	// Keep auth in the operator-owned file. The temporary CODEX_HOME points
	// at a symlink so Goblin can seed hooks and trust without touching ~/.codex.
	if (process.env.GOBLIN_VERIFY_DELEGATION === "1") {
		const codexAuth = join(homedir(), ".codex", "auth.json");
		if (existsSync(codexAuth)) {
			const dest = join(home, "user-home", ".codex");
			mkdirSync(dest, { recursive: true });
			symlinkSync(codexAuth, join(dest, "auth.json"));
		}
	}
}

const REAL_DB = join(
	process.env.GOBLIN_REAL_HOME ?? join(homedir(), "goblin"),
	"state/goblin.sqlite",
);

const SCRUB = [
	"DELETE FROM app_push_deliveries",
	"DELETE FROM app_push_subscriptions",
	"DELETE FROM mail_outbox",
	"DELETE FROM memory_outbox",
	"UPDATE programs SET enabled = 0",
];

function copyRealDb(home: string): void {
	if (!existsSync(REAL_DB)) fail(`no real database at ${REAL_DB}`);
	const target = join(home, "state/goblin.sqlite");
	const real = new Database(REAL_DB, { readonly: true });
	try {
		real.run("VACUUM INTO ?", [target]);
	} finally {
		real.close();
	}
	const copy = new Database(target);
	try {
		copy.run("PRAGMA foreign_keys = ON");
		for (const sql of SCRUB) copy.run(sql);
		for (const table of ["app_android_push_devices", "smtp_outbox"] as const) {
			if (copy.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
				copy.run(`DELETE FROM ${table}`);
			}
		}
	} finally {
		copy.close();
	}
	note(`copied ${REAL_DB} (read-only) and scrubbed outbound state`);
}

// Accepts a bare id or anything ending in one, like app/c/<id>.
function conversationId(arg: string): string {
	const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/.exec(arg);
	if (match?.[1] === undefined) fail(`not a conversation id: ${arg}`);
	return match[1];
}

async function waitFor<T>(what: string, probe: () => Promise<T | null> | T | null): Promise<T> {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value !== null) return value;
		await Bun.sleep(200);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function bootedPort(logPath: string): number | null {
	if (!existsSync(logPath)) return null;
	for (const line of readFileSync(logPath, "utf8").split("\n")) {
		if (!line.includes('"goblin up"')) continue;
		const port = z.object({ port: z.number() }).safeParse(JSON.parse(line));
		if (port.success) return port.data.port;
	}
	return null;
}

// Ready means usable: the client is served and the API answers from this home.
async function usable(url: string): Promise<boolean> {
	try {
		const page = await fetch(url);
		const conversations = await fetch(new URL("/api/app/conversations", url));
		return page.ok && conversations.ok;
	} catch {
		return false;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function trustPromptInputs(
	baseUrl: string,
	home: string,
	fetchImpl: FetchLike = fetch,
): Promise<number> {
	const listed = await fetchImpl(new URL("/api/app/prompt-inputs", baseUrl));
	if (!listed.ok) throw new Error(`GET /api/app/prompt-inputs returned ${listed.status}`);
	const parsed = promptInputListSchema.parse(await listed.json());
	const workspace = resolve(home, "workspace");
	let trusted = 0;
	for (const input of parsed.inputs) {
		if (input.trust === "trusted" || input.sha256 === null) continue;
		const key = resolve(input.key);
		if (key !== workspace && !key.startsWith(`${workspace}${sep}`)) continue;
		const response = await fetchImpl(new URL("/api/app/prompt-inputs/trust", baseUrl), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: input.key, sha256: input.sha256 }),
		});
		if (!response.ok) {
			throw new Error(`POST /api/app/prompt-inputs/trust for ${input.key} returned ${response.status}`);
		}
		trusted += 1;
	}
	return trusted;
}

function logTail(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8").slice(-2000) : "";
}

function stop(pid: number, marker: string): void {
	if (ownsPid(pid, marker)) process.kill(pid, "SIGTERM");
}

function stopHc(home: string): void {
	const binary = join(home, "bin", "herdr-core");
	if (!existsSync(binary)) return;
	stopHcCore(binary, hcSessionForHome(home));
}

async function startGoblin(
	name: string,
	home: string,
	env: Record<string, string>,
	mail: boolean,
): Promise<{ pid: number; port: number; url: string }> {
	const marker = `GOBLIN_VERIFY_INSTANCE=${name}`;
	const logPath = join(home, "goblin.stdout");
	const stderrPath = join(home, "goblin.stderr");
	const goblin = Bun.spawn(
		[
			"bun", "--no-env-file",
			...(mail ? ["--preload", join(import.meta.dir, "fake-mail-fetch.ts")] : []),
			join(REPO, "src/index.ts"),
		],
		{
			cwd: home,
			env: mail ? { ...env, GOBLIN_VERIFY_MAIL_ORIGIN: `http://127.0.0.1:${Number(readFileSync(join(home, "fake-port"), "utf8"))}` } : env,
			stdin: "ignore",
			stdout: Bun.file(logPath),
			stderr: Bun.file(stderrPath),
		},
	);
	goblin.unref();

	try {
		const port = await waitFor("goblin to boot", () => {
			if (goblin.exitCode !== null) throw new Error(`goblin exited with ${goblin.exitCode}`);
			return bootedPort(logPath);
		});
		const url = `http://127.0.0.1:${port}/app/`;
		await waitFor("the app to be usable", async () => ((await usable(url)) ? true : null));
		return { pid: goblin.pid, port, url };
	} catch (error) {
		stop(goblin.pid, marker);
		throw new Error(`${errorText(error)}\nscratch kept at ${home}\n${logTail(logPath)}${logTail(stderrPath)}`);
	}
}

async function restartUnlocked(name: string, kill: boolean): Promise<string | null> {
	const state = readState(name);
	if (state === null) return `no instance named ${name}`;
	const marker = `GOBLIN_VERIFY_INSTANCE=${name}`;
	if (!ownsPid(state.fakePid, marker)) {
		return `${name}'s fake model is not running; start a fresh instance with: bun run try ${name}`;
	}
	let current: ReturnType<typeof checkoutIdentity>;
	try {
		current = checkoutIdentity();
		prepareCheckout();
	} catch (error) {
		return `${name} left running: ${errorText(error)}`;
	}
	const home = state.home;
	const wasOurs = ownsPid(state.goblinPid, marker);
	if (wasOurs) {
		process.kill(state.goblinPid, kill ? "SIGKILL" : "SIGTERM");
		await waitFor(`${name} to stop`, () => (ownsPid(state.goblinPid, marker) ? null : true));
	}
	note(
		`${name} ${kill ? "killed" : "stopped"}${wasOurs ? "" : " (it was already stopped)"}; home kept at ${home}`,
	);
	const files = readdirSync(home);
	const stdoutPath = nextLogName(files, "goblin.stdout");
	const stderrPath = nextLogName(files, "goblin.stderr");
	if (existsSync(join(home, "goblin.stdout"))) renameSync(join(home, "goblin.stdout"), join(home, stdoutPath));
	if (existsSync(join(home, "goblin.stderr"))) renameSync(join(home, "goblin.stderr"), join(home, stderrPath));
	note(`old logs kept as ${stdoutPath} and ${stderrPath}`);
	const env = isolatedEnv(home, name, {
		fakeMail: state.fakeMail,
		fakeMailbox: state.fakeMailbox,
		fakeTaskPass: state.fakeTaskPass,
		delegation: state.hcSession !== undefined,
		desktops: state.desktops,
		realModel: state.realModel,
		realMailbox: state.realMailbox,
	});
	let goblin: { pid: number; port: number; url: string };
	try {
		goblin = await startGoblin(name, home, env, state.fakeMail);
	} catch (error) {
		return errorText(error);
	}
	if (current.commit !== state.commit || current.dirty !== state.dirty) {
		note(`${name} restarted on ${current.commit.slice(0, 8)} (was ${state.commit.slice(0, 8)})`);
	}
	const next: State = {
		name,
		...current,
		home,
		port: goblin.port,
		url: goblin.url,
		goblinPid: goblin.pid,
		fakePid: state.fakePid,
		fakeMail: state.fakeMail,
		fakeMailbox: state.fakeMailbox,
		fakeTaskPass: state.fakeTaskPass,
		desktops: state.desktops,
		realModel: state.realModel,
		realMailbox: state.realMailbox,
		...(state.hcSession !== undefined ? { hcSession: state.hcSession } : {}),
	};
	writeFileSync(stateFile(name), `${JSON.stringify(next, null, 2)}\n`);
	note(`stop it with: bun run try down ${name}`);
	process.stdout.write(`${goblin.url}\n`);
	return null;
}

async function upUnlocked(name: string, real: { conversation: string | null } | null): Promise<void> {
	if ((fakeMail || fakeMailbox) && real !== null) fail("mail fixtures cannot run with a copy of the real database");
	if (fakeMailbox && process.env.GOBLIN_TRY_MODEL !== undefined) fail("the mailbox fixture requires the fake model");
	const fakeTaskPass = process.env.GOBLIN_TRY_TASK_SECRETS === "1";
	const desktops = process.env.GOBLIN_TRY_DESKTOPS === "1";
	const realModel = process.env.GOBLIN_TRY_MODEL !== undefined;
	const realMailbox = process.env.GOBLIN_TRY_MAILBOX === "1";
	if (realMailbox && (fakeMail || fakeMailbox || fakeTaskPass)) {
		fail("the real mailbox opt-in cannot run with mail or task secret fixtures");
	}
	const current = checkoutIdentity();
	const existing = readState(name);
	if (existing !== null) {
		if (ownsPid(existing.goblinPid, `GOBLIN_VERIFY_INSTANCE=${name}`)) {
			const reasons = [
				...(startupAction(existing, current) === "reuse" ? [] : ["checkout path, commit or dirty state changed"]),
				...modeChanges(existing, { fakeMail, fakeMailbox, fakeTaskPass, desktops, realModel, realMailbox }),
			];
			if (reasons.length === 0) {
				note(`${name} reused: same checkout, commit, and dirty state`);
				process.stdout.write(`${existing.url}\n`);
				return;
			}
			note(`${name} restarting on a new, empty home: ${reasons.join("; ")}. To keep the home and its data, run: bun run try restart ${name}`);
			stop(existing.goblinPid, `GOBLIN_VERIFY_INSTANCE=${name}`);
			stop(existing.fakePid, `GOBLIN_VERIFY_INSTANCE=${name}`);
			if (existing.hcSession !== undefined) stopHc(existing.home);
			await waitFor(`${name} processes to stop`, () =>
				ownsPid(existing.goblinPid, `GOBLIN_VERIFY_INSTANCE=${name}`) ||
				ownsPid(existing.fakePid, `GOBLIN_VERIFY_INSTANCE=${name}`)
					? null
					: true,
			);
		} else {
			note(`${name} restarting: previous instance is stopped`);
			stop(existing.fakePid, `GOBLIN_VERIFY_INSTANCE=${name}`);
			if (existing.hcSession !== undefined) stopHc(existing.home);
			await waitFor(`${name}'s old fake model to stop`, () =>
				ownsPid(existing.fakePid, `GOBLIN_VERIFY_INSTANCE=${name}`) ? null : true,
			);
		}
		run(["trash", join(SCRATCH, name)], SCRATCH);
	}
	prepareCheckout();
	const home = join(SCRATCH, name);
	mkdirSync(home, { recursive: true });
	if (fakeMailbox) prepareFakeMailbox(home);
	if (fakeMail) prepareFakeGws(home);
	mkdirSync(evidenceDir(name), { recursive: true });
	const env = isolatedEnv(home, name, {
		fakeMail,
		fakeMailbox,
		fakeTaskPass,
		delegation: process.env.GOBLIN_VERIFY_DELEGATION === "1",
		desktops,
		realModel,
		realMailbox,
	});
	const marker = `GOBLIN_VERIFY_INSTANCE=${name}`;

	const fakePortFile = join(home, "fake-port");
	mkdirSync(join(home, "tmp"), { recursive: true });
	const fake = Bun.spawn(
		["bun", "--no-env-file", join(import.meta.dir, "fake-model.ts"), fakePortFile],
		{
			cwd: home,
			env,
			stdin: "ignore",
			stdout: Bun.file(join(home, "fake-model.log")),
			stderr: Bun.file(join(home, "fake-model.err")),
		},
	);
	fake.unref();
	const fakePort = await waitFor("fake model", () =>
		existsSync(fakePortFile) ? Number(readFileSync(fakePortFile, "utf8")) : null,
	);

	seedHome(home, fakePort, realMailbox);
	if (real !== null) copyRealDb(home);
	const hcSession = process.env.GOBLIN_VERIFY_DELEGATION === "1" ? hcSessionForHome(home) : undefined;

	try {
		const goblin = await startGoblin(name, home, env, fakeMail);
		let trustedPromptInputs: number;
		try {
			trustedPromptInputs = await trustPromptInputs(goblin.url, home);
		} catch (error) {
			stop(goblin.pid, marker);
			throw error;
		}
		const state: State = {
			name,
			...current,
			home,
			port: goblin.port,
			url: goblin.url,
			goblinPid: goblin.pid,
			fakePid: fake.pid,
			fakeMail,
			fakeMailbox,
			fakeTaskPass,
			desktops,
			realModel,
			realMailbox,
			...(hcSession !== undefined ? { hcSession } : {}),
		};
		writeFileSync(stateFile(name), `${JSON.stringify(state, null, 2)}\n`);
		if (trustedPromptInputs > 0) note(`trusted ${trustedPromptInputs} seeded prompt inputs`);
		note(`stop it with: bun run try down ${name}`);
		note(`evidence goes in: ${evidenceDir(name)}`);
		const conversation = real?.conversation;
		process.stdout.write(`${conversation ? `${goblin.url}c/${conversation}` : goblin.url}\n`);
	} catch (error) {
		stop(fake.pid, marker);
		if (hcSession !== undefined) stopHc(home);
		fail(errorText(error));
	}
}

async function up(name: string, real: { conversation: string | null } | null): Promise<void> {
	mkdirSync(SCRATCH, { recursive: true });
	let waited = false;
	await withNameLock(lockFile(name), () => upUnlocked(name, real), () => {
		if (!waited) {
			note(`${name} waiting for another startup to finish`);
			waited = true;
		}
	});
}

async function restart(name: string, kill: boolean): Promise<void> {
	mkdirSync(SCRATCH, { recursive: true });
	let waited = false;
	const problem = await withNameLock(lockFile(name), () => restartUnlocked(name, kill), () => {
		if (!waited) {
			note(`${name} waiting for another startup to finish`);
			waited = true;
		}
	});
	if (problem !== null) fail(problem);
	process.exit(0);
}

async function status(name: string): Promise<void> {
	const state = readState(name);
	if (state === null) fail(`no instance named ${name}`);
	const marker = `GOBLIN_VERIFY_INSTANCE=${name}`;
	const current = checkoutIdentity();
	const checks: [string, boolean][] = [
		["goblin process is ours", ownsPid(state.goblinPid, marker)],
		["fake model process is ours", ownsPid(state.fakePid, marker)],
		[
			"hc session is assigned to this throwaway home",
			state.hcSession === undefined || state.hcSession === hcSessionForHome(state.home),
		],
		["home is not the real home", resolve(state.home) !== join(homedir(), "goblin")],
		["checkout path, commit, and dirty state match", startupAction(state, current) === "reuse"],
		["app and API answer", await usable(state.url)],
	];
	for (const [label, ok] of checks) process.stdout.write(`${ok ? "ok  " : "FAIL"} ${label}\n`);
	process.stdout.write(`url: ${state.url}\nhome: ${state.home}\nevidence: ${evidenceDir(name)}\n`);
	process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}

function down(name: string): void {
	const home = join(SCRATCH, name);
	if (!existsSync(home)) fail(`no instance named ${name}`);
	const state = readState(name);
	const marker = `GOBLIN_VERIFY_INSTANCE=${name}`;
	if (state !== null) {
		stop(state.goblinPid, marker);
		stop(state.fakePid, marker);
		if (state.hcSession !== undefined) stopHc(state.home);
	}
	run(["trash", home], SCRATCH);
	note(`stopped ${name}; evidence kept in ${evidenceDir(name)}`);
}

function list(): void {
	if (!existsSync(SCRATCH)) return;
	for (const name of readdirSync(SCRATCH)) {
		const state = readState(name);
		const live = state !== null && ownsPid(state.goblinPid, `GOBLIN_VERIFY_INSTANCE=${name}`);
		process.stdout.write(
			`${name}\t${live ? "running" : "stopped"}\t${state?.url ?? "-"}\t${state?.repo ?? "-"}\n`,
		);
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const [first, second] = args;
	if (first === "status") await status(checkName(second ?? "default"));
	else if (first === "restart") await restart(checkName(second === "--kill" ? "default" : (second ?? "default")), args.includes("--kill"));
	else if (first === "down") down(checkName(second ?? "default"));
	else if (first === "list") list();
	else if (first === "url") process.stdout.write(`${readInstanceUrl(checkName(second ?? "default"))}\n`);
	else {
		const realAt = args.indexOf("--real");
		const positional = realAt === -1 ? args : args.slice(0, realAt);
		const after = realAt === -1 ? undefined : args[realAt + 1];
		const real = realAt === -1 ? null : { conversation: after ? conversationId(after) : null };
		if (process.env.GOBLIN_TRY_TASK_SECRETS === "1" && (real !== null || process.env.GOBLIN_TRY_MODEL !== undefined)) {
			fail("The fake Proton Pass CLI requires a fresh isolated home and the fake model.");
		}
		await up(checkName(positional[0] ?? "default"), real);
		// The unref'd children must not hold the CLI open once the lock is released.
		process.exit(0);
	}
}

if (import.meta.main) await main().catch((error: unknown) => fail(errorText(error)));
