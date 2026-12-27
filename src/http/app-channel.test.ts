import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _primeModelsDevForTest, _resetModelsDevForTest } from "../agent/models-dev.ts";
import { loadConfig, parseConfig } from "../config.ts";
import { type Config, memoryConfigSchema } from "../config-schema.ts";
import type { FetchLike } from "../agent/codex/auth.ts";
import {
	createChatGptLogin,
	ensureCodexProvider,
	type ChatGptLogin,
} from "../agent/codex/login.ts";
import { openDelegations } from "../delegations.ts";
import { setLogFile } from "../log.ts";
import { HindsightClient } from "../memory/hindsight.ts";
import type { MemoryContexts } from "../memory/mod.ts";
import type { MemoryQueue } from "../memory/queue.ts";
import { openPrograms } from "../programs.ts";
import { SkillSources } from "../skill-provenance.ts";
import { useHome } from "../testkit.ts";
import { handleAppApi, resolveAppAuth, type AppChannelDeps } from "./app-channel.ts";
import { handleSearchRoute } from "./app-search.ts";
import { capJsonBody } from "./app-shared.ts";
import { APP_TOKEN_NAME, APP_TOKEN_VALUE, setup } from "./app-testing.ts";
import { startHttp } from "./mod.ts";
import type { OperatorDeps } from "./operator-deps.ts";
import type {
	ChatGptStatus,
	ConfigResponse,
	MemoriesListResponse,
	ThreadSkillItem,
} from "./operator-wire.ts";

describe("app JSON body cap", () => {
	test("a JSON body past the shared cap is refused with 413 before any route reads it", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const post = (ref: string) =>
				call("/api/app/favorites", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ref, on: false }),
				});
			expect((await post("zai/m")).status).toBe(200);
			const big = await post("x".repeat(17 * 1024 * 1024));
			expect(big.status).toBe(413);
			expect(await big.json()).toEqual({ error: "request body too large" });
		} finally {
			http.stop();
		}
	});
});

describe("app JSON body cap and stricter forms", () => {
	function streamed(path: string, declared: number) {
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1024 * 1024));
				if (pulled === 15) controller.close();
			},
		}, { highWaterMark: 0 });
		const req = new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": String(declared) },
			body,
			duplex: "half",
		} as RequestInit);
		return { req, pulled: () => pulled };
	}

	test("sign-in and key forms keep their own smaller limit: the shared cap leaves their body unread", async () => {
		for (const path of [
			"/api/app/task-secrets/abc?conversationId=app%2Fchat",
			"/api/app/browser-signins/child-1/abc?conversationId=app%2Fchat",
		]) {
			const { req, pulled } = streamed(path, 15 * 1024 * 1024);
			expect(await capJsonBody(req)).toBe(req);
			expect(pulled()).toBe(0);
		}
		const { req, pulled } = streamed("/api/app/favorites", 15 * 1024 * 1024);
		const capped = await capJsonBody(req);
		expect(capped).not.toBe(req);
		expect(pulled()).toBe(15);
	});
});

describe("app channel http", () => {
	test("boot resolution logs the auth mode — trust mode warns about funnel", () => {
		const home = useHome("goblin-app-");
		const logFile = join(home, "goblin.log");
		setLogFile(logFile);
		try {
			expect(resolveAppAuth(undefined)).toBeUndefined();
			expect(resolveAppAuth(APP_TOKEN_NAME)).toBe(APP_TOKEN_NAME);
			const lines = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { level: string; msg: string });
			expect(
				lines.some(
					(l) =>
						l.level === "warn" && l.msg === "app channel auth: trust mode (no token; tailnet only)",
				),
			).toBe(true);
			expect(lines.some((l) => l.level === "warn" && l.msg.includes("funnel"))).toBe(true);
			expect(
				lines.some((l) => l.level === "info" && l.msg === "app channel auth: token required"),
			).toBe(true);
		} finally {
			setLogFile(null);
		}
	});

	test("unset appToken is trust mode — /api/app/* serves unauthenticated", async () => {
		const { http, call } = setup({ token: undefined });
		try {
			expect((await call("/api/app/conversations", {}, null)).status).toBe(200);
			expect((await call("/api/app/conversations", {}, "bogus")).status).toBe(200);
			const created = await call(
				"/api/app/conversations",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: "trust-01" }),
				},
				null,
			);
			expect(created.status).toBe(201);
			expect((await call("/api/app/conversations/trust-01/messages", {}, null)).status).toBe(200);
			const chat = await call(
				"/api/app/chat",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						conversationId: "app/trust-01",
						message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
					}),
				},
				null,
			);
			expect(chat.status).toBe(202);
		} finally {
			http.stop();
		}
	});

	test("an unwired surface refuses identically", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME, wireApp: false });
		try {
			const res = await call("/api/app/conversations");
			expect(res.status).toBe(503);
		} finally {
			http.stop();
		}
	});

	test("bearer auth gates every route — absent, wrong, right", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			expect((await call("/api/app/conversations", {}, null)).status).toBe(401);
			expect((await call("/api/app/conversations", {}, "wrong-token")).status).toBe(401);
			expect((await call("/api/app/conversations")).status).toBe(200);
		} finally {
			http.stop();
		}
	});

	test("ask close route handles tap, dismiss, repeats, missing ids, malformed input, methods, and auth", async () => {
		const { http, call, asks, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const chat = store.resolve({ kind: "app", appId: "ask-route", chatId: 0, threadId: 0 }, "/tmp");
			const opened = asks.open({ conversationId: chat.id, question: "Tap?" });
			if ("error" in opened) throw new Error(opened.error);
			const tap = await call(`/api/app/asks/${opened.id}/close`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "tap" }),
			});
			expect(tap.status).toBe(200);
			expect(await tap.json()).toEqual({ ok: true, closed: true });
			expect(store.db.query<{ closed_by: string }, [number]>("SELECT closed_by FROM asks WHERE id = ?").get(opened.id)?.closed_by).toBe("tap");
			expect(await (await call(`/api/app/asks/${opened.id}/close`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "tap" }),
			})).json()).toEqual({ ok: true, closed: false });
			const dismissed = asks.open({ conversationId: chat.id, question: "Dismiss?" });
			if ("error" in dismissed) throw new Error(dismissed.error);
			expect((await call(`/api/app/asks/${dismissed.id}/close`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "dismiss" }),
			})).status).toBe(200);
			expect(store.db.query<{ closed_by: string }, [number]>("SELECT closed_by FROM asks WHERE id = ?").get(dismissed.id)?.closed_by).toBe("dismiss");
			expect((await call("/api/app/asks/9999/close", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "tap" }),
			})).status).toBe(404);
			expect((await call("/api/app/asks/1/close", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "goblin" }),
			})).status).toBe(400);
			expect((await call("/api/app/asks/nope/close", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "tap" }),
			})).status).toBe(400);
			expect((await call(`/api/app/asks/${opened.id}/close`)).status).toBe(405);
			expect((await call(`/api/app/asks/${opened.id}/close`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ by: "tap" }),
			}, null)).status).toBe(401);
		} finally {
			http.stop();
		}
	});

	test("the auth mode is boot-pinned — a mid-run appToken flip does not apply", async () => {
		const { http, call, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			expect((await call("/api/app/conversations")).status).toBe(200);
			configRef.current = { ...configRef.current, appToken: undefined };
			expect((await call("/api/app/conversations", {}, null)).status).toBe(401);
			expect((await call("/api/app/conversations")).status).toBe(200);
		} finally {
			http.stop();
		}
	});
});

function stubMemory(extra: Partial<NonNullable<OperatorDeps["memory"]>> = {}) {
	return {
		target: { baseUrl: "http://127.0.0.1:8888", bankId: "goblin" },
		counts: () => ({
			pending: 0,
			submitted: 0,
			completed: 3,
			blocked: 0,
			dismissed: 0,
			deleting: 0,
		}),
		deletingAll: () => 0,
		blockedDetail: () => [],
		lastRecallOk: () => true,
		lastRecallAt: () => "2026-10-09T00:00:00.000Z",
		...extra,
	};
}

describe("app operator surface — state viewer mounts (ruling 2026-10-11)", () => {
	test("all six tails answer through the real door wiring", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
			writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "weather body");
			mkdirSync(join(home, "workspace"), { recursive: true });
			writeFileSync(join(home, "workspace/SOUL.md"), "# soul");
			mkdirSync(join(home, "workspace/attachments"), { recursive: true });
			writeFileSync(join(home, "workspace/attachments/pic.png"), "PNG");
			mkdirSync(join(home, "state"), { recursive: true });
			writeFileSync(
				join(home, "state/goblin.log"),
				`${JSON.stringify({ ts: "t", level: "info", msg: "hey" })}\n`,
			);

			const catalogResponse = await call("/api/app/skills");
			expect(catalogResponse.status).toBe(200);
			const catalog = (await catalogResponse.json()) as {
				skills: Array<{ name: string; files: string[] }>;
			};
			const skill = catalog.skills[0]!;
			const query = new URLSearchParams({ name: skill.name, path: skill.files[0]! });
			const file = await call(`/api/app/skills/file?${query}`);
			expect(file.status).toBe(200);
			expect(((await file.json()) as { content: string }).content).toBe("weather body");
			expect((await call("/api/app/identity")).status).toBe(200);
			expect((await call("/api/app/attachments")).status).toBe(200);
			const served = await call("/api/app/attachments/file?name=pic.png");
			expect(served.status).toBe(200);
			expect(served.headers.get("content-type")).toBe("image/png");
			expect(await served.text()).toBe("PNG");
			const log = await call("/api/app/log?limit=5");
			expect(log.status).toBe(200);
			expect(((await log.json()) as { lines: unknown[] }).lines.length).toBe(1);
		} finally {
			http.stop();
		}
	});

	test("GET attachments lists for the viewer; POST still reaches the composer upload", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			mkdirSync(join(home, "workspace/attachments"), { recursive: true });
			const list = await call("/api/app/attachments");
			expect(list.status).toBe(200);
			expect(((await list.json()) as { files: unknown[] }).files).toEqual([]);
			const post = await call("/api/app/attachments", { method: "POST" });
			expect(post.status).toBe(400);
			expect(((await post.json()) as { error: string }).error).toBe("expected multipart form");
		} finally {
			http.stop();
		}
	});

	test("the legacy attachments read-back route still serves bytes", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			mkdirSync(join(home, "workspace/attachments"), { recursive: true });
			writeFileSync(join(home, "workspace/attachments/app-test.png"), "PNGX");
			const legacy = await call("/api/app/attachments/app-test.png");
			expect(legacy.status).toBe(200);
			expect(await legacy.text()).toBe("PNGX");
			const viewer = await call("/api/app/attachments/file?name=app-test.png");
			expect(viewer.status).toBe(200);
		} finally {
			http.stop();
		}
	});

	test("symlink indirection cannot carry a read outside the tree", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			writeFileSync(join(home, "secret.txt"), "top secret");
			mkdirSync(join(home, "workspace/attachments"), { recursive: true });
			mkdirSync(join(home, "workspace/skills"), { recursive: true });
			writeFileSync(join(home, "workspace/SOUL.md"), "synthetic outside marker");
			symlinkSync(join(home, "secret.txt"), join(home, "workspace/attachments/evil.png"));
			symlinkSync(join(home, "workspace"), join(home, "workspace/skills/evil"));
			expect((await call("/api/app/attachments/file?name=evil.png")).status).toBe(404);
			expect((await call("/api/app/skills/file?name=evil&path=SOUL.md")).status).toBe(404);
			const list = (await (await call("/api/app/attachments")).json()) as {
				files: Array<{ name: string }>;
			};
			expect(list.files.map((f) => f.name)).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("401 is an auth check, not proof that a state viewer tail is mounted", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			for (const path of ["/api/app/skills", "/api/app/not-a-mounted-tail"]) {
				expect((await call(path, {}, null)).status).toBe(401);
			}
			expect((await call("/api/app/skills")).status).toBe(200);
			expect((await call("/api/app/not-a-mounted-tail")).status).toBe(404);
		} finally {
			http.stop();
		}
	});
});

describe("app operator surface", () => {
	for (const mode of ["bearer", "trust"] as const) {
		test(`secrets POST requires JSON content type before storing in ${mode} mode`, async () => {
			const stored: string[] = [];
			const { http, call } = setup({
				...(mode === "bearer" ? { token: APP_TOKEN_NAME } : {}),
				operator: {
					secrets: {
						has: () => false,
						isCommand: () => false,
						store: (name) => {
							stored.push(name);
						},
					},
				},
			});
			try {
				const body = JSON.stringify({ name: "fixture-key", value: "fixture-value" });
				const post = (contentType?: string) =>
					call(
						"/api/app/secrets",
						{
							method: "POST",
							headers: {
								origin: `http://127.0.0.1:${http.port}`,
								"sec-fetch-site": "same-origin",
								...(contentType === undefined ? {} : { "content-type": contentType }),
							},
							body: new TextEncoder().encode(body),
						},
						mode === "bearer" ? APP_TOKEN_VALUE : null,
					);
				for (const contentType of [undefined, "text/plain", "application/x-www-form-urlencoded"]) {
					const refused = await post(contentType);
					expect(refused.status).toBe(415);
					expect(await refused.json()).toEqual({ error: "expected application/json" });
					expect(stored).toEqual([]);
				}
				for (const contentType of ["application/json", "application/json; charset=utf-8"]) {
					const accepted = await post(contentType);
					expect(accepted.status).toBe(200);
					expect(await accepted.json()).toEqual({
						ok: true,
						name: "fixture-key",
						replaced: false,
					});
				}
				expect(stored).toEqual(["fixture-key", "fixture-key"]);
			} finally {
				http.stop();
			}
		});
	}

	test("operator routes are bearer-gated before the wire check, then 503 unwired", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			expect((await call("/api/app/settings", {}, "wrong")).status).toBe(401);
			expect((await call("/api/app/settings")).status).toBe(503);
			expect((await call("/api/app/memory/status")).status).toBe(503);
			// The preview tail is mounted: 503 (unwired) proves routing, a
			// missing tail would 404.
			const preview = await call("/api/app/skills/preview", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(preview.status).toBe(503);
		} finally {
			http.stop();
		}
	});

	test("skills/preview through the app door: JSON gate before the seam, then the real fetch", async () => {
		// Same canonical tarball fixture operator.routes.test.ts builds,
		// body past the shared checker's sampling cap with a tail
		// sentinel — the gate must score every byte.
		const src = mkdtempSync(join(tmpdir(), "app-preview-src-"));
		mkdirSync(join(src, "r-main/demo"), { recursive: true });
		const skillBody =
			"---\nname: demo\ndescription: the demo\n---\n" + "pad ".repeat(2500) + "TAIL_SENTINEL";
		writeFileSync(join(src, "r-main/demo/SKILL.md"), skillBody);
		const out = mkdtempSync(join(tmpdir(), "app-preview-ball-"));
		const proc = Bun.spawn(["tar", "-czf", join(out, "b.tgz"), "r-main"], { cwd: src });
		await proc.exited;
		const ball = await Bun.file(join(out, "b.tgz")).bytes();

		let fetches = 0;
		let scored = 0;
		const scoredTexts: string[] = [];
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			operator: {
				skillFetch: {
					gate: {
						decide: (async (text: string) => {
							scored++;
							scoredTexts.push(text);
							return {
								answers: { injection: 0.05, severity: 0.1 },
								tokens: { input: 1, output: 1 },
								latencyMs: 1,
								model: "gate",
							};
						}) as never,
					},
					fetchImpl: (async () => {
						fetches++;
						return new Response(ball as never);
					}) as unknown as typeof fetch,
				},
			},
		});
		try {
			const unauthenticated = await call(
				"/api/app/skills/preview",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ url: "https://github.com/o/r/tree/main/demo" }),
				},
				null,
			);
			expect(unauthenticated.status).toBe(401);

			// The content-type gate fires before the handler — no fetch,
			// no scoring, no cache write.
			const plain = await call("/api/app/skills/preview", {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: "https://github.com/o/r/tree/main/demo",
			});
			expect(plain.status).toBe(415);
			expect(await plain.json()).toEqual({ error: "expected application/json" });
			expect(fetches).toBe(0);
			expect(scored).toBe(0);

			const ok = await call("/api/app/skills/preview", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "https://github.com/o/r/tree/main/demo" }),
			});
			expect(ok.status).toBe(200);
			const body = (await ok.json()) as {
				name: string;
				verdict: { status: string };
				cached: boolean;
			};
			expect(body.name).toBe("demo");
			expect(body.verdict.status).toBe("clean");
			expect(body.cached).toBe(false);
			expect(scored).toBe(1);
			expect(scoredTexts).toEqual([skillBody]);
		} finally {
			http.stop();
			rmSync(src, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("settings GET carries config + kind lists + etag; POST honors If-Match end to end", async () => {
		const { http, call, configRef, configWrites } = setup({
			token: APP_TOKEN_NAME,
			operator: { commitConfig: (_previous, _next, _renames, write) => write() },
		});
		try {
			_primeModelsDevForTest({
				zai: { models: { m: { name: "Model M", release_date: "2026-01-01" } } },
			});
			const loaded = await call("/api/app/settings");
			expect(loaded.status).toBe(200);
			const etag = loaded.headers.get("etag")!;
			expect(etag).toBeTruthy();
			const body = (await loaded.json()) as {
				config: { model: string };
				providerKinds: string[];
				modelCatalog: {
					provider: string;
					models: { id: string; name: string | null; releaseDate: string | null }[];
				}[];
			};
			expect(body.config.model).toBe("zai/m");
			expect(body.providerKinds).toContain("codex");
			expect(body.modelCatalog).toEqual([
				{
					provider: "zai",
					models: [{ id: "m", name: "Model M", releaseDate: "2026-01-01" }],
				},
			]);

			const post = (ifMatch: string | null, payload: unknown) =>
				call("/api/app/settings", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(ifMatch !== null ? { "if-match": ifMatch } : {}),
					},
					body: JSON.stringify(payload),
				});
			expect((await post(null, { logLevel: "debug" })).status).toBe(428);
			expect((await post('"bogus"', { logLevel: "debug" })).status).toBe(409);
			expect((await post(etag, { operators: [] })).status).toBe(422);
			const sentinel = "SETTINGS_FAKE_SECRET_SENTINEL";
			const refused = await post(etag, { model: sentinel });
			expect(refused.status).toBe(422);
			expect(await refused.text()).not.toContain(sentinel);
			expect(configRef.current.operators).toEqual([42]);
			expect(
				(
					await call("/api/app/settings", {
						method: "POST",
						headers: { "if-match": etag },
						body: "{}",
					})
				).status,
			).toBe(415);

			const ok = await post(etag, { allowedUsers: [42, 7], logLevel: "debug" });
			expect(ok.status).toBe(200);
			expect(configRef.current.allowedUsers).toEqual([42, 7]);
			expect(configRef.current.logLevel).toBe("debug");
			expect(configWrites.count).toBe(1);
		} finally {
			_resetModelsDevForTest();
			http.stop();
		}
	});

	test("the app settings door can disable Telegram and save an empty operator list", async () => {
		const { http, call, configRef } = setup({
			token: APP_TOKEN_NAME,
			operator: { commitConfig: (_previous, _next, _renames, write) => write() },
		});
		try {
			configRef.current = {
				...configRef.current,
				operators: [],
				telegram: { ...configRef.current.telegram, enabled: false },
			};
			const etag = (await call("/api/app/settings")).headers.get("etag")!;
			const saved = await call("/api/app/settings", {
				method: "POST",
				headers: { "content-type": "application/json", "if-match": etag },
				body: JSON.stringify({
					operators: [],
					telegram: { enabled: false },
				}),
			});
			expect(saved.status).toBe(200);
			expect(configRef.current.telegram.enabled).toBe(false);
			expect(configRef.current.operators).toEqual([]);
			expect(loadConfig()).toMatchObject({
				operators: [],
				telegram: { enabled: false },
			});
		} finally {
			http.stop();
		}
	});

	test("a settings save clears the bot API root with '' and keeps it when the key is absent", async () => {
		const { http, call, configRef } = setup({
			token: APP_TOKEN_NAME,
			operator: { commitConfig: (_previous, _next, _renames, write) => write() },
		});
		try {
			configRef.current.telegram.apiRoot = "http://127.0.0.1:8081";
			const post = (etag: string, telegram: object) =>
				call("/api/app/settings", {
					method: "POST",
					headers: { "content-type": "application/json", "if-match": etag },
					body: JSON.stringify({ telegram }),
				});
			const etag1 = (await call("/api/app/settings")).headers.get("etag")!;
			expect((await post(etag1, { dmGapMinutes: 30 })).status).toBe(200);
			expect(loadConfig()!.telegram.apiRoot).toBe("http://127.0.0.1:8081");

			const etag2 = (await call("/api/app/settings")).headers.get("etag")!;
			expect((await post(etag2, { apiRoot: "", dmGapMinutes: 30 })).status).toBe(200);
			expect(loadConfig()!.telegram.apiRoot).toBeUndefined();
			expect(configRef.current.telegram.apiRoot).toBeUndefined();
			expect(loadConfig()!.telegram.dmGapMinutes).toBe(30);
		} finally {
			http.stop();
		}
	});

	test("memory status + documents ride the shared gates under app auth", async () => {
		const docs = {
			items: [
				{
					id: "exchange/dm:1/2/abc",
					created_at: "2026-10-01T00:00:00Z",
					updated_at: "2026-10-01T00:00:00Z",
					text_length: 120,
					memory_unit_count: 2,
					document_metadata: { conversation_id: "dm:1" },
				},
			],
			total: 1,
			limit: 25,
			offset: 0,
		};
		const client = {
			listDocuments: () => Promise.resolve(docs),
			getDocument: () =>
				Promise.resolve({
					id: "exchange/dm:1/2/abc",
					bank_id: "goblin",
					original_text: "hi",
					created_at: "2026-10-01T00:00:00Z",
					updated_at: null,
					memory_unit_count: 2,
				}),
			listMemories: () => Promise.resolve({ items: [], total: 0, limit: 200, offset: 0 }),
			operation: () => Promise.reject(new Error("unused")),
			deleteDocument: () => Promise.resolve(),
		} as unknown as HindsightClient;
		const { http, call, configRef } = setup({
			token: APP_TOKEN_NAME,
			operator: { memory: stubMemory({ client }) },
		});
		try {
			const disabled = await call("/api/app/memory/status");
			expect(disabled.status).toBe(200);
			expect(((await disabled.json()) as { state: string }).state).toBe("disabled");
			expect((await call("/api/app/memory/documents")).status).toBe(503);

			configRef.current = {
				...configRef.current,
				memory: memoryConfigSchema.parse({
					baseUrl: "http://127.0.0.1:8888",
					bankId: "goblin",
				}),
			};
			const status = (await (await call("/api/app/memory/status")).json()) as {
				state: string;
				completed: number;
			};
			expect(status.state).toBe("healthy");
			expect(status.completed).toBe(3);
			const list = (await (await call("/api/app/memory/documents")).json()) as {
				items: Array<{ id: string; conversationId: string | null }>;
				total: number;
			};
			expect(list.total).toBe(1);
			expect(list.items[0]?.id).toBe("exchange/dm:1/2/abc");
			expect(list.items[0]?.conversationId).toBe("dm:1");
			const detail = (await (
				await call("/api/app/memory/documents/exchange%2Fdm%3A1%2F2%2Fabc")
			).json()) as { document: { id: string }; originalText: string };
			expect(detail.document.id).toBe("exchange/dm:1/2/abc");
			expect(detail.originalText).toBe("hi");
		} finally {
			http.stop();
		}
	});

	for (const [conversation, collision] of [
		["app/foo_bar", "app/fooxbar"],
		["app/abc", "app/ABC"],
		["app/1", "app/12"],
		["app/parent", "app/parent/child"],
	] as const) {
		test(`thread memory filtering matches ${conversation} literally with accurate pages and totals`, async () => {
			const matching = [1, 2, 3].map((seq) => ({ id: `exchange/${conversation}/${seq}/answer` }));
			const docs = [
				matching[0]!,
				...Array.from({ length: 99 }, (_, seq) => ({ id: `exchange/${collision}/${seq}/answer` })),
				...matching.slice(1),
			];
			const scanned: number[] = [];
			let failSecondPage = false;
			const upstream = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: (req) => {
					const params = new URL(req.url).searchParams;
					const offset = Number(params.get("offset"));
					const limit = Number(params.get("limit"));
					scanned.push(offset);
					if (failSecondPage && offset > 0) return new Response("unavailable", { status: 500 });
					return Response.json({
						items: docs.slice(offset, offset + limit),
						total: docs.length,
						offset,
						limit,
					});
				},
			});
			const baseUrl = `http://127.0.0.1:${upstream.port}`;
			const client = new HindsightClient({ baseUrl, bankId: "goblin" });
			const { http, call, configRef } = setup({
				token: APP_TOKEN_NAME,
				operator: { memory: stubMemory({ client, target: { baseUrl, bankId: "goblin" } }) },
			});
			try {
				configRef.current = {
					...configRef.current,
					memory: memoryConfigSchema.parse({ baseUrl, bankId: "goblin" }),
				};
				for (const offset of [0, 1, 3]) {
					const res = await call(
						`/api/app/memory/documents?conversation=${encodeURIComponent(conversation)}&limit=1&offset=${offset}`,
					);
					expect(res.status).toBe(200);
					const body = (await res.json()) as MemoriesListResponse;
					expect(body).toMatchObject({ total: 3, offset, limit: 1 });
					expect(body.items.map((item) => item.id)).toEqual(
						matching.slice(offset, offset + 1).map((item) => item.id),
					);
				}
				expect(scanned).toEqual([0, 100, 0, 100, 0, 100]);
				failSecondPage = true;
				expect(
					(await call(`/api/app/memory/documents?conversation=${encodeURIComponent(conversation)}`))
						.status,
				).toBe(503);
			} finally {
				await http.stop();
				await upstream.stop();
			}
		});
	}

	test("thread panel tails: conversation filter and skills/from resolve through app auth", async () => {
		const seenQ: Array<string | undefined> = [];
		const client = {
			listDocuments: (opts: { q?: string; limit: number; offset: number }) => {
				seenQ.push(opts.q);
				return Promise.resolve({ items: [], total: 0, limit: opts.limit, offset: opts.offset });
			},
		} as unknown as HindsightClient;
		const { http, call, configRef, home } = setup({
			token: APP_TOKEN_NAME,
			operator: { memory: stubMemory({ client }) },
		});
		try {
			configRef.current = {
				...configRef.current,
				memory: memoryConfigSchema.parse({
					baseUrl: "http://127.0.0.1:8888",
					bankId: "goblin",
				}),
			};
			const filtered = await call("/api/app/memory/documents?conversation=app%2F1");
			expect(filtered.status).toBe(200);
			expect(seenQ.at(-1)).toBe("exchange/");
			const both = await call("/api/app/memory/documents?q=x&conversation=app%2F1");
			expect(both.status).toBe(422);

			const unwired = await call("/api/app/skills/from?conversation=app%2F1");
			expect(unwired.status).toBe(503);

			const db = new Database(":memory:");
			const sources = new SkillSources(db);
			const skillsDir = join(home, "workspace", "skills");
			const proposedDir = join(home, "workspace", "skills-proposed");
			mkdirSync(join(skillsDir, "demo"), { recursive: true });
			mkdirSync(join(proposedDir, "staged-skill"), { recursive: true });
			// An update proposal on an installed skill: both dirs exist —
			// installed still wins the state word, pending carries the
			// undecided proposal.
			mkdirSync(join(proposedDir, "demo"), { recursive: true });
			sources.record("app/1", "demo", "reviewer", "2026-10-16T01:00:00.000Z", "r1");
			sources.record("app/1", "gone-skill", "turn", "2026-10-16T02:00:00.000Z");
			sources.record("app/1", "staged-skill", "reviewer", "2026-10-16T03:00:00.000Z", "r2");
			const wired = setup({
				token: APP_TOKEN_NAME,
				operator: {
					skillSources: {
						forConversation: (id: string) => sources.forConversation(id),
						forgetConversation: (id: string) => sources.forgetConversation(id),
						managedNames: () => sources.managedNames(),
						skillsDir,
						proposedDir,
						usagePath: join(home, "state", "skill-usage.json"),
						archiveDir: join(home, "workspace", "skills-archive"),
					},
				},
			});
			try {
				const missing = await wired.call("/api/app/skills/from");
				expect(missing.status).toBe(422);
				const res = await wired.call("/api/app/skills/from?conversation=app%2F1");
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: ThreadSkillItem[] };
				expect(body.items).toEqual([
					{
						skill: "staged-skill",
						state: "proposed",
						pending: true,
						fingerprint: expect.any(String),
						kind: "reviewer",
						firstAt: "2026-10-16T03:00:00.000Z",
						lastAt: "2026-10-16T03:00:00.000Z",
					},
					{
						skill: "gone-skill",
						state: "gone",
						pending: false,
						fingerprint: null,
						kind: "turn",
						firstAt: "2026-10-16T02:00:00.000Z",
						lastAt: "2026-10-16T02:00:00.000Z",
					},
					{
						skill: "demo",
						state: "installed",
						pending: true,
						fingerprint: expect.any(String),
						kind: "reviewer",
						firstAt: "2026-10-16T01:00:00.000Z",
						lastAt: "2026-10-16T01:00:00.000Z",
					},
				]);
			} finally {
				wired.http.stop();
			}
			db.close();
		} finally {
			http.stop();
		}
	});

	test("thread forget tails mount through app auth: explicit skills entry, auto-mapped memory", async () => {
		const deleted: string[] = [];
		const client = {
			listDocuments: (opts: { limit: number; offset: number }) =>
				Promise.resolve({
					items: [
						{
							id: "exchange/app/1/1/abc",
							created_at: "2026-10-01T00:00:00Z",
							updated_at: null,
							text_length: 10,
							memory_unit_count: 1,
						},
					],
					total: 1,
					limit: opts.limit,
					offset: opts.offset,
				}),
			deleteDocument: (id: string) => {
				deleted.push(id);
				return Promise.resolve();
			},
		} as unknown as HindsightClient;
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
		const db = new Database(":memory:");
		const sources = new SkillSources(db);
		sources.record("app/1", "demo", "reviewer");
		sources.record("dm:1", "demo", "reviewer");
		const operator: NonNullable<AppChannelDeps["operator"]> = {
			memory: stubMemory({
				client,
				contexts,
				queue,
				withWorkerPaused: async <T>(fn: () => Promise<T>) => fn(),
			}),
		};
		const { http, call, configRef, home } = setup({ token: APP_TOKEN_NAME, operator });
		operator.skillSources = {
			forgetConversation: (id: string) => sources.forgetConversation(id),
			forConversation: (id: string) => sources.forConversation(id),
			managedNames: () => sources.managedNames(),
			skillsDir: join(home, "workspace", "skills"),
			proposedDir: join(home, "workspace", "skills-proposed"),
			usagePath: join(home, "state", "skill-usage.json"),
			archiveDir: join(home, "workspace", "skills-archive"),
		};
		try {
			const post = (path: string) =>
				call(path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ conversation: "app/1" }),
				});
			// Bearer gate precedes everything on both tails.
			expect(
				(
					await call(
						"/api/app/skills/forget-thread",
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ conversation: "app/1" }),
						},
						null,
					)
				).status,
			).toBe(401);
			expect(
				(
					await call(
						"/api/app/memory/forget-thread",
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ conversation: "app/1" }),
						},
						null,
					)
				).status,
			).toBe(401);
			// The JSON gate fires before the seam on both POST tails (an
			// ungated tail would reach the route and answer 400 bad json).
			const plainSkills = await call("/api/app/skills/forget-thread", {
				method: "POST",
				body: "x",
			});
			expect(plainSkills.status).toBe(415);
			expect(await plainSkills.json()).toEqual({ error: "expected application/json" });
			const plainMemory = await call("/api/app/memory/forget-thread", {
				method: "POST",
				body: "x",
			});
			expect(plainMemory.status).toBe(415);

			configRef.current = {
				...configRef.current,
				memory: memoryConfigSchema.parse({
					baseUrl: "http://127.0.0.1:8888",
					bankId: "goblin",
				}),
			};
			const skills = await post("/api/app/skills/forget-thread");
			expect(skills.status).toBe(200);
			expect(await skills.json()).toEqual({ ok: true, removed: 1 });
			expect(sources.forConversation("app/1")).toEqual([]);
			expect(sources.forConversation("dm:1")).toHaveLength(1);
			const memories = await post("/api/app/memory/forget-thread");
			expect(memories.status).toBe(200);
			expect(await memories.json()).toEqual({
				ok: true,
				forgotten: 1,
				failed: [],
				remaining: 0,
			});
			expect(deleted).toEqual(["exchange/app/1/1/abc"]);
		} finally {
			http.stop();
			db.close();
		}
	});

	test("delegations/<id>/stop runs the operator stop and maps its outcome", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		const delegations = openDelegations(join(home, "goblin.sqlite"));
		const row = delegations.create({
			name: "lead-414",
			harness: "codex",
			cwd: "/work",
			task: "build it",
			address: { chatId: 1, threadId: null },
		});
		const stopped: number[] = [];
		let outcome: "stopped" | "still running" = "stopped";
		const wired = setup({
			token: APP_TOKEN_NAME,
			operator: {
				delegations,
				stopDelegation: async (id) => {
					stopped.push(id);
					const d = delegations.get(id);
					if (d === null) return { kind: "no row" as const, id };
					return outcome === "stopped"
						? { kind: "stopped" as const, delegation: d, notes: [] }
						: { kind: "still running" as const, delegation: d, notes: [] };
				},
			},
		});
		try {
			const ok = await wired.call(`/api/app/delegations/${row.id}/stop`, { method: "POST" });
			expect(ok.status).toBe(200);
			expect(((await ok.json()) as { outcome: string }).outcome).toBe("stopped");
			// hc could not close it — reported honestly.
			outcome = "still running";
			const refused = await wired.call(`/api/app/delegations/${row.id}/stop`, {
				method: "POST",
			});
			expect(refused.status).toBe(409);
			const body = (await refused.json()) as { outcome: string; notes: string[] };
			expect(body.outcome).toBe("still running");
			expect(body.notes).toEqual([]);
			expect((await wired.call("/api/app/delegations/999/stop", { method: "POST" })).status).toBe(
				404,
			);
			expect((await wired.call(`/api/app/delegations/${row.id}/stop`)).status).toBe(405);
			expect(stopped).toEqual([row.id, row.id, 999]);
			expect((await call(`/api/app/delegations/${row.id}/stop`, { method: "POST" })).status).toBe(
				503,
			);
		} finally {
			wired.http.stop();
			http.stop();
		}
	});

	test("programs, delegations and status answer the read-only lists", async () => {
		const { http, call, home } = setup({ token: APP_TOKEN_NAME, operator: {} });
		const db = join(home, "goblin.sqlite");
		const programs = openPrograms(db);
		programs.create({
			name: "ci",
			charter: "check the build",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const delegations = openDelegations(db);
		delegations.create({
			name: "port-widget",
			harness: "codex",
			cwd: "/work",
			task: "port the widget",
			address: { chatId: 1, threadId: null },
			appConversation: "app/spun1",
		});
		const wired = setup({
			token: APP_TOKEN_NAME,
			operator: {
				programs,
				delegations,
				service: {
					version: "9.9.9-test",
					startedAt: new Date(Date.now() - 60_000).toISOString(),
					restartHints: () => ["memory"],
				},
			},
		});
		try {
			const progs = (await (await wired.call("/api/app/programs")).json()) as {
				programs: Array<{
					name: string;
					cron: string | null;
					maxLatenessMinutes: number | null;
					hasHook: boolean;
				}>;
			};
			expect(progs.programs[0]).toMatchObject({
				name: "ci",
				cron: "0 9 * * *",
				maxLatenessMinutes: null,
				hasHook: false,
			});

			const dels = (await (await wired.call("/api/app/delegations")).json()) as {
				delegations: Array<{ name: string; status: string; appConversation: string | null }>;
			};
			expect(dels.delegations[0]).toMatchObject({
				name: "port-widget",
				status: "starting",
				appConversation: "app/spun1",
			});
			expect((await call("/api/app/delegations")).status).toBe(503);

			const status = (await (await wired.call("/api/app/status")).json()) as {
				version: string;
				uptimeSec: number;
				restartHints: string[];
				memory: { state: string };
				programs: { total: number; enabled: number };
				delegations: { total: number; active: number };
			};
			expect(status.version).toBe("9.9.9-test");
			expect(status.uptimeSec).toBeGreaterThanOrEqual(59);
			expect(status.restartHints).toEqual(["memory"]);
			expect(status.memory.state).toBe("disabled");
			expect(status.programs).toEqual({ total: 1, enabled: 1 });
			expect(status.delegations).toEqual({ total: 1, active: 0 });
		} finally {
			wired.http.stop();
			http.stop();
		}
	});

	test("trust mode still refuses foreign-origin mutations on the operator routes", async () => {
		const { http } = setup({
			operator: { commitConfig: (_previous, _next, _renames, write) => write() },
		});
		try {
			const res = await fetch(`http://127.0.0.1:${http.port}/api/app/settings`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://evil.example",
				},
				body: JSON.stringify({ logLevel: "debug" }),
			});
			expect(res.status).toBe(403);
		} finally {
			http.stop();
		}
	});
});

describe("app operator surface — capability parking", () => {
	// A live config with two parkable blocks carrying fields no form
	// edits — parking must retain them verbatim.
	const capFixture = () =>
		parseConfig({
			providers: {
				zai: {
					kind: "openai-compatible",
					baseUrl: "https://api.example.com",
					auth: "zai",
				},
			},
			model: "zai/m",
			operators: [42],
			allowedUsers: [42],
			telegram: { enabled: true },
			memory: {
				baseUrl: "http://localhost:9999",
				bankId: "op",
				searchMaxTokens: 8123,
			},
			vision: { model: "zai/m", maxTokens: 4321 },
		});

	test("GET reports capability states and hints; POST parks/restores whole blocks", async () => {
		const { http, call, configRef } = setup({
			token: APP_TOKEN_NAME,
			operator: { commitConfig: (_previous, _next, _renames, write) => write() },
		});
		try {
			configRef.current = capFixture();
			const get = async () => (await (await call("/api/app/settings")).json()) as ConfigResponse;
			const post = async (payload: unknown) => {
				const etag = (await call("/api/app/settings")).headers.get("etag")!;
				return call("/api/app/settings", {
					method: "POST",
					headers: { "content-type": "application/json", "if-match": etag },
					body: JSON.stringify(payload),
				});
			};

			const first = await get();
			expect(first.capabilities.memory.state).toBe("on");
			expect(first.capabilities.vision.state).toBe("on");
			// off = a default exists; needs-setup = neither block nor parked copy
			expect(first.capabilities.sandbox.state).toBe("off");
			expect(first.capabilities.reviewer.state).toBe("off");
			expect(first.capabilities.delegation.state).toBe("needs-setup");
			expect(first.capabilities.transcription.hint).toBe("pick an engine/model");
			expect(first.capabilities.memory.hint).toBeNull();
			// The service catalog rides the same GET.
			expect(first.serviceNames.codex).toBe("ChatGPT");
			expect(first.providerPresets.map((p) => p.id).sort()).toEqual([
				"claude",
				"logfare",
				"onemin",
				"openrouter",
				"zai",
			]);

			// "" parks the block — file-only fields stay under parked.
			expect((await post({ memory: "" })).status).toBe(200);
			expect(configRef.current.memory).toBeUndefined();
			expect(configRef.current.parked?.memory?.searchMaxTokens).toBe(8123);
			expect((await get()).capabilities.memory.state).toBe("off");

			// capabilities:true restores the parked copy verbatim, then
			// drops the empty parked key on write.
			expect((await post({ capabilities: { memory: true } })).status).toBe(200);
			expect(configRef.current.memory?.searchMaxTokens).toBe(8123);
			expect(configRef.current.parked).toBeUndefined();

			// false on an absent block is a no-op.
			expect((await post({ capabilities: { transcription: false } })).status).toBe(200);
			expect(configRef.current.parked?.transcription).toBeUndefined();

			// true creates defaults where a capability has one.
			expect(
				(
					await post({
						capabilities: { sandbox: true, scripting: true, guest: true, reviewer: true },
					})
				).status,
			).toBe(200);
			expect(configRef.current.sandbox).toBeDefined();
			expect(configRef.current.scripting).toBeDefined();
			expect(configRef.current.guest?.outputChars).toBe(3500);
			expect(configRef.current.reviewer?.auth).toBe("openrouter");

			// true with nothing parked and no default → 422 + hint.
			const needsSetup = await post({ capabilities: { delegation: true } });
			expect(needsSetup.status).toBe(422);
			expect(((await needsSetup.json()) as { error: string }).error).toContain(
				"add a coding agent",
			);
			const noInstaller = await post({ capabilities: { image: true } });
			expect(noInstaller.status).toBe(422);
			expect(((await noInstaller.json()) as { error: string }).error).toContain(
				"pick an engine/model",
			);

			// A body object for the same key wins over capabilities —
			// it sets the live block and drops the parked copy.
			expect((await post({ vision: "" })).status).toBe(200);
			expect(configRef.current.parked?.vision?.maxTokens).toBe(4321);
			expect(
				(
					await post({
						capabilities: { vision: false },
						vision: { model: "zai/m", maxTokens: 111 },
					})
				).status,
			).toBe(200);
			expect(configRef.current.vision?.maxTokens).toBe(111);
			expect(configRef.current.parked?.vision).toBeUndefined();

			// Unknown capability names hit the unknown-keys refusal.
			const bogus = await post({ capabilities: { bogus: true } });
			expect(bogus.status).toBe(400);
			expect(((await bogus.json()) as { error: string }).error).toContain("capabilities.bogus");
		} finally {
			http.stop();
		}
	});

	test("settings GET lists only !command auth record names, sorted", async () => {
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			operator: {
				authNames: () => ["zeta", "keychain", "alpha"],
				secrets: {
					has: () => true,
					isCommand: (name) => name === "keychain" || name === "zeta",
					store: () => {},
				},
			},
		});
		try {
			const body = (await (await call("/api/app/settings")).json()) as ConfigResponse;
			expect(body.authCommandNames).toEqual(["keychain", "zeta"]);
		} finally {
			http.stop();
		}
	});
});

describe("app operator surface — chatgpt sign-in", () => {
	const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
	const idToken = `${b64({ alg: "none" })}.${b64({ email: "op@example.com" })}.sig`;
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	const flush = () => new Promise((r) => setTimeout(r, 15));

	test("unwired operator dep answers 503 on every chatgpt route", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME, operator: {} });
		try {
			for (const path of [
				"/api/app/accounts/chatgpt",
				"/api/app/accounts/chatgpt/login",
				"/api/app/accounts/chatgpt/logout",
			]) {
				expect((await call(path)).status).toBe(503);
			}
		} finally {
			http.stop();
		}
	});

	test("login → pending, cancel, logout, pinned 409; sign-in adds providers.codex", async () => {
		let login!: ChatGptLogin;
		const { http, call, configRef, home } = setup({
			token: APP_TOKEN_NAME,
			operator: {
				chatgpt: {
					status: () => login.status(),
					start: () => login.start(),
					cancel: () => login.cancel(),
					signOut: () => login.signOut(),
				},
			},
		});
		try {
			let t = 1_000_000;
			const fetchImpl: FetchLike = async (url) => {
				const u = String(url);
				if (u.endsWith("/deviceauth/usercode")) {
					return json({
						device_auth_id: "dev-1",
						user_code: "UC-1234",
						interval: "5",
						expires_at: "2099-01-01T00:00:00Z",
					});
				}
				if (u.endsWith("/deviceauth/token")) {
					return json({
						authorization_code: "code-1",
						code_verifier: "cv",
					});
				}
				if (u.endsWith("/oauth/token")) {
					return json({
						id_token: idToken,
						access_token: "at-1",
						refresh_token: "rt-1",
					});
				}
				throw new Error(`unexpected ${u}`);
			};
			login = createChatGptLogin({
				config: () => configRef.current,
				fetch: fetchImpl,
				now: () => t,
				sleep: (ms) => {
					t += ms;
					return Promise.resolve();
				},
				onSignedIn: () => ensureCodexProvider(configRef, () => {}),
			});

			const status = (await (await call("/api/app/accounts/chatgpt")).json()) as ChatGptStatus;
			expect(status.pinned).toBe(false);
			expect(status.pending).toBeNull();

			const started = (await (
				await call("/api/app/accounts/chatgpt/login", { method: "POST" })
			).json()) as ChatGptStatus;
			expect(started.state).toBe("pending");
			expect(started.pending?.userCode).toBe("UC-1234");
			expect(started.pending?.verificationUrl).toBe("https://auth.openai.com/codex/device");

			const cancelled = (await (
				await call("/api/app/accounts/chatgpt/login", { method: "DELETE" })
			).json()) as ChatGptStatus;
			expect(cancelled.state).not.toBe("pending");
			expect(cancelled.pending).toBeNull();

			// A real sign-in through the routes writes the file and adds
			// providers.codex when no codex provider is configured.
			await call("/api/app/accounts/chatgpt/login", { method: "POST" });
			await flush();
			expect(login.status().state).toBe("signed-in");
			expect(configRef.current.providers["codex"]).toEqual({ kind: "codex", webSearch: "live" });
			expect(readFileSync(join(home, "state", "codex-auth.json"), "utf8")).toContain(
				'"access_token"',
			);
			expect(
				((await (await call("/api/app/accounts/chatgpt")).json()) as ChatGptStatus).email,
			).toBe("op@example.com");

			const out = (await (
				await call("/api/app/accounts/chatgpt/logout", { method: "POST" })
			).json()) as ChatGptStatus;
			expect(out.state).not.toBe("pending");

			// A pinned authFile refuses in-app sign-in with a clear 409.
			configRef.current = parseConfig({
				providers: {
					codex: { kind: "codex", authFile: join(home, "elsewhere.json") },
				},
				model: "codex/m",
				operators: [42],
				telegram: { enabled: true },
			});
			const pinned = await call("/api/app/accounts/chatgpt/login", { method: "POST" });
			expect(pinned.status).toBe(409);
			expect(((await pinned.json()) as { error: string }).error).toContain("authFile");
			expect(
				((await (await call("/api/app/accounts/chatgpt")).json()) as ChatGptStatus).pinned,
			).toBe(true);
		} finally {
			http.stop();
		}
	});
});

describe("app operator writes", () => {
	test.each([
		"settings",
		"secrets",
		"skills/preview",
		"skills/decide",
		"skills/forget-thread",
		"memory/blocked",
		"memory/forget-thread",
	])("a write to %s that is not JSON is refused before it is read", async (tail) => {
		const { http, call } = setup({ token: APP_TOKEN_NAME, operator: {} as never });
		try {
			const res = await call(`/api/app/${tail}`, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: "{}",
			});
			expect(res.status).toBe(415);
		} finally {
			http.stop();
		}
	});
});

describe("app history search", () => {
	test("the page size stays between 1 and 25 whatever is asked", async () => {
		const asked: number[] = [];
		const deps = {
			store: {
				searchHistory: (_q: string, limit: number) => {
					asked.push(limit);
					return [];
				},
			},
		} as unknown as AppChannelDeps;
		for (const query of ["limit=1000", "limit=0", "limit=-3", "limit=abc", "limit=7.9", ""]) {
			const url = new URL(`http://x/api/app/search?q=a&${query}`);
			await handleSearchRoute(new Request(url.href), url, deps);
		}
		expect(asked).toEqual([25, 10, 10, 10, 7, 10]);
	});
});
