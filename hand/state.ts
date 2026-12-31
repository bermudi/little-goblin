import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { z } from "zod";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackUrl(url: URL): boolean {
	return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

export function validateHandUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch (err) {
		throw new Error("invalid hand URL", { cause: err });
	}
	if (url.username !== "" || url.password !== "") {
		throw new Error("hand URL must not include credentials");
	}
	if (url.protocol === "https:") return url;
	if (url.protocol === "http:" && isLoopbackUrl(url)) return url;
	throw new Error("hand URL must use https (http is allowed only for loopback)");
}

function basePath(url: URL): URL {
	const copy = new URL(url.href);
	copy.search = "";
	copy.hash = "";
	if (!copy.pathname.endsWith("/")) copy.pathname = `${copy.pathname}/`;
	return copy;
}

export function pairUrl(base: URL): URL {
	return new URL("hand/pair", basePath(base));
}

export function connectUrl(base: URL): URL {
	const url = new URL("hand/connect", basePath(base));
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url;
}

export function handOsName(platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") return "windows";
	if (platform === "darwin") return "macos";
	if (platform === "linux") return "linux";
	return platform;
}

export function handStatePath(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	if (platform === "win32") {
		const base = env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
			? env.LOCALAPPDATA
			: win32.join(home, "AppData", "Local");
		return win32.join(base, "GoblinHand", "hand.json");
	}
	const stateHome = env.XDG_STATE_HOME && env.XDG_STATE_HOME.length > 0
		? env.XDG_STATE_HOME
		: posix.join(home, ".local", "state");
	return posix.join(stateHome, "goblin-hand", "hand.json");
}

const stateSchema = z.object({
	url: z.string().min(1),
	key: z.string().min(1),
	id: z.string().min(1).optional(),
	name: z.string().min(1).optional(),
});
export type HandState = z.infer<typeof stateSchema>;

export function loadHandState(file: string = handStatePath()): HandState | null {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
			return null;
		}
		throw err;
	}
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (err) {
		throw new Error(`corrupt hand state at ${file}`, { cause: err });
	}
	const parsed = stateSchema.safeParse(json);
	if (!parsed.success) throw new Error(`corrupt hand state at ${file}`);
	return parsed.data;
}

export function saveHandState(state: HandState, file: string = handStatePath()): void {
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `.hand-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, file);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch (cleanupErr) {
			void cleanupErr;
		}
		throw err;
	}
	try {
		chmodSync(file, 0o600);
	} catch {
		return;
	}
}

export function defaultHandName(hostnameValue: string): string {
	const cleaned = hostnameValue
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-+/g, "-")
		.slice(0, 31)
		.replace(/-+$/g, "");
	return /^[a-z0-9][a-z0-9-]{0,30}$/.test(cleaned) ? cleaned : "hand";
}
