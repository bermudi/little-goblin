import { savedTooBig } from "../../src/shape-limits.ts";
import { describe } from "./describe.ts";
import { newHistorySegment } from "./routing.ts";
import type { ShapeValues } from "./shapeFrame.ts";

export const SAVE_PAUSE_MS = 250;
export const KEEPALIVE_BODY_MAX = 60_000;
export const KEEPALIVE_TOTAL_MAX = 64_000;
export const REQUEST_BYTES_MAX = 1024 * 1024;

export interface KeepaliveBudget {
	used: number;
}

const pageBudget: KeepaliveBudget = { used: 0 };

export interface ShapeSaveBody {
	saves: ShapeValues[];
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
) => Promise<{ savedVersion: number; tooBig: string | null }>;

export interface ShapeSavesOptions {
	shapeId: string;
	createdAt: string;
	send: ShapeSaveSend;
	onRead?: () => void;
	onMissing?: () => void;
	onNotes?: (notes: ShapeSaveNotes) => void;
	onSaved?: (savedVersion: number) => void;
	budget?: KeepaliveBudget;
}

interface ActiveSave {
	taps: ShapeValues[];
	seq: number;
	cutOffOnLeave: boolean;
}

function withoutReplaced(taps: ShapeValues[]): ShapeValues[] {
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

	private readonly options: ShapeSavesOptions;
	private readonly screen = newHistorySegment();
	private readonly encoder = new TextEncoder();
	private readonly budget: KeepaliveBudget;
	private pending: ShapeValues[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private seq = 0;
	private normalBusy = false;
	private active: ActiveSave[] = [];
	private generation = 0;
	private disposed = false;
	private error: string | null = null;
	private big: string | null = null;

	constructor(options: ShapeSavesOptions) {
		this.options = options;
		this.createdAt = options.createdAt;
		this.budget = options.budget ?? pageBudget;
	}

	saveError(): string | null {
		return this.error;
	}

	tooBig(): string | null {
		return this.big;
	}

	overlay(): ShapeValues {
		const taps = [...this.active.flatMap((save) => save.taps), ...this.pending];
		return Object.fromEntries(taps.flatMap((tap) => Object.entries(tap)));
	}

	dismissTooBig(): void {
		if (this.big === null) return;
		this.big = null;
		this.notify();
	}

	tap(patch: ShapeValues): void {
		if (this.disposed) return;
		const refusal = savedTooBig(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null)));
		if (refusal !== null) {
			this.dropped(refusal);
			return;
		}
		this.pending = withoutReplaced([...this.pending, patch]);
		if (this.timer === undefined) {
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.pump();
			}, SAVE_PAUSE_MS);
		}
	}

	retry(): void {
		if (this.disposed) return;
		this.stopTimer();
		this.pump();
	}

	leave(): void {
		this.stopTimer();
		for (const save of this.active) {
			if (!save.cutOffOnLeave) continue;
			save.cutOffOnLeave = false;
			this.sendSmallCopy(save.taps, save.seq);
		}
		while (this.pending.length > 0) this.startSend(this.takePending(), true);
	}

	drop(): void {
		this.clearQueue();
		this.notify();
	}

	dispose(): void {
		this.leave();
		this.disposed = true;
	}

	private stopTimer(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private clearQueue(): void {
		this.stopTimer();
		this.pending = [];
		this.active = [];
		this.normalBusy = false;
		this.generation += 1;
		this.error = null;
		this.big = null;
	}

	private notify(): void {
		if (this.disposed) return;
		this.options.onNotes?.({ saveError: this.error, tooBig: this.big });
	}

	private setError(message: string | null): void {
		if (this.error === message) return;
		this.error = message;
		this.notify();
	}

	private dropped(reason: string): void {
		console.warn("shape save too big", { shape: this.options.shapeId, reason });
		this.big = reason;
		this.notify();
		this.options.onRead?.();
	}

	private takePending(): ShapeValues[] {
		let bytes = 0;
		const end = this.pending.findIndex((tap, index) => {
			bytes += this.bytesOf(tap);
			return index > 0 && bytes > REQUEST_BYTES_MAX;
		});
		return this.pending.splice(0, end === -1 ? this.pending.length : end);
	}

	private room(): number {
		return Math.min(KEEPALIVE_BODY_MAX, KEEPALIVE_TOTAL_MAX - this.budget.used);
	}

	private bodyOf(taps: ShapeValues[], seq: number): ShapeSaveBody {
		return { saves: taps, createdAt: this.createdAt, screen: this.screen, seq };
	}

	private bytesOf(value: unknown): number {
		return this.encoder.encode(JSON.stringify(value)).byteLength;
	}

	private async post(body: ShapeSaveBody, keepalive: boolean) {
		const reserved = keepalive ? this.bytesOf(body) : 0;
		this.budget.used += reserved;
		try {
			return await this.options.send(body, { keepalive });
		} catch (err) {
			console.error("shape save failed", { shape: this.options.shapeId, seq: body.seq, status: statusOf(err) }, err);
			throw err;
		} finally {
			this.budget.used -= reserved;
		}
	}

	private sendSmallCopy(taps: ShapeValues[], seq: number): void {
		const room = this.room();
		let used = this.bytesOf(this.bodyOf([], seq));
		const fits = new Set<ShapeValues>();
		const sized = taps.map((tap) => ({ tap, bytes: this.bytesOf(tap) + 1 })).sort((a, b) => a.bytes - b.bytes);
		for (const { tap, bytes } of sized) {
			used += bytes;
			if (used > room) break;
			fits.add(tap);
		}
		if (fits.size === 0) return;
		const body = this.bodyOf(taps.filter((tap) => fits.has(tap)), seq - 1);
		void this.post(body, true).catch(() => undefined);
	}

	private startSend(taps: ShapeValues[], leaving: boolean): void {
		this.seq += 2;
		const body = this.bodyOf(taps, this.seq);
		const keepalive = this.bytesOf(body) <= this.room();
		if (leaving && !keepalive) this.sendSmallCopy(taps, body.seq);
		if (!leaving) this.normalBusy = true;
		const save: ActiveSave = { taps, seq: body.seq, cutOffOnLeave: !keepalive && !leaving };
		this.active.push(save);
		const generation = this.generation;
		const settled = (): boolean => {
			this.active = this.active.filter((other) => other !== save);
			if (generation !== this.generation || this.disposed) return false;
			if (!leaving) this.normalBusy = false;
			return true;
		};
		void this.post(body, keepalive).then(
			(result) => {
				if (!settled()) return;
				this.setError(null);
				this.options.onSaved?.(result.savedVersion);
				if (result.tooBig !== null) this.dropped(result.tooBig);
				this.pump();
			},
			(err: unknown) => {
				if (settled()) this.failed(taps, err);
			},
		);
	}

	private pump(): void {
		if (this.disposed || this.normalBusy || this.timer !== undefined || this.pending.length === 0) return;
		this.startSend(this.takePending(), false);
	}

	private failed(taps: ShapeValues[], err: unknown): void {
		if (statusOf(err) === 404) {
			this.clearQueue();
			this.notify();
			this.options.onMissing?.();
			return;
		}
		this.pending = withoutReplaced([...taps, ...this.pending]);
		this.setError(describe(err));
	}
}
