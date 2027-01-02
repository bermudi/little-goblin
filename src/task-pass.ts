import { lstatSync, mkdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { constants } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { goblinHome } from "./goblin-home.ts";
import { log } from "./log.ts";
import { passId } from "./pass-id.ts";
import { deadline } from "./timing.ts";

export const taskVaultShareId = passId;

const agentInfo = z.object({ personal_access_token_name: z.literal("[Agent] goblin-dev") });

type Failure =
	| "invalid-share-id" | "session-stat-failed" | "session-create-failed" | "session-not-directory" | "session-owner-mismatch" | "session-not-private"
	| "spawn-failed" | "timed-out" | "nonzero-exit" | "read-or-wait-failed"
	| "invalid-json" | "wrong-agent" | "invalid-item-id"
	| "invalid-key-list" | "invalid-login-list" | "invalid-login-ref" | "field-read-failed" | "login-create-failed" | "totp-failed"
	| "login-spawn-failed" | "login-timed-out" | "login-failed";

function errnoCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined;
	return Object.hasOwn(constants.errno, error.code) ? error.code : undefined;
}

function failed(
	operation: "prepare" | "info" | "create" | "login" | "list" | "view" | "totp" | "create-login",
	reason: Failure,
	detail?: { code?: string | undefined; exitCode?: number },
): null {
	log.warn("task secret Pass boundary failed", { operation, reason, ...detail });
	return null;
}

export interface TaskPass {
	prepare(shareId: string): Promise<{
		create(title: string, value: string): Promise<string | null>;
	} | null>;
	listKeys(shareId: string): Promise<{ ref: string; title: string }[] | null>;
	listLogins(): Promise<TaskPassLogin[]>;
	readLogin(ref: string): Promise<{ username: string; password: string } | null>;
	totp(ref: string): Promise<string | null>;
	createLogin(input: {
		shareId: string;
		title: string;
		username: string;
		password: string;
		url: string;
	}): Promise<string | null>;
}

export interface TaskPassLogin {
	ref: string;
	title: string;
	username: string;
	urls: string[];
	hasTotp: boolean;
}

const keyItemList = z.object({
	items: z.array(z.object({ id: passId, share_id: passId, title: z.string(), item_type: z.string() })),
});

const loginItemList = z.union([
	z.array(z.record(z.string(), z.unknown())),
	z.object({ items: z.array(z.record(z.string(), z.unknown())) }),
]);

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return undefined;
}

function urlsOf(value: unknown): string[] | undefined {
	if (typeof value === "string") {
		try {
			const parsed = z.array(z.string()).safeParse(JSON.parse(value));
			return parsed.success ? parsed.data : value.trim() === "" ? [] : [value.trim()];
		} catch {
			return value.trim() === "" ? [] : [value.trim()];
		}
	}
	if (Array.isArray(value) && value.every((url) => typeof url === "string")) return value;
	return undefined;
}

function hasTotpOf(record: Record<string, unknown>): boolean {
	const direct = record["has_totp"] ?? record["hasTotp"] ?? record["totp"];
	if (typeof direct === "boolean") return direct;
	const fields = record["fields"];
	return Array.isArray(fields) && fields.some((field: unknown) => {
		const parsed = z.record(z.string(), z.unknown()).safeParse(field);
		if (!parsed.success) return false;
		const name = firstString(parsed.data, ["name", "title", "kind", "type"]);
		return name !== undefined && /totp|otp|two.factor/i.test(name);
	});
}

export function makeTaskPass(stateDir: string): TaskPass {
	const sessionDir = join(stateDir, "pass-cli-task");
	let loginFlight: Promise<boolean> | null = null;
	function childEnv(fixed: Record<string, string>, pass: string[] = []): Record<string, string> {
		const env: Record<string, string> = { ...fixed };
		for (const key of ["HOME", "PATH", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", ...pass]) {
			const value = process.env[key];
			if (value !== undefined) env[key] = value;
		}
		return env;
	}
	async function run(
		operation: "info" | "create" | "list" | "view" | "totp" | "create-login",
		args: string[],
		stdin?: string,
	): Promise<{ output: string } | { failure: Failure }> {
		const env = childEnv({ PROTON_PASS_SESSION_DIR: sessionDir });
		if (operation === "create") env.PROTON_PASS_AGENT_REASON = "Save an API key submitted by the operator in the Goblin app";
		if (operation === "create-login") env.PROTON_PASS_AGENT_REASON = "Save a login submitted by the operator in the Goblin app";
		if (operation === "list") env.PROTON_PASS_AGENT_REASON = "List saved items for a private Goblin app request";
		const fail = (reason: Failure, detail?: { code?: string | undefined; exitCode?: number }): { failure: Failure } => {
			failed(operation, reason, detail);
			return { failure: reason };
		};
		using limit = deadline(20_000);
		let child: Bun.Subprocess<"ignore" | Blob, "pipe", "ignore">;
		try {
			child = Bun.spawn(["pass-cli", ...args], {
				cwd: stateDir,
				env,
				stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
				stdout: "pipe",
				stderr: "ignore",
				signal: limit.signal,
				killSignal: "SIGKILL",
			});
		} catch (error) {
			return fail("spawn-failed", { code: errnoCode(error) });
		}
		try {
			const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			if (limit.expired()) return fail("timed-out");
			if (code !== 0) return fail("nonzero-exit", { exitCode: code });
			return { output };
		} catch (error) {
			return limit.expired() ? fail("timed-out") : fail("read-or-wait-failed", { code: errnoCode(error) });
		}
	}
	async function login(): Promise<boolean> {
		const env = childEnv({ GOBLIN_HOME: goblinHome() }, ["XDG_CONFIG_HOME", "PASS_KEYS_CONFIG"]);
		using limit = deadline(60_000);
		let child: Bun.Subprocess;
		try {
			child = Bun.spawn(["pass-keys", "login", "goblin-task"], {
				cwd: stateDir, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
				signal: limit.signal, killSignal: "SIGKILL",
			});
		} catch (error) {
			failed("login", "login-spawn-failed", { code: errnoCode(error) });
			return false;
		}
		try {
			const code = await child.exited;
			if (limit.expired()) {
				failed("login", "login-timed-out");
				return false;
			}
			if (code !== 0) {
				failed("login", "login-failed", { exitCode: code ?? 0 });
				return false;
			}
			log.info("task Pass session renewed");
			return true;
		} catch (error) {
			failed("login", limit.expired() ? "login-timed-out" : "login-failed", { code: errnoCode(error) });
			return false;
		}
	}
	async function renew(): Promise<boolean> {
		if (loginFlight === null) {
			const flight = login();
			loginFlight = flight;
			void flight.finally(() => {
				if (loginFlight === flight) loginFlight = null;
			});
		}
		return loginFlight;
	}
	function sessionStat(operation: "prepare" | "list"): Stats | null {
		try {
			return lstatSync(sessionDir);
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") return failed(operation, "session-stat-failed", { code: errnoCode(error) });
		}
		try {
			mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
			return lstatSync(sessionDir);
		} catch (error) {
			return failed(operation, "session-create-failed", { code: errnoCode(error) });
		}
	}
	async function infoCheck(): Promise<"ok" | "renew" | "fail"> {
		const result = await run("info", ["info", "--output", "json"]);
		if ("failure" in result) return result.failure === "nonzero-exit" ? "renew" : "fail";
		let info: unknown;
		try {
			info = JSON.parse(result.output);
		} catch {
			failed("info", "invalid-json");
			return "fail";
		}
		if (!agentInfo.safeParse(info).success) {
			failed("info", "wrong-agent");
			return "renew";
		}
		return "ok";
	}
	async function ensureSession(shareId: string | undefined, operation: "prepare" | "list" = "prepare"): Promise<boolean> {
		if (shareId !== undefined && !passId.safeParse(shareId).success) {
			failed(operation, "invalid-share-id");
			return false;
		}
		const session = sessionStat(operation);
		if (session === null) return false;
		if (!session.isDirectory()) {
			failed(operation, "session-not-directory");
			return false;
		}
		if (session.uid !== process.getuid?.()) {
			failed(operation, "session-owner-mismatch");
			return false;
		}
		if ((session.mode & 0o077) !== 0) {
			failed(operation, "session-not-private");
			return false;
		}
		const check = await infoCheck();
		if (check === "fail") return false;
		if (check === "renew" && (!(await renew()) || (await infoCheck()) !== "ok")) return false;
		return true;
	}
	function itemRef(ref: string): { share: string; item: string } | null {
		const [, share, item] = /^pass:\/\/([^/]+)\/([^/]+)(?:\/[A-Za-z0-9_-]{1,64})?$/.exec(ref) ?? [];
		const parsedShare = passId.safeParse(share);
		const parsedItem = passId.safeParse(item);
		return parsedShare.success && parsedItem.success ? { share: parsedShare.data, item: parsedItem.data } : null;
	}
	async function readField(ref: string, field: string): Promise<string | null> {
		const item = itemRef(ref);
		if (item === null || !/^[A-Za-z0-9_-]{1,64}$/.test(field)) {
			failed("view", "invalid-login-ref");
			return null;
		}
		const result = await run("view", ["item", "view", `pass://${item.share}/${item.item}/${field}`]);
		if ("failure" in result) return null;
		const value = result.output.replace(/\r?\n$/, "");
		return value === "" ? null : value;
	}
	async function listLogins(): Promise<TaskPassLogin[]> {
		if (!(await ensureSession(undefined, "list"))) throw new Error("task Pass session is not available");
		const result = await run("list", ["item", "list", "--filter-type", "login", "--output", "json"]);
		if ("failure" in result) throw new Error(`task Pass login list failed: ${result.failure}`);
		let raw: unknown;
		try {
			raw = JSON.parse(result.output);
		} catch {
			failed("list", "invalid-json");
			throw new Error("task Pass login list is not valid JSON");
		}
		const parsed = loginItemList.safeParse(raw);
		if (!parsed.success) {
			failed("list", "invalid-login-list");
			throw new Error("task Pass login list has an invalid shape");
		}
		const items = Array.isArray(parsed.data) ? parsed.data : parsed.data.items;
		const logins: TaskPassLogin[] = [];
		for (const item of items) {
			const share = firstString(item, ["share_id", "shareId", "share", "vault_id", "vaultId"]);
			const id = firstString(item, ["id", "item_id", "itemId"]);
			const title = firstString(item, ["title", "name"]);
			if (share === undefined || id === undefined || title === undefined ||
				!passId.safeParse(share).success || !passId.safeParse(id).success) continue;
			const ref = `pass://${share}/${id}`;
			const urls = urlsOf(item["urls"] ?? item["url"]);
			const savedUrls = urls ?? (await readField(ref, "urls") ?? "")
				.split(/\r?\n/)
				.map((url) => url.trim())
				.filter((url) => url !== "");
			const username = firstString(item, ["username", "user_name", "userName"]) ??
				(await readField(ref, "username") ?? "");
			logins.push({ ref, title, username, urls: savedUrls, hasTotp: hasTotpOf(item) });
		}
		return logins;
	}
	return {
		listLogins,
		async readLogin(ref) {
			const username = await readField(ref, "username");
			const password = await readField(ref, "password");
			if (username === null || password === null) {
				failed("view", "field-read-failed");
				return null;
			}
			return { username, password };
		},
		async totp(ref) {
			const item = itemRef(ref);
			if (item === null) {
				failed("totp", "invalid-login-ref");
				return null;
			}
			const result = await run("totp", ["item", "totp", ref]);
			if ("failure" in result) return null;
			const code = result.output.trim();
			if (!/^\d{6,10}$/.test(code)) {
				failed("totp", "totp-failed");
				return null;
			}
			return code;
		},
		async createLogin(input) {
			if (!(await ensureSession(input.shareId))) return null;
			const result = await run("create-login", [
				"item", "create", "login", "--share-id", input.shareId, "--from-template", "-",
			], JSON.stringify({
				title: input.title,
				username: input.username,
				password: input.password,
				urls: [input.url],
			}));
			if ("failure" in result) return null;
			const id = passId.safeParse(result.output.trim());
			return id.success ? `pass://${input.shareId}/${id.data}` : null;
		},
		async listKeys(shareId) {
			if (!(await ensureSession(shareId, "list"))) return null;
			const result = await run("list", [
				"item", "list", "--share-id", shareId, "--filter-type", "custom", "--filter-state", "active", "--output", "json",
			]);
			if ("failure" in result) return null;
			let raw: unknown;
			try {
				raw = JSON.parse(result.output);
			} catch {
				return failed("list", "invalid-json");
			}
			const parsed = keyItemList.safeParse(raw);
			if (!parsed.success) return failed("list", "invalid-key-list");
			return parsed.data.items
				.filter((item) => item.share_id === shareId && item.item_type === "custom" && item.title.trim() !== "")
				.map((item) => ({ ref: `pass://${shareId}/${item.id}/api_key`, title: item.title }));
		},
		async prepare(shareId) {
			if (!(await ensureSession(shareId))) return null;
			return {
				async create(title, value) {
					const result = await run(
						"create",
						["item", "create", "custom", "--share-id", shareId, "--from-template", "-"],
						JSON.stringify({ title, extra_fields: [{ kind: "hidden", title: "api_key", value }] }),
					);
					if ("failure" in result) return null;
					const item = passId.safeParse(result.output.trim());
					if (!item.success || item.data === value.trim()) return failed("create", "invalid-item-id");
					return `pass://${shareId}/${item.data}/api_key`;
				},
			};
		},
	};
}
