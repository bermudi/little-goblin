import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { brokerPassCli } from "../src/broker-pass-cli.ts";
import { brokerOperations, durations, makePassBroker } from "../src/pass-broker.ts";
import { log } from "../src/log.ts";

const uid = process.getuid?.();
const [directory, executable, goblinUid] = process.argv.slice(2);
if (!process.stdin.isTTY || !uid || !goblinUid || !/^[1-9]\d*$/.test(goblinUid) || Number(goblinUid) === uid ||
	!directory?.startsWith("/") || !executable?.startsWith("/") || !process.env.HOME) {
	throw new Error("Run interactively as the dedicated broker user with absolute socket directory, absolute pass-cli path and separate Goblin UID");
}
process.umask(0o077);
const home = realpathSync(process.env.HOME);
const state = join(home, ".goblin-pass");
const session = join(state, "session");
for (const dir of [state, session]) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error("Unsafe broker directory");
}
const shared = lstatSync(directory);
if (!shared.isDirectory() || shared.uid !== uid || (shared.mode & 0o2077) !== 0o2010) {
	throw new Error("Use a broker-owned setgid directory with group traversal and no group write or public access");
}
function lockDirectory(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const result = Bun.spawnSync(["/usr/bin/flock", "-xn", "0"], { stdin: fd, stdout: "ignore", stderr: "inherit" });
		if (result.exitCode !== 0) throw new Error("Could not lock broker directory: " + path);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	return { fd, [Symbol.dispose]: () => closeSync(fd) };
}

using stateLock = lockDirectory(state);
using socketLock = lockDirectory(directory);
const operations = brokerOperations.parse(JSON.parse(readFileSync(join(state, "operations.json"), "utf8")));
const socket = join(directory, "broker.sock");
const existing = lstatSync(socket, { throwIfNoEntry: false });
if (existing !== undefined) {
	if (!existing.isSocket() || existing.uid !== uid) throw new Error("Unsafe existing broker socket path");
	await new Promise<void>((resolve, reject) => {
		const probe = createConnection(socket);
		probe.once("connect", () => {
			probe.destroy();
			reject(new Error("A broker is already listening"));
		});
		probe.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNREFUSED") resolve();
			else reject(new Error("Could not check the existing broker socket", { cause: error }));
		});
		probe.setTimeout(1_000, () => {
			probe.destroy();
			reject(new Error("Timed out checking the existing broker socket"));
		});
	});
	unlinkSync(socket);
	log.info("Removed stale Pass broker socket");
}
const adapter = brokerPassCli(home, executable, { stateLockFd: stateLock.fd });
const broker = makePassBroker(join(state, "approvals.sqlite"), operations, adapter);
const server = Bun.serve({
	unix: socket,
	maxRequestBodySize: 1024,
	fetch(req, owner) {
		owner.timeout(req, 150);
		return broker.handle(req);
	},
	error() {
		log.error("Pass broker request failed");
		return new Response("Unavailable", { status: 500 });
	},
});
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const closeTerminal = () => terminal.close();
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, closeTerminal);
terminal.on("SIGINT", closeTerminal);
const print = (line: string) => process.stdout.write(line + "\n");
function show() {
	for (const { op, grant } of broker.list()) {
		const expiry = grant?.expires ? " until " + new Date(grant.expires).toISOString() : "";
		print(`\n${op.name}   ${grant?.duration ?? "blocked"}${expiry}`);
		print(`  ${JSON.stringify(op.command)}\n  pass://${op.share}/${op.item}/${op.field}`);
	}
	print("\nallow NAME " + durations.join("|") + "   ·   revoke NAME   ·   end   ·   history   ·   list   ·   quit");
}
try {
	chmodSync(socket, 0o660);
	show();
	terminal.setPrompt("Pass › ");
	terminal.prompt();
	for await (const line of terminal) {
		const [action, name, duration, ...extra] = line.trim().split(/\s+/);
		if (action === "quit") break;
		if (action === "history") {
			for (const row of broker.history()) print(JSON.stringify(row));
		} else if (action === "end") broker.endSession();
		else if (name && operations.some((op) => op.name === name)) {
			const mode = durations.find((value) => value === duration);
			if (action === "allow" && mode && !extra.length) broker.allow(name, mode);
			else if (action === "revoke" && !duration) broker.revoke(name);
			else print("Invalid command.");
		} else if (action !== "list") print("Invalid command.");
		show();
		terminal.prompt();
	}
} finally {
	terminal.close();
	broker.stop();
	await server.stop(false);
	broker.close();
	for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.off(signal, closeTerminal);
}
