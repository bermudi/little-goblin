import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { peSubsystemOffset, patchPeSubsystem } from "../scripts/build-hand.ts";
import { tmpDir } from "../src/testkit.ts";
import { buildRunCommand, buildWindowsCommand } from "./command.ts";
import { appendRotatingLog, handLogPath } from "./log.ts";
import {
	connectUrl,
	defaultHandName,
	saveHandState,
	handStatePath,
	isLoopbackUrl,
	pairUrl,
	validateHandUrl,
} from "./state.ts";
import { resolveRemotePath } from "./transfer.ts";

describe("command builders", () => {
	test("windows command writes BOM, UTF-8 encoding, exit-code wrapper and exact argv", () => {
		const built = buildWindowsCommand("Write-Output 'hi'", "C:\\temp\\job.ps1");
		expect(built.argv).toEqual([
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			"C:\\temp\\job.ps1",
		]);
		expect(built.script.charCodeAt(0)).toBe(0xfeff);
		expect([...Buffer.from(built.script, "utf8").subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
		expect(built.script).toContain("[Console]::OutputEncoding");
		expect(built.script).toContain("UTF8");
		expect(built.script).toContain("Write-Output 'hi'");
		expect(built.script).toContain("exit $LASTEXITCODE");
	});

	test("posix uses /bin/bash -c and windows dispatch returns the windows spec", () => {
		const posix = buildRunCommand("echo hi", "linux", "/tmp/unused.ps1");
		expect(posix).toEqual({ argv: ["/bin/bash", "-c", "echo hi"], script: null });
		const win = buildRunCommand("dir", "win32", "C:\\x\\job.ps1");
		expect(win.script?.charCodeAt(0)).toBe(0xfeff);
		expect(win.argv[0]).toBe("powershell.exe");
	});
});

describe("hand state paths and URLs", () => {
	test("state paths follow LOCALAPPDATA on Windows and XDG_STATE_HOME elsewhere", () => {
		expect(
			handStatePath("win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "C:\\Users\\me"),
		).toBe("C:\\Users\\me\\AppData\\Local\\GoblinHand\\hand.json");
		expect(handStatePath("win32", {}, "C:\\Users\\me")).toBe(
			"C:\\Users\\me\\AppData\\Local\\GoblinHand\\hand.json",
		);
		expect(handStatePath("linux", { XDG_STATE_HOME: "/state" }, "/home/me")).toBe(
			"/state/goblin-hand/hand.json",
		);
		expect(handStatePath("linux", {}, "/home/me")).toBe(
			"/home/me/.local/state/goblin-hand/hand.json",
		);
	});

	test("urls must be https unless loopback, and endpoints derive from the base", () => {
		expect(validateHandUrl("https://goblin.example").toString()).toBe("https://goblin.example/");
		expect(validateHandUrl("http://127.0.0.1:8788").toString()).toBe("http://127.0.0.1:8788/");
		expect(validateHandUrl("http://localhost:8788").protocol).toBe("http:");
		expect(validateHandUrl("http://[::1]:8788").protocol).toBe("http:");
		expect(() => validateHandUrl("http://goblin.example")).toThrow("https");
		expect(() => validateHandUrl("ftp://goblin.example")).toThrow("https");
		expect(() => validateHandUrl("https://user:pass@goblin.example")).toThrow("credentials");
		expect(isLoopbackUrl(new URL("http://localhost"))).toBe(true);
		expect(isLoopbackUrl(new URL("http://example.com"))).toBe(false);
		const base = validateHandUrl("https://goblin.example/base");
		expect(pairUrl(base).toString()).toBe("https://goblin.example/base/hand/pair");
		expect(connectUrl(base).toString()).toBe("wss://goblin.example/base/hand/connect");
	});

	test("a failed state save leaves no file with the new key behind", () => {
		const dir = tmpDir("goblin-hand-state-");
		mkdirSync(join(dir, "hand.json"));
		const state = { url: "https://goblin.example", id: "i", key: "k", name: "desk" };
		expect(() => saveHandState(state, join(dir, "hand.json"))).toThrow();
		expect(readdirSync(dir)).toEqual(["hand.json"]);
	});

	test("default hand name sanitizes hostnames", () => {
		expect(defaultHandName("DESKTOP_ABC.local")).toBe("desktop-abc-local");
		expect(defaultHandName("---")).toBe("hand");
	});

	test("build-hand leaves an existing exe untouched and no temp file on a failed build", () => {
		const dir = tmpDir("goblin-hand-build-");
		const out = join(dir, "goblin-hand.exe");
		writeFileSync(out, "old-exe");
		const script = join(import.meta.dir, "..", "scripts", "build-hand.ts");
		const result = spawnSync(process.execPath, [script, "--out", out], {
			cwd: dir,
			encoding: "utf8",
		});
		expect(result.status).not.toBe(0);
		expect(readFileSync(out, "utf8")).toBe("old-exe");
		expect(readdirSync(dir)).toEqual(["goblin-hand.exe"]);
	});

	test("PE subsystem patch checks the signature and writes 2", () => {
		const bytes = new Uint8Array(0x200);
		bytes[0] = 0x4d;
		bytes[1] = 0x5a;
		const pe = 0x80;
		bytes[0x3c] = pe;
		bytes[pe] = 0x50;
		bytes[pe + 1] = 0x45;
		const opt = pe + 24;
		bytes[opt] = 0x0b;
		bytes[opt + 1] = 0x02;
		const sub = opt + 68;
		bytes[sub] = 3;
		expect(peSubsystemOffset(bytes)).toBe(sub);
		expect(patchPeSubsystem(bytes)).toBe(sub);
		expect(bytes[sub]).toBe(2);
		expect(bytes[sub + 1]).toBe(0);
		const bad = bytes.slice();
		bad[pe] = 0;
		expect(() => peSubsystemOffset(bad)).toThrow("PE signature");
		const noMz = bytes.slice();
		noMz[0] = 0;
		expect(() => peSubsystemOffset(noMz)).toThrow("MZ");
	});

	test("Windows log keeps under 5 MiB with one old file", () => {
		const dir = tmpDir("goblin-hand-log-");
		const state = join(dir, "hand.json");
		const file = handLogPath(state);
		expect(file).toBe(join(dir, "hand.log"));
		appendRotatingLog(file, "aaaa\n", 10);
		appendRotatingLog(file, "bbbb\n", 10);
		appendRotatingLog(file, "cccc\n", 10);
		expect(readFileSync(file, "utf8")).toBe("cccc\n");
		expect(readFileSync(`${file}.1`, "utf8")).toBe("aaaa\nbbbb\n");
		expect(existsSync(`${file}.2`)).toBe(false);
		appendRotatingLog(file, "dddd\n", 10);
		expect(readFileSync(file, "utf8")).toBe("cccc\ndddd\n");
		appendRotatingLog(file, "eeee\n", 10);
		expect(readFileSync(file, "utf8")).toBe("eeee\n");
		expect(readFileSync(`${file}.1`, "utf8")).toBe("cccc\ndddd\n");
		expect(statSync(file).size).toBeLessThanOrEqual(10);
	});

	test("remote paths resolve relative and tilde paths against the hand user's home", () => {
		expect(resolveRemotePath("sub/file.txt", "/home/op", "linux")).toBe("/home/op/sub/file.txt");
		expect(resolveRemotePath("~/sub/file.txt", "/home/op", "linux")).toBe(
			"/home/op/sub/file.txt",
		);
		expect(resolveRemotePath("~\\sub\\file.txt", "/home/op", "linux")).toBe(
			"/home/op/sub/file.txt",
		);
		expect(resolveRemotePath("/already/abs", "/home/op", "linux")).toBe("/already/abs");
		expect(resolveRemotePath("sub/file.txt", "C:\\Users\\op", "win32")).toBe(
			"C:\\Users\\op\\sub\\file.txt",
		);
		expect(resolveRemotePath("~/sub/file.txt", "C:\\Users\\op", "win32")).toBe(
			"C:\\Users\\op\\sub\\file.txt",
		);
		expect(resolveRemotePath("~\\sub\\file.txt", "C:\\Users\\op", "win32")).toBe(
			"C:\\Users\\op\\sub\\file.txt",
		);
		expect(resolveRemotePath("D:\\abs\\file.txt", "C:\\Users\\op", "win32")).toBe(
			"D:\\abs\\file.txt",
		);
	});
});
