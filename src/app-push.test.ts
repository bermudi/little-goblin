import { describe, expect, test } from "bun:test";
import type { SendResult } from "web-push";
import { z } from "zod";
import { APP_PUSH_VAPID, openAppPush } from "./app-push.ts";
import type { AppPush } from "./app-push.ts";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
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

function fixture(opts: {
	send?: (
		subscription: { endpoint: string },
		payload: string,
		options: { topic?: string | undefined },
	) => Promise<SendResult>;
	generateKeys?: () => { publicKey: string; privateKey: string };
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
	});
	return { store, push, authValues, generateCalls };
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
		let fail = true;
		const { store, push } = fixture({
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
		await push.notifyDone(conv, done);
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
