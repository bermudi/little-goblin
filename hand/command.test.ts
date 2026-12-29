import { describe, expect, test } from "bun:test";
import { buildRunCommand, buildWindowsCommand } from "./command.ts";
import {
	connectUrl,
	defaultHandName,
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

	test("default hand name sanitizes hostnames", () => {
		expect(defaultHandName("DESKTOP_ABC.local")).toBe("desktop-abc-local");
		expect(defaultHandName("---")).toBe("hand");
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
