import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { appStartupTimingSchema } from "../../src/http/app-startup.ts";
import { saveToken } from "./api.ts";
import { collectStartupTiming, reportStartupTiming } from "./startupTiming.ts";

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

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/" });
		Object.defineProperty(win.document, "readyState", { value: "complete", configurable: true });
		Reflect.set(globalThis, "window", win);
		Reflect.set(globalThis, "document", win.document);
		Reflect.set(globalThis, "sessionStorage", win.sessionStorage);
		Reflect.set(globalThis, "localStorage", win.localStorage);
	});

	afterEach(() => {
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

	function reportInput() {
		return {
			perf: fakePerf([], []),
			origin,
			bootAt: 10,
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
});
