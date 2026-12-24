import { afterEach, expect, test } from "bun:test";
import { startAndroidPushSync } from "./androidPush.ts";

const realFetch = globalThis.fetch;
const names = ["window", "document"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

afterEach(() => {
	globalThis.fetch = realFetch;
	for (const [i, name] of names.entries()) {
		const descriptor = before[i];
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
});

const installationId = "1f0c9a52-6f1e-4b8e-9a43-2f2d9a0f8b11";

function phone(registration: () => Promise<unknown>) {
	const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
	const shell = Object.assign(new EventTarget(), {
		location: { pathname: "/app/" },
		Capacitor: { Plugins: { GoblinPush: { registration } } },
	});
	Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: page });
	Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: shell });
	const sent: unknown[] = [];
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(JSON.parse(String(init?.body)));
		return Response.json({ registered: true });
	}) as typeof fetch;
	return { page, shell, sent };
}

const idle = () => new Promise((resolve) => setTimeout(resolve, 1));

test("the phone's registration is handed over on open, on return and when back online", async () => {
	const registration = { installationId, token: "fcm-token" };
	const { page, shell, sent } = phone(async () => registration);
	const stop = startAndroidPushSync(null);
	await idle();
	page.dispatchEvent(new Event("visibilitychange"));
	await idle();
	shell.dispatchEvent(new Event("online"));
	await idle();
	expect(sent).toEqual([registration, registration, registration]);
	stop?.();
});

test("a sync that has been stopped writes nothing, even when the phone answers late", async () => {
	const answer = Promise.withResolvers<unknown>();
	const { sent } = phone(() => answer.promise);
	const stop = startAndroidPushSync(null);
	await idle();
	stop?.();
	answer.resolve({ installationId, token: "fcm-token" });
	await idle();
	expect(sent).toEqual([]);
});

test("a registration the phone got wrong is not sent", async () => {
	const { sent } = phone(async () => ({ installationId: "not-an-id", token: "" }));
	const stop = startAndroidPushSync(null);
	await idle();
	expect(sent).toEqual([]);
	stop?.();
});
