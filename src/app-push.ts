// App Web Push: per-device subscriptions plus terminal-turn rings. The app
// channel owns registration and delivery; Telegram remains a separate bell.

import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { PushSubscription, RequestOptions, SendResult, VapidKeys } from 'web-push';
import type { AuthStore } from "./auth.ts";
import type { Conversation } from "./conversation-read.ts";
import type { ConversationStore } from "./conversation.ts";
import { appIdOf } from "./conversation-address.ts";
import type { FcmMessage, FcmSender } from "./fcm.ts";
import type { AppAndroidPushRegistration, AppAndroidPushStatus } from "./http/app-wire.ts";
import { log } from "./log.ts";
import { after } from "./timing.ts";
import type { Timer } from "./timing.ts";
import { EMPTY_ANSWER_TEXT, isEmptyAnswerNotice } from "./turn/empty-answer.ts";
import type { TurnDone, TurnSink } from "./turn/sink.ts";

export const APP_PUSH_VAPID = "app-push-vapid";
const DELIVERIES_KEPT = 1000;
const RETRY_DELAY_MS = 60_000;

const vapidSchema = z.object({
	publicKey: z.string().min(1),
	privateKey: z.string().min(1),
});

export const pushSubscriptionSchema = z.object({
	endpoint: z
		.url()
		.max(4096)
		.refine(
			(endpoint) => {
				try {
					return new URL(endpoint).protocol === "https:";
				} catch {
					return false;
				}
			},
			{ message: "push endpoint must be https" },
		),
	expirationTime: z.number().int().nullable().optional(),
	keys: z.object({
		p256dh: z.string().min(1).max(1024),
		auth: z.string().min(1).max(1024),
	}),
});

export type AppPushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

export const androidInstallationSchema = z.object({ installationId: z.uuidv4() });
export const androidRegistrationSchema = androidInstallationSchema.extend({
	token: z.string().min(1).max(4096).regex(/^[A-Za-z0-9:_-]+$/),
});

export interface AppPushSubscriptionView {
	endpointHash: string;
	userAgent: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface AppPushStatus {
	configured: boolean;
	subscriptions: AppPushSubscriptionView[];
}

interface SubscriptionRow {
	endpoint_hash: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	expiration_time: number | null;
	user_agent: string | null;
	created_at: string;
	updated_at: string;
}

interface AppPushDeps {
	auth: Pick<AuthStore, "has" | "resolve">;
	storeSecret?: ((name: string, value: string) => void) | undefined;
	store: Pick<ConversationStore, "get" | "lastEntry" | "lastSeq">;
	/** VAPID subject — an https contact URL or mailto. */
	subject(): string;
	send?: (
		subscription: PushSubscription,
		payload: string,
		options: RequestOptions,
	) => Promise<SendResult>;
	generateKeys?: () => VapidKeys;
	android?: FcmSender;
	retryDelayMs?: number;
	setTimer?: (callback: () => void, delayMs: number) => Timer;
}

export interface AppPush {
	status(): Promise<AppPushStatus>;
	ensurePublicKey(): Promise<string>;
	register(
		subscription: AppPushSubscriptionInput,
		userAgent: string | null,
	): Promise<{ endpointHash: string }>;
	unregister(endpoint: string): boolean;
	androidStatus(installationId: string | null): AppAndroidPushStatus;
	registerAndroid(registration: AppAndroidPushRegistration): void;
	unregisterAndroid(installationId: string): boolean;
	stop(): void;
	notifyDone(
		conv: Conversation,
		done: TurnDone,
		origin?: "foreground" | "background",
	): Promise<void>;
	notifyNotice(conversationId: string, notice: { key: string; body: string }): Promise<void>;
}

function endpointHash(endpoint: string): string {
	return createHash("sha256").update(endpoint).digest("hex");
}

function asView(row: SubscriptionRow): AppPushSubscriptionView {
	return {
		endpointHash: row.endpoint_hash,
		userAgent: row.user_agent,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function subscriptionFor(row: SubscriptionRow): PushSubscription {
	return {
		endpoint: row.endpoint,
		...(row.expiration_time === null ? {} : { expirationTime: row.expiration_time }),
		keys: { p256dh: row.p256dh, auth: row.auth },
	};
}

function statusCodeOf(err: unknown): number | undefined {
	if (typeof err !== "object" || err === null || !("statusCode" in err)) return undefined;
	const code = (err as { statusCode?: unknown }).statusCode;
	return typeof code === "number" ? code : undefined;
}

export function openAppPush(db: Database, deps: AppPushDeps): AppPush {
	const qList = db.query<SubscriptionRow, []>(
		`SELECT endpoint_hash, endpoint, p256dh, auth, expiration_time, user_agent, created_at, updated_at
		 FROM app_push_subscriptions ORDER BY created_at, endpoint_hash`,
	);
	const qUpsert = db.query(
		`INSERT INTO app_push_subscriptions
		 (endpoint_hash, endpoint, p256dh, auth, expiration_time, user_agent, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(endpoint_hash) DO UPDATE SET
			endpoint = excluded.endpoint,
			p256dh = excluded.p256dh,
			auth = excluded.auth,
			expiration_time = excluded.expiration_time,
			user_agent = excluded.user_agent,
			updated_at = excluded.updated_at`,
	);
	const qSubscription = db.query<SubscriptionRow, [string]>(
		`SELECT endpoint_hash, endpoint, p256dh, auth, expiration_time, user_agent, created_at, updated_at
		 FROM app_push_subscriptions WHERE endpoint_hash = ?`,
	);
	const qDelete = db.query("DELETE FROM app_push_subscriptions WHERE endpoint_hash = ?");
	const qDelivered = db.query<{ n: number }, [string, string]>(
		"SELECT COUNT(*) AS n FROM app_push_deliveries WHERE notification_key = ? AND endpoint_hash = ?",
	);
	const qMarkDelivered = db.query(
		"INSERT OR IGNORE INTO app_push_deliveries (notification_key, endpoint_hash, sent_at) VALUES (?, ?, ?)",
	);
	const qPruneDelivered = db.query(
		"DELETE FROM app_push_deliveries WHERE rowid <= (SELECT rowid FROM app_push_deliveries ORDER BY rowid DESC LIMIT 1 OFFSET ?)",
	);
	const qPruneAndroidDelivered = db.query(
		"DELETE FROM app_android_push_deliveries WHERE rowid <= (SELECT rowid FROM app_android_push_deliveries ORDER BY rowid DESC LIMIT 1 OFFSET ?)",
	);
	const qAndroidGet = db.query<{ token: string }, [string]>(
		"SELECT token FROM app_android_push_devices WHERE installation_id = ?",
	);
	const qAndroidUnregistered = db.query(
		"DELETE FROM app_android_push_devices WHERE installation_id = ?",
	);
	const qAndroidPrune = db.query(
		"DELETE FROM app_android_push_devices WHERE installation_id = ? AND token = ?",
	);
	const qAndroidRegister = db.query(
		`INSERT INTO app_android_push_devices (installation_id, token) VALUES (?, ?)
		 ON CONFLICT(installation_id) DO UPDATE SET token = excluded.token
		 WHERE token <> excluded.token`,
	);
	const qAndroidPreviousId = db.query(
		"DELETE FROM app_android_push_devices WHERE token = ? AND installation_id <> ?",
	);
	const qAndroidPending = db.query<{ installationId: string; token: string }, [string]>(
		`SELECT installation_id AS installationId, token FROM app_android_push_devices AS device
		 WHERE NOT EXISTS (SELECT 1 FROM app_android_push_deliveries
		   WHERE notification_key = ? AND installation_id = device.installation_id)`,
	);
	const qAndroidDelivered = db.query(
		`INSERT OR IGNORE INTO app_android_push_deliveries (notification_key, installation_id)
		 SELECT ?, installation_id FROM app_android_push_devices WHERE installation_id = ?`,
	);
	const registerAndroid = db.transaction((registration: AppAndroidPushRegistration) => {
		const { installationId, token } = registration;
		qAndroidPreviousId.run(token, installationId);
		if (qAndroidRegister.run(installationId, token).changes !== 0) {
			log.info("app Android push registered", { tokenHash: endpointHash(token).slice(0, 12) });
		}
	});

	const send = deps.send ?? sendNotification;
	const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;
	const setTimer =
		deps.setTimer ??
		((callback: () => void, delayMs: number) =>
			after(delayMs, "app push second try", callback, { unref: true }));
	const doneKeys = new WeakMap<TurnDone, string | null>();
	const inFlight = new Map<string, Promise<void>>();
	const retryTimers = new Map<string, Timer>();
	const unrecorded = new Set<string>();
	let stopped = false;

	function recordDelivery(key: string, device: string, record: () => void): void {
		try {
			record();
		} catch (err) {
			unrecorded.add(`${key}\n${device}`);
			log.error("app push delivered but not recorded — held in memory until restart", err, { key });
		}
	}

	async function vapid(): Promise<VapidKeys> {
		if (!deps.auth.has(APP_PUSH_VAPID)) {
			const storeSecret = deps.storeSecret;
			if (storeSecret === undefined) {
				throw new Error("app push VAPID key is absent and auth writes are not wired");
			}
			const keys = (deps.generateKeys ?? generateVAPIDKeys)();
			// The auth file write must precede the in-memory put in the callback;
			// this module deliberately never logs either half of the pair.
			storeSecret(APP_PUSH_VAPID, JSON.stringify(vapidSchema.parse(keys)));
			log.info("app push VAPID key generated", { auth: APP_PUSH_VAPID });
			return keys;
		}
		const raw = await deps.auth.resolve(APP_PUSH_VAPID);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new Error(`auth record ${APP_PUSH_VAPID} must contain the VAPID pair as JSON`);
		}
		return vapidSchema.parse(parsed);
	}

	function unansweredNotice(conversationId: string): { seq: number } | null {
		const notice = deps.store.lastEntry(conversationId, "system");
		if (notice === null || !isEmptyAnswerNotice(notice.message)) return null;
		const reply = deps.store.lastEntry(conversationId, "assistant");
		return notice.seq > (reply?.seq ?? 0) ? notice : null;
	}

	function notificationKey(conv: Conversation, done: TurnDone): string | null {
		const prior = doneKeys.get(done);
		if (prior !== undefined) return prior;
		let key: string | null;
		if (done.kind === "fenced") {
			key = null;
		} else if (done.kind === "error") {
			key = `error:${conv.id}:${deps.store.lastSeq(conv.id) ?? 0}:${randomUUID()}`;
		} else {
			const assistant = unansweredNotice(conv.id) ?? deps.store.lastEntry(conv.id, "assistant");
			key = `completed:${conv.id}:${assistant?.seq ?? deps.store.lastSeq(conv.id) ?? 0}`;
		}
		doneKeys.set(done, key);
		return key;
	}

	// #493-L26 — the body names the submit origin: an interactive
	// submission whose wire died is the operator's own reply arriving
	// late, not a background job reporting in.
	async function notifyDone(
		conv: Conversation,
		done: TurnDone,
		origin: "foreground" | "background" = "background",
	): Promise<void> {
		if (done.kind === "fenced" || conv.agentType !== null) return;
		const appId = appIdOf(conv.id);
		if (appId === null || deps.store.get(conv.id) === null) return;
		const key = notificationKey(conv, done);
		if (key === null) return;
		const body =
			done.kind === "completed" && unansweredNotice(conv.id) !== null
				? EMPTY_ANSWER_TEXT
				: origin === "foreground"
				? done.kind === "completed"
					? "Your reply is ready"
					: "Your reply failed"
				: done.kind === "completed"
					? "A background turn finished"
					: "A background turn failed";
		await ring(
			{ title: "goblin", body, url: `/app/c/${appId}`, tag: key },
			{ ttl: 3600, fields: { conversation: conv.id, outcome: done.kind } },
		);
	}

	async function notifyNotice(conversationId: string, notice: { key: string; body: string }): Promise<void> {
		const appId = appIdOf(conversationId);
		if (appId === null || deps.store.get(conversationId) === null) return;
		await ring(
			{ title: "goblin", body: notice.body, url: `/app/c/${appId}`, tag: notice.key },
			{ ttl: 3600, fields: { conversation: conversationId, outcome: "notice" } },
		);
	}

	function cancelPlannedRetry(tag: string): void {
		const timer = retryTimers.get(tag);
		if (timer === undefined) return;
		retryTimers.delete(tag);
		timer.cancel();
	}

	function planRetry(
		message: Omit<FcmMessage, "installationId">,
		opts: { ttl: number; fields: Record<string, string> },
	): void {
		const tag = message.tag;
		if (stopped || retryTimers.has(tag)) return;
		const timer = setTimer(() => {
			const start = async (): Promise<void> => {
				const prior = inFlight.get(tag);
				if (prior !== undefined) await prior.catch(() => undefined);
				if (stopped) return;
				const task = runAttempt(message, opts, "second").then(() => undefined);
				inFlight.set(tag, task);
				try {
					await task;
				} finally {
					if (inFlight.get(tag) === task) inFlight.delete(tag);
					if (retryTimers.get(tag) === timer) retryTimers.delete(tag);
				}
			};
			void start().catch((err: unknown) => {
				log.error("app push second try failed", err, opts.fields);
			});
		}, retryDelayMs);
		retryTimers.set(tag, timer);
	}

	async function runAttempt(
		message: Omit<FcmMessage, "installationId">,
		opts: { ttl: number; fields: Record<string, string> },
		phase: "first" | "second",
	): Promise<boolean> {
		const [web, android] = await Promise.all([
			ringWeb(message, opts, phase),
			ringAndroid(message, opts, phase),
		]);
		return web || android;
	}

	async function ring(
		message: Parameters<typeof ringWeb>[0],
		opts: { ttl: number; fields: Record<string, string> },
	): Promise<void> {
		const tag = message.tag;
		const prior = inFlight.get(tag);
		if (prior !== undefined) return prior;
		const task = runAttempt(message, opts, "first").then((recoverable) => {
			if (recoverable) planRetry(message, opts);
			else cancelPlannedRetry(tag);
		});
		inFlight.set(tag, task);
		try {
			await task;
		} finally {
			if (inFlight.get(tag) === task) inFlight.delete(tag);
		}
	}

	async function ringAndroid(
		message: Omit<FcmMessage, "installationId">,
		opts: { ttl: number; fields: Record<string, string> },
		phase: "first" | "second",
	): Promise<boolean> {
		const android = deps.android;
		if (!android?.configured()) return false;
		const waiting = qAndroidPending
			.all(message.tag)
			.filter((device) => !unrecorded.has(`${message.tag}\n${device.installationId}`));
		let recoverable = false;
		for (const { installationId, token } of waiting) {
			const fields = { ...opts.fields, tokenHash: endpointHash(token).slice(0, 12) };
			const result = await android.send(
				() => (qAndroidGet.get(installationId)?.token === token ? token : null),
				{ ...message, installationId },
				opts.ttl,
			);
			if (result === "sent") {
				recordDelivery(message.tag, installationId, () => {
					qAndroidDelivered.run(message.tag, installationId);
					qPruneAndroidDelivered.run(DELIVERIES_KEPT);
				});
				log.info("app Android push sent", fields);
			} else if (result === "gone") {
				if (qAndroidPrune.run(installationId, token).changes !== 0) {
					log.info("app Android push pruned — token gone", fields);
				}
			} else if (result === "retry") {
				recoverable = true;
				log.warn(
					phase === "first"
						? "app Android push send failed — token retained; second try planned"
						: "app Android push send failed — second try failed; giving up",
					fields,
				);
			}
		}
		return recoverable;
	}

	async function ringWeb(
		message: Omit<FcmMessage, "installationId">,
		opts: { ttl: number; fields: Record<string, string> },
		phase: "first" | "second",
	): Promise<boolean> {
		const key = message.tag;
		const subscriptions = qList.all();
		if (subscriptions.length === 0) {
			log.info("app push skipped — no Web Push subscription", { key, ...opts.fields });
			return false;
		}
		const pending = subscriptions.filter(
			(row) => qDelivered.get(key, row.endpoint_hash)?.n === 0 && !unrecorded.has(`${key}\n${row.endpoint_hash}`),
		);
		if (pending.length === 0) return false;

		let pair: VapidKeys;
		try {
			pair = await vapid();
		} catch (err) {
			log.error(
				phase === "first"
					? "app push send skipped — VAPID unavailable; second try planned"
					: "app push send skipped — VAPID unavailable; giving up",
				err,
				opts.fields,
			);
			return true;
		}
		const payload = JSON.stringify(message);
		let recoverable = false;
		for (const { endpoint_hash: hash } of pending) {
			const row = qSubscription.get(hash);
			if (row === null) continue;
			try {
				await send(subscriptionFor(row), payload, {
					vapidDetails: {
						subject: deps.subject(),
						publicKey: pair.publicKey,
						privateKey: pair.privateKey,
					},
					TTL: opts.ttl,
					timeout: 10_000,
					urgency: "normal",
					topic: createHash("sha256").update(key).digest("base64url").slice(0, 32),
				});
				recordDelivery(key, row.endpoint_hash, () => {
					qMarkDelivered.run(key, row.endpoint_hash, new Date().toISOString());
					qPruneDelivered.run(DELIVERIES_KEPT);
				});
				log.info("app push sent", { ...opts.fields, endpointHash: row.endpoint_hash });
			} catch (err) {
				const status = statusCodeOf(err);
				if (status === 404 || status === 410) {
					qDelete.run(row.endpoint_hash);
					log.info("app push subscription pruned — endpoint gone", {
						...opts.fields,
						endpointHash: row.endpoint_hash,
						status,
					});
					continue;
				}
				recoverable = true;
				log.warn(
					phase === "first"
						? "app push send failed — subscription retained; second try planned"
						: "app push send failed — second try failed; giving up",
					{
						...opts.fields,
						endpointHash: row.endpoint_hash,
						status: status ?? null,
					},
				);
			}
		}
		return recoverable;
	}

	return {
		async status() {
			return {
				configured: deps.auth.has(APP_PUSH_VAPID),
				subscriptions: qList.all().map(asView),
			};
		},
		async ensurePublicKey() {
			return (await vapid()).publicKey;
		},
		async register(subscription, userAgent) {
			await vapid();
			const hash = endpointHash(subscription.endpoint);
			const now = new Date().toISOString();
			const existing = qList.all().find((row) => row.endpoint_hash === hash);
			qUpsert.run(
				hash,
				subscription.endpoint,
				subscription.keys.p256dh,
				subscription.keys.auth,
				subscription.expirationTime ?? null,
				userAgent,
				existing?.created_at ?? now,
				now,
			);
			log.info("app push subscription registered", {
				endpointHash: hash,
				replaced: existing !== undefined,
			});
			return { endpointHash: hash };
		},
		unregister(endpoint) {
			const parsed = z.url().safeParse(endpoint);
			if (!parsed.success) return false;
			const hash = endpointHash(parsed.data);
			const removed = qDelete.run(hash).changes > 0;
			if (removed) log.info("app push subscription removed", { endpointHash: hash });
			return removed;
		},
		androidStatus(installationId) {
			return {
				configured: deps.android?.configured() ?? false,
				registered: installationId !== null && qAndroidGet.get(installationId) !== null,
			};
		},
		registerAndroid,
		unregisterAndroid(installationId) {
			const removed = qAndroidUnregistered.run(installationId).changes > 0;
			if (removed) log.info("app Android push unregistered");
			return removed;
		},
		stop() {
			stopped = true;
			for (const timer of retryTimers.values()) timer.cancel();
			retryTimers.clear();
		},
		notifyDone,
		notifyNotice,
	};
}

export function appPushSink(push: Pick<AppPush, "notifyDone">, conv: Conversation): TurnSink {
	return {
		delivery: "headless",
		onTextDelta() {},
		onReasoningDelta() {},
		onToolCall() {},
		onDone(done) {
			return push.notifyDone(conv, done);
		},
	};
}
