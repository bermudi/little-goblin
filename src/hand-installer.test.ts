import { describe, expect, test } from "bun:test";
import { buildHandInstallScript } from "./hand-installer.ts";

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
			"$ErrorActionPreference = 'Stop'",
			"$ProgressPreference = 'SilentlyContinue'",
			"[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
			"$root = Join-Path $env:LOCALAPPDATA 'GoblinHand'",
			".tmp",
			"Invoke-WebRequest",
			"/hand/goblin-hand.exe",
			"Authorization = 'Bearer ' + $code",
			"Move-Item -LiteralPath $downloadPath -Destination $installPath -Force",
			"@('pair', $baseUrl, $code)",
			"'--name'",
			"Read-Host",
			"$retries -ge 3",
			"uninstall.ps1",
			"Remove-ItemProperty",
			"Set-ItemProperty -Path $runKey -Name 'GoblinHand'",
			"Start-Process -FilePath $installPath -ArgumentList @('run') -WindowStyle Hidden",
			"Write-Output \"Paired as $pairedName\"",
		]) {
			expect(script).toContain(needle);
		}
		expect(script).toContain("'@");
		expect(script).toContain("Restore-Old");
	});
});
