import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { SendResult } from "web-push";
import { z } from "zod";
import { APP_PUSH_VAPID, openAppPush } from "./app-push.ts";
import type { AppPush } from "./app-push.ts";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import type { FcmSender } from "./fcm.ts";
import { setLogStream } from "./log.ts";
import type { Timer } from "./timing.ts";
import { EMPTY_ANSWER_TEXT } from "./turn/empty-answer.ts";
import type { TurnDone } from "./turn/sink.ts";
import { openTestStore } from "./testkit.ts";

const SUBSCRIPTION = {
	endpoint: "https://push.example.test/registrations/endpoint-1",
	expirationTime: null,
	keys: { p256dh: "browser-p256dh", auth: "browser-auth" },
};

const payloadSchema = z.object({ body: z.string() });

const OK: SendResult = { statusCode: 201, body: "", headers: {} };

const openedPushes: AppPush[] = [];

afterEach(() => {
	for (const push of openedPushes.splice(0)) push.stop();
});

function fixture(opts: {
	send?: (
		subscription: { endpoint: string },
		payload: string,
		options: { topic?: string | undefined },
	) => Promise<SendResult>;
	generateKeys?: () => { publicKey: string; privateKey: string };
	android?: FcmSender;
	setTimer?: (callback: () => void, delayMs: number) => Timer;
	retryDelayMs?: number;
}) {
	const { store } = openTestStore("goblin-push-");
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
	const generateCalls: string[] = [];
	const push = openAppPush(store.db, {
		auth,
		storeSecret: (name, value) => authValues.set(name, value),
		store,
		subject: () => "mailto:goblin@example.test",
		generateKeys: () => {
			generateCalls.push(APP_PUSH_VAPID);
			return (
				opts.generateKeys?.() ?? {
					publicKey: "generated-public",
					privateKey: "generated-private",
				}
			);
		},
		...(opts.send !== undefined
			? {
					send: (subscription, payload, options) => opts.send!(subscription, payload, options),
				}
			: {}),
		...(opts.android === undefined ? {} : { android: opts.android }),
		...(opts.setTimer === undefined ? {} : { setTimer: opts.setTimer }),
		...(opts.retryDelayMs === undefined ? {} : { retryDelayMs: opts.retryDelayMs }),
	});
	openedPushes.push(push);
	return { store, push, authValues, generateCalls };
}

function manualTimers() {
	const pending: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];
	const all: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];
	const setTimer = (callback: () => void, delayMs: number): Timer => {
		const entry = { callback, delayMs, cancelled: false };
		pending.push(entry);
		all.push(entry);
		return {
			cancel() {
				entry.cancelled = true;
				const index = pending.indexOf(entry);
				if (index !== -1) pending.splice(index, 1);
			},
		};
	};
	return {
		setTimer,
		pending,
		all,
		fireNext() {
			const entry = pending.shift();
			entry?.callback();
			return entry;
		},
	};
}

async function flush(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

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

function seedReply(store: ReturnType<typeof fixture>["store"], id = "push-room") {
	const conv = store.resolve(appAddress(id), "/w");
	store.append(conv.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "run this" }] }]);
	store.append(
		conv.id,
		[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "secret reply text" }] }],
		{ anchorSeq: 1 },
	);
	return conv;
}

describe("app push owner", () => {
	test("creates the VAPID pair lazily and reuses it across owner instances", async () => {
		const { store, push, authValues, generateCalls } = fixture({});

		expect(await push.status()).toMatchObject({ configured: false, subscriptions: [] });
		expect(generateCalls).toHaveLength(0);
		expect(await push.ensurePublicKey()).toBe("generated-public");
		expect(generateCalls).toEqual([APP_PUSH_VAPID]);
		expect(JSON.parse(authValues.get(APP_PUSH_VAPID)!)).toMatchObject({
			publicKey: "generated-public",
		});

		const second = openAppPush(store.db, {
			auth: {
				has: (name) => authValues.has(name),
				resolve: (name) => Promise.resolve(authValues.get(name)!),
			},
			storeSecret: (name, value) => authValues.set(name, value),
			store,
			subject: () => "mailto:goblin@example.test",
			generateKeys: () => {
				generateCalls.push(APP_PUSH_VAPID);
				return { publicKey: "other-public", privateKey: "other-private" };
			},
		});
		expect(await second.ensurePublicKey()).toBe("generated-public");
		expect(generateCalls).toHaveLength(1);
	});

	test("registers, replaces, hashes, and removes a device subscription", async () => {
		const { push } = fixture({});
		const first = await push.register(SUBSCRIPTION, "agent/1");
		const second = await push.register({ ...SUBSCRIPTION, expirationTime: 123 }, "agent/2");
		expect(second.endpointHash).toBe(first.endpointHash);

		const status = await push.status();
		expect(status.subscriptions).toHaveLength(1);
		expect(status.subscriptions[0]).toMatchObject({
			endpointHash: first.endpointHash,
			userAgent: "agent/2",
		});
		expect(JSON.stringify(status)).not.toContain(SUBSCRIPTION.endpoint);
		expect(JSON.stringify(status)).not.toContain("browser-auth");

		expect(push.unregister(SUBSCRIPTION.endpoint)).toBe(true);
		expect(push.unregister(SUBSCRIPTION.endpoint)).toBe(false);
		expect(await push.status()).toMatchObject({ subscriptions: [] });
	});

	test("sends a generic terminal notification once per durable reply and endpoint", async () => {
		const calls: {
			endpoint: string;
			body: Record<string, unknown>;
			topic: string | undefined;
		}[] = [];
		const { store, push } = fixture({
			send: (subscription, payload, options) => {
				calls.push({
					endpoint: subscription.endpoint,
					body: JSON.parse(payload) as Record<string, unknown>,
					topic: options.topic,
				});
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);

		const done: TurnDone = { kind: "completed" };
		await push.notifyDone(conv, done);
		await push.notifyDone(conv, done);

		expect(calls).toHaveLength(1);
		expect(calls[0]!.endpoint).toBe(SUBSCRIPTION.endpoint);
		expect(calls[0]!.body).toMatchObject({
			title: "goblin",
			body: "A background turn finished",
			url: "/app/c/push-room",
		});
		expect(calls[0]!.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
		expect(JSON.stringify(calls[0]!.body)).not.toContain("secret reply text");
	});

	test("a chat notice rings once, without its text, and not for a deleted chat", async () => {
		const bodies: Record<string, unknown>[] = [];
		const { store, push } = fixture({
			send: (_subscription, payload) => {
				bodies.push(JSON.parse(payload) as Record<string, unknown>);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		const notice = { key: "program-run:7", body: "A scheduled job has news for you" };
		await push.notifyNotice(conv.id, notice);
		await push.notifyNotice(conv.id, notice);
		await push.notifyNotice("app/gone", { ...notice, key: "program-run:8" });
		expect(bodies).toEqual([
			{ title: "goblin", body: notice.body, url: "/app/c/push-room", tag: notice.key },
		]);
	});

	test("a transient send failure stays retryable while a delivered endpoint stays deduped", async () => {
		const calls: { endpoint: string; tag: unknown }[] = [];
		const timers = manualTimers();
		let fail = true;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: (subscription, payload) => {
				const body = JSON.parse(payload) as { tag?: unknown };
				calls.push({ endpoint: subscription.endpoint, tag: body.tag });
				return fail
					? Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }))
					: Promise.resolve(OK);
			},
		});
		const conv = seedReply(store, "retry-room");
		await push.register(SUBSCRIPTION, null);
		const done: TurnDone = { kind: "completed" };

		await push.notifyDone(conv, done);
		store.append(
			conv.id,
			[{ id: "a2", role: "assistant", parts: [{ type: "text", text: "newer" }] }],
			{ anchorSeq: 1 },
		);
		fail = false;
		timers.fireNext();
		await flush();
		await push.notifyDone(conv, done);

		expect(calls).toHaveLength(2);
		expect(calls.map((call) => call.endpoint)).toEqual([
			SUBSCRIPTION.endpoint,
			SUBSCRIPTION.endpoint,
		]);
		expect(calls[1]!.tag).toBe(calls[0]!.tag);
	});

	test("a gone endpoint is pruned; an unrelated failure is retained", async () => {
		const calls: string[] = [];
		const { store, push } = fixture({
			send: (subscription) => {
				calls.push(subscription.endpoint);
				return Promise.reject(Object.assign(new Error("gone"), { statusCode: 410 }));
			},
		});
		const conv = seedReply(store, "gone-room");
		await push.register(SUBSCRIPTION, null);

		await push.notifyDone(conv, { kind: "completed" });
		expect(await push.status()).toMatchObject({ subscriptions: [] });

		const secondEndpoint = {
			...SUBSCRIPTION,
			endpoint: "https://push.example.test/registrations/endpoint-2",
		};
		await push.register(secondEndpoint, null);
		const retained = openAppPush(store.db, {
			auth: {
				has: () => true,
				resolve: () =>
					Promise.resolve(JSON.stringify({ publicKey: "public", privateKey: "private" })),
			},
			store,
			subject: () => "mailto:goblin@example.test",
			send: () => Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 })),
		});
		const done: TurnDone = { kind: "error", message: "provider down" };
		await retained.notifyDone(conv, done);
		expect((await retained.status()).subscriptions).toHaveLength(1);
		retained.stop();
	});

	test("a delivered push that could not be recorded does not ring again", async () => {
		let sends = 0;
		const { store, push } = fixture({
			send: () => {
				sends++;
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		store.db.run(
			"CREATE TRIGGER no_marks BEFORE INSERT ON app_push_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const done: TurnDone = { kind: "completed" };
		await push.notifyDone(conv, done);
		await push.notifyDone(conv, done);
		expect(sends).toBe(1);
	});

	const second = { ...SUBSCRIPTION, endpoint: "https://push.example.test/registrations/endpoint-2" };

	test("every failed turn rings, even two in a row in one chat", async () => {
		const bodies: string[] = [];
		const { store, push } = fixture({
			send: (_subscription, payload) => {
				bodies.push(payloadSchema.parse(JSON.parse(payload)).body);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "error", message: "provider down" });
		await push.notifyDone(conv, { kind: "error", message: "provider down" });
		expect(bodies).toEqual(["A background turn failed", "A background turn failed"]);
	});

	test("a gone endpoint does not stop the other devices from ringing", async () => {
		const calls: string[] = [];
		const { store, push } = fixture({
			send: (subscription) => {
				calls.push(subscription.endpoint);
				return subscription.endpoint === SUBSCRIPTION.endpoint
					? Promise.reject(Object.assign(new Error("gone"), { statusCode: 404 }))
					: Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		await push.register(second, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(calls.sort()).toEqual([SUBSCRIPTION.endpoint, second.endpoint]);
		expect((await push.status()).subscriptions).toHaveLength(1);
	});

	test("a device removed while earlier devices are being rung is not rung", async () => {
		const calls: string[] = [];
		const { store, push } = fixture({
			send: (subscription) => {
				calls.push(subscription.endpoint);
				push.unregister(subscription.endpoint === SUBSCRIPTION.endpoint ? second.endpoint : SUBSCRIPTION.endpoint);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		await push.register(second, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(calls).toHaveLength(1);
	});

	test("an old empty-answer notice does not relabel a later reply", async () => {
		const bodies: string[] = [];
		const { store, push } = fixture({
			send: (_subscription, payload) => {
				bodies.push(payloadSchema.parse(JSON.parse(payload)).body);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		store.append(conv.id, [
			{ id: "n1", role: "system", parts: [{ type: "text", text: EMPTY_ANSWER_TEXT }], metadata: { goblinNotice: "empty-answer" } },
		]);
		store.append(conv.id, [{ id: "u2", role: "user", parts: [{ type: "text", text: "again" }] }]);
		store.append(conv.id, [{ id: "a2", role: "assistant", parts: [{ type: "text", text: "here" }] }]);
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(bodies).toEqual(["A background turn finished"]);
	});

	test("a turn that saved no reply still rings, and says the model returned nothing", async () => {
		const bodies: string[] = [];
		const { store, push } = fixture({
			send: (_subscription, payload) => {
				bodies.push(payloadSchema.parse(JSON.parse(payload)).body);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store);
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" }, "foreground");

		store.append(conv.id, [{ id: "u2", role: "user", parts: [{ type: "text", text: "and this" }] }]);
		store.append(conv.id, [
			{
				id: "n1",
				role: "system",
				parts: [{ type: "text", text: EMPTY_ANSWER_TEXT }],
				metadata: { goblinNotice: "empty-answer" },
			},
		]);
		await push.notifyDone(conv, { kind: "completed" }, "foreground");

		expect(bodies).toEqual(["Your reply is ready", EMPTY_ANSWER_TEXT]);
	});

	test("old delivery records are pruned and the newest stay", async () => {
		const { store, push } = fixture({ send: () => Promise.resolve(OK) });
		const conv = seedReply(store);
		const { endpointHash } = await push.register(SUBSCRIPTION, null);
		const insert = store.db.query(
			"INSERT INTO app_push_deliveries (notification_key, endpoint_hash, sent_at) VALUES (?, ?, ?)",
		);
		for (let i = 0; i < 1200; i++) insert.run(`old:${i}`, endpointHash, "2026-01-01T00:00:00.000Z");
		await push.notifyDone(conv, { kind: "completed" });
		const keys = store.db
			.query<{ key: string }, []>("SELECT notification_key AS key FROM app_push_deliveries ORDER BY rowid")
			.all()
			.map((row) => row.key);
		expect(keys).toHaveLength(1000);
		expect(keys[0]).toBe("old:201");
		expect(keys.at(-1)).toBe(`completed:${conv.id}:2`);
	});

	test("agent child turns never push", async () => {
		const calls: string[] = [];
		const { store, push } = fixture({
			send: (subscription) => {
				calls.push(subscription.endpoint);
				return Promise.resolve(OK);
			},
		});
		const parent = seedReply(store, "push-parent");
		const child = store.resolveAgentChild(
			parent,
			"general",
			"task",
			{ model: "fake/parent", thinking: "low" },
			"2026-11-24T00:00:00.000Z",
		);
		await push.register(SUBSCRIPTION, null);

		await push.notifyDone(child, { kind: "completed" });
		await push.notifyDone(child, { kind: "error", message: "model exploded" }, "foreground");

		expect(calls).toEqual([]);
	});

	test("fenced turns and deleted conversations stay silent", async () => {
		const calls: string[] = [];
		const { store, push } = fixture({
			send: (subscription) => {
				calls.push(subscription.endpoint);
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store, "quiet-room");
		await push.register(SUBSCRIPTION, null);

		await push.notifyDone(conv, { kind: "fenced" });
		store.deleteConversation(conv.id);
		await push.notifyDone(conv, { kind: "completed" });

		expect(calls).toEqual([]);
	});
});

describe("app push second try", () => {
	const second = { ...SUBSCRIPTION, endpoint: "https://push.example.test/registrations/endpoint-2" };

	test("a failed web push is tried once more about a minute later, then stops", async () => {
		const timers = manualTimers();
		const calls: { endpoint: string; body: Record<string, unknown> }[] = [];
		let fail = true;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: (subscription, payload) => {
				calls.push({
					endpoint: subscription.endpoint,
					body: JSON.parse(payload) as Record<string, unknown>,
				});
				return fail
					? Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }))
					: Promise.resolve(OK);
			},
		});
		const conv = seedReply(store, "second-try-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(calls).toHaveLength(1);
		expect(timers.pending).toHaveLength(1);
		expect(timers.pending[0]!.delayMs).toBe(60_000);
		fail = false;
		timers.fireNext();
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1]!.endpoint).toBe(calls[0]!.endpoint);
		expect(calls[1]!.body).toEqual(calls[0]!.body);
		expect(timers.all).toHaveLength(1);
		expect(timers.pending).toHaveLength(0);
	});

	test("with two devices, only the one that failed is tried again", async () => {
		const timers = manualTimers();
		const counts = new Map<string, number>();
		let fail = true;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: (subscription) => {
				const endpoint = subscription.endpoint;
				counts.set(endpoint, (counts.get(endpoint) ?? 0) + 1);
				if (endpoint === SUBSCRIPTION.endpoint && fail) {
					return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
				}
				return Promise.resolve(OK);
			},
		});
		const conv = seedReply(store, "two-device-room");
		await push.register(SUBSCRIPTION, null);
		await push.register(second, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(counts.get(SUBSCRIPTION.endpoint)).toBe(1);
		expect(counts.get(second.endpoint)).toBe(1);
		fail = false;
		timers.fireNext();
		await flush();
		expect(counts.get(SUBSCRIPTION.endpoint)).toBe(2);
		expect(counts.get(second.endpoint)).toBe(1);
		expect(timers.pending).toHaveLength(0);
	});

	test("an Android retry rings again with the same message", async () => {
		const timers = manualTimers();
		const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
		const sent: { installationId: string; token: string | null; tag: string }[] = [];
		let result: "retry" | "sent" = "retry";
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			android: {
				configured: () => true,
				send: (currentToken, message) => {
					sent.push({
						installationId: message.installationId,
						token: currentToken(),
						tag: message.tag,
					});
					return Promise.resolve(result);
				},
			},
		});
		const conv = seedReply(store, "android-second-try");
		push.registerAndroid({ installationId, token: "secret-token-1" });
		await push.notifyDone(conv, { kind: "completed" });
		expect(sent).toHaveLength(1);
		expect(timers.pending).toHaveLength(1);
		expect(timers.pending[0]!.delayMs).toBe(60_000);
		result = "sent";
		timers.fireNext();
		await flush();
		expect(sent).toHaveLength(2);
		expect(sent[1]).toEqual(sent[0]);
		expect(sent[1]!.token).toBe("secret-token-1");
		expect(timers.pending).toHaveLength(0);
	});

	test("a 410 is pruned and plans no second try", async () => {
		const timers = manualTimers();
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => Promise.reject(Object.assign(new Error("gone"), { statusCode: 410 })),
		});
		const conv = seedReply(store, "gone-second-try");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(timers.all).toHaveLength(0);
		expect(await push.status()).toMatchObject({ subscriptions: [] });
	});

	test("a second failure is given up, with no third try", async () => {
		const timers = manualTimers();
		let calls = 0;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => {
				calls++;
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "twice-failed-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(calls).toBe(1);
		expect(timers.pending).toHaveLength(1);
		timers.fireNext();
		await flush();
		expect(calls).toBe(2);
		expect(timers.all).toHaveLength(1);
		expect(timers.pending).toHaveLength(0);
	});

	test("the first failure logs a planned second try and the second logs it is given up", async () => {
		const timers = manualTimers();
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 })),
		});
		const conv = seedReply(store, "logged-second-try");
		await push.register(SUBSCRIPTION, null);
		const lines = await captureLogs(async () => {
			await push.notifyDone(conv, { kind: "completed" });
			timers.fireNext();
			await flush();
		});
		const messages = lines.map((line) => String(line.msg));
		const planned = messages.indexOf("app push send failed — subscription retained; second try planned");
		const givingUp = messages.indexOf("app push send failed — second try failed; giving up");
		expect(planned).toBeGreaterThanOrEqual(0);
		expect(givingUp).toBeGreaterThan(planned);
		const text = JSON.stringify(lines);
		expect(text).not.toContain(SUBSCRIPTION.endpoint);
		expect(text).not.toContain(SUBSCRIPTION.keys.p256dh);
		expect(text).not.toContain(SUBSCRIPTION.keys.auth);
	});

	test("shutdown cancels a planned second try", async () => {
		const timers = manualTimers();
		let calls = 0;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => {
				calls++;
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "shutdown-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(timers.pending).toHaveLength(1);
		const planned = timers.all[0]!;
		push.stop();
		expect(planned.cancelled).toBe(true);
		expect(timers.pending).toHaveLength(0);
		planned.callback();
		await flush();
		expect(calls).toBe(1);
	});

	test("a device unsubscribed after the failure is not rung again", async () => {
		const timers = manualTimers();
		let calls = 0;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => {
				calls++;
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "unsubscribed-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		expect(calls).toBe(1);
		expect(push.unregister(SUBSCRIPTION.endpoint)).toBe(true);
		timers.fireNext();
		await flush();
		expect(calls).toBe(1);
		expect(timers.pending).toHaveLength(0);
	});

	test("a second call while a second try is planned sends nothing itself", async () => {
		const timers = manualTimers();
		let calls = 0;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => {
				calls++;
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "same-tag-room");
		await push.register(SUBSCRIPTION, null);
		const done: TurnDone = { kind: "completed" };
		await push.notifyDone(conv, done);
		await push.notifyDone(conv, done);
		expect(calls).toBe(1);
		expect(timers.all).toHaveLength(1);
		expect(timers.pending).toHaveLength(1);
		timers.fireNext();
		await flush();
		expect(calls).toBe(2);
		expect(timers.all).toHaveLength(1);
		expect(timers.pending).toHaveLength(0);
	});

	test("a device registered after the failure is not rung by the second try", async () => {
		const timers = manualTimers();
		const calls: string[] = [];
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: (subscription) => {
				calls.push(subscription.endpoint);
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "late-device-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		await push.register(second, null);
		timers.fireNext();
		await flush();
		expect(calls).toEqual([SUBSCRIPTION.endpoint, SUBSCRIPTION.endpoint]);
	});

	test("a conversation deleted after the failure is not rung again", async () => {
		const timers = manualTimers();
		let calls = 0;
		const { store, push } = fixture({
			setTimer: timers.setTimer,
			send: () => {
				calls++;
				return Promise.reject(Object.assign(new Error("temporary"), { statusCode: 503 }));
			},
		});
		const conv = seedReply(store, "deleted-room");
		await push.register(SUBSCRIPTION, null);
		await push.notifyDone(conv, { kind: "completed" });
		store.db.run("DELETE FROM events WHERE conversation_id = ?", [conv.id]);
		store.db.run("DELETE FROM conversations WHERE id = ?", [conv.id]);
		timers.fireNext();
		await flush();
		expect(calls).toBe(1);
	});

	test("VAPID unavailable is tried again once, then given up", async () => {
		const timers = manualTimers();
		let sends = 0;
		const { store, push: working } = fixture({ send: () => Promise.resolve(OK) });
		const conv = seedReply(store, "vapid-room");
		await working.register(SUBSCRIPTION, null);
		const push = openAppPush(store.db, {
			auth: {
				has: (name) => name === APP_PUSH_VAPID,
				resolve: () => Promise.reject(new Error("vault down")),
			},
			store,
			subject: () => "mailto:goblin@example.test",
			send: () => {
				sends++;
				return Promise.resolve(OK);
			},
			setTimer: timers.setTimer,
		});
		try {
			await push.notifyDone(conv, { kind: "completed" });
			expect(sends).toBe(0);
			expect(timers.pending).toHaveLength(1);
			timers.fireNext();
			await flush();
			expect(sends).toBe(0);
			expect(timers.all).toHaveLength(1);
			expect(timers.pending).toHaveLength(0);
		} finally {
			push.stop();
		}
	});
});

test("a foreground-orphaned reply pushes 'Your reply is ready'", async () => {
	const calls: { body: Record<string, unknown> }[] = [];
	const { store, push } = fixture({
		send: (_subscription, payload) => {
			calls.push({ body: JSON.parse(payload) as Record<string, unknown> });
			return Promise.resolve(OK);
		},
	});
	const conv = seedReply(store);
	await push.register(SUBSCRIPTION, null);

	await push.notifyDone(conv, { kind: "completed" }, "foreground");
	expect(calls).toHaveLength(1);
	expect(calls[0]!.body).toMatchObject({
		title: "goblin",
		body: "Your reply is ready",
		url: "/app/c/push-room",
	});
});

describe("app push to Android", () => {
	const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
	const otherInstallation = "1e8a2a7d-3b0c-4e7e-9a53-6d0b6c1f9a11";

	function android(during: (push: AppPush) => void = () => {}) {
		const { store } = openTestStore("goblin-push-android-");
		const sent: { installationId: string; token: string | null }[] = [];
		const push: AppPush = openAppPush(store.db, {
			auth: { has: () => false, resolve: () => Promise.reject(new Error("none")) },
			store,
			subject: () => "mailto:goblin@example.test",
			android: {
				configured: () => true,
				send: (currentToken, message) => {
					during(push);
					sent.push({ installationId: message.installationId, token: currentToken() });
					return Promise.resolve("sent");
				},
			},
		});
		return { store, push, sent };
	}

	test("a delivered Android push that could not be recorded does not ring again", async () => {
		const { store, push, sent } = android();
		const conv = seedReply(store);
		push.registerAndroid({ installationId, token: "token-1" });
		store.db.run(
			"CREATE TRIGGER no_marks BEFORE INSERT ON app_android_push_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const done: TurnDone = { kind: "completed" };
		await push.notifyDone(conv, done);
		await push.notifyDone(conv, done);
		expect(sent).toHaveLength(1);
	});

	test("a phone that unregisters while its push is being prepared has no token to send to", async () => {
		const { store, push, sent } = android((push) => push.unregisterAndroid(installationId));
		const conv = seedReply(store);
		push.registerAndroid({ installationId, token: "token-1" });
		await push.notifyDone(conv, { kind: "completed" });
		expect(sent).toEqual([{ installationId, token: null }]);
	});

	test("a reinstalled app replaces its old entry, so one phone rings once", async () => {
		const { store, push, sent } = android();
		const conv = seedReply(store);
		push.registerAndroid({ installationId, token: "token-1" });
		push.registerAndroid({ installationId: otherInstallation, token: "token-1" });
		await push.notifyDone(conv, { kind: "completed" });
		expect(sent).toEqual([{ installationId: otherInstallation, token: "token-1" }]);
	});
});
