import { afterEach, beforeAll, describe, expect, test } from "bun:test";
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
import { SCREEN_HELPER_SCRIPT } from "./screen-helper.ts";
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

async function setResolution(width: number, height: number): Promise<{ width: number; height: number }> {
	const result = await checkedPowerShell(
		"change the screen size",
		`Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Display {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public short SpecVersion, DriverVersion, Size, DriverExtra;
        public int Fields, PositionX, PositionY, Orientation, FixedOutput;
        public short Color, Duplex, YResolution, TTOption, Collate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string FormName;
        public short LogPixels;
        public int BitsPerPel, Width, Height, Flags, Frequency, ICMMethod, ICMIntent, MediaType, DitherType, Reserved1, Reserved2, PanningWidth, PanningHeight;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsW(string name, int mode, ref DEVMODE dm);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsW(ref DEVMODE dm, int flags);
    public static string Set(int width, int height) {
        DEVMODE dm = new DEVMODE();
        dm.Size = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettingsW(null, -1, ref dm)) throw new Exception("no current mode");
        string before = dm.Width + "x" + dm.Height;
        dm.Width = width;
        dm.Height = height;
        dm.Fields = 0x80000 | 0x100000;
        int code = ChangeDisplaySettingsW(ref dm, 0);
        if (code != 0) throw new Exception("change failed: " + code);
        return before;
    }
}
'@
[Display]::Set(${width}, ${height})`,
	);
	const match = /(\d+)x(\d+)/.exec(result.stdout);
	if (match === null) throw new Error(`no old size in ${result.stdout}`);
	return { width: Number(match[1]), height: Number(match[2]) };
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

let savedAutostart = "";
if (process.platform === "win32") {
	beforeAll(async () => {
		const read = await checkedPowerShell(
			"read the autostart value from before the tests",
			"$key = Get-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue; if ($key) { $key.GetValue('GoblinHand') }; exit 0",
		);
		savedAutostart = read.stdout.trim();
	}, 60_000);
}

async function cleanupInstalled(root: string): Promise<void> {
	const exe = join(root, "goblin-hand.exe");
	await runPowerShell(
		`Get-Process -Name 'goblin-hand' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -ieq [IO.Path]::GetFullPath(${psQuote(exe)})) } | Stop-Process -Force -ErrorAction SilentlyContinue; Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'GoblinHand' -ErrorAction SilentlyContinue${
			savedAutostart === ""
				? ""
				: `; Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'GoblinHand' -Value ${psQuote(savedAutostart)}`
		}`,
	).catch(() => undefined);
}

async function exeRig(name: string, extraEnv: Record<string, string> = {}) {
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
	const env = { ...process.env, LOCALAPPDATA: local, USERPROFILE: home, HOME: home, ...extraEnv };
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
	void proc.exited.then(async (code) => {
		if (!procs.includes(proc)) return;
		const stderr = await new Response(proc.stderr).text();
		const handLog = readFileSyncOrEmpty(join(local, "GoblinHand", "hand.log"));
		process.stderr.write(`UNEXPECTED_EXIT ${name} code=${code}\n${stderr}\n${handLog}\n`);
	});
	await waitUntil(
		() => server.list().some((hand) => hand.name === name && hand.online),
		`${name} online`,
		20_000,
	);
	return { dir, local, home, store, server, base, env, proc, name, handId: store.list()[0]!.id };
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
	expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return { width: view.getUint32(16), height: view.getUint32(20) };
}

function toImagePoint(
	observation: { monitors: Array<{ left: number; top: number; width: number; height: number; primary: boolean }>; scale: number },
	screenX: number,
	screenY: number,
): { x: number; y: number } {
	const primary = observation.monitors.find((monitor) => monitor.primary) ?? observation.monitors[0]!;
	return {
		x: Math.round((screenX - primary.left) * observation.scale),
		y: Math.round((screenY - primary.top) * observation.scale),
	};
}

async function pngIsNonBlank(path: string): Promise<boolean> {
	const result = await runPowerShell(
		`Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap -ArgumentList ${psQuote(path)}; $colors = @{}; for ($y = 0; $y -lt $bmp.Height; $y += 40) { for ($x = 0; $x -lt $bmp.Width; $x += 40) { $colors[$bmp.GetPixel($x, $y).ToArgb()] = $true } }; $bmp.Dispose(); Write-Output $colors.Count`,
	);
	expect(result.exitCode, psFailure("inspect PNG pixels", result)).toBe(0);
	return Number(result.stdout.trim()) > 1;
}

async function screenHelperCount(): Promise<number> {
	const result = await runPowerShell(
		`@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'goblin-screen-.*\\.ps1' }).Count`,
	);
	expect(result.exitCode, psFailure("count screen helpers", result)).toBe(0);
	return Number(result.stdout.trim() || "0");
}

async function waitHelperGone(label: string, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await screenHelperCount()) === 0) return;
		await Bun.sleep(200);
	}
	expect(await screenHelperCount(), `${label}: screen helper still running`).toBe(0);
}

const TEST_WINDOW_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WinFocus {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int n);
}
'@
$readyFile = $args[0]
$textFile = $args[1]
$clickFile = $args[2]
$dragFile = $args[3]
$script:dragPoints = New-Object System.Collections.ArrayList
$script:dragActive = $false
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Goblin screen test'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(140, 160)
$form.ClientSize = New-Object System.Drawing.Size(420, 240)
$form.TopMost = $true
$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.Location = New-Object System.Drawing.Point(16, 16)
$box.Size = New-Object System.Drawing.Size(380, 90)
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Click target'
$button.Location = New-Object System.Drawing.Point(16, 130)
$button.Size = New-Object System.Drawing.Size(120, 36)
$button.Add_Click({ [System.IO.File]::WriteAllText($clickFile, 'clicked') })
$box.Add_TextChanged({ [System.IO.File]::WriteAllText($textFile, $box.Text) })
$form.Controls.Add($box)
$form.Controls.Add($button)
$form.Add_MouseDown({
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        $script:dragActive = $true
        $script:dragPoints.Clear()
        $p = $form.PointToScreen($e.Location)
        [void]$script:dragPoints.Add("$($p.X),$($p.Y)")
        [System.IO.File]::WriteAllText($dragFile, ($script:dragPoints -join ';'))
    }
})
$form.Add_MouseMove({
    param($sender, $e)
    if ($script:dragActive) {
        $p = $form.PointToScreen($e.Location)
        [void]$script:dragPoints.Add("$($p.X),$($p.Y)")
        [System.IO.File]::WriteAllText($dragFile, ($script:dragPoints -join ';'))
    }
})
$form.Add_MouseUp({
    param($sender, $e)
    if ($script:dragActive) {
        $script:dragActive = $false
        $p = $form.PointToScreen($e.Location)
        [void]$script:dragPoints.Add("$($p.X),$($p.Y)")
        [System.IO.File]::WriteAllText($dragFile, ($script:dragPoints -join ';'))
    }
})
$form.Add_Shown({
    $form.Activate()
    $box.Focus()
    $p1 = $box.PointToScreen((New-Object System.Drawing.Point(30, 30)))
    $p2 = $button.PointToScreen((New-Object System.Drawing.Point(60, 18)))
    $d1 = $form.PointToScreen((New-Object System.Drawing.Point(220, 150)))
    $d2 = $form.PointToScreen((New-Object System.Drawing.Point(360, 200)))
    $json = '{"textX":' + $p1.X + ',"textY":' + $p1.Y + ',"buttonX":' + $p2.X + ',"buttonY":' + $p2.Y + ',"dragFromX":' + $d1.X + ',"dragFromY":' + $d1.Y + ',"dragToX":' + $d2.X + ',"dragToY":' + $d2.Y + '}'
    [System.IO.File]::WriteAllText($readyFile, $json)
})
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
    if ($form.Visible -and -not $form.ContainsFocus) {
        [WinFocus]::ShowWindow($form.Handle, 5) | Out-Null
        [WinFocus]::SetForegroundWindow($form.Handle) | Out-Null
        $box.Focus()
    }
})
$timer.Start()
[System.Windows.Forms.Application]::Run($form)
`;

async function startTestWindow(dir: string) {
	const script = join(dir, "test-window.ps1");
	const ready = join(dir, "window-ready.json");
	const textFile = join(dir, "window-text.txt");
	const clickFile = join(dir, "window-click.txt");
	const dragFile = join(dir, "window-drag.txt");
	writeFileSync(script, TEST_WINDOW_SCRIPT, "utf8");
	const proc = Bun.spawn(
		["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, ready, textFile, clickFile, dragFile],
		{ stdout: "pipe", stderr: "pipe" },
	);
	procs.push(proc);
	await waitUntil(() => readFileSyncOrEmpty(ready).endsWith("}"), "test window ready", 15_000);
	const points = JSON.parse(readFileSync(ready, "utf8")) as {
		textX: number;
		textY: number;
		buttonX: number;
		buttonY: number;
		dragFromX: number;
		dragFromY: number;
		dragToX: number;
		dragToY: number;
	};
	return { proc, points, textFile, clickFile, dragFile };
}

function handLogFile(r: Awaited<ReturnType<typeof exeRig>>): string {
	return join(r.local, "GoblinHand", "hand.log");
}

function handLogText(r: Awaited<ReturnType<typeof exeRig>>): string {
	const file = handLogFile(r);
	return existsSync(file) ? readFileSync(file, "utf8") : "<no hand log>";
}

function screenFailure(label: string, r: Awaited<ReturnType<typeof exeRig>>, error: unknown): Error {
	const item = r.server.screenAttention().at(-1);
	const cause = item === undefined ? "<none>" : `${item.state}: ${item.cause ?? "<no cause>"}`;
	return new Error(`${label}\nend cause: ${cause}\nhand log:\n${handLogText(r)}\n${String(error)}`);
}

async function expectScreenRefusal(
	label: string,
	r: Awaited<ReturnType<typeof exeRig>>,
	call: Promise<unknown>,
	pattern: RegExp,
): Promise<void> {
	const err = await call.then(
		() => null,
		(error: unknown) => error,
	);
	if (err !== null && pattern.test(String(err))) return;
	const exitCode = await Promise.race([r.proc.exited, Bun.sleep(3000).then(() => "running" as const)]);
	const stderr = exitCode === "running" ? "<still running>" : await new Response(r.proc.stderr).text();
	throw screenFailure(
		`${label}: expected ${pattern}\nhand exit: ${exitCode}\nhand stderr:\n${stderr}`,
		r,
		err,
	);
}

async function waitWithLog(
	label: string,
	r: Awaited<ReturnType<typeof exeRig>>,
	cond: () => boolean | Promise<boolean>,
	timeoutMs = 15_000,
): Promise<void> {
	try {
		await waitUntil(cond, label, timeoutMs);
	} catch (err) {
		throw screenFailure(label, r, err);
	}
}

async function screenAsking(
	r: Awaited<ReturnType<typeof exeRig>>,
	conversation = "app/screen-test",
	reason = "test screen access",
): Promise<{ started: Promise<{ sessionId: string; hand: string }>; sessionId: string }> {
	const started = r.server.screenStart(r.name, conversation, reason);
	void started.catch(() => undefined);
	try {
		await waitUntil(() => {
			const screens = r.server.screenAttention().filter((item) => item.conversationId === conversation);
			const ended = screens.find((item) => item.state === "ended");
			if (ended !== undefined) throw new Error(`screen ended before asking: ${ended.cause}`);
			const asking = screens.find((item) => item.state === "asking");
			return (
				asking !== undefined &&
				readFileSyncOrEmpty(handLogFile(r)).includes(
					`screen helper asking session=${asking.sessionId}`,
				)
			);
		}, "screen asking reported by helper", 15_000);
	} catch (err) {
		throw screenFailure("screen asking reported by helper", r, err);
	}
	const asking = r.server.screenAttention().find(
		(item) => item.conversationId === conversation && item.state === "asking",
	);
	if (asking === undefined) {
		throw screenFailure("screen asking missing after helper report", r, "missing asking state");
	}
	return { started, sessionId: asking.sessionId };
}

function readFileSyncOrEmpty(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

async function startScreen(r: Awaited<ReturnType<typeof exeRig>>, conversation = "app/screen-test", reason = "test screen access") {
	const { started, sessionId } = await screenAsking(r, conversation, reason);
	const decision = r.server.screenDecision(r.handId, sessionId, "allow");
	expect(decision).toEqual({ ok: true, state: "active" });
	let result: { sessionId: string; hand: string };
	try {
		result = await started;
	} catch (err) {
		throw screenFailure("screen start failed after allow", r, err);
	}
	await waitWithLog("screen active", r, () =>
		r.server.screenAttention().some((item) => item.sessionId === result.sessionId && item.state === "active"),
	);
	return { sessionId: result.sessionId, conversation };
}

const KEY_PROBE_CLASS = `using System;
using System.Runtime.InteropServices;
public static class GoblinKeyProbe {
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}`;

async function keysDown(vks: number[]): Promise<number[]> {
	const script = `Add-Type -TypeDefinition @'
${KEY_PROBE_CLASS}
'@
$out = @()
foreach ($k in @(${vks.join(",")})) {
    $v = [GoblinKeyProbe]::GetAsyncKeyState([int]$k)
    if (($v -band 0x8000) -ne 0) { $out += $k }
}
Write-Output ($out -join ",")`;
	const result = await runPowerShell(script);
	expect(result.exitCode, psFailure("read async key state", result)).toBe(0);
	const text = result.stdout.trim();
	return text === "" ? [] : text.split(",").map((value) => Number(value));
}

const OVERLAY_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OverlayTop {
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    public static void Raise(IntPtr hWnd) {
        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
    public static uint PidAt(int x, int y) {
        POINT p = new POINT();
        p.X = x;
        p.Y = y;
        IntPtr h = WindowFromPoint(p);
        uint pid = 0;
        GetWindowThreadProcessId(h, out pid);
        return pid;
    }
}
'@
$readyFile = $args[0]
$coverFile = $args[1]
$statusFile = $args[2]
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.Width = [Math]::Min(600, $screen.Width)
$form.Height = 120
$form.Left = $screen.Left + [int](($screen.Width - $form.Width) / 2)
$form.Top = $screen.Top
$form.BackColor = [System.Drawing.Color]::Red
$script:pointX = $screen.Left + [int]($screen.Width / 2)
$script:pointY = $screen.Top + 10
$script:raised = $false
$form.Add_Shown({
    [System.IO.File]::WriteAllText($readyFile, "$($PID),$($script:pointX),$($script:pointY);")
})
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({
    if ((Test-Path $coverFile) -and -not $script:raised) {
        $script:raised = $true
        [OverlayTop]::Raise($form.Handle)
    }
    if ($script:raised) {
        $owner = [OverlayTop]::PidAt($script:pointX, $script:pointY)
        $fg = [OverlayTop]::GetForegroundWindow()
        [System.IO.File]::WriteAllText($statusFile, "$owner,$($fg.ToInt64()),$($PID);")
    }
})
$timer.Start()
[System.Windows.Forms.Application]::Run($form)
`;

async function startOverlay(dir: string) {
	const script = join(dir, "overlay.ps1");
	const ready = join(dir, "overlay-ready.txt");
	const cover = join(dir, "overlay-cover.txt");
	const status = join(dir, "overlay-status.txt");
	writeFileSync(script, OVERLAY_SCRIPT, "utf8");
	const proc = Bun.spawn(
		["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, ready, cover, status],
		{ stdout: "pipe", stderr: "pipe" },
	);
	procs.push(proc);
	await waitUntil(() => /^\d+,-?\d+,-?\d+;$/.test(readFileSyncOrEmpty(ready)), "overlay ready", 15_000);
	const [pidText, xText, yText] = readFileSync(ready, "utf8").replace(";", "").split(",");
	return {
		proc,
		pid: Number(pidText),
		x: Number(xText),
		y: Number(yText),
		coverFile: cover,
		statusFile: status,
	};
}

function overlayStatus(file: string): { owner: number; foreground: number; overlay: number } | null {
	const text = readFileSyncOrEmpty(file);
	if (!text.endsWith(";")) return null;
	const parts = text.slice(0, -1).split(",");
	if (parts.length !== 3) return null;
	const [owner, foreground, overlay] = parts.map(Number);
	if (![owner, foreground, overlay].every((value) => Number.isFinite(value))) return null;
	return { owner: owner ?? 0, foreground: foreground ?? 0, overlay: overlay ?? 0 };
}

function parseDragPoints(file: string): Array<[number, number]> {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.map((part) => {
			const [x, y] = part.split(",").map(Number);
			return [x ?? 0, y ?? 0] as [number, number];
		});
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
		"the screen helper compiles, and every physical mouse button pauses",
		async () => {
			const match = /\$source = @'\r?\n([\s\S]*?)\r?\n'@/.exec(SCREEN_HELPER_SCRIPT);
			expect(match).not.toBeNull();
			const source = match?.[1] ?? "";
			const script = `$ErrorActionPreference = 'Stop'
$source = @'
${source}
'@
try {
    Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll') -IgnoreWarnings -ErrorAction Stop
    Write-Output 'COMPILE_OK'
    $flags = [Reflection.BindingFlags]'NonPublic,Static'
    $type = [GoblinScreenHelper]
    $state = $type.GetField('state', $flags)
    $paused = $type.GetField('pauseRequested', $flags)
    $hook = $type.GetMethod('MouseHookProc', $flags)
    $mem = [Runtime.InteropServices.Marshal]::AllocHGlobal(64)
    foreach ($case in @(@(0x201, 0), @(0x204, 0), @(0x207, 0), @(0x20B, 0), @(0x20A, 0), @(0x20B, 1))) {
        for ($i = 0; $i -lt 64; $i += 4) { [Runtime.InteropServices.Marshal]::WriteInt32($mem, $i, 0) }
        [Runtime.InteropServices.Marshal]::WriteInt32($mem, 12, $case[1])
        $state.SetValue($null, 2)
        $paused.SetValue($null, $false)
        [void]$hook.Invoke($null, [object[]]@([int]0, [IntPtr]$case[0], $mem))
        Write-Output ('HOOK ' + $case[0] + ' injected=' + $case[1] + ' pause=' + $paused.GetValue($null))
    }
} catch {
    Write-Output ('COMPILE_FAILED: ' + $_.Exception.Message)
    if ($_.Exception.Errors) {
        foreach ($e in $_.Exception.Errors) { Write-Output $e.ToString() }
    }
    if ($Error.Count -gt 0) {
        $Error | ForEach-Object { Write-Output $_.ToString() }
    }
    exit 1
}`;
			const file = join(tmpDir("goblin-screen-compile-"), "compile-helper.ps1");
			writeFileSync(file, `\uFEFF${script}`, "utf8");
			const result = await runPowerShellFile(file);
			expect(result.exitCode, `helper source compile failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(
				0,
			);
			expect(result.stdout).toContain("COMPILE_OK");
			for (const message of [0x201, 0x204, 0x207, 0x20b, 0x20a]) {
				expect(result.stdout).toContain(`HOOK ${message} injected=0 pause=True`);
			}
			expect(result.stdout).toContain(`HOOK ${0x20b} injected=1 pause=False`);
		},
		90_000,
	);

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
					"(Get-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').GetValue('GoblinHand')",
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
			const exitOf = async (command: string) =>
				(await rig.server.run(rig.name, command, 20_000)).exitCode;
			const missing = await rig.server.run(rig.name, "Get-Item 'C:\\no-such-file'", 20_000);
			expect(missing.exitCode).toBe(0);
			expect(missing.output).toContain("no-such-file");
			expect(await exitOf("Get-Item 'C:\\no-such-file' -ErrorAction Stop")).toBe(1);
			expect(await exitOf("& { Get-Item 'C:\\no-such-file' -ErrorAction Stop }")).toBe(1);
			expect(await exitOf("Get-Item 'C:\\no-such-file' -ErrorAction SilentlyContinue")).toBe(0);
			expect(await exitOf("try { throw 'boom' } catch { }")).toBe(0);
			expect(await exitOf("cmd.exe /c 'echo note 1>&2 & exit 0' 2>&1")).toBe(0);
			expect(await exitOf("cmd.exe /c 'echo note 1>&2 & exit 5' 2>&1")).toBe(5);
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
		180_000,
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

	test(
		"a click aimed with a picture from before a screen size change is refused",
		async () => {
			const r = await exeRig("win-resize");
			const { sessionId, conversation } = await startScreen(r);
			let old: { width: number; height: number } | null = null;
			try {
				const first = await r.server.screenLook(r.name, conversation);
				const primary = first.monitors.find((monitor) => monitor.primary) ?? first.monitors[0]!;
				const next = primary.width === 800 ? { width: 1024, height: 768 } : { width: 800, height: 600 };
				old = await setResolution(next.width, next.height);
				await expectScreenRefusal(
					"click after a size change",
					r,
					r.server.screenAct(r.name, conversation, first.observationId, { action: "move", x: 5, y: 300 }),
					/screens changed/,
				);
				const second = await r.server.screenLook(r.name, conversation);
				expect(second.size).toEqual(next);
				const moved = await r.server.screenAct(r.name, conversation, second.observationId, {
					action: "move",
					x: 5,
					y: 300,
				});
				expect(moved.size).toEqual(next);
			} finally {
				if (old !== null) await setResolution(old.width, old.height);
				r.server.screenDecision(r.handId, sessionId, "stop");
				await waitHelperGone("screen size test");
			}
		},
		120_000,
	);

	test(
		"screen helper compiles, allows, looks, types unicode, clicks a test button, refuses its banner and ignores injected input",
		async () => {
			const r = await exeRig("win-screen");
			const testWindow = await startTestWindow(r.dir);
			const { sessionId, conversation } = await startScreen(r);
			try {
				const first = await r.server.screenLook(r.name, conversation);
				const dims = pngDimensions(first.png);
				expect(dims).toEqual(first.size);
				expect(Math.max(dims.width, dims.height)).toBeLessThanOrEqual(1568);
				const primary = first.monitors.find((monitor) => monitor.primary) ?? first.monitors[0]!;
				expect(dims.width).toBe(Math.round(primary.width * first.scale));
				expect(dims.height).toBe(Math.round(primary.height * first.scale));
				const pngPath = join(r.dir, "look.png");
				writeFileSync(pngPath, first.png);
				expect(await pngIsNonBlank(pngPath)).toBe(true);
				expect(
					r.server.screenAttention().find((item) => item.sessionId === sessionId)?.state,
				).toBe("active");

				const textPoint = toImagePoint(first, testWindow.points.textX, testWindow.points.textY);
				const afterFocus = await r.server.screenAct(r.name, conversation, first.observationId, {
					action: "click",
					x: textPoint.x,
					y: textPoint.y,
					button: "left",
				});
				const afterType = await r.server.screenAct(r.name, conversation, afterFocus.observationId, {
					action: "type",
					text: "héllo 世界",
				});
				await waitUntil(
					() =>
						existsSync(testWindow.textFile) &&
						readFileSync(testWindow.textFile, "utf8").includes("héllo 世界"),
					"unicode text arrived",
					10_000,
				);
				expect(
					r.server.screenAttention().find((item) => item.sessionId === sessionId)?.state,
				).toBe("active");

				const buttonPoint = toImagePoint(afterType, testWindow.points.buttonX, testWindow.points.buttonY);
				const afterClick = await r.server.screenAct(r.name, conversation, afterType.observationId, {
					action: "click",
					x: buttonPoint.x,
					y: buttonPoint.y,
					button: "left",
				});
				await waitUntil(
					() => existsSync(testWindow.clickFile) && readFileSync(testWindow.clickFile, "utf8") === "clicked",
					"button clicked",
					10_000,
				);
				expect(
					r.server.screenAttention().find((item) => item.sessionId === sessionId)?.state,
				).toBe("active");

				const bannerPrimary = afterClick.monitors.find((monitor) => monitor.primary) ?? afterClick.monitors[0]!;
				const bannerX = bannerPrimary.left + Math.round((bannerPrimary.width - 430) / 2) + 388;
				const bannerY = bannerPrimary.top + 17;
				const bannerPoint = toImagePoint(afterClick, bannerX, bannerY);
				await expectScreenRefusal(
					"banner click",
					r,
					r.server.screenAct(r.name, conversation, afterClick.observationId, {
						action: "click",
						x: bannerPoint.x,
						y: bannerPoint.y,
						button: "left",
					}),
					/own screen|refusing/i,
				);
				expect(
					r.server.screenAttention().find((item) => item.sessionId === sessionId)?.state,
				).toBe("active");
				expect(handLogText(r)).not.toContain("héllo 世界");
				expect(handLogText(r)).not.toContain("test screen access");
			} finally {
				const still = r.server.screenAttention().find((item) => item.sessionId === sessionId);
				if (still?.state === "active" || still?.state === "paused" || still?.state === "asking") {
					r.server.screenDecision(r.handId, sessionId, "stop");
				}
				await waitHelperGone("main screen test");
			}
		},
		120_000,
	);

	test(
		"a refused look keeps the screen session and the connection",
		async () => {
			const r = await exeRig("win-screen-refused-look");
			const { sessionId, conversation } = await startScreen(r, "app/refused-look");
			try {
				await expectScreenRefusal(
					"missing monitor",
					r,
					r.server.screenLook(r.name, conversation, 15),
					/monitor index is out of range/i,
				);
				const looked = await r.server.screenLook(r.name, conversation);
				expect(looked.png.byteLength).toBeGreaterThan(0);
			} finally {
				r.server.screenDecision(r.handId, sessionId, "stop");
			}
			await waitHelperGone("refused look");
		},
		90_000,
	);

	test(
		"screen deny path ends the session and removes the helper",
		async () => {
			const r = await exeRig("win-screen-deny");
			const { started, sessionId } = await screenAsking(r, "app/screen-deny", "deny me");
			expect(r.server.screenDecision(r.handId, sessionId, "deny")).toEqual({
				ok: true,
				state: "ended",
			});
			await expect(started).rejects.toThrow(/denied/);
			expect(r.server.screenAttention().find((item) => item.sessionId === sessionId)).toMatchObject({
				state: "ended",
				cause: "denied",
			});
			await waitHelperGone("denied screen");
		},
		90_000,
	);

	test(
		"hooks must install or the screen session is refused",
		async () => {
			const r = await exeRig("win-screen-hooks-fail", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_FAIL_HOOKS: "1",
			});
			const started = r.server.screenStart(r.name, "app/hooks-fail", "need hooks");
			const err = await started.then(
				() => null,
				(error: unknown) => error,
			);
			expect(err).not.toBeNull();
			expect(String(err)).toMatch(/input hooks/i);
			await waitWithLog(
				"hook failure ends session",
				r,
				() =>
					r.server
						.screenAttention()
						.some((item) => item.state === "ended" && /input hooks/i.test(item.cause ?? "")),
			);
			await waitHelperGone("hook failure");
		},
		90_000,
	);

	test(
		"look runs on a worker thread while the hook thread stays free",
		async () => {
			const r = await exeRig("win-screen-look-worker", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_LOOK_DELAY_MS: "1500",
			});
			const { sessionId, conversation } = await startScreen(r, "app/look-worker");
			try {
				await expect(r.server.screenLook(r.name, conversation)).rejects.toThrow(/paused/i);
				await waitWithLog(
					"slow look paused by hook thread",
					r,
					() =>
						r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "paused"),
					5000,
				);
			} finally {
				r.server.screenDecision(r.handId, sessionId, "stop");
			}
			await waitHelperGone("look worker");
		},
		90_000,
	);

	test(
		"a capture that finishes after a pause starts is dropped",
		async () => {
			const r = await exeRig("win-screen-pause-after-capture", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_PAUSE_AFTER_CAPTURE: "1",
			});
			const { sessionId, conversation } = await startScreen(r, "app/pause-after-capture");
			try {
				await expect(r.server.screenLook(r.name, conversation)).rejects.toThrow(/paused/i);
				await waitWithLog(
					"post-capture pause",
					r,
					() =>
						r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "paused"),
					5000,
				);
			} finally {
				r.server.screenDecision(r.handId, sessionId, "stop");
			}
			await waitHelperGone("post-capture pause");
		},
		90_000,
	);

	test(
		"hooks reinstall periodically and on Continue, and a failed reinstall ends the session",
		async () => {
			const continued = await exeRig("win-screen-reinstall-continue", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_FAIL_REINSTALL: "1",
			});
			const pausedRun = await startScreen(continued, "app/reinstall-continue");
			await waitWithLog(
				"auto pause before continue",
				continued,
				() =>
					continued.server
						.screenAttention()
						.some((item) => item.sessionId === pausedRun.sessionId && item.state === "paused"),
			);
			expect(continued.server.screenDecision(continued.handId, pausedRun.sessionId, "continue")).toEqual({
				ok: true,
				state: "active",
			});
			await waitWithLog(
				"failed continue reinstall ends session",
				continued,
				() =>
					continued.server
						.screenAttention()
						.some(
							(item) =>
								item.sessionId === pausedRun.sessionId &&
								item.state === "ended" &&
								/input hooks/i.test(item.cause ?? ""),
						),
			);
			await waitHelperGone("continue reinstall failure");

			const periodicFail = await exeRig("win-screen-reinstall-fail", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_REINSTALL_MS: "150",
				GOBLIN_HAND_SCREEN_TEST_FAIL_REINSTALL_AFTER: "8",
			});
			const failedRun = await startScreen(periodicFail, "app/reinstall-fail");
			await waitWithLog(
				"periodic reinstall failure ends session",
				periodicFail,
				() =>
					periodicFail.server
						.screenAttention()
						.some(
							(item) =>
								item.sessionId === failedRun.sessionId &&
								item.state === "ended" &&
								/input hooks/i.test(item.cause ?? ""),
						),
				5000,
			);
			await waitHelperGone("periodic reinstall failure");

			const periodicOk = await exeRig("win-screen-reinstall-ok", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_REINSTALL_MS: "100",
			});
			const okRun = await startScreen(periodicOk, "app/reinstall-ok");
			await Bun.sleep(450);
			expect(
				periodicOk.server.screenAttention().find((item) => item.sessionId === okRun.sessionId)?.state,
			).toBe("active");
			const looked = await periodicOk.server.screenLook(periodicOk.name, okRun.conversation);
			expect(looked.png.byteLength).toBeGreaterThan(0);
			periodicOk.server.screenDecision(periodicOk.handId, okRun.sessionId, "stop");
			await waitHelperGone("periodic reinstall success");
		},
		150_000,
	);

	test(
		"drag moves in interpolated steps, and stop during a held drag releases every key",
		async () => {
			const dragRig = await exeRig("win-screen-drag", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_DRAG_STEP_MS: "30",
			});
			const window = await startTestWindow(dragRig.dir);
			const dragRun = await startScreen(dragRig, "app/screen-drag");
			try {
				const first = await dragRig.server.screenLook(dragRig.name, dragRun.conversation);
				const from = toImagePoint(first, window.points.dragFromX, window.points.dragFromY);
				const to = toImagePoint(first, window.points.dragToX, window.points.dragToY);
				await dragRig.server.screenAct(dragRig.name, dragRun.conversation, first.observationId, {
					action: "drag",
					from_x: from.x,
					from_y: from.y,
					to_x: to.x,
					to_y: to.y,
					button: "left",
				});
				await waitUntil(() => parseDragPoints(window.dragFile).length >= 2, "drag points recorded", 10_000);
				const points = parseDragPoints(window.dragFile);
				const unique = new Set(points.map(([x, y]) => `${x},${y}`));
				expect(unique.size).toBeGreaterThanOrEqual(10);
				expect(points[0]).not.toEqual(points[points.length - 1]);
			} finally {
				dragRig.server.screenDecision(dragRig.handId, dragRun.sessionId, "stop");
			}
			await waitHelperGone("drag interpolation");

			const heldRig = await exeRig("win-screen-held", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_DRAG_STEP_MS: "400",
			});
			const heldRun = await startScreen(heldRig, "app/screen-held");
			const heldLook = await heldRig.server.screenLook(heldRig.name, heldRun.conversation);
			const primary = heldLook.monitors.find((monitor) => monitor.primary) ?? heldLook.monitors[0]!;
			const fromScreen = {
				x: primary.left + Math.round(primary.width * 0.35),
				y: primary.top + Math.round(primary.height * 0.45),
			};
			const toScreen = {
				x: primary.left + Math.round(primary.width * 0.55),
				y: primary.top + Math.round(primary.height * 0.55),
			};
			const heldFrom = toImagePoint(heldLook, fromScreen.x, fromScreen.y);
			const heldTo = toImagePoint(heldLook, toScreen.x, toScreen.y);
			const heldAct = heldRig.server.screenAct(
				heldRig.name,
				heldRun.conversation,
				heldLook.observationId,
				{
					action: "drag",
					from_x: heldFrom.x,
					from_y: heldFrom.y,
					to_x: heldTo.x,
					to_y: heldTo.y,
					button: "left",
					modifiers: ["ctrl", "shift"],
				},
			);
			const heldErr = heldAct.then(
				() => null,
				(error: unknown) => error,
			);
			try {
				await waitUntil(async () => {
					const down = await keysDown([0x11, 0x10]);
					return down.includes(0x11) && down.includes(0x10);
				}, "held modifiers down", 5000);
				expect(heldRig.server.screenDecision(heldRig.handId, heldRun.sessionId, "stop")).toEqual({
					ok: true,
					state: "ended",
				});
				expect(await heldErr).not.toBeNull();
				await waitHelperGone("held drag stop");
				await waitUntil(async () => {
					const down = await keysDown([0x11, 0x10, 0xA2, 0xA3, 0xA0, 0xA1, 0x01]);
					return down.length === 0;
				}, "no key or mouse button left down", 5000);
			} finally {
				heldRig.server.screenDecision(heldRig.handId, heldRun.sessionId, "stop");
			}
		},
		180_000,
	);

	test(
		"the banner returns above another topmost window without activating",
		async () => {
			const r = await exeRig("win-screen-banner-topmost", {
				GOBLIN_HAND_SCREEN_TEST_PAUSE: "1",
				GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE: "1",
			});
			const { sessionId } = await startScreen(r, "app/banner-topmost");
			const overlay = await startOverlay(r.dir);
			try {
				writeFileSync(overlay.coverFile, "cover");
				let coveredForeground: number | null = null;
				await waitWithLog(
					"overlay covers banner",
					r,
					() => {
						const status = overlayStatus(overlay.statusFile);
						if (status === null || status.owner !== overlay.pid) return false;
						coveredForeground = status.foreground;
						return true;
					},
					5000,
				);
				let afterForeground: number | null = null;
				await waitWithLog(
					"banner reasserts above topmost window",
					r,
					() => {
						const status = overlayStatus(overlay.statusFile);
						if (status === null || status.owner === overlay.pid || status.owner === 0) return false;
						afterForeground = status.foreground;
						return true;
					},
					6000,
				);
				expect(afterForeground as number | null).not.toBeNull();
				expect(afterForeground as number | null).toBe(coveredForeground);
			} finally {
				r.server.screenDecision(r.handId, sessionId, "stop");
				await waitHelperGone("banner topmost");
			}
		},
		120_000,
	);

	test(
		"test-only pause flag pauses the session, refuses look and resumes with app continue",
		async () => {
			const r = await exeRig("win-screen-pause", { GOBLIN_HAND_SCREEN_TEST_PAUSE: "1" });
			const { sessionId, conversation } = await startScreen(r, "app/screen-pause");
			try {
				await waitUntil(
					() => r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "paused"),
					"auto pause",
					10_000,
				);
				await expect(r.server.screenLook(r.name, conversation)).rejects.toThrow(/paused/);
				expect(r.server.screenDecision(r.handId, sessionId, "continue")).toEqual({
					ok: true,
					state: "active",
				});
				await waitUntil(
					() =>
						r.server.screenAttention().some(
							(item) => item.sessionId === sessionId && item.state === "active",
						),
					"resumed active",
					10_000,
				);
				const looked = await r.server.screenLook(r.name, conversation);
				expect(looked.png.byteLength).toBeGreaterThan(0);
				expect(r.server.screenDecision(r.handId, sessionId, "stop")).toEqual({
					ok: true,
					state: "ended",
				});
				await waitHelperGone("paused screen");
			} finally {
				const still = r.server.screenAttention().find((item) => item.sessionId === sessionId);
				if (still?.state === "active" || still?.state === "paused" || still?.state === "asking") {
					r.server.screenDecision(r.handId, sessionId, "stop");
				}
			}
		},
		120_000,
	);

	test(
		"screen stop and a dropped connection remove the helper process within 3 s",
		async () => {
			const stopped = await exeRig("win-screen-stop");
			const first = await startScreen(stopped, "app/screen-stop");
			await waitUntil(async () => (await screenHelperCount()) >= 1, "helper running", 5000);
			expect(stopped.server.screenDecision(stopped.handId, first.sessionId, "stop")).toEqual({
				ok: true,
				state: "ended",
			});
			await waitHelperGone("stopped screen", 3000);

			const dropped = await exeRig("win-screen-drop");
			const second = await startScreen(dropped, "app/screen-drop");
			await waitUntil(async () => (await screenHelperCount()) >= 1, "second helper running", 5000);
			dropped.server.stop();
			await dropped.server.stopped;
			await waitUntil(
				() =>
					dropped.server
						.screenAttention()
						.some((item) => item.sessionId === second.sessionId && item.state === "ended"),
				"dropped session ended",
				5000,
			);
			await waitHelperGone("dropped screen", 3000);
		},
		120_000,
	);
});
