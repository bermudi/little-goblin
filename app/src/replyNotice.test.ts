import { afterEach, describe, expect, test } from "bun:test";
import { notifyDone } from "./replyNotice.ts";

const names = ["document", "navigator", "Notification"] as const;
const saved = names.map((name) => [name, Reflect.get(globalThis, name)] as const);

afterEach(() => {
	for (const [name, value] of saved) {
		if (value === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	}
});

function phone(opts: { pageNotifications: boolean }) {
	const shown: { title: string; body: unknown; url: unknown }[] = [];
	const registration = {
		showNotification(title: string, options: { body?: string; data?: { url?: string } }) {
			shown.push({ title, body: options.body, url: options.data?.url });
			return Promise.resolve();
		},
	};
	class PageNotification {
		static permission = "granted";
		constructor(title: string, options: { body?: string }) {
			if (!opts.pageNotifications)
				throw new TypeError("Failed to construct 'Notification': Illegal constructor.");
			shown.push({ title, body: options.body, url: null });
		}
	}
	for (const [name, value] of [
		["document", { visibilityState: "hidden" }],
		["navigator", { serviceWorker: { getRegistration: () => Promise.resolve(registration) } }],
		["Notification", PageNotification],
	] as const)
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	return shown;
}

describe("the reply notice while the app is in the background", () => {
	test("Android browsers refuse page notifications, so the service worker shows it", async () => {
		const shown = phone({ pageNotifications: false });
		notifyDone("Trip", "Booked for Friday.", "app/trip-1", true);
		await Bun.sleep(0);
		expect(shown).toEqual([{ title: "goblin — Trip", body: "Booked for Friday.", url: "/app/c/trip-1" }]);
	});

	test("a turn this page did not send is left to the server's alert", async () => {
		const shown = phone({ pageNotifications: false });
		notifyDone("Trip", "The nightly check finished.", "app/trip-1", false);
		await Bun.sleep(0);
		expect(shown).toEqual([]);
	});

	test("a browser that allows page notifications gets exactly one", async () => {
		const shown = phone({ pageNotifications: true });
		notifyDone("", "Done.", "app/trip-1", true);
		await Bun.sleep(0);
		expect(shown).toEqual([{ title: "goblin", body: "Done.", url: null }]);
	});
});

test("a long reply never ends its notification with half an emoji", () => {
	const seen = phone({ pageNotifications: true });
	notifyDone("Errands", `${"a".repeat(139)}😀 and more`, "app:1", false);
	expect(String(seen.at(-1)?.body).isWellFormed()).toBe(true);
});
