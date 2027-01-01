import { describe } from "./describe.ts";
import { newHistorySegment } from "./routing.ts";
import type { ShapeValues } from "./shapeFrame.ts";

export const SAVE_PAUSE_MS = 250;
export const KEEPALIVE_BODY_MAX = 60_000;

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

interface SplitKey {
	key: string;
	value: unknown;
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
	private pending: ShapeValues = {};
	private splitKeys: SplitKey[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private seq = 0;
	private normalBusy = false;
	private active: ShapeValues[] = [];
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
		let out: ShapeValues = {};
		for (const entry of this.splitKeys) out = { ...out, [entry.key]: entry.value };
		for (const patch of this.active) out = { ...out, ...patch };
		return { ...out, ...this.pending };
	}

	dismissTooBig(): void {
		if (this.big === null) return;
		this.big = null;
		this.notify();
	}

	tap(patch: ShapeValues): void {
		if (this.disposed) return;
		this.pending = { ...this.pending, ...patch };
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
		const jobs: ShapeValues[] = [];
		for (const entry of this.splitKeys) jobs.push({ [entry.key]: entry.value });
		this.splitKeys = [];
		if (Object.keys(this.pending).length > 0) jobs.push(this.pending);
		this.pending = {};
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
		this.pending = {};
		this.splitKeys = [];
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

	private startSend(patch: ShapeValues, forced: boolean): void {
		const seq = ++this.seq;
		const body: ShapeSaveBody = {
			saved: patch,
			createdAt: this.createdAt,
			screen: this.screen,
			seq,
		};
		const keepalive =
			this.encoder.encode(JSON.stringify(body)).byteLength <= KEEPALIVE_BODY_MAX;
		if (!forced) this.normalBusy = true;
		this.active.push(patch);
		const generation = this.generation;
		void (async () => this.send(body, { keepalive }))().then(
			(result) => {
				const index = this.active.indexOf(patch);
				if (index >= 0) this.active.splice(index, 1);
				if (generation !== this.generation || this.disposed) return;
				if (!forced) this.normalBusy = false;
				this.setError(null);
				this.onSaved?.(result.savedVersion);
				this.pump();
			},
			(err: unknown) => {
				const index = this.active.indexOf(patch);
				if (index >= 0) this.active.splice(index, 1);
				const status = statusOf(err);
				console.error("shape save failed", { shape: this.shapeId, seq, status }, err);
				if (generation !== this.generation || this.disposed) return;
				if (!forced) this.normalBusy = false;
				this.failed(patch, err);
			},
		);
	}

	private pump(): void {
		if (this.disposed || this.normalBusy) return;
		if (this.splitKeys.length > 0) {
			const entry = this.splitKeys.shift();
			if (entry !== undefined) this.startSend({ [entry.key]: entry.value }, false);
			return;
		}
		if (this.timer !== undefined) return;
		if (Object.keys(this.pending).length === 0) return;
		const patch = this.pending;
		this.pending = {};
		this.startSend(patch, false);
	}

	private failed(patch: ShapeValues, err: unknown): void {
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
			const keys = Object.keys(patch);
			if (keys.length > 1) {
				const entries = Object.entries(patch);
				const ordered = [
					...entries.filter(([, value]) => value === null),
					...entries.filter(([, value]) => value !== null),
				];
				this.splitKeys.push(...ordered.map(([key, value]) => ({ key, value })));
				this.setError(null);
				this.pump();
				return;
			}
			if (keys.length === 1) {
				this.setBig(message);
				this.setError(null);
				this.onRead?.();
				this.pump();
				return;
			}
		}
		if (this.splitKeys.length > 0) {
			const rest: ShapeValues = {};
			for (const entry of this.splitKeys) rest[entry.key] = entry.value;
			this.splitKeys = [];
			this.pending = { ...patch, ...rest, ...this.pending };
		} else {
			this.pending = { ...patch, ...this.pending };
		}
		this.setError(message);
	}
}
