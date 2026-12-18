import type {
	AppStartupNavigationTiming,
	AppStartupResourceTiming,
	AppStartupTiming,
} from "../../src/http/app-wire.ts";
import { loadToken, postStartupTiming } from "./api.ts";

const MAX_MS = 2_592_000_000;
const MAX_WALL_MS = 10_000_000_000_000;
const MAX_BYTES = 100_000_000;
const MAX_RESOURCES = 30;
const RESUME_HIDDEN_MS = 60_000;

export interface RetryOptions {
	delayMs: number;
	maxRetries: number;
}

const DEFAULT_RETRY: RetryOptions = { delayMs: 15_000, maxRetries: 5 };

export interface StartupTimingInput {
	perf: Pick<Performance, "getEntriesByType" | "now">;
	origin: string;
	bootAt: number;
	wallAt: number;
	kind: "load" | "resume";
	hiddenMs: number | null;
	controlled: boolean;
	visibility: string;
	connection: string | null;
}

export interface ResumeWatcherDeps {
	perf: Pick<Performance, "getEntriesByType" | "now">;
	now: () => number;
	origin: string;
	document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
	controlled: () => boolean;
	connection: () => string | null;
	retry?: RetryOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function numberField(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	return typeof value === "string" ? value : "";
}

function bounded(value: number, max: number): number {
	return Math.min(max, Math.max(0, Math.round(value)));
}

function msField(record: Record<string, unknown>, key: string): number {
	return bounded(numberField(record, key), MAX_MS);
}

function byteField(record: Record<string, unknown>, key: string): number {
	return bounded(numberField(record, key), MAX_BYTES);
}

export function collectStartupTiming(input: StartupTimingInput): AppStartupTiming {
	const resume = input.kind === "resume";
	const navEntry: unknown = resume ? undefined : input.perf.getEntriesByType("navigation")[0];
	let navigation: AppStartupNavigationTiming | null = null;
	if (!resume && isRecord(navEntry)) {
		navigation = {
			type: stringField(navEntry, "type").slice(0, 64),
			deliveryType: stringField(navEntry, "deliveryType").slice(0, 64),
			workerStart: msField(navEntry, "workerStart"),
			fetchStart: msField(navEntry, "fetchStart"),
			requestStart: msField(navEntry, "requestStart"),
			responseStart: msField(navEntry, "responseStart"),
			responseEnd: msField(navEntry, "responseEnd"),
			domInteractive: msField(navEntry, "domInteractive"),
			domContentLoadedEventEnd: msField(navEntry, "domContentLoadedEventEnd"),
			loadEventEnd: msField(navEntry, "loadEventEnd"),
			transferSize: byteField(navEntry, "transferSize"),
		};
	}

	const resources: AppStartupResourceTiming[] = [];
	const entries: readonly unknown[] = resume ? [] : input.perf.getEntriesByType("resource");
	for (const entry of entries) {
		if (resources.length >= MAX_RESOURCES) break;
		if (!isRecord(entry)) continue;
		const rawName = stringField(entry, "name");
		let url: URL;
		try {
			url = new URL(rawName, input.origin);
		} catch {
			continue;
		}
		if (url.origin !== input.origin || !url.pathname.startsWith("/app/")) continue;
		resources.push({
			name: url.pathname.slice(0, 200),
			startTime: msField(entry, "startTime"),
			workerStart: msField(entry, "workerStart"),
			responseEnd: msField(entry, "responseEnd"),
			transferSize: byteField(entry, "transferSize"),
		});
	}

	return {
		kind: input.kind,
		bootAt: bounded(input.bootAt, MAX_MS),
		wallAt: bounded(input.wallAt, MAX_WALL_MS),
		reportedAt: bounded(input.perf.now(), MAX_MS),
		hiddenMs: input.hiddenMs === null ? null : bounded(input.hiddenMs, MAX_MS),
		controlled: input.controlled,
		visibility: input.visibility.slice(0, 64),
		connection: input.connection === null ? null : input.connection.slice(0, 64),
		navigation,
		resources,
	};
}

function sendTiming(input: StartupTimingInput, retry: RetryOptions): void {
	const body = collectStartupTiming(input);
	let retries = 0;
	function retryAttempt() {
		if (retries >= retry.maxRetries) return;
		retries += 1;
		setTimeout(attempt, retry.delayMs);
	}
	function attempt() {
		void postStartupTiming(loadToken(), body).then(
			(ok) => {
				if (!ok) retryAttempt();
			},
			() => retryAttempt(),
		);
	}
	attempt();
}

export function reportStartupTiming(
	input: StartupTimingInput,
	retry: RetryOptions = DEFAULT_RETRY,
): void {
	const send = () => sendTiming(input, retry);
	if (document.readyState === "complete") {
		send();
		return;
	}
	window.addEventListener("load", () => setTimeout(send, 0), { once: true });
}

export function watchResumes(deps: ResumeWatcherDeps): () => void {
	const retry = deps.retry ?? DEFAULT_RETRY;
	let hiddenAt: number | null = null;
	const onChange = () => {
		if (deps.document.visibilityState === "hidden") {
			if (hiddenAt === null) hiddenAt = deps.perf.now();
			return;
		}
		if (deps.document.visibilityState !== "visible") return;
		if (hiddenAt === null) return;
		const resumedAt = deps.perf.now();
		const hiddenMs = resumedAt - hiddenAt;
		hiddenAt = null;
		if (hiddenMs < RESUME_HIDDEN_MS) return;
		sendTiming(
			{
				perf: deps.perf,
				origin: deps.origin,
				bootAt: resumedAt,
				wallAt: deps.now(),
				kind: "resume",
				hiddenMs,
				controlled: deps.controlled(),
				visibility: deps.document.visibilityState,
				connection: deps.connection(),
			},
			retry,
		);
	};
	deps.document.addEventListener("visibilitychange", onChange);
	return () => deps.document.removeEventListener("visibilitychange", onChange);
}
