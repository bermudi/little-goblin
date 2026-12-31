import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForIdle } from "../../scripts/release.ts";
import { FRAME_PATH, FRAME_TAB_PATH } from "../frame-policy.ts";
import { hookTokenHash } from "../program-hook.ts";
import type { Config, MemoryConfig } from "../config-schema.ts";
import { loadConfig } from "../config.ts";
import { memoryConfigSchema } from "../config-schema.ts";
import { commitConfigWithAppSettings, openStore } from "../conversation.ts";
import { appAddress } from "../conversation-address.ts";
import { setLogFile } from "../log.ts";
import { openPrograms, type ProgramsStore } from "../programs.ts";
import { SkillSources } from "../skill-provenance.ts";
import { tmpDir, useHome } from "../testkit.ts";
import { type HttpDeps, isLoopback, redactHookPath, startHttp } from "./mod.ts";
import type { MemoryStatusResponse } from "./operator-wire.ts";
import { APP_PAGES, parseAppPath } from "./app-routes.ts";

const TOKEN = "test-bot-token";

function makeInitData(fields: Record<string, string>): string {
	const params = new URLSearchParams(fields);
	const checkString = [...params.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k}=${v}`)
		.join("\n");
	const secret = createHmac("sha256", "WebAppData").update(TOKEN).digest();
	const hash = createHmac("sha256", secret).update(checkString).digest("hex");
	params.set("hash", hash);
	return params.toString();
}

const baseConfig: Config = {
	providers: {
		zai: { kind: "openai-compatible", baseUrl: "https://api.example.com", auth: "zai" },
	},
	model: "zai/m",
	tts: false,
	favorites: [],
	modelFallbacks: [],
	thinking: "medium",
	operators: [42],
	allowedUsers: [42],
	telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 0 },
	logLevel: "info",
};

function setup(
	memory?: HttpDeps["memory"],
	commitConfig?: HttpDeps["commitConfig"],
	authNames?: () => string[],
	appDistDir?: string,
) {
	useHome("goblin-http-");
	const memoryBlock: MemoryConfig | undefined = memory
		? memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:8888", bankId: "goblin" })
		: undefined;
	const configRef = {
		current: { ...baseConfig, ...(memoryBlock ? { memory: memoryBlock } : {}) } as Config,
	};
	const http = startHttp({
		configRef,
		botToken: TOKEN,
		onConfigWritten: () => {},
		...(memory ? { memory } : {}),
		...(commitConfig ? { commitConfig } : {}),
		...(authNames ? { authNames } : {}),
		...(appDistDir !== undefined ? { appDistDir } : {}),
	});
	const initData = makeInitData({
		auth_date: String(Math.floor(Date.now() / 1000)),
		user: JSON.stringify({ id: 42 }),
	});
	const post = async (body: unknown) => {
		const loaded = await fetch(`http://127.0.0.1:${http.port}/api/settings`, {
			headers: { "x-init-data": initData },
		});
		return fetch(`http://127.0.0.1:${http.port}/api/settings`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-init-data": initData,
				"if-match": loaded.headers.get("etag") ?? "",
			},
			body: JSON.stringify(body),
		});
	};
	const get = (path: string, authed = true) =>
		fetch(`http://127.0.0.1:${http.port}${path}`, {
			headers: authed ? { "x-init-data": initData } : {},
		});
	return { configRef, http, post, get };
}

describe("http door", () => {
	test("settings answers are never kept by a cache", async () => {
		const { http, get } = setup();
		try {
			const res = await get("/api/status", false);
			expect(res.status).toBe(401);
			const authed = await get("/api/identity");
			expect(authed.status).toBe(200);
			expect(authed.headers.get("cache-control")).toBe("no-store");
		} finally {
			http.stop();
		}
	});

	test("a chat member who is not an operator cannot open Settings", async () => {
		useHome("goblin-http-");
		const http = startHttp({
			configRef: { current: { ...baseConfig, allowedUsers: [42, 7] } },
			botToken: TOKEN,
			onConfigWritten: () => {},
		});
		try {
			const as = (id: number) =>
				fetch(`http://127.0.0.1:${http.port}/api/settings`, {
					headers: {
						"x-init-data": makeInitData({
							auth_date: String(Math.floor(Date.now() / 1000)),
							user: JSON.stringify({ id }),
						}),
					},
				});
			expect((await as(42)).status).toBe(200);
			expect((await as(7)).status).toBe(401);
		} finally {
			http.stop();
		}
	});

	test("stopping the server stops its open streams", () => {
		useHome("goblin-http-");
		let stopped = 0;
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			onConfigWritten: () => {},
			streams: {
				isStreamPath: () => false,
				upgrade: () => undefined,
				websocket: { message: () => {} },
				stop: () => {
					stopped++;
				},
			},
		});
		http.stop();
		expect(stopped).toBe(1);
	});

	test("state viewer tails mount on the initData door (ruling 2026-10-11)", async () => {
		const { http, get } = setup();
		try {
			const home = process.env.GOBLIN_HOME!;
			mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
			writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "body");
			expect((await get("/api/skills")).status).toBe(200);
			expect((await get("/api/skills/file?name=weather")).status).toBe(200);
			expect((await get("/api/skills/from?conversation=app%2F1")).status).toBe(503);
			expect((await get("/api/identity")).status).toBe(200);
			expect((await get("/api/attachments")).status).toBe(200);
			expect((await get("/api/attachments/file?name=nope.png")).status).toBe(404);
			expect((await get("/api/log?limit=5")).status).toBe(200);
			expect((await get("/api/skills", false)).status).toBe(401);
		} finally {
			http.stop();
		}
	});

	test("a large JSON answer is compressed on the wire", async () => {
		useHome("goblin-http-");
		const items = Array.from({ length: 300 }, (_, i) => ({ id: i, text: "the same words again" }));
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			appApi: async () => Response.json({ items }, { headers: { "cache-control": "no-store" } }),
		});
		try {
			const url = `http://127.0.0.1:${http.port}/api/app/anything`;
			const res = await fetch(url, { headers: { "accept-encoding": "br" } });
			expect(res.headers.get("content-encoding")).toBe("br");
			expect(await res.json()).toEqual({ items });
			const plain = await fetch(url, { headers: { "accept-encoding": "identity" } });
			expect(plain.headers.has("content-encoding")).toBe(false);
			expect(await plain.json()).toEqual({ items });
		} finally {
			http.stop();
		}
	});

	test("an unexpected handler throw is a logged 500, not a framework error page", async () => {
		useHome("goblin-http-");
		const logFile = join(process.env.GOBLIN_HOME!, "goblin.log");
		setLogFile(logFile);
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			appApi: async () => {
				throw new Error("handler exploded");
			},
		});
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/api/app/anything`);
			expect(res.status).toBe(500);
			expect(await res.json()).toEqual({ error: "internal" });
			const lines = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { level: string; msg: string; path?: string });
			const trap = lines.find((l) => l.msg === "http request failed");
			expect(trap?.level).toBe("error");
			expect(trap?.path).toBe("/api/app/anything");
		} finally {
			http.stop();
			setLogFile(null);
		}
	});
	test("a save that would lock out the requester is refused before writing", async () => {
		const { configRef, http, post } = setup();
		try {
			const res = await post({ operators: [99] });
			expect(res.status).toBe(422);
			const j = (await res.json()) as { error?: string };
			expect(j.error).toContain("42");
			expect(configRef.current.operators).toEqual([42]);
		} finally {
			http.stop();
		}
	});

	test("a non-object body is rejected without touching the config", async () => {
		const { configRef, http, post } = setup();
		try {
			const res = await post("hello");
			expect(res.status).toBe(400);
			expect(configRef.current.allowedUsers).toEqual([42]);
		} finally {
			http.stop();
		}
	});

	test("a hand-edited block key in the body is refused before the save runs", async () => {
		const { configRef, http, post } = setup();
		try {
			const res = await post({ sandbox: {}, logLevel: "debug" });
			expect(res.status).toBe(400);
			const j = (await res.json()) as { error?: string };
			expect(j.error).toContain("unknown config keys: sandbox");
			expect(configRef.current.logLevel).toBe("info");
			expect(loadConfig()).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("an unknown key inside the telegram object is refused as telegram.<key>", async () => {
		const { configRef, http, post } = setup();
		try {
			const res = await post({ telegram: { foo: 1 } });
			expect(res.status).toBe(400);
			const j = (await res.json()) as { error?: string };
			expect(j.error).toContain("unknown config keys: telegram.foo");
			expect(loadConfig()).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("a valid save is written and hot-applied", async () => {
		const { configRef, http, post } = setup();
		try {
			const res = await post({ allowedUsers: [42, 7], logLevel: "debug" });
			expect(res.ok).toBe(true);
			expect(configRef.current.allowedUsers).toEqual([42, 7]);
			expect(configRef.current.logLevel).toBe("debug");
		} finally {
			http.stop();
		}
	});

	test("app-default edits pin legacy Telegram settings, then Telegram edits stay independent", async () => {
		const { configRef, http, post } = setup();
		try {
			expect((await post({ model: "zai/app-new", thinking: "low" })).status).toBe(200);
			expect(configRef.current.telegram.model).toBe("zai/m");
			expect(configRef.current.telegram.thinking).toBe("medium");
			expect(
				(await post({ telegram: { model: "zai/telegram-new", thinking: "high" } })).status,
			).toBe(200);
			expect(configRef.current.model).toBe("zai/app-new");
			expect(configRef.current.thinking).toBe("low");
			expect(configRef.current.telegram.dmGapMinutes).toBe(45);
			const saved = loadConfig()!;
			expect(saved.telegram.model).toBe("zai/telegram-new");
			expect(saved.telegram.thinking).toBe("high");
		} finally {
			http.stop();
		}
	});

	test("a Telegram model naming an unknown provider is rejected without writing", async () => {
		const { configRef, http, post } = setup();
		try {
			expect((await post({ telegram: { model: "missing/m" } })).status).toBe(422);
			expect(configRef.current.model).toBe("zai/m");
			expect(loadConfig()).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("a second tab's stale snapshot cannot undo the first tab's save", async () => {
		const { configRef, http, get } = setup();
		try {
			const a = await get("/api/settings");
			const b = await get("/api/settings");
			const headers = (version: string) => ({
				"content-type": "application/json",
				"x-init-data": makeInitData({
					auth_date: String(Math.floor(Date.now() / 1000)),
					user: JSON.stringify({ id: 42 }),
				}),
				"if-match": version,
			});
			const url = `http://127.0.0.1:${http.port}/api/settings`;
			const saved = await fetch(url, {
				method: "POST",
				headers: headers(a.headers.get("etag")!),
				body: JSON.stringify({ logLevel: "debug" }),
			});
			expect(saved.ok).toBe(true);
			const stale = await fetch(url, {
				method: "POST",
				headers: headers(b.headers.get("etag")!),
				body: JSON.stringify({ http: { port: 9999 }, logLevel: "info" }),
			});
			expect(stale.status).toBe(409);
			expect(configRef.current.logLevel).toBe("debug");
			expect(configRef.current.http.port).not.toBe(9999);
			writeFileSync(
				join(process.env.GOBLIN_HOME!, "goblin.json5"),
				JSON.stringify({ ...configRef.current, logLevel: "warn" }),
			);
			const edited = await fetch(url, {
				method: "POST",
				headers: headers(saved.headers.get("etag")!),
				body: JSON.stringify({ logLevel: "error" }),
			});
			expect(edited.status).toBe(409);
			expect(loadConfig()?.logLevel).toBe("warn");
		} finally {
			http.stop();
		}
	});

	test("the mini-app door refuses an oversize operator body, whatever its type", async () => {
		const { http } = setup();
		try {
			const initData = makeInitData({
				auth_date: String(Math.floor(Date.now() / 1000)),
				user: JSON.stringify({ id: 42 }),
			});
			const body = `{"pad":"${"x".repeat(17 * 1024 * 1024)}"}`;
			for (const [path, type] of [
				["/api/settings", "application/json"],
				["/api/settings", "text/plain"],
				["/api/secrets", "application/json"],
			] as const) {
				const res = await fetch(`http://127.0.0.1:${http.port}${path}`, {
					method: "POST",
					headers: { "content-type": type, "x-init-data": initData },
					body,
				});
				expect([path, type, res.status]).toEqual([path, type, 413]);
			}
		} finally {
			http.stop();
		}
	});

	test("saving without a loaded config version is refused", async () => {
		const { http, get } = setup();
		try {
			const loaded = await get("/api/settings");
			expect(loaded.headers.get("etag")).toBeTruthy();
			const res = await fetch(`http://127.0.0.1:${http.port}/api/settings`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-init-data": makeInitData({
						auth_date: String(Math.floor(Date.now() / 1000)),
						user: JSON.stringify({ id: 42 }),
					}),
				},
				body: JSON.stringify({ logLevel: "debug" }),
			});
			expect(res.status).toBe(428);
		} finally {
			http.stop();
		}
	});

	test("a settings save with customModels: [] clears the stored custom models", async () => {
		const { http, post, configRef } = setup();
		try {
			configRef.current = { ...baseConfig, customModels: ["zai/custom"] };
			const res = await post({ customModels: [] });
			expect(res.status).toBe(200);
			expect(configRef.current.customModels ?? []).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("a post-write apply failure reports that the settings were saved, not invalid", async () => {
		useHome("goblin-http-");
		const configRef = { current: { ...baseConfig } };
		const http = startHttp({
			configRef,
			botToken: TOKEN,
			onConfigWritten: () => {
				throw new Error("apply failed");
			},
		});
		const auth = makeInitData({
			auth_date: String(Math.floor(Date.now() / 1000)),
			user: JSON.stringify({ id: 42 }),
		});
		try {
			const url = `http://127.0.0.1:${http.port}/api/settings`;
			const loaded = await fetch(url, { headers: { "x-init-data": auth } });
			const saved = await fetch(url, {
				method: "POST",
				headers: {
					"x-init-data": auth,
					"content-type": "application/json",
					"if-match": loaded.headers.get("etag")!,
				},
				body: JSON.stringify({ logLevel: "debug" }),
			});
			expect(saved.status).toBe(500);
			expect(((await saved.json()) as { error: string }).error).toContain("were saved");
			expect(loadConfig()?.logLevel).toBe("debug");
		} finally {
			http.stop();
		}
	});

	test("a save never drops config blocks the page can't express (delegation)", async () => {
		useHome("goblin-http-");
		const delegation = {
			harnesses: {
				codex: { kind: "codex" },
				flash: { kind: "claude", args: ["--model", "glm-5.3-flash"], askFirst: true },
			},
		};
		writeFileSync(
			join(process.env.GOBLIN_HOME!, "goblin.json5"),
			JSON.stringify({ ...baseConfig, delegation }),
		);
		const configRef = { current: { ...baseConfig, delegation } as Config };
		const http = startHttp({ configRef, botToken: TOKEN, onConfigWritten: () => {} });
		const initData = makeInitData({
			auth_date: String(Math.floor(Date.now() / 1000)),
			user: JSON.stringify({ id: 42 }),
		});
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/api/settings`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-init-data": initData,
					"if-match":
						(
							await fetch(`http://127.0.0.1:${http.port}/api/settings`, {
								headers: { "x-init-data": initData },
							})
						).headers.get("etag") ?? "",
				},
				body: JSON.stringify({ logLevel: "debug" }),
			});
			expect(res.ok).toBe(true);
			expect(configRef.current.delegation).toEqual(delegation);
			expect(configRef.current.logLevel).toBe("debug");
			expect(loadConfig()?.delegation).toEqual(delegation);
		} finally {
			http.stop();
		}
	});

	test("/api/thinking-levels requires auth and returns the model's ladder", async () => {
		const { http } = setup();
		const initData = makeInitData({
			auth_date: String(Math.floor(Date.now() / 1000)),
			user: JSON.stringify({ id: 42 }),
		});
		const get = (q: string, authed = true) =>
			fetch(`http://127.0.0.1:${http.port}/api/thinking-levels?${q}`, {
				headers: authed ? { "x-init-data": initData } : {},
			});
		try {
			expect((await get("kind=openai-compatible&model=glm-5.3", false)).status).toBe(401);
			const forced = (await (await get("kind=openai-compatible&model=glm-5.3")).json()) as {
				levels: string[];
			};
			expect(forced.levels).toEqual(["low", "high", "max"]);
			const aliased = (await (
				await get(
					"kind=openai-compatible&model=glm-4.6&base=" +
						encodeURIComponent("https://api.z.ai/api/coding/paas/v4"),
				)
			).json()) as { levels: string[] };
			expect(aliased.levels).toEqual(["low", "high", "max"]);
		} finally {
			http.stop();
		}
	});

	test("GET /api/settings without init data is rejected", async () => {
		const { http } = setup();
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/api/settings`);
			expect(res.status).toBe(401);
		} finally {
			http.stop();
		}
	});
});

describe("memory status", () => {
	test("a changed memory destination never displays the boot target's status", async () => {
		const mem: NonNullable<HttpDeps["memory"]> = {
			target: { baseUrl: "http://127.0.0.1:8888", bankId: "goblin" },
			counts: () => ({
				pending: 2,
				submitted: 0,
				completed: 1,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => true,
			lastRecallAt: () => null,
		};
		const { http, get, configRef } = setup(mem);
		try {
			configRef.current = {
				...configRef.current,
				memory: { ...configRef.current.memory!, bankId: "elsewhere" },
			};
			const status = (await (await get("/api/memory/status")).json()) as {
				detail: string;
				queued: number;
			};
			expect(status.detail).toContain("restart");
			expect(status.queued).toBe(0);
		} finally {
			http.stop();
		}
	});
	test("without init data it is rejected like every other endpoint", async () => {
		const { http, get } = setup();
		try {
			expect((await get("/api/memory/status", false)).status).toBe(401);
		} finally {
			http.stop();
		}
	});

	test("unconfigured memory serves the disabled shape, not an error", async () => {
		const { http, get } = setup();
		try {
			const res = await get("/api/memory/status");
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({
				state: "disabled",
				detail: "memory is not configured",
				deleting: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				queued: 0,
				lastRecallAt: null,
				lastRecallOk: null,
				topicNote: null,
				blockedDetail: [],
				lastSaveAt: null,
				blockedConversations: [],
				blockedCauses: [],
				outageSince: null,
				retry: null,
			});
		} finally {
			http.stop();
		}
	});

	test("drained counts render healthy with queue and recall fields", async () => {
		const { http, get } = setup({
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 5,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => true,
			lastRecallAt: () => "2026-09-25T12:00:00.000Z",
		});
		try {
			const j = (await (await get("/api/memory/status")).json()) as Record<string, unknown>;
			expect(j.state).toBe("healthy");
			expect(j.detail).toBe("no queued or blocked retention");
			expect(j.queued).toBe(0);
			expect(j.completed).toBe(5);
			expect(j.lastRecallAt).toBe("2026-09-25T12:00:00.000Z");
			expect(j.lastRecallOk).toBe(true);
			expect(j.blockedDetail).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("parked forget rows reach the wire", async () => {
		const { http, get } = setup({
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 2,
			}),
			deletingAll: () => 2,
			blockedDetail: () => [],
			lastRecallOk: () => true,
			lastRecallAt: () => null,
		});
		try {
			const status = (await (await get("/api/memory/status")).json()) as MemoryStatusResponse;
			expect(status.state).toBe("degraded");
			expect(status.deleting).toBe(2);
			expect(status.queued).toBe(0);
		} finally {
			http.stop();
		}
	});

	test("blocked retention drives the degraded state, counts and list", async () => {
		const { http, get } = setup({
			counts: () => ({
				pending: 0,
				submitted: 2,
				completed: 1,
				blocked: 1,
				dismissed: 1,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [
				{ document: "msg-1234", error: "hindsight 500", attempts: 3, conversationId: null },
			],
			lastRecallOk: () => false,
			lastRecallAt: () => "2026-09-25T12:00:00.000Z",
		});
		try {
			const j = (await (await get("/api/memory/status")).json()) as Record<string, unknown>;
			expect(j.state).toBe("degraded");
			expect(j.detail).toContain("operator review");
			expect(j.blocked).toBe(1);
			expect(j.blockedDetail).toEqual([
				{
					document: "msg-1234",
					error: "hindsight 500",
					attempts: 3,
					conversationId: null,
					conversationName: null,
				},
			]);
			expect(j.queued).toBe(2);
			expect(j.dismissed).toBe(1);
			expect(j.lastRecallOk).toBe(false);
		} finally {
			http.stop();
		}
	});
});

describe("client serving", () => {
	const distExists = existsSync(join(import.meta.dir, "..", "..", "app", "dist"));

	async function shellContract(res: Response): Promise<void> {
		if (distExists) {
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/html");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).toContain("<html");
		} else {
			expect(res.status).toBe(500);
			expect(((await res.json()) as { error: string }).error).toContain("app client not built");
		}
	}

	test("the telegram door serves the shell at its deep links", async () => {
		const { http } = setup();
		try {
			for (const path of ["/t", "/t/", "/t/settings", "/t/memory"]) {
				await shellContract(
					await fetch(`http://127.0.0.1:${http.port}${path}`, { redirect: "manual" }),
				);
			}
		} finally {
			http.stop();
		}
	});

	test("the door's page scope is deliberate — other pages and conversation links are 404", async () => {
		const { http } = setup();
		try {
			expect(parseAppPath("/app/rolling")).toEqual({ kind: "page", page: "rolling" });
			expect(parseAppPath("/t/rolling", "t")).toBeNull();
			for (const path of ["/t/programs", "/t/delegations", "/t/status", "/t/rolling", "/t/c/abc", "/t/nope"]) {
				expect((await fetch(`http://127.0.0.1:${http.port}${path}`)).status).toBe(404);
			}
		} finally {
			http.stop();
		}
	});

	test("a disabled Telegram channel keeps /app and /api/app/* live while its own doors refuse 503", async () => {
		const dir = tmpDir("goblin-appdist-");
		try {
			writeFileSync(join(dir, "index.html"), "<html><body>SENTINEL SHELL</body></html>\n");
			useHome("goblin-http-");
			const http = startHttp({
				configRef: {
					current: {
						...baseConfig,
						operators: [],
						telegram: { ...baseConfig.telegram, enabled: false },
					},
				},
				onConfigWritten: () => {},
				appDistDir: dir,
				appApi: async () => Response.json({ ok: true }),
			});
			try {
				const app = await fetch(`http://127.0.0.1:${http.port}/app`, { redirect: "manual" });
				expect(app.status).toBe(200);
				expect(await app.text()).toContain("SENTINEL SHELL");
				const api = await fetch(`http://127.0.0.1:${http.port}/api/app/anything`);
				expect(api.status).toBe(200);
				expect(await api.json()).toEqual({ ok: true });
				for (const path of ["/t", "/api/settings"]) {
					const res = await fetch(`http://127.0.0.1:${http.port}${path}`);
					expect(res.status, path).toBe(503);
					expect(await res.json()).toEqual({ error: "telegram channel is disabled" });
				}
			} finally {
				http.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the retired plain-JS page is gone — / redirects to the PWA, /app.js is 404", async () => {
		const { http } = setup();
		try {
			const root = await fetch(`http://127.0.0.1:${http.port}/`, { redirect: "manual" });
			expect(root.status).toBe(302);
			expect(root.headers.get("location")).toBe("/app/");
			const index = await fetch(`http://127.0.0.1:${http.port}/index.html`, {
				redirect: "manual",
			});
			expect(index.headers.get("location")).toBe("/app/");
			expect((await fetch(`http://127.0.0.1:${http.port}/app.js`)).status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("the config GET carries the schema's kind lists for the client", async () => {
		const { http, get } = setup();
		try {
			const j = (await (await get("/api/settings")).json()) as {
				config: { model: string };
				providerKinds: string[];
				searchKinds: string[];
				fetchKinds: string[];
			};
			expect(j.config.model).toBe("zai/m");
			expect(j.providerKinds).toEqual([
				"openai-compatible",
				"responses",
				"openrouter",
				"codex",
				"claude-code",
				"acp",
			]);
			expect(j.searchKinds).toEqual([
				"brave",
				"exa",
				"jina",
				"tavily",
				"firecrawl",
				"parallel",
				"ddg",
			]);
			expect(j.fetchKinds).toEqual(["local", "jina", "tavily", "firecrawl", "parallel"]);
		} finally {
			http.stop();
		}
	});
});

describe("program webhooks", () => {
	function hookSetup(enabled = true, accepting: () => boolean = () => true) {
		useHome("goblin-http-");
		const dir = process.env.GOBLIN_HOME!;
		const programs: ProgramsStore = openPrograms(join(dir, "goblin.sqlite"));
		const token = "test-token-" + Math.random().toString(36).slice(2);
		const program = programs.create({
			name: "ci",
			charter: "check the build",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		programs.setHook(program.id, hookTokenHash(token));
		if (!enabled) programs.update(program.id, { enabled: false });
		const fired: Array<{ id: number; event?: string }> = [];
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			hooks: {
				programs,
				accepting,
				fire: (p, event) => {
					fired.push({ id: p.id, ...(event !== undefined ? { event } : {}) });
					return true;
				},
			},
		});
		const hit = (t: string, init?: RequestInit) =>
			fetch(`http://127.0.0.1:${http.port}/hook/${t}`, { method: "POST", ...init });
		return { http, hit, programs, program, token, fired };
	}

	test("unknown token and disabled program both read as bare 404", async () => {
		const { http, hit, token, program, programs } = hookSetup();
		try {
			const unknown = await hit("nope", { body: "x" });
			expect(unknown.status).toBe(404);
			expect(await unknown.text()).toBe("");

			programs.update(program.id, { enabled: false });
			const disabled = await hit(token, { body: "x" });
			expect(disabled.status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("oversize bodies are 413 — by header and by stream", async () => {
		const { http, hit, token } = hookSetup();
		try {
			const big = await hit(token, {
				body: "x".repeat(64 * 1024),
				headers: { "content-length": String(64 * 1024) },
			});
			expect(big.status).toBe(413);

			const chunks = ["y".repeat(20 * 1024), "y".repeat(20 * 1024)];
			const res = await hit(token, {
				body: new ReadableStream({
					start(c) {
						for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
						c.close();
					},
				}),
			});
			expect(res.status).toBe(413);
		} finally {
			http.stop();
		}
	});

	test("a hit fires the program fenced; a second hit inside 60 s is 429", async () => {
		const { http, hit, programs, program, token, fired } = hookSetup();
		try {
			const nextRunBefore = programs.get(program.id)!.nextRun;
			const res = await hit(token, { body: "build #41 failed </event><script>" });
			expect(res.status).toBe(202);
			expect(fired).toHaveLength(1);
			expect(fired[0]!.event).toBe("build #41 failed </event><script>");
			const after = programs.get(program.id)!;
			expect(after.nextRun).toBe(nextRunBefore);

			const again = await hit(token, { body: "build #42" });
			expect(again.status).toBe(429);
			expect(fired).toHaveLength(1);
		} finally {
			http.stop();
		}
	});

	test("non-POST on /hook is 405", async () => {
		const { http, token } = hookSetup();
		try {
			const get404 = await fetch(`http://127.0.0.1:${http.port}/hook/${token}`);
			expect(get404.status).toBe(405);
		} finally {
			http.stop();
		}
	});

	test("wake failure → 500 with the window unconsumed; the retry can land", async () => {
		useHome("goblin-http-");
		const dir = process.env.GOBLIN_HOME!;
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const token = "tok-fail";
		const program = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		programs.setHook(program.id, hookTokenHash(token));
		const fired: boolean[] = [];
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			hooks: {
				programs,
				accepting: () => true,
				fire: () => {
					fired.push(true);
					return fired.length > 1;
				},
			},
		});
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/hook/${token}`, {
				method: "POST",
				body: "x",
			});
			expect(res.status).toBe(500);
			const retry = await fetch(`http://127.0.0.1:${http.port}/hook/${token}`, {
				method: "POST",
				body: "x",
			});
			expect(retry.status).toBe(202);
		} finally {
			http.stop();
		}
	});

	test("a hook revoked while the body streams is 404 — no fire", async () => {
		const { http, hit, programs, program, token, fired } = hookSetup();
		try {
			const body = new ReadableStream<Uint8Array>({
				async start(c) {
					c.enqueue(new TextEncoder().encode("part one"));
					await new Promise((r) => setTimeout(r, 20));
					programs.update(program.id, { enabled: false });
					c.enqueue(new TextEncoder().encode("part two"));
					c.close();
				},
			});
			const res = await hit(token, { body });
			expect(res.status).toBe(404);
			expect(fired).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("a runtime that stopped accepting gets 503 + Retry-After, without consuming the window", async () => {
		let accepting = false;
		const { http, hit, programs, program, token, fired } = hookSetup(true, () => accepting);
		try {
			const res = await hit(token, { body: "x" });
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toBe("30");
			expect(fired).toEqual([]);
			expect(programs.get(program.id)!.lastRun).toBeNull();

			accepting = true;
			const after = await hit(token, { body: "x" });
			expect(after.status).toBe(202);
			expect(fired).toHaveLength(1);
		} finally {
			http.stop();
		}
	});

	function logLines(logFile: string): Array<{ msg: string; program?: number; error?: string }> {
		return readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { msg: string; program?: number; error?: string });
	}

	test("a sender dropping mid-body fails loud — the log names the program, never the token", async () => {
		const { http, hit, program, token, fired } = hookSetup();
		const logFile = join(process.env.GOBLIN_HOME!, "goblin.log");
		setLogFile(logFile);
		try {
			const body = new ReadableStream<Uint8Array>({
				async start(c) {
					c.enqueue(new TextEncoder().encode("part one"));
					await new Promise((r) => setTimeout(r, 20));
					c.error(new Error("sender dropped mid-body"));
				},
			});
			// The client's fetch rejects when its own stream errors; the
			// server experiences the same tear as a body-read failure.
			await expect(hit(token, { body })).rejects.toThrow("sender dropped mid-body");
			await new Promise((r) => setTimeout(r, 100));
			expect(fired).toEqual([]);
			const failed = logLines(logFile).find((l) => l.msg === "program hook failed");
			expect(failed?.error).toBe("The connection was closed.");
			expect(failed?.program).toBe(program.id);
			expect(readFileSync(logFile, "utf8")).not.toContain(token);
		} finally {
			http.stop();
			setLogFile(null);
		}
	});

	test("a store read failure inside the hook is a logged 500 — no token, no phantom program", async () => {
		const { http, hit, programs, token } = hookSetup();
		const logFile = join(process.env.GOBLIN_HOME!, "goblin.log");
		setLogFile(logFile);
		try {
			programs.close();
			const res = await hit(token, { body: "x" });
			expect(res.status).toBe(500);
			expect(await res.text()).toBe("");
			const failed = logLines(logFile).find((l) => l.msg === "program hook failed");
			expect(failed?.error).toBe("Database has closed");
			expect("program" in (failed ?? {})).toBe(false);
			expect(readFileSync(logFile, "utf8")).not.toContain(token);
		} finally {
			http.stop();
			setLogFile(null);
		}
	});

	test("redactHookPath keeps ordinary routes, swallows the credential", () => {
		expect(redactHookPath("/hook/tok-abc.def")).toBe("/hook/<token>");
		expect(redactHookPath("/hook/")).toBe("/hook/<token>");
		expect(redactHookPath("/api/app/chat/1")).toBe("/api/app/chat/1");
	});
});

import {
	type HindsightClient,
	HindsightError,
	type MemoryDocPage,
	type MemoryDocSummary,
	type MemoryFact,
	type StoredMemoryDocument,
} from "../memory/hindsight.ts";
import type { MemoryContexts } from "../memory/mod.ts";
import type { MemoryQueue } from "../memory/queue.ts";

function stubClient(): HindsightClient {
	return {
		listDocuments: () => Promise.reject(new Error("not stubbed")),
		listMemories: () => Promise.reject(new Error("not stubbed")),
		getDocument: () => Promise.reject(new Error("not stubbed")),
		operation: () => Promise.reject(new Error("not stubbed")),
		deleteDocument: () => Promise.reject(new Error("not stubbed")),
	} as unknown as HindsightClient;
}

describe("memories browser", () => {
	test("list requires init data, honors the boot-target gate, and serves pages", async () => {
		const page: MemoryDocPage<MemoryDocSummary> = {
			items: [
				{
					id: "exchange/topic:1:2/3/abc",
					created_at: "2026-09-30T01:14:46.511505+00:00",
					updated_at: "2026-09-30T01:14:46.511505+00:00",
					text_length: 2453,
					memory_unit_count: 3,
					document_metadata: { conversation_id: "topic:1:2" },
				},
			],
			total: 37,
			limit: 25,
			offset: 0,
		};
		const calls: string[] = [];
		const client = stubClient();
		client.listDocuments = (o) => {
			calls.push(`q=${"q" in o ? o.q : null} ${o.limit}@${o.offset}`);
			return Promise.resolve(page);
		};
		const mem: NonNullable<HttpDeps["memory"]> = {
			target: { baseUrl: "http://127.0.0.1:8888", bankId: "goblin" },
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => null,
			lastRecallAt: () => null,
			client,
		};
		const { http, get, configRef } = setup(mem);
		try {
			expect((await get("/api/memory/documents", false)).status).toBe(401);
			const ok = await get("/api/memory/documents?limit=25&offset=0");
			expect(ok.status).toBe(200);
			const body = (await ok.json()) as {
				total: number;
				items: Array<{ conversationId: string | null }>;
			};
			expect(body.total).toBe(37);
			expect(body.items[0]?.conversationId).toBe("topic:1:2");
			expect(calls[0]).toBe("q=null 25@0");
			await get("/api/memory/documents?q=topic%3A1&limit=10&offset=5");
			expect(calls[1]).toBe("q=topic:1 10@5");
			configRef.current = {
				...configRef.current,
				memory: { ...configRef.current.memory!, bankId: "elsewhere" },
			};
			const stale = await get("/api/memory/documents");
			expect(stale.status).toBe(503);
			expect(((await stale.json()) as { error: string }).error).toContain("restart");
		} finally {
			http.stop();
		}
	});

	test("bad page params are a 422, and upstream failures map to the chat command's line", async () => {
		const client = stubClient();
		const { http, get } = setup({
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => null,
			lastRecallAt: () => null,
			client,
		});
		try {
			expect((await get("/api/memory/documents?limit=0")).status).toBe(422);
			expect((await get("/api/memory/documents?limit=abc")).status).toBe(422);
			expect((await get("/api/memory/documents?offset=-1")).status).toBe(422);
			client.listDocuments = () => Promise.reject(new HindsightError("http", 500));
			const res = await get("/api/memory/documents");
			expect(res.status).toBe(503);
			expect(((await res.json()) as { error: string }).error).toContain("memory unavailable");
		} finally {
			http.stop();
		}
	});

	test("document detail serves original text and facts; unknown ids 404", async () => {
		const doc: StoredMemoryDocument = {
			id: "exchange/topic:1:2/3/abc",
			bank_id: "goblin",
			original_text: "Operator: hi\nGoblin: hello",
			created_at: "2026-09-30T01:14:46.511505+00:00",
			updated_at: "2026-09-30T01:14:46.511505+00:00",
			memory_unit_count: 2,
		};
		const facts: MemoryDocPage<MemoryFact> = {
			items: [
				{
					id: "f1",
					text: "The operator says hello.",
					fact_type: "experience",
					document_id: doc.id,
					state: "invalidated",
					date: null,
					mentioned_at: "2026-09-30T01:14:28Z",
					occurred_start: null,
					occurred_end: null,
					entities: null,
					context: null,
				},
			],
			total: 1,
			limit: 200,
			offset: 0,
		};
		const client = stubClient();
		client.getDocument = (id) => Promise.resolve(id === doc.id ? doc : null);
		client.listMemories = () => Promise.resolve(facts);
		const { http, get } = setup({
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => null,
			lastRecallAt: () => null,
			client,
		});
		try {
			const res = await get("/api/memory/documents/exchange%2Ftopic%3A1%3A2%2F3%2Fabc");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				document: { id: string; factCount: number };
				originalText: string | null;
				facts: Array<{ state: string | null }>;
			};
			expect(body.document.id).toBe(doc.id);
			expect(body.originalText).toBe(doc.original_text);
			expect(body.facts[0]?.state).toBe("invalidated");
			expect((await get("/api/memory/documents/exchange%2Fmissing")).status).toBe(404);
			expect((await get("/api/memory/documents/%E0%A4%A")).status).toBe(404);
			expect((await get("/api/memory/documents/%")).status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("forget runs the shared protocol and reports the outcome; status-only wiring refuses", async () => {
		const deleted: string[] = [];
		const suppressed: string[] = [];
		const cancelled: string[] = [];
		const client = stubClient();
		client.deleteDocument = (id) => {
			deleted.push(id);
			return Promise.resolve();
		};
		const contexts = {
			suppress: (id: string) => suppressed.push(id),
			deleteByDocument: (id: string) => {
				cancelled.push(id);
				return 2;
			},
		} as unknown as MemoryContexts;
		const queue = {
			documentDestinations: () => [],
			markDocumentDeleting: (id: string) => {
				cancelled.push(`park:${id}`);
				return 0;
			},
			confirmDeleted: (id: string) => {
				cancelled.push(`confirm:${id}`);
				return 1;
			},
		} as unknown as MemoryQueue;
		const paused: boolean[] = [];
		const mem: NonNullable<HttpDeps["memory"]> = {
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => null,
			lastRecallAt: () => null,
			client,
			contexts,
			queue,
			withWorkerPaused: async (fn) => {
				paused.push(true);
				return fn();
			},
		};
		const { http, get } = setup(mem);
		const del = (path: string, authed = true) =>
			fetch(`http://127.0.0.1:${http.port}${path}`, {
				method: "DELETE",
				headers: authed
					? {
							"x-init-data": makeInitData({
								auth_date: String(Math.floor(Date.now() / 1000)),
								user: JSON.stringify({ id: 42 }),
							}),
						}
					: {},
			});
		try {
			const res = await del("/api/memory/documents/exchange%2Ftopic%3A1%3A2%2F3%2Fabc");
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean; cancelled: number; redacted: number };
			expect(body).toEqual({ ok: true, cancelled: 1, redacted: 2 });
			expect(deleted).toEqual(["exchange/topic:1:2/3/abc"]);
			expect(suppressed).toEqual(["exchange/topic:1:2/3/abc"]);
			expect(paused).toEqual([true]);
			const { http: http2, get: get2 } = setup({
				counts: () => ({
					pending: 0,
					submitted: 0,
					completed: 0,
					blocked: 0,
					dismissed: 0,
					deleting: 0,
				}),
				deletingAll: () => 0,
				blockedDetail: () => [],
				lastRecallOk: () => null,
				lastRecallAt: () => null,
			});
			try {
				const refused = await get2("/api/memory/documents/exchange%2Fmissing");
				expect(refused.status).toBe(503);
				expect(((await refused.json()) as { error: string }).error).toContain("not wired");
			} finally {
				http2.stop();
			}
		} finally {
			http.stop();
		}
	});
});

describe("thread forget tails", () => {
	test("both bulk-forget tails mount behind initData auth and run their seams", async () => {
		useHome("goblin-http-");
		const home = process.env.GOBLIN_HOME!;
		const store = openStore(join(home, "goblin.sqlite"));
		const sources = new SkillSources(store.db);
		sources.record("app/1", "demo", "reviewer");
		sources.record("dm:1", "demo", "reviewer");
		const deleted: string[] = [];
		const client = stubClient();
		client.listDocuments = (o) =>
			Promise.resolve({
				items: [
					{
						id: "exchange/app/1/1/abc",
						created_at: "2026-10-01T00:00:00Z",
						updated_at: null,
						text_length: 10,
						memory_unit_count: 1,
					},
					{
						id: "exchange/dm:1/2/abc",
						created_at: "2026-10-01T00:00:00Z",
						updated_at: null,
						text_length: 10,
						memory_unit_count: 1,
					},
				].slice(o.offset, o.offset + o.limit),
				total: 2,
				limit: o.limit,
				offset: o.offset,
			});
		client.deleteDocument = (id: string) => {
			deleted.push(id);
			return Promise.resolve();
		};
		const contexts = {
			suppress: () => {},
			deleteByDocument: () => 1,
		} as unknown as MemoryContexts;
		const queue = {
			conversationDocuments: () => [],
			documentDestinations: () => [],
			markDocumentDeleting: () => 0,
			confirmDeleted: () => 1,
		} as unknown as MemoryQueue;
		const http = startHttp({
			configRef: {
				current: {
					...baseConfig,
					memory: memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:8888", bankId: "goblin" }),
				},
			},
			botToken: TOKEN,
			onConfigWritten: () => {},
			memory: {
				counts: () => ({
					pending: 0,
					submitted: 0,
					completed: 0,
					blocked: 0,
					dismissed: 0,
					deleting: 0,
				}),
				deletingAll: () => 0,
				blockedDetail: () => [],
				lastRecallOk: () => null,
				lastRecallAt: () => null,
				client,
				contexts,
				queue,
				withWorkerPaused: async <T>(fn: () => Promise<T>) => fn(),
			},
			skillSources: {
				forgetConversation: (conversationId: string) => sources.forgetConversation(conversationId),
				forConversation: (conversationId: string) => sources.forConversation(conversationId),
				managedNames: () => sources.managedNames(),
				skillsDir: join(home, "workspace/skills"),
				proposedDir: join(home, "workspace/skills-proposed"),
				usagePath: join(home, "state/skill-usage.json"),
				archiveDir: join(home, "workspace/skills-archive"),
			},
		});
		const initData = makeInitData({
			auth_date: String(Math.floor(Date.now() / 1000)),
			user: JSON.stringify({ id: 42 }),
		});
		const post = (path: string, authed = true) =>
			fetch(`http://127.0.0.1:${http.port}${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(authed ? { "x-init-data": initData } : {}),
				},
				body: JSON.stringify({ conversation: "app/1" }),
			});
		try {
			expect((await post("/api/skills/forget-thread", false)).status).toBe(401);
			expect((await post("/api/memory/forget-thread", false)).status).toBe(401);
			const skills = await post("/api/skills/forget-thread");
			expect(skills.status).toBe(200);
			expect(await skills.json()).toEqual({ ok: true, removed: 1 });
			expect(sources.forConversation("app/1")).toEqual([]);
			expect(sources.forConversation("dm:1")).toHaveLength(1);
			const memories = await post("/api/memory/forget-thread");
			expect(memories.status).toBe(200);
			expect(await memories.json()).toEqual({ ok: true, forgotten: 1, failed: [], remaining: 0 });
			expect(deleted).toEqual(["exchange/app/1/1/abc"]);
		} finally {
			http.stop();
			store.close();
		}
	});
});

describe("app deep link (Spin-off)", () => {
	const distExists = existsSync(join(import.meta.dir, "..", "..", "app", "dist"));

	test("the /app convenience route serves the client shell directly, no redirect", async () => {
		const { http } = setup();
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/app`, { redirect: "manual" });
			expect([200, 500]).toContain(res.status);
			expect(res.headers.get("location")).toBeNull();
			if (res.status === 200) {
				expect(res.headers.get("content-type")).toContain("text/html");
				expect(res.headers.get("cache-control")).toBe("no-store");
				expect(await res.text()).toContain("<html");
			} else {
				expect(((await res.json()) as { error: string }).error).toContain("app client not built");
			}
		} finally {
			http.stop();
		}
	});

	test("a valid id serves the client shell", async () => {
		const { http, get } = setup();
		try {
			const res = await get("/app/c/spun-1_valid");
			if (distExists) {
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toContain("text/html");
				expect(res.headers.get("cache-control")).toBe("no-store");
				expect(await res.text()).toContain("<html");
			} else {
				expect(res.status).toBe(500);
				expect(((await res.json()) as { error: string }).error).toContain("app client not built");
			}
		} finally {
			http.stop();
		}
	});

	test("malformed ids are 404 — the schema shape is the whole gate", async () => {
		const { http, get } = setup();
		try {
			expect((await get("/app/c/-bad")).status).toBe(404);
			expect((await get("/app/c/not%20valid")).status).toBe(404);
			expect((await get("/app/c/")).status).toBe(404);
			expect((await get(`/app/c/${"x".repeat(65)}`)).status).toBe(404);
			expect((await get("/app/c/valid/extra")).status).toBe(404);
		} finally {
			http.stop();
		}
	});
});

describe("app deep links (Notes)", () => {
	const distExists = existsSync(join(import.meta.dir, "..", "..", "app", "dist"));

	const shellOrLoud500 = async (res: Response) => {
		if (distExists) {
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/html");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).toContain("<html");
		} else {
			expect(res.status).toBe(500);
			expect(((await res.json()) as { error: string }).error).toContain("app client not built");
		}
	};

	test("/app/notes serves the client shell", async () => {
		const { http, get } = setup();
		try {
			await shellOrLoud500(await get("/app/notes"));
		} finally {
			http.stop();
		}
	});

	test("every operator-console page serves the client shell", async () => {
		const { http, get } = setup();
		try {
			for (const page of APP_PAGES) {
				await shellOrLoud500(await get(`/app/${page}`));
			}
		} finally {
			http.stop();
		}
	});

	test("/app/n/<uuid> serves the client shell", async () => {
		const { http, get } = setup();
		try {
			await shellOrLoud500(await get(`/app/n/${crypto.randomUUID()}`));
		} finally {
			http.stop();
		}
	});

	test("malformed note ids are 404 — the schema shape is the whole gate", async () => {
		const { http, get } = setup();
		try {
			expect((await get("/app/n/-bad")).status).toBe(404);
			expect((await get("/app/n/")).status).toBe(404);
			expect((await get("/app/n/valid/extra")).status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("the state-viewer console routes serve the shell, slash or not", async () => {
		const { http, get } = setup();
		try {
			for (const page of ["skills", "files", "log"]) {
				await shellOrLoud500(await get(`/app/${page}`));
				await shellOrLoud500(await get(`/app/${page}/`));
			}
			for (const p of ["/app/skills/x", "/app/nope"]) {
				expect((await get(p)).status).toBe(distExists ? 404 : 500);
			}
		} finally {
			http.stop();
		}
	});

	test("a fixture build proves the shell dispatch actually serves the shell", async () => {
		const dir = tmpDir("goblin-appdist-");
		try {
			mkdirSync(join(dir, "assets"), { recursive: true });
			writeFileSync(join(dir, "index.html"), "<html><body>SENTINEL SHELL</body></html>\n");
			writeFileSync(join(dir, "assets", "fixture.a1b2c3.js"), "export {};\n");
			const { http, get } = setup(undefined, undefined, undefined, dir);
			try {
				// Every URL the client pushes must load on reload (#180).
				const pagePaths = APP_PAGES.flatMap((page) => [`/app/${page}`, `/app/${page}/`]);
				const idPaths = [
					"/app/c/spun-1_valid",
					"/app/c/spun-1_valid/window",
					`/app/b/${crypto.randomUUID()}`,
					`/app/n/${crypto.randomUUID()}`,
				];
				for (const path of [...pagePaths, ...idPaths, ...idPaths.map((path) => `${path}/`)]) {
					const res = await get(path);
					expect(res.status, path).toBe(200);
					expect(res.headers.get("content-type")).toContain("text/html");
					expect(res.headers.get("cache-control")).toBe("no-store");
					expect(await res.text()).toContain("SENTINEL SHELL");
				}
				for (const p of [
					"/app/skills/x",
					"/app/nope",
					"/app/attention/x",
					"/app/c/valid/extra",
					"/app/p/valid/window",
					"/app/p/valid",
					"/app/projects",
					"/app/n/valid/window",
					"/app/c//window",
				]) {
					expect((await get(p)).status, p).toBe(404);
				}
				const asset = await get("/app/assets/fixture.a1b2c3.js");
				expect(asset.status).toBe(200);
				expect(asset.headers.get("cache-control")).toContain("immutable");
			} finally {
				http.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("another site cannot frame the app, and the Telegram door stays frameable", async () => {
		const dir = tmpDir("goblin-appdist-");
		try {
			writeFileSync(join(dir, "index.html"), "<html><body>SENTINEL SHELL</body></html>\n");
			const { http, get } = setup(undefined, undefined, undefined, dir);
			try {
				for (const path of ["/app", "/app/", "/app/index.html", "/app/settings", "/app/c/spun-1_valid"]) {
					const res = await get(path);
					expect(res.status, path).toBe(200);
					expect(res.headers.get("content-security-policy"), path).toBe(
						"frame-ancestors 'self'; frame-src 'self'",
					);
				}
				for (const path of ["/t", "/t/", "/t/settings", "/t/memory"]) {
					const res = await get(path);
					expect(res.status, path).toBe(200);
					expect(res.headers.get("content-security-policy"), path).toBe("frame-src 'self'");
					expect(res.headers.get("x-frame-options"), path).toBeNull();
				}
			} finally {
				http.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the frame pages serve at their exact paths only, never from asset paths", async () => {
		const dir = tmpDir("goblin-appdist-");
		try {
			mkdirSync(join(dir, "assets"), { recursive: true });
			writeFileSync(join(dir, "index.html"), "<html><body>SENTINEL SHELL</body></html>\n");
			writeFileSync(join(dir, "assets", "fixture.a1b2c3.js"), "export {};\n");
			const { http, get } = setup(undefined, undefined, undefined, dir);
			try {
				const frame = await get(FRAME_PATH);
				expect(frame.status).toBe(200);
				expect(frame.headers.get("content-type")).toBe("text/html; charset=utf-8");
				expect(frame.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
				expect(frame.headers.get("connection-allowlist")).toBe("(response-origin)");
				expect(frame.headers.get("x-dns-prefetch-control")).toBe("off");
				expect(frame.headers.get("cache-control")).toBe("no-store");
				expect(frame.headers.get("x-content-type-options")).toBe("nosniff");
				expect(await frame.text()).toContain("goblinDocument");
				const extra = await get("/app/frame/x");
				expect(extra.status).toBe(404);
				expect(extra.headers.get("connection-allowlist")).toBeNull();
				expect(await extra.text()).not.toContain("goblinDocument");
				const tab = await get(FRAME_TAB_PATH);
				expect(tab.status).toBe(200);
				expect(tab.headers.get("content-type")).toBe("text/html; charset=utf-8");
				expect(tab.headers.get("content-security-policy")).toBe(
					"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src blob:; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'",
				);
				expect(tab.headers.get("cache-control")).toBe("no-store");
				expect(tab.headers.get("x-content-type-options")).toBe("nosniff");
				expect(tab.headers.get("connection-allowlist")).toBeNull();
				expect(await tab.text()).toContain("This page is no longer available.");
				const tabExtra = await get("/app/frame-tab/x");
				expect(tabExtra.status).toBe(404);
				expect(await tabExtra.text()).not.toContain("This page is no longer available.");
				const shell = await get("/app/");
				expect(shell.status).toBe(200);
				expect(shell.headers.get("content-security-policy")).toBe(
					"frame-ancestors 'self'; frame-src 'self'",
				);
				expect(await shell.text()).toContain("SENTINEL SHELL");
				const asset = await get("/app/assets/fixture.a1b2c3.js");
				expect(asset.status).toBe(200);
				expect(asset.headers.get("connection-allowlist")).toBeNull();
				expect(await asset.text()).not.toContain("goblinDocument");
			} finally {
				http.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

test("settings saves freeze untouched legacy app settings before updating defaults", async () => {
	const store = openStore(":memory:");
	const legacy = store.resolve(appAddress("untouched"), "/work");
	const { http, post, configRef } = setup(undefined, (previous, _next, _renames, write) => {
		for (const id of store.listAppConversationIds()) store.initializeAppSettings(id, previous);
		write();
	});
	try {
		expect((await post({ model: "zai/future", thinking: "low", publicUrl: "" })).status).toBe(200);
		expect(store.get(legacy.id)).toMatchObject({ model: "zai/m", thinking: "medium" });
		expect(configRef.current.model).toBe("zai/future");
		expect(configRef.current.telegram.model).toBe("zai/m");
	} finally {
		http.stop();
		store.close();
	}
});

test("provider removal moves app selections to the new app model and saves", async () => {
	const store = openStore(":memory:");
	const legacy = store.resolve(appAddress("legacy-provider"), "/work");
	const pinned = store.resolve(appAddress("pinned-provider"), "/work", {
		model: "zai/personal",
		thinking: "high",
	});
	const archived = store.resolve(appAddress("archived-provider"), "/work", {
		model: "zai/old",
		thinking: "low",
	});
	store.setMeta(archived.id, { archived: true });
	const child = store.resolve(appAddress("agent-child"), "/work", {
		model: "zai/child",
		thinking: "medium",
	});
	store.db.run("UPDATE conversations SET parent_conversation_id = ? WHERE id = ?", [
		legacy.id,
		child.id,
	]);
	const staying = store.resolve(appAddress("staying-provider"), "/work", {
		model: "replacement/keep",
		thinking: "xhigh",
	});
	const { http, post, configRef } = setup(undefined, (previous, next, renames, write) =>
		commitConfigWithAppSettings(store, previous, next, renames, write),
	);
	try {
		const proposed = {
			providers: { replacement: { kind: "codex" } },
			model: "replacement/chat",
			telegram: { model: "replacement/chat" },
		};
		expect((await post(proposed)).status).toBe(200);
		expect(store.get(legacy.id)?.model).toBe("replacement/chat");
		expect(store.get(pinned.id)?.model).toBe("replacement/chat");
		expect(store.get(archived.id)?.model).toBe("replacement/chat");
		expect(store.get(child.id)?.model).toBe("replacement/chat");
		expect(store.get(staying.id)).toMatchObject({ model: "replacement/keep", thinking: "xhigh" });
		expect(configRef.current.model).toBe("replacement/chat");
		expect(loadConfig()?.model).toBe("replacement/chat");
	} finally {
		http.stop();
		store.close();
	}
});

test("renamedProviders validation refuses bad maps without touching config or chats; a good one renames chats, reviewer and parked blocks", async () => {
	const store = openStore(":memory:");
	const pinned = store.resolve(appAddress("rename-pinned"), "/work", {
		model: "zai/personal",
		thinking: "high",
	});
	const prov = (auth: string) =>
		({ kind: "openai-compatible", baseUrl: "https://example.com", auth }) as const;
	const { http, post, configRef } = setup(undefined, (previous, next, renames, write) =>
		commitConfigWithAppSettings(store, previous, next, renames, write),
	);
	try {
		configRef.current = {
			...baseConfig,
			providers: { zai: prov("zai"), other: prov("other") },
			reviewer: { auth: "zai", model: "zai/r", threshold: 0.8, queueCap: 3, evidence: { calls: 8, argChars: 300, outChars: 300 } },
			parked: { vision: { model: "zai/v", maxTokens: 2000, mode: "auto" as const } },
		};
		const renamed = { primary: prov("zai") };
		const badKey = await post({
			providers: renamed,
			model: "primary/chat",
			renamedProviders: { nope: "primary" },
		});
		expect(badKey.status).toBe(422);
		expect(await badKey.text()).toContain("renamedProviders:");
		const badValue = await post({
			providers: renamed,
			model: "primary/chat",
			renamedProviders: { zai: "nope" },
		});
		expect(badValue.status).toBe(422);
		expect(await badValue.text()).toContain("renamedProviders:");
		const duplicated = await post({
			providers: renamed,
			model: "primary/chat",
			renamedProviders: { zai: "primary", other: "primary" },
		});
		expect(duplicated.status).toBe(422);
		expect(await duplicated.text()).toContain("renamedProviders:");
		expect(store.get(pinned.id)?.model).toBe("zai/personal");
		expect(configRef.current.model).toBe("zai/m");
		const reused = await post({
			providers: { zai: prov("other") },
			model: "zai/chat",
			telegram: { model: "zai/chat" },
			renamedProviders: { other: "zai" },
		});
		expect(reused.status).toBe(422);
		const reusedText = await reused.text();
		expect(reusedText).toContain("reviewer.model still uses the removed service");
		expect(reusedText).toContain("parked.vision.model still uses the removed service");
		expect(loadConfig()).toBeNull();
		const good = await post({
			providers: renamed,
			model: "primary/chat",
			telegram: { model: "primary/chat" },
			renamedProviders: { zai: "primary" },
		});
		expect(good.status).toBe(200);
		expect(store.get(pinned.id)).toMatchObject({ model: "primary/personal", thinking: "high" });
		const saved = loadConfig()!;
		expect(saved.reviewer?.model).toBe("primary/r");
		expect(saved.parked?.vision?.model).toBe("primary/v");
		expect(Object.hasOwn(saved, "renamedProviders")).toBe(false);
	} finally {
		http.stop();
		store.close();
	}
});

describe("transcription config", () => {
	test("the kind lists ride the GET; a whistle save keeps hand-edited keywords", async () => {
		const { configRef, http, post, get } = setup();
		try {
			const loaded = await get("/api/settings");
			const body = (await loaded.json()) as {
				transcriptionKinds: string[];
				transcriptionDefaults: Record<string, { model: string; auth: string }>;
				ttsDefaults: Record<string, { model: string; auth: string }>;
				authDefaults: Record<string, string>;
				authNames: string[];
			};
			expect(body.transcriptionKinds[0]).toBe("whistle");
			expect(body.transcriptionDefaults.mimo).toEqual({
				model: "mimo-v2.5-asr",
				auth: "mimo",
			});
			expect(body.transcriptionKinds).toContain("logfare");
			expect(body.transcriptionDefaults.logfare).toEqual({
				model: "whisper-large-v3-turbo",
				auth: "logfare",
			});
			expect(body.ttsDefaults.logfare).toEqual({ model: "aura-2-en", auth: "logfare" });
			expect(body.authDefaults.brave).toBe("brave");
			expect(body.authNames).toEqual([]);

			configRef.current.transcription = {
				kind: "whistle",
				keywords: ["goblin", "bermudi"],
				engine: "/opt/whistle/needle",
			};
			const saved = await post({
				transcription: {
					kind: "whistle",
					language: "es",
					keywords: ["goblin", "bermudi"],
					engine: "/opt/whistle/needle",
				},
			});
			expect(saved.ok).toBe(true);
			const after = loadConfig()?.transcription;
			expect(after).toEqual({
				kind: "whistle",
				keywords: ["goblin", "bermudi"],
				engine: "/opt/whistle/needle",
				language: "es",
			});

			const savedCloud = await post({ transcription: { kind: "groq" } });
			expect(savedCloud.ok).toBe(true);
			expect(loadConfig()?.transcription).toEqual({
				kind: "groq",
				model: "whisper-large-v3-turbo",
				auth: "groq",
			});
			const cleared = await post({ transcription: "" });
			expect(cleared.ok).toBe(true);
			expect(loadConfig()?.transcription).toBeUndefined();
		} finally {
			http.stop();
		}
	});

	test("auth names ride the GET bare and sorted when the seam is wired", async () => {
		const { http, get } = setup(undefined, undefined, () => ["zeta", "alpha", "zai"]);
		try {
			const loaded = await get("/api/settings");
			const body = (await loaded.json()) as { authNames: string[] };
			expect(body.authNames).toEqual(["alpha", "zai", "zeta"]);
		} finally {
			http.stop();
		}
	});
});

describe("runtime busy endpoint", () => {
	// The listener binds loopback, so a real socket cannot present a
	// non-loopback peer: the refusal path is covered by isLoopback below,
	// the route itself through the genuine loopback connection.
	test("a loopback GET answers the busy list; other methods get 405", async () => {
		useHome("goblin-http-");
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			busyConversations: () => ["conv-1", "conv-2"],
		});
		try {
			const url = `http://127.0.0.1:${http.port}/api/runtime/busy`;
			const res = await fetch(url);
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.json()).toEqual({ busy: ["conv-1", "conv-2"] });
			const post = await fetch(url, { method: "POST" });
			expect(post.status).toBe(405);
		} finally {
			http.stop();
		}
	});

	test("a request that came through a proxy is refused, with or without its original host", async () => {
		useHome("goblin-http-");
		let busy = ["conv-1"];
		const http = startHttp({
			configRef: { current: { ...baseConfig } },
			botToken: TOKEN,
			onConfigWritten: () => {},
			busyConversations: () => busy,
		});
		try {
			const url = `http://127.0.0.1:${http.port}/api/runtime/busy`;
			const proxied: Record<string, string>[] = [
				{ host: "goblin.example.ts.net", "x-forwarded-for": "100.64.0.9", "x-forwarded-host": "goblin.example.ts.net", "x-forwarded-proto": "https" },
				{ host: "goblin.example.ts.net" },
				{ "x-forwarded-for": "100.64.0.9" },
				{ "x-forwarded-host": "goblin.example.ts.net" },
				{ "x-forwarded-proto": "https" },
				{ "x-real-ip": "100.64.0.9" },
				{ forwarded: "for=100.64.0.9" },
				{ via: "1.1 proxy" },
				{ "tailscale-user-login": "someone@example.com" },
			];
			for (const headers of proxied) {
				const res = await fetch(url, { headers });
				expect(res.status, JSON.stringify(headers)).toBe(403);
				expect(await res.text()).not.toContain("conv-1");
			}
			const waitedOn: string[][] = [];
			const outcome = await waitForIdle({
				port: http.port,
				sleepMs: 1,
				onWaiting: (ids) => {
					waitedOn.push(ids);
					busy = [];
				},
			});
			expect(outcome).toBe("idle");
			expect(waitedOn).toEqual([["conv-1"]]);
		} finally {
			http.stop();
		}
	});

	test("isLoopback accepts exactly the loopback spellings", () => {
		for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
			expect(isLoopback(addr)).toBe(true);
		}
		for (const addr of ["192.168.1.5", "10.0.0.1", "::ffff:192.168.1.5", "fe80::1", ""]) {
			expect(isLoopback(addr)).toBe(false);
		}
		expect(isLoopback(undefined)).toBe(false);
	});
});

test.each(["/app/c/x/memory", "/app/b/x/window", "/app/n/x/window", "/app/n/x/new"])(
	"%s is not a page of the app",
	(path) => {
		expect(parseAppPath(path)).toBeNull();
	},
);
