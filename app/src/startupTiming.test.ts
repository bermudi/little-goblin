import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { appStartupTimingSchema } from "../../src/http/app-startup.ts";
import { saveToken } from "./api.ts";
import {
	collectStartupTiming,
	reportStartupTiming,
	watchResumes,
	type StartupTimingInput,
} from "./startupTiming.ts";

const origin = "https://h.example";

function fakePerf(
	navigation: unknown[],
	resources: unknown[],
	now = 2500.4,
): Pick<Performance, "getEntriesByType" | "now"> {
	return {
		getEntriesByType(type: string) {
			if (type === "navigation") return navigation as PerformanceEntry[];
			if (type === "resource") return resources as PerformanceEntry[];
			return [];
		},
		now: () => now,
	};
}

test("startup timing keeps navigation and same-origin /app/ resources, rounded and schema-valid", () => {
	const timing = collectStartupTiming({
		perf: fakePerf(
			[
				{
					type: "navigate",
					deliveryType: "",
					workerStart: 1.2,
					fetchStart: 2,
					requestStart: 3,
					responseStart: 120000.4,
					responseEnd: 130000,
					domInteractive: 140000,
					domContentLoadedEventEnd: 150000,
					loadEventEnd: 160000,
					transferSize: 5000,
				},
			],
			[
				{
					name: "https://h.example/app/assets/index-x.js",
					startTime: 3.4,
					workerStart: 0,
					responseEnd: 50.6,
					transferSize: 2000,
				},
				{
					name: "https://h.example/api/app/conversations",
					startTime: 4,
					workerStart: 0,
					responseEnd: 60,
					transferSize: 200,
				},
				{
					name: "https://other.example/app/x.js",
					startTime: 5,
					workerStart: 0,
					responseEnd: 70,
					transferSize: 300,
				},
			],
		),
		origin,
		bootAt: 10.2,
		wallAt: 1_700_000_000_000,
		kind: "load",
		hiddenMs: null,
		controlled: true,
		visibility: "visible",
		connection: "4g",
	});
	expect(timing.navigation?.responseStart).toBe(120000);
	expect(timing.resources.map((r) => r.name)).toEqual(["/app/assets/index-x.js"]);
	expect(timing.reportedAt).toBe(2500);
	expect(appStartupTimingSchema.safeParse(timing).success).toBe(true);
});

test("startup timing reports no navigation when the browser has none", () => {
	const timing = collectStartupTiming({
		perf: fakePerf([], []),
		origin,
		bootAt: 0,
		wallAt: 1_700_000_000_000,
		kind: "load",
		hiddenMs: null,
		controlled: false,
		visibility: "visible",
		connection: null,
	});
	expect(timing.navigation).toBeNull();
	expect(timing.resources).toEqual([]);
	expect(appStartupTimingSchema.safeParse(timing).success).toBe(true);
});

describe("reportStartupTiming", () => {
	const originalFetch = globalThis.fetch;
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalSession = globalThis.sessionStorage;
	const originalLocal = globalThis.localStorage;
	let win: Window;
	let stops: Array<() => void> = [];

	beforeEach(() => {
		stops = [];
		win = new Window({ url: "http://localhost/app/" });
		Object.defineProperty(win.document, "readyState", { value: "complete", configurable: true });
		Reflect.set(globalThis, "window", win);
		Reflect.set(globalThis, "document", win.document);
		Reflect.set(globalThis, "sessionStorage", win.sessionStorage);
		Reflect.set(globalThis, "localStorage", win.localStorage);
	});

	afterEach(() => {
		for (const stop of stops) stop();
		stops = [];
		globalThis.fetch = originalFetch;
		if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
		else Reflect.set(globalThis, "window", originalWindow);
		if (originalDocument === undefined) Reflect.deleteProperty(globalThis, "document");
		else Reflect.set(globalThis, "document", originalDocument);
		if (originalSession === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
		else Reflect.set(globalThis, "sessionStorage", originalSession);
		if (originalLocal === undefined) Reflect.deleteProperty(globalThis, "localStorage");
		else Reflect.set(globalThis, "localStorage", originalLocal);
	});

	function reportInput(): StartupTimingInput {
		return {
			perf: fakePerf([], []),
			origin,
			bootAt: 10,
			wallAt: 1_700_000_000_000,
			kind: "load",
			hiddenMs: null,
			controlled: false,
			visibility: "visible",
			connection: null,
		};
	}

	function captureFetch(
		calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }>,
	): void {
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				calls.push({ input, init });
				return new Response(null, { status: 204 });
			},
			{ preconnect: originalFetch.preconnect },
		);
	}

	test("sends startup timing without a token in trust mode", async () => {
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		captureFetch(calls);
		reportStartupTiming(reportInput());
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe("/api/app/startup");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBeNull();
		const body = calls[0]?.init?.body;
		if (typeof body !== "string") throw new Error("expected string body");
		const parsed: unknown = JSON.parse(body);
		expect(appStartupTimingSchema.safeParse(parsed).success).toBe(true);
	});

	test("waits until the load event has finished before it reads the timing", async () => {
		Object.defineProperty(win.document, "readyState", { value: "loading", configurable: true });
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		captureFetch(calls);
		reportStartupTiming(reportInput());
		await Promise.resolve();
		expect(calls).toHaveLength(0);
		win.dispatchEvent(new win.Event("load"));
		await Promise.resolve();
		expect(calls).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await Promise.resolve();
		expect(calls).toHaveLength(1);
	});

	test("sends startup timing with the saved token as a bearer", async () => {
		saveToken("tok-1");
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		captureFetch(calls);
		reportStartupTiming(reportInput());
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer tok-1");
	});

	test("retries the same sample after network rejections until accepted", async () => {
		const bodies: string[] = [];
		let attempts = 0;
		globalThis.fetch = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				attempts += 1;
				bodies.push(typeof init?.body === "string" ? init.body : "");
				if (attempts <= 2) throw new Error("offline");
				return new Response(null, { status: 204 });
			},
			{ preconnect: originalFetch.preconnect },
		);
		reportStartupTiming(reportInput(), { delayMs: 0, maxRetries: 5 });
		for (let i = 0; i < 100 && bodies.length < 3; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bodies).toHaveLength(3);
		expect(new Set(bodies).size).toBe(1);
	});

	test("gives up after five retries when the network stays down", async () => {
		let attempts = 0;
		globalThis.fetch = Object.assign(
			async (_input: string | URL | Request, _init?: RequestInit) => {
				attempts += 1;
				throw new Error("offline");
			},
			{ preconnect: originalFetch.preconnect },
		);
		reportStartupTiming(reportInput(), { delayMs: 0, maxRetries: 5 });
		for (let i = 0; i < 200 && attempts < 6; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(attempts).toBe(6);
	});

	test("reports a resume after being hidden for at least a minute", async () => {
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		captureFetch(calls);
		let perfNow = 1000;
		let wallNow = 1_700_000_000_000;
		let visibility = "visible";
		Object.defineProperty(win.document, "visibilityState", {
			get: () => visibility,
			configurable: true,
		});
		stops.push(
			watchResumes({
				perf: { getEntriesByType: () => [], now: () => perfNow },
				now: () => wallNow,
				origin,
				document: win.document as unknown as Document,
				controlled: () => true,
				connection: () => "4g",
				retry: { delayMs: 0, maxRetries: 5 },
			}),
		);
		visibility = "hidden";
		win.document.dispatchEvent(new win.Event("visibilitychange"));
		perfNow += 61_000;
		wallNow += 61_000;
		visibility = "visible";
		win.document.dispatchEvent(new win.Event("visibilitychange"));
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe("/api/app/startup");
		const body = calls[0]?.init?.body;
		if (typeof body !== "string") throw new Error("expected string body");
		const parsed: unknown = JSON.parse(body);
		expect(appStartupTimingSchema.safeParse(parsed).success).toBe(true);
		expect(parsed).toMatchObject({
			kind: "resume",
			hiddenMs: 61_000,
			navigation: null,
			resources: [],
			bootAt: 62_000,
			wallAt: 1_700_000_061_000,
			controlled: true,
			visibility: "visible",
			connection: "4g",
		});
	});

	test("does not report a resume after less than a minute hidden", async () => {
		const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
		captureFetch(calls);
		let perfNow = 1000;
		let visibility = "visible";
		Object.defineProperty(win.document, "visibilityState", {
			get: () => visibility,
			configurable: true,
		});
		stops.push(
			watchResumes({
				perf: { getEntriesByType: () => [], now: () => perfNow },
				now: () => 1_700_000_000_000,
				origin,
				document: win.document as unknown as Document,
				controlled: () => true,
				connection: () => null,
				retry: { delayMs: 0, maxRetries: 5 },
			}),
		);
		visibility = "hidden";
		win.document.dispatchEvent(new win.Event("visibilitychange"));
		perfNow += 10_000;
		visibility = "visible";
		win.document.dispatchEvent(new win.Event("visibilitychange"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls).toHaveLength(0);
	});
});
