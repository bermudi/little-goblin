import { afterEach, describe, expect, test } from "bun:test";
import { disableWebPush, enableWebPush, syncWebPush } from "./webPush.ts";

const realFetch = globalThis.fetch;
const realNavigator = globalThis.navigator;
const realWindow = Reflect.get(globalThis, "window");
const realNotification = Reflect.get(globalThis, "Notification");

afterEach(() => {
	globalThis.fetch = realFetch;
	for (const [name, value] of [["navigator", realNavigator], ["window", realWindow], ["Notification", realNotification]] as const) {
		if (value === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	}
});

function browser(opts: { permission?: string; subscribed?: boolean; otherServerKey?: boolean; refuses?: Error; serverDown?: () => boolean } = {}) {
	let endpoint = opts.subscribed === false ? null : "https://push.example.test/registrations/rotated";
	let stale = opts.otherServerKey === true;
	const sent: { method: string; path: string; body: unknown }[] = [];
	const subscription = () => ({
		endpoint,
		expirationTime: null,
		toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: "p", auth: "a" } }),
		unsubscribe: () => {
			endpoint = null;
			return Promise.resolve(true);
		},
	});
	const registration = {
		pushManager: {
			getSubscription: () => Promise.resolve(endpoint === null ? null : subscription()),
			subscribe: () => {
				if (opts.refuses !== undefined) return Promise.reject(opts.refuses);
				if (stale && endpoint !== null)
					return Promise.reject(new DOMException("different key", "InvalidStateError"));
				stale = false;
				endpoint ??= "https://push.example.test/registrations/fresh";
				return Promise.resolve(subscription());
			},
		},
	};
	const notification = { permission: opts.permission ?? "granted" };
	for (const [name, value] of [
		["navigator", { serviceWorker: { getRegistration: () => Promise.resolve(registration), register: () => Promise.resolve(registration), ready: Promise.resolve(registration) } }],
		["window", { PushManager: {}, Notification: notification, location: { pathname: "/app/" } }],
		["Notification", notification],
	] as const)
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const path = new URL(url, "http://localhost").pathname;
		sent.push({
			method: init?.method ?? "GET",
			path,
			body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
		});
		if (opts.serverDown?.() === true) return Promise.resolve(new Response("{}", { status: 503 }));
		const body = path.endsWith("public-key") ? { publicKey: "cHVibGljLWtleQ" } : { endpointHash: "h", removed: true };
		return Promise.resolve(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
	}) as typeof fetch;
	return sent;
}

const registered = (sent: ReturnType<typeof browser>) =>
	sent
		.filter((request) => request.path === "/api/app/push/subscription")
		.map((request) => (request.body as { endpoint: string }).endpoint);

describe("web push on app open", () => {
	test("hands the server the subscription this browser holds now", async () => {
		const sent = browser();
		await syncWebPush(null);
		expect(registered(sent)).toEqual(["https://push.example.test/registrations/rotated"]);
	});

	test("replaces a subscription made for another server key before handing it over", async () => {
		const sent = browser({ otherServerKey: true });
		await syncWebPush(null);
		expect(registered(sent)).toEqual(["https://push.example.test/registrations/fresh"]);
	});

	test("turning alerts off right after turning them on leaves them off", async () => {
		const sent = browser({ subscribed: false });
		const on = enableWebPush(null);
		const off = disableWebPush(null);
		await Promise.all([on, off]);
		expect(sent.filter((request) => request.path === "/api/app/push/subscription").map((request) => request.method)).toEqual(["POST", "DELETE"]);
	});

	test("one failed change does not stop the next one", async () => {
		let down = true;
		const sent = browser({ serverDown: () => down });
		await expect(enableWebPush(null)).rejects.toThrow();
		down = false;
		await syncWebPush(null);
		expect(registered(sent)).toEqual(["https://push.example.test/registrations/rotated"]);
	});

	test("a browser that fails to subscribe for another reason keeps the subscription it has", async () => {
		const sent = browser({ refuses: new DOMException("push service unreachable", "AbortError") });
		await expect(syncWebPush(null)).rejects.toThrow("push service unreachable");
		expect(registered(sent)).toEqual([]);
		await disableWebPush(null);
		expect(sent.filter((request) => request.method === "DELETE").map((request) => request.body)).toEqual([
			{ endpoint: "https://push.example.test/registrations/rotated" },
		]);
	});

	test("asks the server nothing when this browser never turned alerts on", async () => {
		const off = browser({ subscribed: false });
		await syncWebPush(null);
		const blocked = browser({ permission: "denied" });
		await syncWebPush(null);
		expect([off, blocked]).toEqual([[], []]);
	});
});
