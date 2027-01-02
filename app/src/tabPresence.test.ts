import { describe, expect, spyOn, test } from "bun:test";
import { _resetTabPresenceForTest, holdTab, liveTabs } from "./tabPresence.ts";

const nav = globalThis.navigator;

const installLocks = (locks: unknown) => {
	const previous = Object.getOwnPropertyDescriptor(nav, "locks");
	if (locks === undefined) Reflect.deleteProperty(nav, "locks");
	else Object.defineProperty(nav, "locks", { value: locks, configurable: true, writable: true });
	return () => {
		if (previous === undefined) Reflect.deleteProperty(nav, "locks");
		else Object.defineProperty(nav, "locks", previous);
	};
};

describe("tabPresence", () => {
	test("holdTab requests one exclusive lock per page and holds it", async () => {
		_resetTabPresenceForTest();
		const held = new Map<string, { name: string; mode: string; clientId: string }>();
		let requests = 0;
		let releases = 0;
		const restore = installLocks({
			request: (name: string, _options: unknown, callback: () => unknown) => {
				requests++;
				held.set(name, { name, mode: "exclusive", clientId: "self" });
				return Promise.resolve(callback()).finally(() => {
					releases++;
				});
			},
			query: async () => ({ held: [...held.values()], pending: [] }),
		});
		try {
			const first = holdTab();
			const second = holdTab();
			expect(second).toBe(first);
			const id = await first;
			if (id === null) throw new Error("expected a tab id");
			expect(requests).toBe(1);
			expect([...held.keys()]).toEqual([`goblin.tab:${id}`]);
			expect(holdTab()).toBe(first);
			expect([...(await liveTabs())]).toEqual([id]);
			expect(releases).toBe(0);
		} finally {
			restore();
			_resetTabPresenceForTest();
		}
	});

	test("missing crypto.randomUUID resolves to null without throwing", async () => {
		_resetTabPresenceForTest();
		const held = new Map<string, { name: string; mode: string; clientId: string }>();
		const restore = installLocks({
			request: (name: string, _options: unknown, callback: () => unknown) => {
				held.set(name, { name, mode: "exclusive", clientId: "self" });
				return Promise.resolve(callback());
			},
			query: async () => ({ held: [...held.values()], pending: [] }),
		});
		const previous = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
		Object.defineProperty(globalThis.crypto, "randomUUID", {
			value: undefined,
			configurable: true,
			writable: true,
		});
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await holdTab()).toBeNull();
			expect(held.size).toBe(0);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(globalThis.crypto, "randomUUID");
			else Object.defineProperty(globalThis.crypto, "randomUUID", previous);
			warn.mockRestore();
			restore();
			_resetTabPresenceForTest();
		}
		expect(typeof globalThis.crypto.randomUUID).toBe("function");
	});

	test("missing locks give null and an empty live set", async () => {
		_resetTabPresenceForTest();
		const restore = installLocks(undefined);
		try {
			expect(await holdTab()).toBeNull();
			expect([...(await liveTabs())]).toEqual([]);
		} finally {
			restore();
			_resetTabPresenceForTest();
		}
	});

	test("failing locks give null and an empty live set without throwing", async () => {
		_resetTabPresenceForTest();
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const restore = installLocks({
			request: () => {
				throw new Error("denied");
			},
			query: () => Promise.reject(new Error("denied")),
		});
		try {
			expect(await holdTab()).toBeNull();
			expect([...(await liveTabs())]).toEqual([]);
			expect(warn).toHaveBeenCalledTimes(2);
		} finally {
			restore();
			_resetTabPresenceForTest();
			warn.mockRestore();
		}
	});
});
