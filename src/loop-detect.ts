import { createHash } from "node:crypto";
import { isObject } from "./narrow.ts";

export const LOOP_DETECT_WINDOW = 40;
export const LOOP_DETECT_WARN = 10;
export const LOOP_DETECT_CUT = 20;

interface Pair {
	argsHash: string;
	resultHash: string;
	failed?: boolean;
}

export interface LoopDetectorState {
	records: Pair[];
	warned: string[];
}

export type LoopVerdict = { action: "none" | "warn" | "cut"; count: number; period?: number };

function failedCycle(records: Pair[]): LoopVerdict | null {
	const end = records.length;
	for (const period of [2, 3, 4]) {
		let start = end;
		while (start > 0) {
			const current = records[start - 1];
			if (current?.failed !== true) break;
			const next = records[start - 1 + period];
			if (next && (current.argsHash !== next.argsHash || current.resultHash !== next.resultHash)) break;
			start--;
		}
		const length = end - start;
		if (length < 3 * period) continue;
		const lap = records.slice(-period);
		const first = lap[0];
		if (first === undefined || lap.every(call => call.argsHash === first.argsHash)) continue;
		const count = Math.floor(length / period);
		if (count >= 5) return { action: "cut", count, period };
		if (length === 3 * period) return { action: "warn", count, period };
		return null;
	}
	return null;
}

export function stableStringify(value: unknown): string {
	try {
		return JSON.stringify(sortKeys(value)) ?? "undefined";
	} catch {
		return String(value);
	}
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (isObject(value)) {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(value).sort()) {
			out[k] = sortKeys(value[k]);
		}
		return out;
	}
	return value;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export class LoopDetector {
	private records: Pair[] = [];
	private warned = new Set<string>();

	static restore(state?: LoopDetectorState): LoopDetector {
		const d = new LoopDetector();
		if (state !== undefined) {
			d.records = state.records.slice(-LOOP_DETECT_WINDOW);
			d.warned = new Set(state.warned);
		}
		return d;
	}

	snapshot(): LoopDetectorState {
		return { records: [...this.records], warned: [...this.warned] };
	}

	record(tool: string, input: unknown, result: unknown, failed = false): LoopVerdict {
		const pair: Pair = {
			argsHash: sha(tool + stableStringify(input)),
			resultHash: sha(stableStringify(result)),
			...(failed ? { failed: true } : {}),
		};
		this.records.push(pair);
		if (this.records.length > LOOP_DETECT_WINDOW) this.records.shift();
		if (failed) {
			const cycle = failedCycle(this.records);
			if (cycle) return cycle;
		}
		let count = 0;
		for (const r of this.records) {
			if (r.argsHash === pair.argsHash && r.resultHash === pair.resultHash) count++;
		}
		if (count >= LOOP_DETECT_CUT) return { action: "cut", count };
		const key = `${pair.argsHash}:${pair.resultHash}`;
		if (count >= LOOP_DETECT_WARN && !this.warned.has(key)) {
			this.warned.add(key);
			return { action: "warn", count };
		}
		return { action: "none", count };
	}
}
