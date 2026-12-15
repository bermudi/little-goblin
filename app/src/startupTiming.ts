import type {
	AppStartupNavigationTiming,
	AppStartupResourceTiming,
	AppStartupTiming,
} from "../../src/http/app-wire.ts";
import { loadToken, postStartupTiming } from "./api.ts";

const MAX_MS = 3_600_000;
const MAX_BYTES = 100_000_000;
const MAX_RESOURCES = 30;

export interface StartupTimingInput {
	perf: Pick<Performance, "getEntriesByType" | "now">;
	origin: string;
	bootAt: number;
	controlled: boolean;
	visibility: string;
	connection: string | null;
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
	const navEntry: unknown = input.perf.getEntriesByType("navigation")[0];
	let navigation: AppStartupNavigationTiming | null = null;
	if (isRecord(navEntry)) {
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
	const entries: readonly unknown[] = input.perf.getEntriesByType("resource");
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
		bootAt: bounded(input.bootAt, MAX_MS),
		reportedAt: bounded(input.perf.now(), MAX_MS),
		controlled: input.controlled,
		visibility: input.visibility.slice(0, 64),
		connection: input.connection === null ? null : input.connection.slice(0, 64),
		navigation,
		resources,
	};
}

export function reportStartupTiming(input: StartupTimingInput): void {
	const send = () => {
		void postStartupTiming(loadToken(), collectStartupTiming(input)).catch(() => {});
	};
	if (document.readyState === "complete") {
		send();
		return;
	}
	window.addEventListener("load", () => setTimeout(send, 0), { once: true });
}
