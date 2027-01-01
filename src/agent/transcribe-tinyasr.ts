import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { durableWriteBytes } from "../durable.ts";
import { paths } from "../home-layout.ts";
import { log } from "../log.ts";
import { errorMessage } from "../narrow.ts";
import {
	TINYASR_ARTIFACTS,
	TINYASR_LID_CANDIDATES,
	TINYASR_MODELS,
	tinyasrModelUrl,
	tinyasrRoute,
} from "../tinyasr-catalog.ts";
import type { EngineDeps, EngineTranscript, SpeechEngine } from "./transcribe.ts";
import { readCapped } from "./tools/web.ts";
import type { WavInfo } from "./transcribe-tinyasr-audio.ts";
import { padPcm, pcmChunks, readFully, readPcmWindow } from "./transcribe-tinyasr-audio.ts";
import type { TinyAsrRuntimeFactory } from "./transcribe-tinyasr-runtime.ts";
import { workerRuntime } from "./transcribe-tinyasr-worker.ts";

export type {
	TinyAsrRuntimeFactory,
	TinyAsrRuntimeSession,
} from "./transcribe-tinyasr-runtime.ts";

const ARTIFACT_CAP = 64 * 1024 * 1024;
const ARTIFACT_TIMEOUT_MS = 300_000;
const TINYASR_SEGMENT_SECONDS = 840;
const DETECT_WINDOW_SECONDS = 300;
const DETECT_OVERLAP_SECONDS = 5;

export interface TinyAsrCfg {
	language?: string | undefined;
	keywords?: string[] | undefined;
}

export interface TinyAsrDeps extends Omit<EngineDeps, "fetchFn"> {
	fetchFn?: typeof fetch;
	cacheDir?: string;
	digests?: Record<string, string>;
	runtime?: TinyAsrRuntimeFactory;
}

interface FetchedArtifact {
	file: string;
	sha256: string;
	url: string;
}

const MODELS_BY_FILE = new Map(TINYASR_MODELS.map((model) => [model.file, model] as const));
const artifactMemo = new Map<string, Promise<Uint8Array>>();

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function ensureArtifact(meta: FetchedArtifact, deps: TinyAsrDeps): Promise<Uint8Array> {
	const cacheDir = deps.cacheDir ?? paths.tinyasrCache();
	const expected = deps.digests?.[meta.file] ?? meta.sha256;
	const dest = join(cacheDir, meta.file);
	const key = `${dest}|${meta.url}|${expected}`;
	const memoized = artifactMemo.get(key);
	if (memoized !== undefined) return memoized;
	const work = (async (): Promise<Uint8Array> => {
		if (existsSync(dest)) {
			const cached = new Uint8Array(readFileSync(dest));
			const got = sha256Hex(cached);
			if (got !== expected) {
				throw new Error(
					`tinyasr: digest mismatch for ${dest} (wanted ${expected.slice(0, 16)}…, got ${got.slice(0, 16)}…) — trash the cached file to re-fetch`,
				);
			}
			log.debug("tinyasr artifact cached ok", { dest, bytes: cached.length });
			return cached;
		}
		const fetchFn = deps.fetchFn ?? fetch;
		log.info("tinyasr artifact fetching", { url: meta.url, dest });
		let res: Response;
		try {
			res = await fetchFn(meta.url, {
				redirect: "follow",
				signal: AbortSignal.timeout(ARTIFACT_TIMEOUT_MS),
			});
		} catch (err) {
			throw new Error(`tinyasr: artifact download failed (${meta.url}) — ${errorMessage(err)}`);
		}
		if (!res.ok) throw new Error(`tinyasr: artifact download HTTP ${res.status} (${meta.url})`);
		const declared = res.headers.get("content-length");
		if (declared !== null && Number(declared) > ARTIFACT_CAP) {
			throw new Error(`tinyasr: artifact ${meta.url} declares ${declared} bytes — not the pinned file`);
		}
		const { tooLarge, bytes } = await readCapped(res.body, ARTIFACT_CAP);
		if (tooLarge) {
			throw new Error(`tinyasr: artifact download over ${ARTIFACT_CAP} bytes — not the pinned file`);
		}
		const got = sha256Hex(bytes);
		if (got !== expected) {
			throw new Error(
				`tinyasr: digest mismatch for ${dest} (wanted ${expected.slice(0, 16)}…, got ${got.slice(0, 16)}…) — upstream drift; clear the cache and retry`,
			);
		}
		mkdirSync(dirname(dest), { recursive: true });
		durableWriteBytes(dest, bytes, 0o644);
		log.info("tinyasr artifact fetched", { dest, bytes: bytes.length });
		return bytes;
	})();
	artifactMemo.set(key, work);
	const clearMemo = (): void => {
		if (artifactMemo.get(key) === work) artifactMemo.delete(key);
	};
	void work.then(clearMemo, clearMemo);
	return work;
}

async function gunzipArtifact(meta: FetchedArtifact, deps: TinyAsrDeps): Promise<Uint8Array> {
	const raw = await ensureArtifact(meta, deps);
	try {
		return new Uint8Array(gunzipSync(raw));
	} catch (err) {
		throw new Error(`tinyasr: could not decompress ${meta.file} — ${errorMessage(err)}`);
	}
}

function readAt(fd: number, path: string, position: number, length: number): Buffer {
	const buf = Buffer.allocUnsafeSlow(length);
	readFully(fd, buf, position, path);
	return buf;
}

function readWavInfo(path: string): WavInfo {
	const fd = openSync(path, "r");
	try {
		const fileSize = fstatSync(fd).size;
		if (fileSize < 12) throw new Error(`tinyasr: ${path}: not a RIFF/WAVE file`);
		const head = readAt(fd, path, 0, 12);
		if (head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") {
			throw new Error(`tinyasr: ${path}: not a RIFF/WAVE file`);
		}
		let off = 12;
		let fmtOk = false;
		let dataOffset = -1;
		let dataLength = 0;
		while (off + 8 <= fileSize) {
			const header = readAt(fd, path, off, 8);
			const id = header.toString("latin1", 0, 4);
			const size = header.readUInt32LE(4);
			const body = off + 8;
			if (id === "fmt ") {
				if (size < 16 || body + 16 > fileSize) {
					throw new Error(`tinyasr: ${path}: truncated wav header`);
				}
				const fmt = readAt(fd, path, body, 16);
				const format = fmt.readUInt16LE(0);
				const channels = fmt.readUInt16LE(2);
				const rate = fmt.readUInt32LE(4);
				const bits = fmt.readUInt16LE(14);
				if (format !== 1 || channels !== 1 || rate !== 16_000 || bits !== 16) {
					throw new Error(
						`tinyasr: ${path}: expected 16 kHz mono 16-bit PCM wav (got format ${format}, ${channels} channel(s), ${rate} Hz, ${bits}-bit)`,
					);
				}
				fmtOk = true;
			} else if (id === "data") {
				if (body + size > fileSize) throw new Error(`tinyasr: ${path}: truncated wav data`);
				dataOffset = body;
				dataLength = size;
				if (fmtOk) break;
			}
			off = body + size + (size & 1);
		}
		if (!fmtOk) throw new Error(`tinyasr: ${path}: wav has no fmt chunk`);
		if (dataOffset < 0) throw new Error(`tinyasr: ${path}: wav has no data chunk`);
		return { dataOffset, dataLength };
	} finally {
		closeSync(fd);
	}
}

export function tinyasrEngine(cfg: TinyAsrCfg, deps: TinyAsrDeps = {}): SpeechEngine {
	const pinned = cfg.language === undefined ? undefined : tinyasrRoute(cfg.language);
	if (cfg.language !== undefined && pinned === undefined) {
		throw new Error(`tinyasr: language "${cfg.language}" is not in its set (omit it for auto-detect)`);
	}
	const keywords = cfg.keywords ?? [];
	return {
		id: "tinyasr",
		limits: { maxSeconds: TINYASR_SEGMENT_SECONDS },
		prep: { container: "wav", sampleRateHz: 16_000, mono: true },
		transcribe: async (file): Promise<EngineTranscript> => {
			const wav = readWavInfo(file.path);
			const wasm = await ensureArtifact(TINYASR_ARTIFACTS.wasm, deps);
			const vad = await gunzipArtifact(TINYASR_ARTIFACTS.vad, deps);
			const runtime = (deps.runtime ?? workerRuntime)(wasm);
			try {
				let route = pinned;
				if (route === undefined) {
					const lid = await gunzipArtifact(TINYASR_ARTIFACTS.lid, deps);
					const totalSamples = Math.floor(wav.dataLength / 2);
					const windowSamples = DETECT_WINDOW_SECONDS * 16_000;
					const stepSamples = windowSamples - DETECT_OVERLAP_SECONDS * 16_000;
					let detected: string | null = null;
					for (let start = 0; ; start += stepSamples) {
						const pcm = padPcm(
							readPcmWindow(file.path, wav, start, windowSamples),
						);
						detected = await runtime.detectLanguage({
							vad,
							lid,
							pcm,
							candidates: TINYASR_LID_CANDIDATES,
						});
						if (detected !== null || start + windowSamples >= totalSamples) break;
					}
					if (detected === null) return { text: "" };
					const next = tinyasrRoute(detected);
					if (next === undefined) {
						throw new Error(`tinyasr: detected language "${detected}" has no model`);
					}
					route = next;
					log.debug("tinyasr language detected", {
						file: file.filename,
						language: detected,
					});
				}
				const meta = MODELS_BY_FILE.get(route.model);
				if (meta === undefined) throw new Error(`tinyasr: missing model ${route.model}`);
				const para = await gunzipArtifact(TINYASR_ARTIFACTS.para, deps);
				const model = await gunzipArtifact(
					{ file: meta.file, sha256: meta.sha256, url: tinyasrModelUrl(meta.file) },
					deps,
				);
				const text = await runtime.transcribe({
					vad,
					para,
					model,
					pcmChunks: () => pcmChunks(file.path, wav),
					path: file.path,
					wav,
					language: route.code,
					keywords,
				});
				return { text, language: route.code };
			} finally {
				await runtime.close?.();
			}
		},
	};
}

export function tinyasrArtifactPresence(): {
	wasm: boolean;
	lid: boolean;
	models: number;
} {
	const dir = paths.tinyasrCache();
	let files: string[] = [];
	try {
		files = readdirSync(dir);
	} catch {
		files = [];
	}
	return {
		wasm: files.includes(TINYASR_ARTIFACTS.wasm.file),
		lid: files.includes(TINYASR_ARTIFACTS.lid.file),
		models: files.filter((file) => file.endsWith(".tzf.gz")).length,
	};
}
