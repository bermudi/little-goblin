import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { PushControls } from "./PushControls.tsx";

const ENDPOINT = "https://push.example.test/registrations/device-1";
const HASH = createHash("sha256").update(ENDPOINT).digest("hex");

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("PushControls", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		installGlobal("localStorage", win.localStorage);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		await win.happyDOM.close();
		globalThis.fetch = realFetch;
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		installed = [];
	});

	const mount = () => {
		root = createRoot(container);
		act(() => {
			root?.render(<PushControls token={null} />);
		});
	};
	const flush = () => act(async () => {});
	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			(el as HTMLElement).click();
		});
	};

	function installBrowser(opts: { otherServerKey?: boolean } = {}) {
		let unsubscribed = false;
		let fresh = false;
		const subscription = {
			endpoint: ENDPOINT,
			expirationTime: null,
			toJSON: () => ({
				endpoint: ENDPOINT,
				expirationTime: null,
				keys: { p256dh: "device-p256dh", auth: "device-auth" },
			}),
			unsubscribe: () => {
				unsubscribed = true;
				return Promise.resolve(true);
			},
		};
		const replaced = () => opts.otherServerKey === true && !fresh;
		const calls: { key?: unknown }[] = [];
		const registration = {
			pushManager: {
				getSubscription: () => Promise.resolve(unsubscribed ? null : subscription),
				subscribe: (request: { applicationServerKey?: unknown }) => {
					calls.push({ key: request.applicationServerKey });
					if (replaced() && !unsubscribed)
						return Promise.reject(
							new DOMException(
								"A subscription with a different applicationServerKey already exists.",
								"InvalidStateError",
							),
						);
					unsubscribed = false;
					fresh = true;
					return Promise.resolve(subscription);
				},
			},
		};
		const serviceWorker = {
			register: () => Promise.resolve(registration),
			getRegistration: () => Promise.resolve(registration),
			ready: Promise.resolve(registration),
		};
		Object.defineProperty(win.navigator, "serviceWorker", {
			value: serviceWorker,
			configurable: true,
		});
		Object.defineProperty(win, "PushManager", {
			value: function PushManager() {},
			configurable: true,
		});
		const notification = {
			permission: "default",
			requestPermission: () => Promise.resolve("granted"),
		};
		Object.defineProperty(win, "Notification", {
			value: notification,
			configurable: true,
		});
		installGlobal("Notification", notification);
		return {
			calls,
			get unsubscribed() {
				return unsubscribed;
			},
		};
	}

	test("enables this browser through subscribe plus authenticated registration", async () => {
		const browser = installBrowser();
		let registered = false;
		const seen: { method: string; path: string; body: unknown }[] = [];
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const path = new URL(url, "http://localhost").pathname;
			seen.push({
				method: init?.method ?? "GET",
				path,
				body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
			});
			if (path === "/api/app/push") {
				return Promise.resolve(
					json({
						configured: registered,
						subscriptions: registered
							? [
									{
										endpointHash: HASH,
										userAgent: "test",
										createdAt: "2026-01-01T00:00:00Z",
										updatedAt: "2026-01-01T00:00:00Z",
									},
								]
							: [],
					}),
				);
			}
			if (path === "/api/app/push/public-key")
				return Promise.resolve(json({ publicKey: "cHVibGljLWtleQ" }));
			if (path === "/api/app/push/subscription" && init?.method === "POST") {
				registered = true;
				return Promise.resolve(json({ endpointHash: HASH }));
			}
			return Promise.resolve(json({ error: "unmapped" }, 404));
		}) as typeof fetch;

		mount();
		await flush();
		expect(container.textContent).toContain("browser only — re-register");

		await click(
			[...container.querySelectorAll("button")].find(
				(b) => b.textContent === "Enable on this device",
			),
		);
		await flush();
		expect(registered).toBe(true);
		expect(browser.calls).toHaveLength(1);
		expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /api/app/push",
			"POST /api/app/push/public-key",
			"POST /api/app/push/subscription",
			"GET /api/app/push",
		]);
		expect(seen[2]!.body).toEqual({
			endpoint: ENDPOINT,
			expirationTime: null,
			keys: { p256dh: "device-p256dh", auth: "device-auth" },
		});
		expect(container.textContent).toContain("on this device");
	});

	test("a subscription made for an older server key is replaced, not left stuck", async () => {
		const browser = installBrowser({ otherServerKey: true });
		let registered = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const path = new URL(url, "http://localhost").pathname;
			if (path === "/api/app/push")
				return Promise.resolve(
					json({
						configured: true,
						subscriptions: registered
							? [{ endpointHash: HASH, userAgent: "test", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]
							: [],
					}),
				);
			if (path === "/api/app/push/public-key") return Promise.resolve(json({ publicKey: "bmV3LWtleQ" }));
			if (path === "/api/app/push/subscription" && init?.method === "POST") {
				registered = true;
				return Promise.resolve(json({ endpointHash: HASH }));
			}
			return Promise.resolve(json({ error: "unmapped" }, 404));
		}) as typeof fetch;

		mount();
		await flush();
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Enable on this device"),
		);
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent ?? "").toBe("");
		expect(registered).toBe(true);
		expect(browser.calls).toHaveLength(2);
		expect(container.textContent).toContain("on this device");
	});

	test("disables the current browser and removes the server row", async () => {
		const browser = installBrowser();
		let deleted = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const path = new URL(url, "http://localhost").pathname;
			if (path === "/api/app/push") {
				return Promise.resolve(
					json({
						configured: true,
						subscriptions: deleted
							? []
							: [
									{
										endpointHash: HASH,
										userAgent: "test",
										createdAt: "2026-01-01T00:00:00Z",
										updatedAt: "2026-01-01T00:00:00Z",
									},
								],
					}),
				);
			}
			if (path === "/api/app/push/subscription" && init?.method === "DELETE") {
				deleted = true;
				return Promise.resolve(json({ removed: true }));
			}
			return Promise.resolve(json({ error: "unmapped" }, 404));
		}) as typeof fetch;

		mount();
		await flush();
		expect(container.textContent).toContain("on this device");

		await click(
			[...container.querySelectorAll("button")].find(
				(b) => b.textContent === "Disable on this device",
			),
		);
		await flush();
		expect(deleted).toBe(true);
		expect(browser.unsubscribed).toBe(true);
		expect(container.textContent).toContain("off");
	});

	const offStatus = (input: RequestInfo | URL) =>
		new URL(String(input), "http://localhost").pathname === "/api/app/push"
			? Promise.resolve(json({ configured: true, subscriptions: [] }))
			: Promise.resolve(json({ error: "push is down" }, 500));
	const enableButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Enable on this device");

	test("a refused permission is said and nothing is subscribed", async () => {
		const browser = installBrowser();
		let answer = "denied";
		Object.assign(Reflect.get(globalThis, "Notification") as object, { requestPermission: () => Promise.resolve(answer) });
		globalThis.fetch = offStatus as unknown as typeof fetch;
		mount();
		await flush();
		await click(enableButton());
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Notifications are blocked for this browser.");
		expect(browser.calls).toEqual([]);
		answer = "granted";
		await click(enableButton());
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("push is down");
	});

	test("a browser that blocks notifications reads as blocked", async () => {
		installBrowser();
		Object.assign(Reflect.get(globalThis, "Notification") as object, { permission: "denied" });
		globalThis.fetch = offStatus as unknown as typeof fetch;
		mount();
		await flush();
		expect(container.textContent).toContain("Notifications: blocked");
	});

	test("an Android app whose notifications are switched off in the system reads as blocked", async () => {
		const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
		Reflect.set(win, "Capacitor", { Plugins: { GoblinPush: {
			status: () => Promise.resolve({ available: true, allowed: false, installationId }),
		} } });
		globalThis.fetch = (() => Promise.resolve(json({ configured: true, registered: true }))) as unknown as typeof fetch;
		mount();
		await flush();
		expect(container.textContent).toContain("Notifications: blocked");
	});

	test("Android uses the native permission and registration controls instead of Web Push", async () => {
		const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
		const token = "fixture:android";
		let localId: string | null = null;
		let registered = false;
		const operations: unknown[] = [];
		Reflect.set(win, "Capacitor", { Plugins: { GoblinPush: {
			status: () => Promise.resolve({ available: true, allowed: true, installationId: localId }),
			enable: () => {
				localId = installationId;
				operations.push("native permission");
				return Promise.resolve({ installationId, token });
			},
			disable: () => {
				localId = null;
				operations.push("native disabled");
				return Promise.resolve();
			},
		} } });
		globalThis.fetch = ((input, init) => {
			const url = new URL(String(input), "http://localhost");
			expect(url.pathname).toBe("/api/app/push/android");
			if (init?.method === undefined) {
				expect(url.searchParams.get("installationId")).toBe(localId);
				return Promise.resolve(json({ configured: true, registered }));
			}
			const body: unknown = JSON.parse(String(init.body));
			operations.push([init.method, body]);
			registered = init.method === "POST";
			return Promise.resolve(json({ registered }));
		}) as typeof fetch;
		mount();
		await flush();
		expect(container.textContent).toContain("Notifications: off");
		await click(container.querySelector("button"));
		await flush();
		expect(container.textContent).toContain("on this device");
		expect(container.querySelector("button")?.textContent).toBe("Disable on this device");
		await click(container.querySelector("button"));
		await flush();
		expect(container.textContent).toContain("Notifications: off");
		expect(operations).toEqual([
			"native permission",
			["POST", { installationId, token }],
			["DELETE", { installationId }],
			"native disabled",
		]);
	});

	test("an APK built without Firebase can still open the Attention page", async () => {
		Reflect.set(win, "Capacitor", { Plugins: { GoblinPush: {
			status: () => Promise.resolve({ available: false, allowed: false }),
		} } });
		let requests = 0;
		globalThis.fetch = (() => {
			requests += 1;
			return Promise.resolve(json({ error: "no push routes expected" }, 404));
		}) as unknown as typeof fetch;
		mount();
		await flush();
		expect(container.textContent).toContain("Notifications: unsupported");
		expect(container.querySelector("button")).toBeNull();
		expect(requests).toBe(0);
	});

	test("reopening or coming online refreshes only an opted-in device with the current token", async () => {
		const { startAndroidPushSync } = await import("./androidPush.ts");
		const installationId = "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2";
		let registration: unknown = null;
		const requests: unknown[] = [];
		Reflect.set(win, "Capacitor", { Plugins: { GoblinPush: {
			registration: () => Promise.resolve(registration),
		} } });
		globalThis.fetch = ((input, init) => {
			expect(input).toBe("/api/app/push/android");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-app-auth");
			requests.push(JSON.parse(String(init?.body)) as unknown);
			return Promise.resolve(json({ registered: true }));
		}) as typeof fetch;
		const stop = startAndroidPushSync("fixture-app-auth");
		try {
			await flush();
			expect(requests).toEqual([]);
			registration = { installationId, token: "fixture:rotated" };
			await act(async () => { win.dispatchEvent(new win.Event("online")); });
			expect(requests).toEqual([registration]);
		} finally {
			stop?.();
		}
		await act(async () => { win.dispatchEvent(new win.Event("online")); });
		expect(requests).toHaveLength(1);
	});
});
