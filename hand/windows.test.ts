import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { startHandsServer } from "../src/hands.ts";
import type { HandsServer } from "../src/hands.ts";
import { HandCallError } from "../src/hands.ts";
import type { HandRecord, HandStore } from "../src/hands-store.ts";
import { defaultHandName } from "./state.ts";
import { peSubsystemOffset } from "../scripts/build-hand.ts";
import { tmpDir, waitUntil } from "../src/testkit.ts";

const WINDOWS = process.platform === "win32";
const HAND_EXE = resolve(import.meta.dir, "..", "goblin-hand.exe");
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CHILD_SLEEP = "Start-Sleep -Seconds 60";

const servers: HandsServer[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	for (const proc of procs.splice(0)) {
		try {
			proc.kill();
		} catch (err) {
			void err;
		}
		await Promise.race([proc.exited, Bun.sleep(300)]);
	}
	for (const server of servers.splice(0)) {
		server.stop();
		await server.stopped;
	}
});

function memoryStore() {
	let clock = Date.parse("2026-12-29T10:00:00.000Z");
	const codes = new Map<string, number>();
	const records: HandRecord[] = [];
	const digest = (value: string) => createHash("sha256").update(value).digest("hex");
	const store = {
		mintPairingCodeWithExpiry(): { code: string; expiresAt: string } {
			for (;;) {
				let code = "";
				for (let i = 0; i < 20; i++) code += ALPHABET[randomInt(ALPHABET.length)];
				const hash = digest(code);
				if (codes.has(hash)) continue;
				const expiresAt = clock + 10 * 60_000;
				codes.set(hash, expiresAt);
				return { code, expiresAt: new Date(expiresAt).toISOString() };
			}
		},
		mintPairingCode(): string {
			return store.mintPairingCodeWithExpiry().code;
		},
		codeValid(code: string): boolean {
			const expires = codes.get(digest(code));
			return expires !== undefined && expires > clock;
		},
		pair(input: { code: string; name: string; os: string; replaces?: string }) {
			const hash = digest(input.code);
			const expires = codes.get(hash);
			if (expires === undefined || expires <= clock) {
				codes.delete(hash);
				return { ok: false as const, reason: "invalid-code" as const };
			}
			const replacement =
				input.replaces === undefined
					? null
					: (records.find((record) => record.keyHash === digest(input.replaces ?? "")) ?? null);
			if (
				records.some(
					(record) => record.name === input.name && record.id !== replacement?.id,
				)
			) {
				return { ok: false as const, reason: "name-taken" as const };
			}
			codes.delete(hash);
			const key = randomBytes(32).toString("base64url");
			let record: HandRecord;
			if (replacement !== null) {
				record = {
					id: replacement.id,
					name: input.name,
					keyHash: digest(key),
					os: input.os,
					createdAt: replacement.createdAt,
				};
				records[records.findIndex((item) => item.id === replacement.id)] = record;
			} else {
				record = {
					id: randomUUID(),
					name: input.name,
					keyHash: digest(key),
					os: input.os,
					createdAt: new Date(clock).toISOString(),
				};
				records.push(record);
			}
			return { ok: true as const, hand: { ...record }, key };
		},
		revoke(id: string): boolean {
			const index = records.findIndex((record) => record.id === id);
			if (index < 0) return false;
			records.splice(index, 1);
			return true;
		},
		list(): HandRecord[] {
			return records.map((record) => ({ ...record }));
		},
		get(id: string): HandRecord | null {
			const found = records.find((record) => record.id === id);
			return found === undefined ? null : { ...found };
		},
		findByName(name: string): HandRecord | null {
			const found = records.find((record) => record.name === name);
			return found === undefined ? null : { ...found };
		},
		verifyKey(key: string): HandRecord | null {
			const actual = Buffer.from(digest(key), "hex");
			let matched: HandRecord | null = null;
			for (const record of records) {
				const expected = Buffer.from(record.keyHash, "hex");
				if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
					matched = { ...record };
				}
			}
			return matched;
		},
		expireCodes(): void {
			codes.clear();
		},
	};
	return store;
}

interface PsResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

function psFailure(label: string, result: PsResult): string {
	return `${label}\nexit code: ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

function psQuote(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function runPowerShell(
	script: string,
	env: NodeJS.ProcessEnv = {},
	stdin?: string,
): Promise<PsResult> {
	const proc = Bun.spawn(
		["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
		{
			env: { ...process.env, ...env },
			stdin: stdin === undefined ? "ignore" : "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	if (stdin !== undefined && proc.stdin !== undefined) {
		await Promise.resolve(proc.stdin.write(stdin));
		await proc.stdin.flush();
		await proc.stdin.end();
	}
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode: exitCode ?? 1 };
}

async function checkedPowerShell(
	label: string,
	script: string,
	env: NodeJS.ProcessEnv = {},
): Promise<PsResult> {
	const result = await runPowerShell(script, env);
	expect(result.exitCode, psFailure(label, result)).toBe(0);
	return result;
}

async function runPowerShellFile(
	file: string,
	env: NodeJS.ProcessEnv = {},
): Promise<PsResult> {
	const proc = Bun.spawn(
		["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file],
		{
			env: { ...process.env, ...env },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode: exitCode ?? 1 };
}

async function checkedPowerShellFile(
	label: string,
	file: string,
	env: NodeJS.ProcessEnv = {},
): Promise<PsResult> {
	const result = await runPowerShellFile(file, env);
	expect(result.exitCode, psFailure(label, result)).toBe(0);
	return result;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		void err;
		return false;
	}
}

function readPid(file: string): number | null {
	try {
		const text = readFileSync(file, "utf8").trim();
		if (!/^\d+$/.test(text)) return null;
		const pid = Number(text);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
	} catch (err) {
		void err;
		return null;
	}
}

async function sha256File(path: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	const reader = Bun.file(path).stream().getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		hasher.update(value);
	}
	return hasher.digest("hex");
}

async function processCount(exe: string): Promise<number> {
	const result = await runPowerShell(
		`@(Get-Process -Name 'goblin-hand' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -ieq [IO.Path]::GetFullPath(${psQuote(exe)})) }).Count`,
	);
	expect(result.exitCode, psFailure("count installed hand processes", result)).toBe(0);
	return Number(result.stdout.trim() || "0");
}

async function cleanupInstalled(root: string): Promise<void> {
	const exe = join(root, "goblin-hand.exe");
	await runPowerShell(
		`Get-Process -Name 'goblin-hand' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -ieq [IO.Path]::GetFullPath(${psQuote(exe)})) } | Stop-Process -Force -ErrorAction SilentlyContinue; Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'GoblinHand' -ErrorAction SilentlyContinue`,
	).catch(() => undefined);
}

async function exeRig(name: string) {
	const dir = tmpDir("goblin-hand-win-");
	const local = join(dir, "local");
	const home = join(dir, "home");
	mkdirSync(local, { recursive: true });
	mkdirSync(home, { recursive: true });
	const store = memoryStore();
	const server = startHandsServer({
		store: store as unknown as HandStore,
		port: 0,
		exePath: HAND_EXE,
	});
	servers.push(server);
	const base = `http://127.0.0.1:${server.port}`;
	const env = { ...process.env, LOCALAPPDATA: local, USERPROFILE: home, HOME: home };
	const code = store.mintPairingCode();
	const pair = Bun.spawn([HAND_EXE, "pair", base, code, "--name", name], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const pairExit = await pair.exited;
	expect(pairExit).toBe(0);
	const proc = Bun.spawn([HAND_EXE, "run"], { env, stdout: "pipe", stderr: "pipe" });
	procs.push(proc);
	await waitUntil(
		() => server.list().some((hand) => hand.name === name && hand.online),
		`${name} online`,
		20_000,
	);
	return { dir, local, home, store, server, base, env, proc, name };
}

describe.skipIf(!WINDOWS)("goblin-hand.exe on Windows", () => {
	test("the exe has PE subsystem 2", () => {
		const fd = openSync(HAND_EXE, "r");
		const header = Buffer.alloc(4096);
		let read = 0;
		try {
			read = readSync(fd, header, 0, header.length, 0);
		} finally {
			closeSync(fd);
		}
		const offset = peSubsystemOffset(header.subarray(0, read));
		expect(header.readUInt16LE(offset)).toBe(2);
	});

	test(
		"install script installs, pairs, autostarts, reinstalls, keeps the old install on failed download, and uninstalls",
		async () => {
			const store = memoryStore();
			const server = startHandsServer({
				store: store as unknown as HandStore,
				port: 0,
				exePath: HAND_EXE,
			});
			servers.push(server);
			const base = `http://127.0.0.1:${server.port}`;
			const localAppData = tmpDir("goblin-hand-install-");
			const env = { ...process.env, LOCALAPPDATA: localAppData };
			const root = join(localAppData, "GoblinHand");
			const exe = join(root, "goblin-hand.exe");
			const stateFile = join(root, "hand.json");
			const uninstall = join(root, "uninstall.ps1");
			try {
				const code = store.mintPairingCode();
				const first = await checkedPowerShell(
					"first install",
					`irm '${base}/hand/install/${code}' | iex`,
					env,
				);
				const lines = first.stdout
					.trim()
					.split(/\r?\n/)
					.filter((line) => line.trim() !== "");
				expect(lines, psFailure("first install lines", first)).toHaveLength(3);
				expect(lines[0], psFailure("first install lines", first)).toBe("Downloading");
				expect(lines[1], psFailure("first install lines", first)).toBe("Pairing");
				expect(existsSync(exe)).toBe(true);
				expect(existsSync(stateFile)).toBe(true);
				expect(existsSync(uninstall)).toBe(true);
				const paired = store.list();
				expect(paired).toHaveLength(1);
				const name = paired[0]!.name;
				const firstId = paired[0]!.id;
				const createdAt = paired[0]!.createdAt;
				expect(lines[2], psFailure("first install lines", first)).toContain(
					`Paired as ${name}. Goblin can now use this computer.`,
				);
				expect(lines[2], psFailure("first install lines", first)).toContain(
					`To uninstall, run: powershell -NoProfile -ExecutionPolicy Bypass -File "${uninstall}"`,
				);
				const run = await checkedPowerShell(
					"read autostart Run value",
					"(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'GoblinHand').GoblinHand",
					env,
				);
				expect(run.stdout.trim(), psFailure("read autostart Run value", run)).toBe(
					`"${exe}" run`,
				);
				await waitUntil(
					() => server.list().some((hand) => hand.name === name && hand.online),
					"installed hand online",
					20_000,
				);
				await waitUntil(async () => (await processCount(exe)) === 1, "one process", 5000);

				const code2 = store.mintPairingCode();
				const second = await checkedPowerShell(
					"reinstall over running hand",
					`irm '${base}/hand/install/${code2}' | iex`,
					env,
				);
				expect(store.list()).toHaveLength(1);
				expect(store.list()[0]!.id).toBe(firstId);
				expect(store.list()[0]!.name).toBe(name);
				expect(store.list()[0]!.createdAt).toBe(createdAt);
				expect(second.stdout, psFailure("reinstall over running hand", second)).toContain(
					`Paired as ${name}.`,
				);
				const reinstalledState = JSON.parse(readFileSync(stateFile, "utf8")) as {
					id: string;
					name: string;
				};
				expect(reinstalledState.id).toBe(firstId);
				expect(reinstalledState.name).toBe(name);
				await waitUntil(
					() => server.list().some((hand) => hand.name === name && hand.online),
					"second hand online",
					20_000,
				);
				await waitUntil(
					() => server.list().filter((hand) => hand.online).length === 1,
					"one online hand after reinstall",
					5000,
				);
				await waitUntil(async () => (await processCount(exe)) === 1, "one process after reinstall", 5000);

				const keyBefore = (JSON.parse(readFileSync(stateFile, "utf8")) as { key: string }).key;
				const digestBefore = await sha256File(exe);
				const code3 = store.mintPairingCode();
				const script = await (await fetch(`${base}/hand/install/${code3}`)).text();
				store.expireCodes();
				const failedFile = join(localAppData, "failed-install.ps1");
				writeFileSync(failedFile, script, "utf8");
				const failed = await runPowerShellFile(failedFile, env);
				expect(failed.exitCode, psFailure("failed install with expired code", failed)).not.toBe(0);
				expect(await sha256File(exe)).toBe(digestBefore);
				expect((JSON.parse(readFileSync(stateFile, "utf8")) as { key: string }).key).toBe(keyBefore);
				expect(store.list()).toHaveLength(1);
				expect(await processCount(exe)).toBe(1);

				const removed = await checkedPowerShellFile("uninstall script", uninstall, env);
				expect(removed.exitCode, psFailure("uninstall script", removed)).toBe(0);
				await waitUntil(() => !existsSync(root), "folder removed", 10_000);
				await waitUntil(async () => (await processCount(exe)) === 0, "process stopped", 5000);
				const gone = await checkedPowerShell(
					"read cleared Run value",
					"Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'GoblinHand' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty GoblinHand",
					env,
				);
				expect(gone.stdout.trim(), psFailure("read cleared Run value", gone)).toBe("");
			} finally {
				await cleanupInstalled(root);
			}
		},
		120_000,
	);

	test(
		"a failed install in a -Command session leaves the session and its ErrorActionPreference intact",
		async () => {
			const store = memoryStore();
			const server = startHandsServer({
				store: store as unknown as HandStore,
				port: 0,
				exePath: HAND_EXE,
			});
			servers.push(server);
			const base = `http://127.0.0.1:${server.port}`;
			const localAppData = tmpDir("goblin-hand-session-");
			const env = { ...process.env, LOCALAPPDATA: localAppData };
			const root = join(localAppData, "GoblinHand");
			const code = store.mintPairingCode();
			const script = await (await fetch(`${base}/hand/install/${code}`)).text();
			store.expireCodes();
			try {
				const session = await runPowerShell(
					"$ErrorActionPreference = 'Continue'; try { Invoke-Expression $env:GOBLIN_TEST_SCRIPT } catch { Write-Output ('CAUGHT: ' + $_.Exception.Message) }; Write-Output ('EAP=' + $ErrorActionPreference); Write-Output 'SESSION-ALIVE'",
					{ ...env, GOBLIN_TEST_SCRIPT: script },
				);
				expect(session.exitCode, psFailure("failed install session", session)).toBe(0);
				expect(session.stdout, psFailure("failed install session", session)).toContain(
					"SESSION-ALIVE",
				);
				expect(session.stdout, psFailure("failed install session", session)).toContain(
					"EAP=Continue",
				);
				expect(session.stdout, psFailure("failed install session", session)).toContain(
					"CAUGHT: Download failed.",
				);
				expect(existsSync(root)).toBe(false);
			} finally {
				await cleanupInstalled(root);
			}
		},
		90_000,
	);

	test(
		"a name-taken retry rejects an invalid name then accepts a valid one",
		async () => {
			const store = memoryStore();
			const server = startHandsServer({
				store: store as unknown as HandStore,
				port: 0,
				exePath: HAND_EXE,
			});
			servers.push(server);
			const base = `http://127.0.0.1:${server.port}`;
			const localAppData = tmpDir("goblin-hand-retry-");
			const root = join(localAppData, "GoblinHand");
			const env = { ...process.env, LOCALAPPDATA: localAppData };
			const takenName = defaultHandName(hostname());
			const existing = store.pair({
				code: store.mintPairingCode(),
				name: takenName,
				os: "windows",
			});
			expect(existing.ok).toBe(true);
			const code = store.mintPairingCode();
			const script = await (await fetch(`${base}/hand/install/${code}`)).text();
			try {
				const retry = await runPowerShell(
					"$global:goTestAnswers = @('Bad Name', 'good-name'); $global:goTestIndex = 0; function Read-Host { param($Prompt) $value = $global:goTestAnswers[$global:goTestIndex]; $global:goTestIndex += 1; return $value }; Invoke-Expression $env:GOBLIN_TEST_SCRIPT",
					{ ...env, GOBLIN_TEST_SCRIPT: script },
				);
				expect(retry.exitCode, psFailure("name-taken retry", retry)).toBe(0);
				expect(retry.stdout, psFailure("name-taken retry", retry)).toContain(
					"Names use 1-31 lowercase letters, numbers or dashes",
				);
				expect(retry.stdout, psFailure("name-taken retry", retry)).toContain(
					"Paired as good-name. Goblin can now use this computer.",
				);
				expect(store.list().map((hand) => hand.name).sort()).toEqual(
					["good-name", takenName].sort(),
				);
				await waitUntil(
					() => server.list().some((hand) => hand.name === "good-name" && hand.online),
					"retried hand online",
					20_000,
				);
			} finally {
				await cleanupInstalled(root);
			}
		},
		120_000,
	);

	test(
		"run handles unicode, native exit codes, thrown errors, env and here-strings",
		async () => {
			const rig = await exeRig("win-run");
			const unicode = await rig.server.run(rig.name, "Write-Output 'héllo 世界'", 20_000);
			expect(unicode.exitCode).toBe(0);
			expect(unicode.output).toContain("héllo 世界");
			const native = await rig.server.run(rig.name, "cmd.exe /c exit 7", 20_000);
			expect(native.exitCode).toBe(7);
			const thrown = await rig.server.run(rig.name, "throw 'boom'", 20_000);
			expect(thrown.exitCode).not.toBe(0);
			const user = process.env.USERNAME ?? "";
			const envResult = await rig.server.run(rig.name, "Write-Output $env:USERNAME", 20_000);
			expect(envResult.exitCode).toBe(0);
			expect(envResult.output.trim()).toBe(user);
			const here = await rig.server.run(
				rig.name,
				"$text = @'\nline one\nline two\n'@\nWrite-Output $text",
				20_000,
			);
			expect(here.exitCode).toBe(0);
			expect(here.output).toContain("line one");
			expect(here.output).toContain("line two");
		},
		90_000,
	);

	test(
		"timeout, cancel and dropped socket each kill a grandchild process",
		async () => {
			const stubbornCommand = (pidFile: string) =>
				`$gc = Start-Process -FilePath 'powershell.exe' -ArgumentList ${psQuote(`-NoProfile -Command "${CHILD_SLEEP}"`)} -PassThru; $gc.Id | Out-File -LiteralPath ${psQuote(pidFile)} -Encoding ascii; Wait-Process -Id $gc.Id`;

			const timedRig = await exeRig("win-timeout");
			const timedPid = join(timedRig.dir, "timed.pid");
			const pending = timedRig.server.run(timedRig.name, stubbornCommand(timedPid), 3000);
			await waitUntil(() => readPid(timedPid) !== null, "timeout grandchild pid", 10_000);
			const timedPidValue = readPid(timedPid) ?? 0;
			const timed = await pending;
			expect(timed.timedOut).toBe(true);
			await waitUntil(() => !alive(timedPidValue), "timeout grandchild dead", 5000);

			const cancelRig = await exeRig("win-cancel");
			const cancelPidFile = join(cancelRig.dir, "cancel.pid");
			const controller = new AbortController();
			const cancelled = cancelRig.server.run(
				cancelRig.name,
				stubbornCommand(cancelPidFile),
				60_000,
				{ signal: controller.signal },
			);
			await waitUntil(() => readPid(cancelPidFile) !== null, "cancel grandchild pid", 10_000);
			const cancelPidValue = readPid(cancelPidFile) ?? 0;
			controller.abort();
			await cancelled;
			await waitUntil(() => !alive(cancelPidValue), "cancel grandchild dead", 5000);

			const dropRig = await exeRig("win-drop");
			const dropPidFile = join(dropRig.dir, "drop.pid");
			const dropped = dropRig.server.run(dropRig.name, stubbornCommand(dropPidFile), 60_000);
			const droppedError = dropped.then(
				() => null,
				(err: unknown) => err,
			);
			await waitUntil(() => readPid(dropPidFile) !== null, "drop grandchild pid", 10_000);
			const dropPidValue = readPid(dropPidFile) ?? 0;
			dropRig.server.stop();
			await dropRig.server.stopped;
			const err = await droppedError;
			expect(err).toBeInstanceOf(HandCallError);
			await waitUntil(() => !alive(dropPidValue), "drop grandchild dead", 5000);
		},
		120_000,
	);

	test(
		"put and get move 3 MiB binary to backslash and tilde paths and overwrite an existing file",
		async () => {
			const rig = await exeRig("win-files");
			const bytes = new Uint8Array(3 * 1024 * 1024);
			for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + (i >> 8)) & 0xff;
			const hash = createHash("sha256").update(bytes).digest("hex");
			const backslashDir = join(rig.home, "backslash-dir");
			mkdirSync(backslashDir, { recursive: true });
			const backslashTarget = join(backslashDir, "three.bin");
			await rig.server.put(rig.name, backslashTarget, bytes);
			expect(await sha256File(backslashTarget)).toBe(hash);
			const gotBackslash = await rig.server.get(rig.name, backslashTarget);
			expect(createHash("sha256").update(gotBackslash).digest("hex")).toBe(hash);

			const tildeTarget = "~\\tilde-three.bin";
			await rig.server.put(rig.name, tildeTarget, bytes);
			expect(await sha256File(join(rig.home, "tilde-three.bin"))).toBe(hash);
			const gotTilde = await rig.server.get(rig.name, tildeTarget);
			expect(createHash("sha256").update(gotTilde).digest("hex")).toBe(hash);

			const existing = join(rig.home, "existing.bin");
			writeFileSync(existing, "old");
			await rig.server.put(rig.name, existing, new Uint8Array([1, 2, 3]));
			expect(readFileSync(existing)).toEqual(Buffer.from([1, 2, 3]));
			expect(statSync(existing).size).toBe(3);
		},
		120_000,
	);
});
