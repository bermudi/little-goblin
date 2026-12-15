#!/usr/bin/env bun
import { containerNameForDesktop } from "../../../../src/desktops.ts";
import { DESKTOP_USER, SESSION_ENV, SESSION_SOCKET } from "../../../../src/desktops-cua.ts";

const [desktop] = process.argv.slice(2);
if (desktop === undefined) {
	process.stderr.write("usage: desktop-session.ts <desktop>\n");
	process.exit(64);
}
if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(desktop)) {
	process.stderr.write(`bad desktop name: ${desktop}\n`);
	process.exit(64);
}

const container = containerNameForDesktop(desktop);
const proc = Bun.spawn(
	[
		"podman",
		"exec",
		"-i",
		"--user",
		DESKTOP_USER,
		"--workdir",
		"/run/desk",
		...Object.entries(SESSION_ENV).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
		container,
		"cua-driver",
		"call",
		"start_session",
		"--socket",
		SESSION_SOCKET,
	],
	{ stdin: "pipe", stdout: "inherit", stderr: "inherit" },
);
proc.stdin.write(JSON.stringify({ session: desktop }));
proc.stdin.end();
process.exit(await proc.exited);
