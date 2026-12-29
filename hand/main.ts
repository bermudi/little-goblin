import { homedir, hostname, userInfo } from "node:os";
import {
	handPairResponseSchema,
	HAND_NAME_PATTERN,
} from "../src/hand-protocol.ts";
import { startHandClient } from "./client.ts";
import {
	connectUrl,
	defaultHandName,
	handOsName,
	loadHandState,
	pairUrl,
	saveHandState,
	validateHandUrl,
} from "./state.ts";

const USAGE =
	"usage: goblin-hand pair <url> <code> [--name <name>] | goblin-hand run";

function logLine(line: string): void {
	process.stderr.write(`[goblin-hand] ${line}\n`);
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
	const handName = name ?? defaultHandName(currentHostname());
	if (!HAND_NAME_PATTERN.test(handName)) {
		throw new Error("hand name must be [a-z0-9-], 1-31 chars");
	}
	const res = await fetch(pairUrl(base), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ code: code.trim(), name: handName, os: handOsName() }),
	});
	if (res.status === 401) {
		throw new Error("pairing code is wrong, expired, or already used");
	}
	if (res.status === 409) {
		throw new Error("hand name already in use; pass --name <name>");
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
		name: handName,
	});
	process.stdout.write(`paired as ${handName}\n`);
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
		process.stdout.write(`${USAGE}\n`);
		return;
	}
	throw new Error(USAGE);
}

main().catch((err: unknown) => {
	process.stderr.write(`goblin-hand: ${errorMessage(err)}\n`);
	process.exit(1);
});
