import { useSyncExternalStore } from "react";
import { synthesize } from "./api.ts";
import type { SpeechSource } from "./api.ts";

export const SPEECH_RATES: readonly number[] = [1, 1.25, 1.5, 1.75, 2];
const RATE_KEY = "goblin.speech.rate";
const SEEK_STEP = 10;
const METADATA_TIMEOUT_MS = 10_000;
const AUDIO_EXT = /\.(?:ogg|oga|opus|mp3|wav|m4a|webm|aac|flac)$/i;
const STORED_PREFIX = /^(app|file|voice|artifact|img)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}-/;

export function shownName(stored: string): string {
	return stored.replace(STORED_PREFIX, "");
}

export function trackTitle(filename: string): string {
	return shownName(filename).replace(AUDIO_EXT, "").replaceAll("_", " ");
}

export type PlayerTrack = { key: string; title: string; load: () => Promise<Blob[]> };

export type PlayerState =
	| { phase: "closed" }
	| { phase: "loading"; key: string; title: string }
	| {
			phase: "open";
			key: string;
			title: string;
			playing: boolean;
			position: number;
			duration: number;
			rate: number;
			error: string | null;
	  }
	| { phase: "failed"; key: string; title: string; error: string };

const b64Bytes = (b64: string): Uint8Array<ArrayBuffer> => {
	const bin = atob(b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
};

export function tfmt(seconds: number): string {
	const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function mediaErrText(code: number, part: number, parts: number): string {
	const where = parts > 1 ? ` at part ${part + 1}/${parts}` : "";
	if (code === 4) return `Couldn't play this${where}. The file is damaged, or this browser can't play its format.`;
	return `Couldn't play this${where} (media error ${code}).`;
}

function detach(el: HTMLAudioElement): void {
	el.onended = null;
	el.onerror = null;
	el.ontimeupdate = null;
}

function loadedDuration(el: HTMLAudioElement, single: boolean): Promise<number> {
	return new Promise((resolve, reject) => {
		const value = (): number | null => {
			if (Number.isFinite(el.duration) && el.duration > 0) return el.duration;
			if (single) return Infinity;
			return null;
		};
		const settled = (loaded: boolean) => {
			if (loaded) {
				const d = value();
				if (d !== null) {
					resolve(d);
					return;
				}
			}
			reject(
				new Error(mediaErrText(el.error?.code ?? 0, 0, 1)),
			);
		};
		if (Number.isFinite(el.duration) && el.duration > 0) {
			resolve(el.duration);
			return;
		}
		const timer = setTimeout(() => {
			el.onloadedmetadata = null;
			el.onerror = null;
			settled(false);
		}, METADATA_TIMEOUT_MS);
		el.onloadedmetadata = () => {
			clearTimeout(timer);
			settled(true);
		};
		el.onerror = () => {
			clearTimeout(timer);
			settled(false);
		};
	});
}

function storedRate(): number {
	try {
		const n = Number(localStorage.getItem(RATE_KEY));
		return SPEECH_RATES.includes(n) ? n : 1;
	} catch {
		return 1;
	}
}

interface Chunk {
	url: string;
	el: HTMLAudioElement;
	start: number;
	duration: number;
}

let state: PlayerState = { phase: "closed" };
const listeners = new Set<() => void>();
let chunks: Chunk[] = [];
let pending: { url: string; el: HTMLAudioElement }[] = [];
let current = -1;
let total = 0;
let pos = 0;
let playing = false;
let rate = 1;
let gen = 0;
let activeKey = "";
let activeTitle = "";

function publish(next: PlayerState): void {
	state = next;
	for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

function release(): void {
	for (const c of chunks) {
		detach(c.el);
		c.el.pause();
		URL.revokeObjectURL(c.url);
	}
	for (const p of pending) {
		p.el.pause();
		URL.revokeObjectURL(p.url);
	}
	chunks = [];
	pending = [];
	current = -1;
	total = 0;
	pos = 0;
	playing = false;
}

function fail(message: string): void {
	release();
	publish({ phase: "failed", key: activeKey, title: activeTitle, error: message });
}

export function stopPlayer(): void {
	gen++;
	release();
	activeKey = "";
	activeTitle = "";
	if (state.phase !== "closed") publish({ phase: "closed" });
}

function resume(el: HTMLAudioElement): void {
	el.play()
		.then(() => {
			if (state.phase !== "open" || chunks[current]?.el !== el) return;
			playing = true;
			publish({ ...state, playing: true, error: null });
		})
		.catch((e: unknown) => {
			if (state.phase !== "open" || chunks[current]?.el !== el) return;
			playing = false;
			if (e instanceof DOMException && e.name === "AbortError") {
				publish({ ...state, playing: false });
				return;
			}
			publish({
				...state,
				playing: false,
				error: e instanceof Error ? `Couldn't play this: ${e.message}` : "Couldn't play this.",
			});
		});
}

function playFrom(t: number, autoplay: boolean): void {
	const list = chunks;
	if (list.length === 0) return;
	const target = Math.min(Math.max(0, t), total - 0.01);
	let i = list.findIndex((c) => target < c.start + c.duration);
	if (i === -1) i = list.length - 1;
	const prev = current;
	if (prev !== i) {
		const old = list[prev];
		if (old) {
			detach(old.el);
			old.el.pause();
		}
		current = i;
	}
	const c = list[i];
	if (c === undefined) return;
	const el = c.el;
	el.onended = () => {
		const next = list[i + 1];
		if (next) playFrom(next.start, true);
		else stopPlayer();
	};
	el.onerror = () => {
		if (el.currentTime > 0) {
			const next = list[i + 1];
			if (next) playFrom(next.start, true);
			else stopPlayer();
		} else {
			const code = el.error?.code ?? 0;
			fail(mediaErrText(code, i, list.length));
		}
	};
	el.ontimeupdate = () => {
		pos = c.start + el.currentTime;
		if (state.phase === "open") publish({ ...state, position: pos });
	};
	el.playbackRate = rate;
	if ("preservesPitch" in el) el.preservesPitch = true;
	el.currentTime = target - c.start;
	pos = target;
	publish({
		phase: "open",
		key: activeKey,
		title: activeTitle,
		playing: autoplay ? playing : false,
		position: target,
		duration: total,
		rate,
		error: state.phase === "open" ? state.error : null,
	});
	if (autoplay) resume(el);
	else {
		el.pause();
		playing = false;
	}
}

export async function playTrack(track: PlayerTrack): Promise<void> {
	const myGen = ++gen;
	release();
	activeKey = track.key;
	activeTitle = track.title;
	rate = storedRate();
	publish({ phase: "loading", key: track.key, title: track.title });
	let parts: { url: string; el: HTMLAudioElement }[] = [];
	try {
		const blobs = await track.load();
		if (gen !== myGen) return;
		parts = blobs.map((blob) => {
			const url = URL.createObjectURL(blob);
			const el = new Audio(url);
			el.preload = "metadata";
			return { url, el };
		});
		pending = parts;
		const single = parts.length === 1;
		const durations = await Promise.all(parts.map((p) => loadedDuration(p.el, single)));
		if (gen !== myGen) {
			for (const p of parts) {
				p.el.pause();
				URL.revokeObjectURL(p.url);
			}
			return;
		}
		pending = [];
		let acc = 0;
		chunks = parts.map((p, i) => {
			const c: Chunk = { url: p.url, el: p.el, start: acc, duration: durations[i] ?? 0 };
			acc += c.duration;
			return c;
		});
		total = acc;
		pos = 0;
		playing = false;
		playFrom(0, true);
	} catch (e) {
		if (gen !== myGen) return;
		release();
		publish({
			phase: "failed",
			key: track.key,
			title: track.title,
			error: e instanceof Error ? e.message : "Couldn't play this.",
		});
	}
}

export function togglePlayer(): void {
	const c = chunks[current];
	if (!c) return;
	if (playing) {
		c.el.pause();
		playing = false;
		if (state.phase === "open") publish({ ...state, playing: false });
	} else {
		resume(c.el);
	}
}

export function seekPlayerTo(t: number): void {
	playFrom(t, playing);
}

export function seekPlayerBy(delta: number): void {
	playFrom(pos + delta, playing);
}

export function cyclePlayerRate(): void {
	const next =
		SPEECH_RATES[(SPEECH_RATES.indexOf(rate) + 1) % SPEECH_RATES.length] ?? 1;
	rate = next;
	const c = chunks[current];
	if (c) c.el.playbackRate = next;
	try {
		localStorage.setItem(RATE_KEY, String(next));
	} catch (error) {
		console.warn("Could not remember the playback speed", error);
	}
	if (state.phase === "open") publish({ ...state, rate: next });
}

export function usePlayer(): PlayerState {
	return useSyncExternalStore(
		subscribe,
		() => state,
		() => state,
	);
}

function statusOf(key: string): "idle" | "loading" | "playing" | "paused" {
	if (state.phase === "closed" || state.key !== key) return "idle";
	if (state.phase === "loading") return "loading";
	if (state.phase === "failed") return "idle";
	return state.playing ? "playing" : "paused";
}

export function usePlayerStatus(key: string): "idle" | "loading" | "playing" | "paused" {
	return useSyncExternalStore(
		subscribe,
		() => statusOf(key),
		() => statusOf(key),
	);
}

export function speechTrackLoad(token: string | null, text: string, source: SpeechSource): () => Promise<Blob[]> {
	return async () => {
		const r = await synthesize(token, text, source);
		return r.chunks.map((b64) => new Blob([b64Bytes(b64)], { type: r.mediaType }));
	};
}

export function PlayerBar() {
	const p = usePlayer();
	if (p.phase === "closed") return null;
	const finite = p.phase === "open" && Number.isFinite(p.duration);
	return (
		<div className="player-bar" role="region" aria-label="Player">
			<div className={p.phase === "open" ? "player-inner" : "player-inner player-simple"}>
				<span className="player-title" title={p.title}>
					{p.title}
				</span>
				{p.phase === "loading" && <span className="player-status">Loading…</span>}
				{p.phase === "failed" && (
					<span className="player-error" role="alert">
						{p.error}
					</span>
				)}
				{p.phase === "open" && (
					<>
						<button
							type="button"
							className="player-back"
							onClick={() => seekPlayerBy(-SEEK_STEP)}
							aria-label="Back 10 seconds"
						>
							«{SEEK_STEP}
						</button>
						<button
							type="button"
							className="player-toggle"
							onClick={() => togglePlayer()}
							aria-label={p.playing ? "Pause" : "Play"}
						>
							{p.playing ? "⏸" : "▶"}
						</button>
						<button
							type="button"
							className="player-forward"
							onClick={() => seekPlayerBy(SEEK_STEP)}
							aria-label="Forward 10 seconds"
						>
							{SEEK_STEP}»
						</button>
						<input
							className="player-slider"
							type="range"
							min={0}
							max={finite ? Math.max(p.duration, 0.1) : 1}
							step={0.1}
							value={finite ? Math.min(p.position, p.duration) : 0}
							disabled={!finite}
							onChange={(e) => seekPlayerTo(Number(e.currentTarget.value))}
							aria-label="Position"
						/>
						<span className="player-time">
							{finite ? `${tfmt(p.position)} / ${tfmt(p.duration)}` : tfmt(p.position)}
						</span>
						<button
							type="button"
							className="player-speed"
							onClick={() => cyclePlayerRate()}
							aria-label="Playback speed"
						>
							{p.rate}×
						</button>
						{p.error !== null && (
							<span className="player-error" role="alert">
								{p.error}
							</span>
						)}
					</>
				)}
				<button
					type="button"
					className="player-close"
					aria-label="Close player"
					onClick={() => stopPlayer()}
				>
					×
				</button>
			</div>
		</div>
	);
}
