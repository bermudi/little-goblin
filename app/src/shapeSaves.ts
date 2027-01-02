import { describe } from "./describe.ts";
import { newHistorySegment } from "./routing.ts";
import type { ShapeValues } from "./shapeFrame.ts";

export const SAVE_PAUSE_MS = 250;
export const KEEPALIVE_BODY_MAX = 60_000;
export const KEEPALIVE_TOTAL_MAX = 64_000;

export interface ShapeSaveBody {
	saved: ShapeValues;
	createdAt: string;
	screen: string;
	seq: number;
}

export interface ShapeSaveNotes {
	saveError: string | null;
	tooBig: string | null;
}

export type ShapeSaveSend = (
	body: ShapeSaveBody,
	options: { keepalive: boolean },
) => Promise<{ savedVersion: number }>;

export interface ShapeSavesOptions {
	shapeId: string;
	createdAt: string;
	send: ShapeSaveSend;
	onRead?: () => void;
	onMissing?: () => void;
	onNotes?: (notes: ShapeSaveNotes) => void;
	onSaved?: (savedVersion: number) => void;
}

interface ActiveSave {
	taps: ShapeValues[];
	keepalive: boolean;
}

function merged(taps: ShapeValues[]): ShapeValues {
	const out: ShapeValues = {};
	for (const tap of taps) Object.assign(out, tap);
	return out;
}

function withoutReplaced(taps: ShapeValues[]): ShapeValues[] {
	const later = new Set<string>();
	const out: ShapeValues[] = [];
	for (const tap of taps.toReversed()) {
		const kept = Object.entries(tap).filter(([key]) => !later.has(key));
		for (const [key] of kept) later.add(key);
		if (kept.length > 0) out.push(Object.fromEntries(kept));
	}
	return out.reverse();
}

function withoutStale(taps: ShapeValues[]): ShapeValues[] {
	const later = new Set<string>();
	return taps
		.toReversed()
		.filter((tap) => {
			const keys = Object.keys(tap);
			const latest = keys.some((key) => !later.has(key));
			for (const key of keys) later.add(key);
			return latest;
		})
		.reverse();
}

function statusOf(err: unknown): number | null {
	if (typeof err !== "object" || err === null) return null;
	const value: unknown = Reflect.get(err, "status");
	return typeof value === "number" ? value : null;
}

export class ShapeSaves {
	readonly createdAt: string;

	private readonly shapeId: string;
	private readonly screen = newHistorySegment();
	private readonly send: ShapeSaveSend;
	private readonly onRead: (() => void) | undefined;
	private readonly onMissing: (() => void) | undefined;
	private readonly onNotes: ((notes: ShapeSaveNotes) => void) | undefined;
	private readonly onSaved: ((savedVersion: number) => void) | undefined;
	private readonly encoder = new TextEncoder();
	private pending: ShapeValues[] = [];
	private split: ShapeValues[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private seq = 0;
	private normalBusy = false;
	private keepaliveBytes = 0;
	private active: ActiveSave[] = [];
	private generation = 0;
	private disposed = false;
	private error: string | null = null;
	private big: string | null = null;

	constructor(options: ShapeSavesOptions) {
		this.shapeId = options.shapeId;
		this.createdAt = options.createdAt;
		this.send = options.send;
		this.onRead = options.onRead;
		this.onMissing = options.onMissing;
		this.onNotes = options.onNotes;
		this.onSaved = options.onSaved;
	}

	saveError(): string | null {
		return this.error;
	}

	tooBig(): string | null {
		return this.big;
	}

	overlay(): ShapeValues {
		return merged([...this.active.flatMap((save) => save.taps), ...this.split, ...this.pending]);
	}

	dismissTooBig(): void {
		if (this.big === null) return;
		this.big = null;
		this.notify();
	}

	tap(patch: ShapeValues): void {
		if (this.disposed) return;
		this.pending = withoutStale([...this.pending, patch]);
		if (this.timer === undefined) {
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.pump();
			}, SAVE_PAUSE_MS);
		}
	}

	retry(): void {
		if (this.disposed) return;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pump();
	}

	leave(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const jobs = this.split.map((tap) => [tap]);
		if (this.pending.length > 0) {
			if (jobs.length > 0) jobs.push(...this.pending.map((tap) => [tap]));
			else jobs.push(this.pending);
		}
		const cutOff = this.active.filter((save) => !save.keepalive).flatMap((save) => save.taps);
		this.split = [];
		this.pending = [];
		this.sendSmall(cutOff, jobs);
		for (const job of jobs) this.startSend(job, true);
	}

	drop(): void {
		this.clearQueue();
		this.generation += 1;
		this.error = null;
		this.big = null;
		this.notify();
	}

	dispose(): void {
		this.leave();
		this.disposed = true;
	}

	private clearQueue(): void {
		this.pending = [];
		this.split = [];
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.active = [];
		this.normalBusy = false;
	}

	private notify(): void {
		if (this.disposed) return;
		this.onNotes?.({ saveError: this.error, tooBig: this.big });
	}

	private setError(message: string | null): void {
		if (this.error === message) return;
		this.error = message;
		this.notify();
	}

	private setBig(reason: string): void {
		this.big = reason;
		this.notify();
	}

	private room(): number {
		return Math.min(KEEPALIVE_BODY_MAX, KEEPALIVE_TOTAL_MAX - this.keepaliveBytes);
	}

	private bytesOf(value: unknown): number {
		return this.encoder.encode(JSON.stringify(value)).byteLength;
	}

	private bodyFor(patch: ShapeValues, seq: number): ShapeSaveBody {
		return { saved: patch, createdAt: this.createdAt, screen: this.screen, seq };
	}

	private sendSmall(cutOff: ShapeValues[], jobs: ShapeValues[][]): void {
		const total = jobs.reduce((sum, job) => sum + this.bytesOf(this.bodyFor(merged(job), this.seq)), 0);
		const room = this.room();
		const taps = total <= room ? cutOff : [...cutOff, ...jobs.flat()];
		const fits: ShapeValues[] = [];
		let used = this.bytesOf(this.bodyFor({}, this.seq)) + 20;
		const sized = withoutReplaced(taps)
			.map((tap) => ({ tap, bytes: this.bytesOf(tap) }))
			.sort((a, b) => a.bytes - b.bytes);
		for (const { tap, bytes } of sized) {
			used += bytes;
			if (used > room) break;
			fits.push(tap);
		}
		if (fits.length === 0) return;
		const seq = ++this.seq;
		const body = this.bodyFor(merged(fits), seq);
		const bytes = this.bytesOf(body);
		this.keepaliveBytes += bytes;
		void (async () => this.send(body, { keepalive: true }))()
			.catch((err: unknown) => {
				console.error("shape save failed", { shape: this.shapeId, seq, status: statusOf(err) }, err);
			})
			.finally(() => {
				this.keepaliveBytes -= bytes;
			});
	}

	private startSend(taps: ShapeValues[], forced: boolean): void {
		const seq = ++this.seq;
		const body = this.bodyFor(merged(taps), seq);
		const bytes = this.bytesOf(body);
		const keepalive = bytes <= this.room();
		const reserved = keepalive ? bytes : 0;
		this.keepaliveBytes += reserved;
		if (!forced) this.normalBusy = true;
		const save: ActiveSave = { taps, keepalive };
		this.active.push(save);
		const generation = this.generation;
		void (async () => this.send(body, { keepalive }))().then(
			(result) => {
				this.keepaliveBytes -= reserved;
				const index = this.active.indexOf(save);
				if (index >= 0) this.active.splice(index, 1);
				if (generation !== this.generation || this.disposed) return;
				if (!forced) this.normalBusy = false;
				this.setError(null);
				this.onSaved?.(result.savedVersion);
				this.pump();
			},
			(err: unknown) => {
				this.keepaliveBytes -= reserved;
				const index = this.active.indexOf(save);
				if (index >= 0) this.active.splice(index, 1);
				const status = statusOf(err);
				console.error("shape save failed", { shape: this.shapeId, seq, status }, err);
				if (generation !== this.generation || this.disposed) return;
				if (!forced) this.normalBusy = false;
				this.failed(taps, err);
			},
		);
	}

	private pump(): void {
		if (this.disposed || this.normalBusy) return;
		const next = this.split.shift();
		if (next !== undefined) {
			this.startSend([next], false);
			return;
		}
		if (this.timer !== undefined) return;
		if (this.pending.length === 0) return;
		const taps = this.pending;
		this.pending = [];
		this.startSend(taps, false);
	}

	private failed(taps: ShapeValues[], err: unknown): void {
		const status = statusOf(err);
		if (status === 404) {
			this.clearQueue();
			this.generation += 1;
			this.error = null;
			this.big = null;
			this.notify();
			this.onMissing?.();
			return;
		}
		const message = describe(err);
		if (status === 413) {
			if (taps.length > 1) {
				this.split.push(...taps);
				this.setError(null);
				this.pump();
				return;
			}
			const entries = Object.entries(merged(taps));
			if (entries.length > 1) {
				const ordered = [
					...entries.filter(([, value]) => value === null),
					...entries.filter(([, value]) => value !== null),
				];
				this.split.unshift(...ordered.map(([key, value]) => ({ [key]: value })));
				this.setError(null);
				this.pump();
				return;
			}
			if (entries.length === 1) {
				this.setBig(message);
				this.setError(null);
				this.onRead?.();
				this.pump();
				return;
			}
		}
		this.pending = withoutStale([...taps, ...this.split, ...this.pending]);
		this.split = [];
		this.setError(message);
	}
}
