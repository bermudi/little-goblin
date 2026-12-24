import { getPushPublicKey, registerPushSubscription, unregisterPushSubscription } from "./api.ts";
import type { AppPushSubscriptionRequest } from "../../src/http/app-wire.ts";

let pending: Promise<void> = Promise.resolve();

function change(action: () => Promise<void>): Promise<void> {
	const work = pending.then(action);
	pending = work.catch(() => undefined);
	return work;
}

export function webPushSupported(): boolean {
	return (
		typeof navigator !== "undefined" &&
		"serviceWorker" in navigator &&
		typeof window !== "undefined" &&
		"PushManager" in window &&
		"Notification" in window
	);
}

export async function currentWebPush(): Promise<{
	registration: ServiceWorkerRegistration | null;
	subscription: PushSubscription | null;
}> {
	const registration = (await navigator.serviceWorker.getRegistration("/app/")) ?? null;
	return {
		registration,
		subscription: (await registration?.pushManager.getSubscription()) ?? null,
	};
}

function vapidBytes(publicKey: string): Uint8Array<ArrayBuffer> {
	const base64 = publicKey.replace(/-/g, "+").replace(/_/g, "/");
	const padded = `${base64}${"=".repeat((4 - (base64.length % 4)) % 4)}`;
	const raw = atob(padded);
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function subscriptionBody(sub: PushSubscription): AppPushSubscriptionRequest {
	const json = sub.toJSON();
	if (
		typeof json.endpoint !== "string" ||
		typeof json.keys?.p256dh !== "string" ||
		typeof json.keys.auth !== "string"
	) {
		throw new Error("browser returned an incomplete push subscription");
	}
	return {
		endpoint: json.endpoint,
		expirationTime: json.expirationTime ?? null,
		keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
	};
}

async function subscribeAndRegister(registration: ServiceWorkerRegistration, token: string | null): Promise<void> {
	const { publicKey } = await getPushPublicKey(token);
	const options = { userVisibleOnly: true, applicationServerKey: vapidBytes(publicKey) };
	let subscription: PushSubscription;
	try {
		subscription = await registration.pushManager.subscribe(options);
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;
		const stale = await registration.pushManager.getSubscription();
		if (stale === null) throw error;
		await stale.unsubscribe();
		subscription = await registration.pushManager.subscribe(options);
	}
	await registerPushSubscription(token, subscriptionBody(subscription));
}

export function enableWebPush(token: string | null): Promise<void> {
	return change(async () => {
		await navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });
		await subscribeAndRegister(await navigator.serviceWorker.ready, token);
	});
}

export function disableWebPush(token: string | null): Promise<void> {
	return change(async () => {
		const { subscription } = await currentWebPush();
		if (subscription === null) return;
		await unregisterPushSubscription(token, subscription.endpoint);
		await subscription.unsubscribe();
	});
}

export function syncWebPush(token: string | null): Promise<void> {
	return change(async () => {
		if (!webPushSupported() || Notification.permission !== "granted") return;
		const { registration, subscription } = await currentWebPush();
		if (registration === null || subscription === null) return;
		await subscribeAndRegister(registration, token);
	});
}
