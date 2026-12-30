export interface WindowsCommand {
	argv: string[];
	script: string;
}

export interface RunCommandSpec {
	argv: string[];
	script: string | null;
}

export function buildWindowsCommand(command: string, scriptPath: string): WindowsCommand {
	const script =
		"\uFEFF" +
		[
			"$ErrorActionPreference = 'Continue'",
			"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
			"$OutputEncoding = [Console]::OutputEncoding",
			"$global:LASTEXITCODE = 0",
			command,
			"$goblinOk = $?",
			"if (-not $goblinOk -and $LASTEXITCODE -eq 0 -and -not ($Error.Count -gt 0 -and $Error[0].FullyQualifiedErrorId -like 'NativeCommandError*')) { exit 1 }",
			"exit $LASTEXITCODE",
			"",
		].join("\n");
	return {
		argv: [
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			scriptPath,
		],
		script,
	};
}

export function buildRunCommand(
	command: string,
	platform: NodeJS.Platform,
	scriptPath: string,
): RunCommandSpec {
	if (platform === "win32") {
		const built = buildWindowsCommand(command, scriptPath);
		return { argv: built.argv, script: built.script };
	}
	return { argv: ["/bin/bash", "-c", command], script: null };
}
