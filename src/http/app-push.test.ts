import { describe, expect, test } from "bun:test";
import { APP_PUSH_VAPID, openAppPush } from "../app-push.ts";
import type { FcmMessage, FcmSender } from "../fcm.ts";
import { PassThrough } from "node:stream";
import { setLogStream } from "../log.ts";
import { deferred, waitUntil } from "../testkit.ts";
import type { AppPushStatus } from "./app-wire.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";

const SUBSCRIPTION = {
	endpoint: "https://push.example.test/registrations/device-1",
	expirationTime: null,
	keys: { p256dh: "device-p256dh", auth: "device-auth" },
};

const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
const androidPath = "/api/app/push/android";
const androidStatusPath = `${androidPath}?installationId=${installationId}`;
const androidRegistration = { installationId, token: "fixture:android_1" };
const mutate = (method: "POST" | "DELETE", body: unknown) => ({
	method,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
});

async function captureLogs(run: () => Promise<void>): Promise<Record<string, unknown>[]> {
	const stream = new PassThrough();
	let output = "";
	stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
	setLogStream(stream as unknown as NodeJS.WriteStream);
	try {
		await run();
	} finally {
		setLogStream(null);
		stream.end();
	}
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function wired(android?: FcmSender, web?: Record<string, unknown>[]) {
	const authValues = new Map<string, string>();
	const auth = {
		has: (name: string) => authValues.has(name),
		resolve: (name: string) => {
			const value = authValues.get(name);
			return value === undefined
				? Promise.reject(new Error(`no such auth record: ${name}`))
				: Promise.resolve(value);
		},
	};
	const { http, call, store, appDeps } = setup({ token: APP_TOKEN_NAME });
	appDeps.push = openAppPush(store.db, {
		retryDelayMs: 20,
		auth,
		storeSecret: (name, value) => authValues.set(name, value),
		store,
		subject: () => "mailto:goblin@example.test",
		generateKeys: () => ({ publicKey: "public-vapid", privateKey: "private-vapid" }),
		...(android === undefined ? {} : { android }),
		...(web === undefined ? {} : {
			send: (_sub, body) => {
				web.push(JSON.parse(body) as Record<string, unknown>);
				return Promise.resolve({ statusCode: 201, body: "", headers: {} });
			},
		}),
	});
	return { http, call, authValues, appDeps };
}

describe("app push routes", () => {
	test("status, public key, register/replace, and unregister stay authenticated and secret-free", async () => {
		const { http, call, authValues } = wired();
		try {
			expect((await call("/api/app/push")).status).toBe(200);
			const initial = (await (await call("/api/app/push")).json()) as AppPushStatus;
			expect(initial).toEqual({ configured: false, subscriptions: [] });

			const unauth = await call("/api/app/push", {}, null);
			expect(unauth.status).toBe(401);

			const nonJsonKey = await call("/api/app/push/public-key", { method: "POST" });
			expect(nonJsonKey.status).toBe(415);
			expect(authValues.has(APP_PUSH_VAPID)).toBe(false);

			const key = await call("/api/app/push/public-key", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(key.status).toBe(200);
			const keyBody = (await key.json()) as { publicKey: string };
			expect(keyBody).toEqual({ publicKey: "public-vapid" });
			expect(authValues.has(APP_PUSH_VAPID)).toBe(true);
			expect(JSON.stringify(keyBody)).not.toContain("private-vapid");

			const invalid = await call("/api/app/push/subscription", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ endpoint: "not-a-url", keys: {} }),
			});
			expect(invalid.status).toBe(400);
			for (const method of ["POST", "DELETE"]) {
				const cut = await call("/api/app/push/subscription", {
					method,
					headers: { "content-type": "application/json" },
					body: "{",
				});
				expect(cut.status).toBe(400);
			}
			const insecure = await call("/api/app/push/subscription", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...SUBSCRIPTION,
					endpoint: "http://push.example.test/registrations/device-1",
				}),
			});
			expect(insecure.status).toBe(400);

			const register = await call("/api/app/push/subscription", {
				method: "POST",
				headers: { "content-type": "application/json", "user-agent": "browser-test/1" },
				body: JSON.stringify(SUBSCRIPTION),
			});
			expect(register.status).toBe(200);
			const registered = (await register.json()) as { endpointHash: string };
			expect(registered.endpointHash).toMatch(/^[0-9a-f]{64}$/);

			const replace = await call("/api/app/push/subscription", {
				method: "POST",
				headers: { "content-type": "application/json", "user-agent": "browser-test/2" },
				body: JSON.stringify({ ...SUBSCRIPTION, expirationTime: 55 }),
			});
			expect(replace.status).toBe(200);

			const statusRes = await call("/api/app/push");
			const status = (await statusRes.json()) as AppPushStatus;
			expect(status.configured).toBe(true);
			expect(status.subscriptions).toHaveLength(1);
			expect(status.subscriptions[0]).toMatchObject({
				endpointHash: registered.endpointHash,
				userAgent: "browser-test/2",
			});
			expect(JSON.stringify(status)).not.toContain(SUBSCRIPTION.endpoint);
			expect(JSON.stringify(status)).not.toContain("device-auth");

			const removed = await call("/api/app/push/subscription", {
				method: "DELETE",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ endpoint: SUBSCRIPTION.endpoint }),
			});
			expect(removed.status).toBe(200);
			expect(await removed.json()).toEqual({ removed: true });
		} finally {
			http.stop();
		}
	});

	test("the route fails closed when the owner is not wired", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const res = await call("/api/app/push");
			expect(res.status).toBe(503);
		} finally {
			http.stop();
		}
	});

	test("Android registration is authenticated, validated, and never returned in status", async () => {
		const { http, call } = wired({ configured: () => true, send: () => Promise.resolve("sent") });
		try {
			expect((await call(androidPath, mutate("POST", androidRegistration), null)).status).toBe(401);
			expect((await call(androidPath, mutate("DELETE", { installationId }), null)).status).toBe(401);
			expect((await call(androidPath, {}, null)).status).toBe(401);
			expect((await call(androidPath, mutate("POST", { ...androidRegistration, token: "bad token" }))).status).toBe(400);
			expect((await call(androidPath, mutate("POST", { ...androidRegistration, installationId: "invalid" }))).status).toBe(400);
			expect((await call(androidPath, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status).toBe(400);
			expect(await (await call(androidStatusPath)).json()).toEqual({ configured: true, registered: false });
			expect((await call(androidPath, mutate("POST", androidRegistration))).ok).toBe(true);
			const status = await call(androidStatusPath);
			expect(status.headers.get("cache-control")).toBe("no-store");
			expect(await status.json()).toEqual({ configured: true, registered: true });
			expect(await (await call("/api/app/push")).json()).toEqual({ configured: false, subscriptions: [] });
			expect(await (await call(androidPath, mutate("DELETE", { installationId }))).json()).toEqual({ removed: true });
			expect(await (await call(androidStatusPath)).json()).toEqual({ configured: true, registered: false });
		} finally {
			http.stop();
		}
	});

	test("an Android status question about a malformed installation is refused", async () => {
		const { http, call } = wired();
		try {
			expect((await call(`${androidPath}?installationId=not-an-id`)).status).toBe(400);
			expect((await call(androidStatusPath)).status).toBe(200);
		} finally {
			http.stop();
		}
	});

	test("Android push without a server key is off while Web Push remains available", async () => {
		const { http, call } = wired();
		try {
			expect(await (await call(androidPath)).json()).toEqual({ configured: false, registered: false });
			expect((await call(androidPath, mutate("POST", androidRegistration))).status).toBe(503);
			expect((await call("/api/app/push/subscription", mutate("POST", SUBSCRIPTION))).ok).toBe(true);
		} finally {
			http.stop();
		}
	});

	test("an unwatched app reply sends identical generic alerts to Android and the PWA", async () => {
		const native: FcmMessage[] = [];
		const web: Record<string, unknown>[] = [];
		const { http, call } = wired({
			configured: () => true,
			send(currentToken, message) {
				expect(currentToken()).toBe(androidRegistration.token);
				native.push(message);
				return Promise.resolve("sent");
			},
		}, web);
		try {
			expect((await call(androidPath, mutate("POST", androidRegistration))).ok).toBe(true);
			expect((await call("/api/app/push/subscription", mutate("POST", SUBSCRIPTION))).ok).toBe(true);
			expect((await call("/api/app/conversations", mutate("POST", { id: "android-chat" }))).ok).toBe(true);
			const accepted = await call("/api/app/chat", mutate("POST", {
				conversationId: "app/android-chat",
				message: { id: "a", role: "user", parts: [{ type: "text", text: "private text" }] },
			}));
			expect(accepted.status).toBe(202);
			await accepted.json();
			await waitUntil(() => native.length === 1 && web.length === 1, "one alert on each transport");
			const expected = {
				body: "Your reply is ready",
				title: "goblin",
				url: "/app/c/android-chat",
				tag: expect.any(String),
			};
			expect(web[0]).toEqual(expected);
			expect(native[0]).toEqual({ ...expected, installationId });
			expect(native[0]?.tag).toBe(web[0]?.tag as string);
		} finally {
			http.stop();
		}
	});

	test("Android-only sends retain retryable tokens, mark delivery once, and prune gone tokens", async () => {
		const attempts: string[] = [];
		let result: "retry" | "gone" | "sent" = "retry";
		const { http, call, appDeps } = wired({
			configured: () => true,
			send(currentToken, message) {
				expect(currentToken()).toBe(androidRegistration.token);
				attempts.push(message.tag);
				return Promise.resolve(result);
			},
		});
		try {
			expect((await call(androidPath, mutate("POST", androidRegistration))).ok).toBe(true);
			const conv = appDeps.store.resolve({ kind: "app", appId: "android-only", chatId: 0, threadId: 0 }, "/w");
			const push = appDeps.push!;
			const done = { kind: "completed" } as const;
			await push.notifyDone(conv, done);
			expect(await (await call(androidStatusPath)).json()).toMatchObject({ registered: true });
			result = "sent";
			await waitUntil(() => attempts.length === 2, "the second try");
			await Promise.all([push.notifyDone(conv, done), push.notifyDone(conv, done)]);
			await push.notifyDone(conv, done);
			expect(attempts).toHaveLength(2);
			expect(attempts[0]).toBe(attempts[1]);
			result = "gone";
			await push.notifyDone(conv, { kind: "error", message: "private error" });
			expect(attempts).toHaveLength(3);
			expect(await (await call(androidStatusPath)).json()).toMatchObject({ registered: false });
			await push.notifyDone(conv, { kind: "error", message: "still no device" });
			expect(attempts).toHaveLength(3);
		} finally {
			http.stop();
		}
	});

	test("an Android-only ring names Web Push as the empty transport", async () => {
		const { http, call, appDeps } = wired({
			configured: () => true,
			send: () => Promise.resolve("sent"),
		});
		try {
			expect((await call(androidPath, mutate("POST", androidRegistration))).ok).toBe(true);
			const conv = appDeps.store.resolve({ kind: "app", appId: "android-log", chatId: 0, threadId: 0 }, "/w");
			const lines = await captureLogs(() => appDeps.push!.notifyDone(conv, { kind: "completed" }));
			expect(lines.map((line) => line.msg)).toEqual([
				"app push skipped — no Web Push subscription",
				"app Android push sent",
			]);
		} finally {
			http.stop();
		}
	});

	test("an Android route failure logs the error kind without its message", async () => {
		const failure = Object.assign(new Error("database said fixture:android_1"), { code: "SQLITE_BUSY" });
		const { http, call } = wired({
			configured: () => {
				throw failure;
			},
			send: () => Promise.resolve("sent"),
		});
		try {
			let status = 0;
			const lines = await captureLogs(async () => {
				status = (await call(androidStatusPath)).status;
			});
			expect(status).toBe(500);
			expect(lines.map(({ msg, method, error, code }) => ({ msg, method, error, code }))).toEqual([
				{ msg: "app Android push route failed", method: "GET", error: "Error", code: "SQLITE_BUSY" },
			]);
			expect(JSON.stringify(lines)).not.toContain("fixture:android_1");
		} finally {
			http.stop();
		}
	});

	test("a Web Push failure answers without the server's error text", async () => {
		const { http, call, appDeps } = wired({
			configured: () => true,
			send: () => Promise.resolve("sent"),
		});
		try {
			appDeps.push!.status = () => Promise.reject(new Error("EACCES: open '/private/push.json'"));
			let res: Response | undefined;
			await captureLogs(async () => {
				res = await call("/api/app/push");
			});
			expect(res?.status).toBe(500);
			expect(await res?.json()).toEqual({ error: "internal" });
		} finally {
			http.stop();
		}
	});

	test("pruning an in-flight old Android token preserves its replacement", async () => {
		const attempted: (string | null)[] = [];
		const started = deferred<void>();
		const release = deferred<void>();
		const { http, call, appDeps } = wired({
			configured: () => true,
			async send(currentToken) {
				attempted.push(currentToken());
				if (attempted.length !== 1) return "sent";
				started.resolve();
				await release.promise;
				return "gone";
			},
		});
		try {
			expect((await call(androidPath, mutate("POST", androidRegistration))).ok).toBe(true);
			const conv = appDeps.store.resolve({ kind: "app", appId: "android-rotation", chatId: 0, threadId: 0 }, "/w");
			const push = appDeps.push!;
			const done = { kind: "completed" } as const;
			const delivery = push.notifyDone(conv, done);
			await started.promise;
			const rotated = { ...androidRegistration, token: "fixture:android_2" };
			expect((await call(androidPath, mutate("POST", rotated))).ok).toBe(true);
			release.resolve();
			await delivery;
			expect(await (await call(androidStatusPath)).json()).toMatchObject({ registered: true });
			await push.notifyDone(conv, done);
			expect(attempted).toEqual([androidRegistration.token, rotated.token]);
		} finally {
			release.resolve();
			http.stop();
		}
	});
});
