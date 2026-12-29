import { homedir, hostname, userInfo } from "node:os";
import {
	handPairResponseSchema,
	HAND_NAME_PATTERN,
} from "../src/hand-protocol.ts";
import { startHandClient } from "./client.ts";
import { appendRotatingLog, handLogPath } from "./log.ts";
import {
	connectUrl,
	defaultHandName,
	handOsName,
	handStatePath,
	loadHandState,
	pairUrl,
	saveHandState,
	validateHandUrl,
} from "./state.ts";

const USAGE =
	"usage: goblin-hand pair <url> <code> [--name <name>] | goblin-hand run";

class ExitError extends Error {
	readonly exitCode: number;

	constructor(exitCode: number, message: string) {
		super(message);
		this.exitCode = exitCode;
	}
}

function writeStdout(text: string): void {
	try {
		process.stdout.write(text);
	} catch (err) {
		void err;
	}
}

function writeStderr(text: string): void {
	try {
		process.stderr.write(text);
	} catch (err) {
		void err;
	}
}

function logLine(line: string): void {
	const text = `[goblin-hand] ${line}\n`;
	if (process.platform === "win32") {
		try {
			appendRotatingLog(handLogPath(handStatePath()), text);
		} catch (err) {
			void err;
		}
		return;
	}
	writeStderr(text);
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function currentUser(): string {
	try {
		const name = userInfo().username;
		if (name.length > 0) return name;
	} catch (err) {
		void err;
	}
	const env = process.env.USER ?? process.env.USERNAME ?? "";
	return env.length > 0 ? env : "user";
}

function currentHome(): string {
	const home = homedir();
	return home.length > 0 ? home : ".";
}

function currentHostname(): string {
	const name = hostname();
	return name.length > 0 ? name : "unknown";
}

function silentMsFromEnv(): number | undefined {
	const raw = process.env.GOBLIN_HAND_SILENT_MS ?? process.env.GOBLIN_HAND_SERVER_SILENT_MS;
	if (raw === undefined || raw === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function normalizedServer(url: URL): string {
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function existingPairState(): ReturnType<typeof loadHandState> {
	try {
		return loadHandState();
	} catch (err) {
		void err;
		return null;
	}
}

async function pairCommand(args: string[]): Promise<void> {
	const positionals: string[] = [];
	let name: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--name") {
			const value = args[i + 1];
			if (value === undefined) throw new Error("--name needs a value");
			name = value;
			i++;
			continue;
		}
		if (arg.startsWith("--name=")) {
			name = arg.slice("--name=".length);
			continue;
		}
		if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
		positionals.push(arg);
	}
	const rawUrl = positionals[0];
	const code = positionals[1];
	if (rawUrl === undefined || code === undefined || positionals.length > 2) {
		throw new Error("usage: goblin-hand pair <url> <code> [--name <name>]");
	}
	const base = validateHandUrl(rawUrl);
	const existing = existingPairState();
	let sameServer = false;
	if (existing !== null) {
		try {
			sameServer = normalizedServer(new URL(existing.url)) === normalizedServer(base);
		} catch (err) {
			void err;
		}
	}
	const replaces = sameServer ? existing?.key : undefined;
	const handName = name ?? (sameServer ? existing?.name : undefined) ?? defaultHandName(currentHostname());
	if (!HAND_NAME_PATTERN.test(handName)) {
		throw new Error("hand name must be [a-z0-9-], 1-31 chars");
	}
	const res = await fetch(pairUrl(base), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			code: code.trim(),
			name: handName,
			os: handOsName(),
			...(replaces === undefined ? {} : { replaces }),
		}),
	});
	if (res.status === 401) {
		throw new ExitError(2, "pairing code is wrong, expired, or already used");
	}
	if (res.status === 409) {
		throw new ExitError(3, "hand name already in use; pass --name <name>");
	}
	if (!res.ok) throw new Error(`pairing failed (${res.status})`);
	let body: unknown;
	try {
		body = await res.json();
	} catch (err) {
		throw new Error("pairing response was not valid JSON", { cause: err });
	}
	const parsed = handPairResponseSchema.safeParse(body);
	if (!parsed.success) throw new Error("pairing response was invalid");
	saveHandState({
		url: base.toString(),
		key: parsed.data.key,
		id: parsed.data.id,
		name: parsed.data.name,
	});
	writeStdout(`paired as ${parsed.data.name}\n`);
}

function runCommand(args: string[]): void {
	if (args.length > 0) throw new Error("usage: goblin-hand run");
	const state = loadHandState();
	if (state === null) {
		throw new Error("not paired: run goblin-hand pair <url> <code> [--name <name>]");
	}
	const base = validateHandUrl(state.url);
	const url = connectUrl(base);
	const silentMs = silentMsFromEnv();
	const client = startHandClient({
		url,
		key: state.key,
		home: currentHome(),
		os: handOsName(),
		user: currentUser(),
		hostname: currentHostname(),
		name: state.name ?? currentHostname(),
		screen: process.platform === "win32",
		...(silentMs === undefined ? {} : { silentMs }),
		log: logLine,
	});
	const stop = (): void => {
		void client.stop().then(() => process.exit(0));
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	void client.done.then((code) => {
		if (code !== 0) process.exit(code);
	});
}

async function main(): Promise<void> {
	const [command, ...rest] = process.argv.slice(2);
	if (command === "pair") {
		await pairCommand(rest);
		return;
	}
	if (command === "run") {
		runCommand(rest);
		return;
	}
	if (command === "--help" || command === "-h" || command === "help") {
		writeStdout(`${USAGE}\n`);
		return;
	}
	throw new Error(USAGE);
}

main().catch((err: unknown) => {
	writeStderr(`goblin-hand: ${errorMessage(err)}\n`);
	process.exit(err instanceof ExitError ? err.exitCode : 1);
});
