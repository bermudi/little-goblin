import { describe, expect, test } from "bun:test";
import { buildHandInstallScript } from "./hand-installer.ts";
import { HAND_NAME_PATTERN } from "./hand-protocol.ts";

describe("hand install script", () => {
	test("quotes public url and code as escaped single-quoted PowerShell values", () => {
		const url = "https://goblin.example/a'b";
		const code = "ABC'DEF";
		const script = buildHandInstallScript(`${url}///`, code);
		expect(script).toContain(`$baseUrl = 'https://goblin.example/a''b'`);
		expect(script).toContain(`$code = 'ABC''DEF'`);
		expect(script).not.toContain("a'b'");
		expect(script).not.toContain("ABC'DEF");
		const hostile = buildHandInstallScript("https://x.test", "x'; Write-Output pwn; '");
		expect(hostile).not.toContain("x'; Write-Output pwn");
	});

	test("contains the Windows 5.1 install, retry, autostart and uninstall steps", () => {
		const script = buildHandInstallScript("https://goblin.example", "CODE123");
		for (const needle of [
			"& {",
			"$ErrorActionPreference = 'Stop'",
			"$ProgressPreference = 'SilentlyContinue'",
			"$oldTls = [Net.ServicePointManager]::SecurityProtocol",
			"$oldTls -bor [Net.SecurityProtocolType]::Tls12",
			"[Net.ServicePointManager]::SecurityProtocol = $oldTls",
			"$root = Join-Path $env:LOCALAPPDATA 'GoblinHand'",
			".tmp",
			"Invoke-WebRequest",
			"/hand/goblin-hand.exe",
			"Authorization = 'Bearer ' + $code",
			"Move-Item -LiteralPath $downloadPath -Destination $installPath -Force",
			"@('pair', $baseUrl, $code)",
			"'--name'",
			"Read-Host",
			"$wrongAnswers -ge 3",
			"uninstall.ps1",
			"Remove-ItemProperty",
			"Set-ItemProperty -Path $runKey -Name 'GoblinHand'",
			"Start-Process -FilePath $installPath -ArgumentList @('run') -WindowStyle Hidden",
			"Write-Output 'Downloading'",
			"Write-Output 'Pairing'",
			"Paired as $pairedName. Goblin can now use this computer.",
			"powershell -NoProfile -ExecutionPolicy Bypass -File `\"$uninstallPath`\"",
		]) {
			expect(script).toContain(needle);
		}
		expect(script).toContain("'@");
		expect(script).toContain("Restore-Old");
	});

	test("keeps the session scoped, exits nowhere, and uses plain throws for errors", () => {
		const script = buildHandInstallScript("https://goblin.example", "CODE123");
		const lines = script.split("\n");
		expect(lines[0]).toBe("& {");
		expect(lines.at(-2)).toBe("}");
		expect(script).not.toMatch(/\bexit\b/);
		expect(script).not.toContain("Write-Host");
		expect(script).not.toContain("[Console]::Error");
		expect(script).toContain("throw ('Download failed. ' + $reason)");
		expect(script).toContain("throw 'Install failed.'");
		expect(script).toContain("throw 'Pairing failed.'");
		expect(script).toContain("if ($paired) {");
		expect(script).toContain("could not write uninstall.ps1");
		expect(script).toContain("could not set autostart");
		expect(script).toContain("could not start Goblin");
		expect(script).toContain("} finally {");
		expect(lines).toContain("'@");
		expect(lines.find((line) => line === "'@")).toBe("'@");
	});

	test("validates retry names against the shared HAND_NAME_PATTERN", () => {
		const script = buildHandInstallScript("https://goblin.example", "CODE123");
		expect(script).toContain(`$namePattern = '${HAND_NAME_PATTERN.source}'`);
		expect(script).toContain("$answer.Trim().ToLowerInvariant()");
		expect(script).toContain("$next -notmatch $namePattern");
		expect(script).toContain("$wrongAnswers -ge 3");
		expect(script).toContain("Names use 1-31 lowercase letters, numbers or dashes");
	});
});
