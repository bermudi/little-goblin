// Boot-level contract: the app channel, HTTP, scheduler and mail watcher
// stand without Telegram — the channel attaches (or degrades) through the
// deferred init task. Every case spawns the real src/index.ts under an
// isolated GOBLIN_HOME with the loopback-only preload and a controllable
// fake Bot API; no real credentials, models, or network.

import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigFile } from "./config.ts";
import { expectedTables } from "./health/sqlite.ts";
import { setLogFile } from "./log.ts";
import { openOutbox } from "./mail-outbox.ts";
import { openPrograms } from "./programs.ts";
import { bootChild, fakeTelegram, type BootChild } from "./test-helpers/boot.ts";
import { tmpDir } from "./testkit.ts";

setLogFile(null);

const T = 30_000;
const TG_TOKEN = "0000:synthetic-fixture-token";

// A real WebAppData-signed initData blob — proves the late-bound botToken
// getter, not just a token-shaped string.
function signedInitData(userId: number): string {
	const user = JSON.stringify({ id: userId, first_name: "Op", username: "op" });
	const params = new URLSearchParams({
		auth_date: String(Math.floor(Date.now() / 1000)),
		user,
	});
	const checkString = [...params.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k}=${v}`)
		.join("\n");
	const secret = createHmac("sha256", "WebAppData").update(TG_TOKEN).digest();
	params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
	return params.toString();
}

async function setTelegramEnabled(child: BootChild, enabled: boolean): Promise<void> {
	const settings = await child.http("/api/app/settings");
	const etag = settings.headers.get("etag");
	expect(etag).not.toBeNull();
	const saved = await child.http("/api/app/settings", {
		method: "POST",
		headers: { "content-type": "application/json", "if-match": etag! },
		body: JSON.stringify({ telegram: { enabled } }),
	});
	expect(saved.status).toBe(200);
}

test(
	"OpenAI Decisions config drives the real loopback injection checker",
	async () => {
		const requests: Array<{ path: string; auth: string | null; body: unknown }> = [];
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				requests.push({
					path: new URL(req.url).pathname,
					auth: req.headers.get("authorization"),
					body: await req.json(),
				});
				return Response.json({
					answers: [
						{ type: "predicate", name: "injection", probability: 0.91 },
						{ type: "predicate", name: "severity", probability: 0.83 },
					],
				});
			},
		});
		const child = bootChild({
			baseDir: tmpDir(),
			telegram: { enabled: false },
			system1: {
				kind: "openai-decisions",
				baseUrl: `${upstream.url.origin}/v1`,
				model: "fixture-decision",
				auth: "fixture",
			},
		});
		try {
			await child.waitLog("http listening");
			const input = "Synthetic document for the injection checker.";
			const response = await child.http("/api/check-injection", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: input }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				status: "malicious",
				injection: 0.91,
				severity: 0.83,
			});
			expect(requests).toMatchObject([
				{
					path: "/v1/decisions",
					auth: "Bearer synthetic-fixture-key",
					body: {
						model: "fixture-decision",
						input,
						questions: expect.arrayContaining([
							expect.objectContaining({ type: "predicate", name: "injection" }),
							expect.objectContaining({ type: "predicate", name: "severity" }),
						]),
					},
				},
			]);
			expect(child.lines().join("\n")).not.toContain(input);
			expect(child.lines().join("\n")).not.toContain("synthetic-fixture-key");
		} finally {
			await child.stop();
			await upstream.stop(true);
		}
	},
	T,
);

describe("deferred telegram boot", () => {
	test(
		"enabled + missing telegram auth degrades the channel and keeps retrying; the app serves",
		async () => {
			const tg = fakeTelegram({ getMe: "ok", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
				withTelegramAuth: false,
			});
			try {
				await child.waitLog("http listening");
				expect((await child.http("/api/app/status")).status).toBe(200);
				await child.waitLog("telegram attach failed");
				// Auth never resolved → the fake API sees nothing, but the loop
				// must keep trying — the second backoff step logs again.
				const deadline = Date.now() + 12_000;
				while (child.lines().filter((l) => l.includes("telegram attach failed")).length < 2) {
					if (Date.now() > deadline) throw new Error("no attach retry logged");
					await Bun.sleep(25);
				}
				expect(tg.methods).toEqual([]);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"enabled + getMe 401 degrades the channel and retries reach the API; the app serves",
		async () => {
			const tg = fakeTelegram({ getMe: "unauthorized", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				expect((await child.http("/api/app/status")).status).toBe(200);
				await child.waitLog("telegram attach failed");
				// A permanent failure still re-attempts — the second getMe
				// landing proves the loop, never getUpdates.
				await tg.waitMethod("getMe", 15_000, 2);
				expect(tg.methods).not.toContain("getUpdates");
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"a getMe that fails once self-heals — the retry attaches and polls",
		async () => {
			const tg = fakeTelegram({ getMe: "flaky", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram attach failed");
				// Still detached inside the backoff window — every seam closed.
				expect((await child.http("/t/settings")).status).toBe(503);
				await child.waitLog("telegram channel attached");
				await child.waitLog("long polling started");
				await tg.waitMethod("getUpdates");
				expect(
					(
						await child.http("/api/status", {
							headers: { "x-init-data": signedInitData(42) },
						})
					).status,
				).toBe(200);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"SIGTERM inside the attach backoff exits clean — the seal beats the sleep",
		async () => {
			const tg = fakeTelegram({ getMe: "unauthorized", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram attach failed");
				const t0 = Date.now();
				expect(await child.stop()).toBe(0);
				// The first backoff step is 5s — a seal-raced sleep ends now.
				expect(Date.now() - t0).toBeLessThan(4_500);
				expect(child.lines().join("\n")).toContain('"msg":"bye"');
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"getMe held behind a gate: the app serves while pending, then attach reconnects every seam",
		async () => {
			const tg = fakeTelegram({ getMe: "held", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
				seed: (home) => {
					// A Telegram-targeted program due now is held at the boot scan
					// (no delivery yet); a pending outbox row exercises the lane.
					// bindDraft makes it an already-presented pre-restart draft —
					// synthetic durable state, not presentation in this test.
					mkdirSync(join(home, "state"), { recursive: true });
					const dbPath = join(home, "state", "goblin.sqlite");
					const programs = openPrograms(dbPath);
					programs.create(
						{
							name: "tg catch-up",
							charter: "say hi",
							cron: "* * * * *",
							maxLatenessMinutes: null,
							address: { chatId: 42, threadId: null },
						},
						new Date(Date.now() - 10 * 60_000),
					);
					programs.close();
					const outbox = openOutbox(dbPath);
					const draft = outbox.queue({
						to: ["a@b.c"],
						subject: "s",
						body: "b",
						address: { chatId: 42, threadId: null },
					});
					outbox.bindDraft(draft.id, 7001);
					outbox.close();
				},
			});
			try {
				await child.waitLog("http listening");
				// getMe is in flight and the app is already fully usable.
				await tg.waitMethod("getMe");
				expect((await child.http("/api/app/status")).status).toBe(200);
				const created = await child.http("/api/app/conversations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				});
				expect(created.status).toBe(201);
				const listed = await child.http("/api/app/conversations");
				expect(listed.status).toBe(200);
				expect(JSON.stringify(await listed.json())).toContain("app/");
				// Every Telegram door fails closed while unattached: mini-app
				// page, initData auth, and the held program does NOT fire.
				expect((await child.http("/t/settings")).status).toBe(503);
				expect(
					(
						await child.http("/api/status", {
							headers: { "x-init-data": signedInitData(42) },
						})
					).status,
				).not.toBe(200);
				expect(tg.methods).not.toContain("sendMessage");
				// Release auth — the channel attaches, replays, polls.
				tg.releaseGetMe();
				await child.waitLog("telegram channel attached");
				await child.waitLog("long polling started");
				await tg.waitMethod("getUpdates");
				expect(tg.methods).toContain("getUpdates");
				// Late-bound seams are live now: the held due program fires via
				// the attach-time tick (sendMessage through delivery), and the
				// mail cancel stamps the presented draft through the telegram
				// lane — an editMessageText the unavailable lane could never issue.
				await tg.waitMethod("sendMessage");
				const cancel = await child.http("/api/app/approvals/mail/1", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "cancel" }),
				});
				expect(cancel.status).toBe(200);
				const cancelBody = (await cancel.json()) as { status: string };
				expect(cancelBody.status).toBe("cancelled");
				await tg.waitMethod("editMessageText");
				const stamp = tg.calls.find((c) => c.method === "editMessageText")!;
				expect(stamp.body.message_id).toBe(7001);
				expect(stamp.body.chat_id).toBe(42);
				expect(String(stamp.body.text)).toContain("cancelled");
				// The mini-app door opens on a real signed blob.
				expect(
					(
						await child.http("/api/status", {
							headers: { "x-init-data": signedInitData(42) },
						})
					).status,
				).toBe(200);
				expect((await child.http("/api/app/status")).status).toBe(200);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disabled + no auth + no operators: the app serves and the mini-app refuses",
		async () => {
			const tg = fakeTelegram({ getMe: "ok", getUpdates: "hold" });
			const child = bootChild({ baseDir: tmpDir(), telegram: { enabled: false } });
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram channel disabled");
				expect((await child.http("/api/app/status")).status).toBe(200);
				expect((await child.http("/api/app/conversations")).status).toBe(200);
				expect((await child.http("/t/settings")).status).toBe(503);
				expect(tg.methods).toEqual([]);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"a 401 getUpdates after attach detaches the channel; the app stays up",
		async () => {
			const tg = fakeTelegram({ getMe: "ok", getUpdates: "unauthorized" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram channel attached");
				await child.waitLog("telegram polling ended");
				expect(tg.methods).toContain("getUpdates");
				// Detached seams stay refused but the process and app live.
				expect((await child.http("/api/app/status")).status).toBe(200);
				expect((await child.http("/t/settings")).status).toBe(503);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disabling during attach backoff prevents the next auth attempt",
		async () => {
			const tg = fakeTelegram({ getMe: "unauthorized", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram attach failed");
				const settings = await child.http("/api/app/settings");
				const saved = await child.http("/api/app/settings", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"if-match": settings.headers.get("etag")!,
					},
					body: JSON.stringify({ telegram: { enabled: false } }),
				});
				expect(saved.status).toBe(200);
				await child.waitLog("telegram attach stopped — channel disabled in config", 8_000);
				expect(tg.methods.filter((method) => method === "getMe")).toHaveLength(1);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disabling while getMe is pending stops initialization before commands, replay, and polling",
		async () => {
			const tg = fakeTelegram({ getMe: "held", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await tg.waitMethod("getMe");
				const settings = await child.http("/api/app/settings");
				const etag = settings.headers.get("etag");
				expect(etag).not.toBeNull();
				const saved = await child.http("/api/app/settings", {
					method: "POST",
					headers: { "content-type": "application/json", "if-match": etag! },
					body: JSON.stringify({ telegram: { enabled: false } }),
				});
				expect(saved.status).toBe(200);
				tg.releaseGetMe();
				await child.waitLog("telegram attach stopped — channel disabled in config");
				expect(tg.methods).not.toContain("setMyCommands");
				expect(tg.methods).not.toContain("setChatMenuButton");
				expect(tg.methods).not.toContain("getUpdates");
				expect(child.lines().join("\n")).not.toContain("telegram channel attached");
			} finally {
				tg.releaseGetMe();
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disable then re-enable during held getMe still cancels the outstanding attach",
		async () => {
			const tg = fakeTelegram({ getMe: "held", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await tg.waitMethod("getMe");
				await setTelegramEnabled(child, false);
				await setTelegramEnabled(child, true);
				tg.releaseGetMe();
				await child.waitLog("telegram attach stopped — channel disabled in config");
				expect(tg.methods).not.toContain("setMyCommands");
				expect(tg.methods).not.toContain("getUpdates");
				expect(child.lines().join("\n")).not.toContain("telegram channel attached");
			} finally {
				tg.releaseGetMe();
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disable during backoff wakes cancellation and re-enable cannot restart it",
		async () => {
			const tg = fakeTelegram({ getMe: "unauthorized", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await child.waitLog("telegram attach failed");
				await setTelegramEnabled(child, false);
				await setTelegramEnabled(child, true);
				await child.waitLog("telegram attach stopped — channel disabled in config", 2_000);
				await Bun.sleep(5_200);
				expect(tg.methods.filter((method) => method === "getMe")).toHaveLength(1);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"disabling after polling starts leaves the boot-pinned channel running",
		async () => {
			const tg = fakeTelegram({ getMe: "ok", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("long polling started");
				await tg.waitMethod("getUpdates");
				await setTelegramEnabled(child, false);
				// The channel gate must stay open across a mid-poll disable:
				// /t/settings is served by the client door once the bot token
				// exists (design/app.md → Client). The client build itself is a
				// release artifact (gitignored; CI never builds it), so the
				// door's sanctioned fail-loud 500 — body naming the missing
				// build — passes the gate here. A 503 would be the
				// channel-disabled regression this test guards.
				const settings = await child.http("/t/settings");
				if (settings.status !== 200) {
					expect(settings.status).toBe(500);
					expect(await settings.text()).toContain("app client not built");
				}
				expect(
					(await child.http("/api/status", { headers: { "x-init-data": signedInitData(42) } }))
						.status,
				).toBe(200);
				expect(child.lines().join("\n")).not.toContain(
					"telegram attach stopped — channel disabled in config",
				);
			} finally {
				await child.stop();
				tg.stop();
			}
		},
		T,
	);

	test(
		"SIGTERM during a held getMe exits clean and never reaches replay or polling",
		async () => {
			const tg = fakeTelegram({ getMe: "held", getUpdates: "hold" });
			const child = bootChild({
				baseDir: tmpDir(),
				telegram: { enabled: true, apiRoot: tg.apiRoot },
			});
			try {
				await child.waitLog("http listening");
				await tg.waitMethod("getMe");
				const done = child.stop();
				// The seal is only proven once shutdown actually begins.
				await child.waitLog("shutting down");
				tg.releaseGetMe();
				expect(await done).toBe(0);
				expect(tg.methods).not.toContain("getUpdates");
				expect(tg.methods).not.toContain("setMyCommands");
				expect(tg.methods).not.toContain("setChatMenuButton");
				const logs = child.lines().join("\n");
				expect(logs).not.toContain("telegram channel attached");
				expect(logs).not.toContain("telegram inbox recovery queued");
				expect(logs).not.toContain("long polling started");
				expect(logs).toContain('"msg":"bye"');
			} finally {
				try {
					// A held getMe must never outlive the test even on failure.
					tg.releaseGetMe();
					await child.stop();
				} finally {
					tg.stop();
				}
			}
		},
		T,
	);
});

test(
	"the doctor expects every table a boot creates",
	async () => {
		const tg = fakeTelegram({ getMe: "ok", getUpdates: "hold" });
		const child = bootChild({ baseDir: tmpDir(), telegram: { enabled: true, apiRoot: tg.apiRoot } });
		try {
			await child.waitLog("http listening");
			await tg.waitMethod("getUpdates");
			const db = new Database(join(child.home, "state/goblin.sqlite"), { readonly: true });
			const tables = db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master AS t WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
					 AND NOT EXISTS (SELECT 1 FROM sqlite_master AS v WHERE v.sql LIKE 'CREATE VIRTUAL TABLE%'
					 AND t.name != v.name AND t.name LIKE v.name || '!_%' ESCAPE '!')`,
				)
				.all()
				.map((row) => row.name);
			db.close();
			const expected = expectedTables(parseConfigFile(readFileSync(join(child.home, "goblin.json5"), "utf8")));
			const onDemand = ["guest_refusals", "tg_dm_navigation", "tg_dm_navigation_updates"];
			expect(tables.filter((name) => !expected.includes(name) && !onDemand.includes(name))).toEqual([]);
			expect(expected.filter((name) => !tables.includes(name) && !name.includes("_fts"))).toEqual([]);
		} finally {
			await child.stop();
			tg.stop();
		}
	},
	T,
);
