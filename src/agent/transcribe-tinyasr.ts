import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { durableWriteBytes } from "../durable.ts";
import { paths } from "../home-layout.ts";
import { log } from "../log.ts";
import { errorMessage } from "../narrow.ts";
import { sleep } from "../timing.ts";
import {
	TINYASR_ARTIFACTS,
	TINYASR_LID_CANDIDATES,
	TINYASR_MODELS,
	tinyasrModelUrl,
	tinyasrRoute,
} from "../tinyasr-catalog.ts";
import type { EngineDeps, EngineTranscript, SpeechEngine } from "./transcribe.ts";
import { readCapped } from "./tools/web.ts";

const ARTIFACT_CAP = 64 * 1024 * 1024;
const ARTIFACT_TIMEOUT_MS = 300_000;
const PAD_SAMPLES = 16_000;
const PUSH_CHUNK_SAMPLES = 80_000;
const TINYASR_SEGMENT_SECONDS = 840;
const DETECT_WINDOW_SECONDS = 300;
const DETECT_OVERLAP_SECONDS = 5;
const ERROR_BUFFER = 512;
const WORD_CHUNK_LIMIT = 1_000_000;

export interface TinyAsrCfg {
	language?: string | undefined;
	keywords?: string[] | undefined;
}

export interface TinyAsrRuntimeSession {
	detectLanguage(input: {
		vad: Uint8Array;
		lid: Uint8Array;
		pcm: Float32Array;
		candidates: string;
	}): string | null;
	transcribe(input: {
		vad: Uint8Array;
		para: Uint8Array;
		model: Uint8Array;
		pcmChunks: () => AsyncIterable<Float32Array>;
		language: string;
		keywords: readonly string[];
	}): Promise<string> | string;
}

export type TinyAsrRuntimeFactory = (wasm: Uint8Array) => TinyAsrRuntimeSession;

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

interface WavInfo {
	dataOffset: number;
	dataLength: number;
}

function readFully(fd: number, target: Uint8Array, position: number, path: string): void {
	let done = 0;
	while (done < target.length) {
		const got = readSync(fd, target, done, target.length - done, position + done);
		if (got <= 0) throw new Error(`tinyasr: ${path}: truncated wav data`);
		done += got;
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

function samplesFromBytes(bytes: Uint8Array): Float32Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const count = Math.floor(bytes.byteLength / 2);
	const pcm = new Float32Array(count);
	for (let i = 0; i < count; i++) pcm[i] = view.getInt16(i * 2, true) / 32_768;
	return pcm;
}

function readPcmWindow(
	path: string,
	info: WavInfo,
	startSample: number,
	maxSamples: number,
): Float32Array {
	const totalSamples = Math.floor(info.dataLength / 2);
	const count = Math.max(0, Math.min(totalSamples - startSample, maxSamples));
	const bytes = Buffer.allocUnsafeSlow(count * 2);
	if (count > 0) {
		const fd = openSync(path, "r");
		try {
			readFully(fd, bytes, info.dataOffset + startSample * 2, path);
		} finally {
			closeSync(fd);
		}
	}
	return samplesFromBytes(bytes);
}

function padPcm(pcm: Float32Array): Float32Array {
	const padded = new Float32Array(pcm.length + PAD_SAMPLES * 2);
	padded.set(pcm, PAD_SAMPLES);
	return padded;
}

async function* pcmChunks(path: string, info: WavInfo): AsyncGenerator<Float32Array> {
	const totalSamples = Math.floor(info.dataLength / 2);
	const firstCount = Math.min(totalSamples, PUSH_CHUNK_SAMPLES);
	const first = new Float32Array(PAD_SAMPLES + firstCount);
	const fd = openSync(path, "r");
	try {
		let position = 0;
		if (firstCount > 0) {
			const bytes = Buffer.allocUnsafeSlow(firstCount * 2);
			readFully(fd, bytes, info.dataOffset, path);
			first.set(samplesFromBytes(bytes), PAD_SAMPLES);
			position = firstCount;
		}
		yield first;
		while (position < totalSamples) {
			const count = Math.min(PUSH_CHUNK_SAMPLES, totalSamples - position);
			const bytes = Buffer.allocUnsafeSlow(count * 2);
			readFully(fd, bytes, info.dataOffset + position * 2, path);
			yield samplesFromBytes(bytes);
			position += count;
		}
	} finally {
		closeSync(fd);
	}
	yield new Float32Array(PAD_SAMPLES);
}

interface WasmExports {
	memory: WebAssembly.Memory;
	tinyasr_alloc(n: number): number;
	tinyasr_dealloc(p: number, n: number): void;
	tinyasr_load(
		asr: number,
		asrLen: number,
		vad: number,
		vadLen: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_free(m: number): void;
	tinyasr_set_para(
		m: number,
		para: number,
		paraLen: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_file_new(
		m: number,
		lang: number,
		beam: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_file_set_context(
		f: number,
		title: number,
		description: number,
		caption: number,
		score: number,
	): void;
	tinyasr_file_push(f: number, pcm: number, n: number): void;
	tinyasr_file_finish(f: number): void;
	tinyasr_file_next(f: number): number;
	tinyasr_file_free(f: number): void;
	tinylid_alloc(n: number): number;
	tinylid_dealloc(p: number, n: number): void;
	tinylid_load(p: number, n: number): number;
	tinylid_free(m: number): void;
	tinylid_set_vad(m: number, p: number, n: number): number;
	tinylid_detect(
		m: number,
		pcm: number,
		n: number,
		candidates: number,
		langOut: number,
		langLen: number,
		pOut: number,
	): number;
}

const wordSchema = z.object({
	text: z.string(),
	start: z.number(),
	end: z.number(),
	join: z.boolean().optional(),
});
const wordsSchema = z.array(wordSchema);
type OutputWord = z.infer<typeof wordSchema>;

function parseWords(json: string): OutputWord[] {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		throw new Error(`tinyasr: transcript output is not JSON — ${json.slice(0, 300)}`);
	}
	const parsed = wordsSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(`tinyasr: unexpected transcript output — ${json.slice(0, 300)}`);
	}
	return parsed.data;
}

function joinWords(words: readonly OutputWord[]): string {
	let out = "";
	for (const [i, word] of words.entries()) {
		if (word.text === "\n" || word.text === "\n\n") {
			out += word.text;
			continue;
		}
		if (i > 0 && !word.join) out += " ";
		out += word.text;
	}
	return out;
}

function wasmRuntime(wasm: Uint8Array): TinyAsrRuntimeSession {
	let ex: WasmExports;
	try {
		const module = new WebAssembly.Module(wasm);
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pinned tinyasr wasm ABI, checked by digest
		ex = new WebAssembly.Instance(module, {
			env: { now: () => performance.now() / 1000 },
		}).exports as unknown as WasmExports;
	} catch (err) {
		throw new Error(`tinyasr: could not start wasm runtime — ${errorMessage(err)}`);
	}
	const mem = (): Uint8Array => new Uint8Array(ex.memory.buffer);
	const readCString = (ptr: number, limit = WORD_CHUNK_LIMIT): string => {
		if (ptr === 0) return "";
		const m = mem();
		const end = Math.min(m.length, ptr + limit);
		let i = ptr;
		while (i < end && m[i] !== 0) i++;
		return new TextDecoder().decode(m.subarray(ptr, i));
	};
	const putBytes = (bytes: Uint8Array): readonly [number, number] => {
		const ptr = ex.tinyasr_alloc(bytes.length);
		mem().set(bytes, ptr);
		return [ptr, bytes.length] as const;
	};
	const putCString = (text: string): readonly [number, number] => {
		const bytes = new TextEncoder().encode(`${text}\0`);
		return putBytes(bytes);
	};
	const putLidBytes = (bytes: Uint8Array): readonly [number, number] => {
		const ptr = ex.tinylid_alloc(bytes.length);
		mem().set(bytes, ptr);
		return [ptr, bytes.length] as const;
	};
	const free = (buf: readonly [number, number]): void => {
		ex.tinyasr_dealloc(buf[0], buf[1]);
	};
	const freeLid = (buf: readonly [number, number]): void => {
		ex.tinylid_dealloc(buf[0], buf[1]);
	};
	const errorText = (err: number): string => readCString(err, ERROR_BUFFER);

	return {
		detectLanguage: ({ vad, lid, pcm, candidates }) => {
			const lidBuf = putLidBytes(lid);
			let lm = 0;
			try {
				lm = ex.tinylid_load(lidBuf[0], lidBuf[1]);
			} finally {
				freeLid(lidBuf);
			}
			if (lm === 0) throw new Error("tinyasr: could not load language detector");
			try {
				const vadBuf = putLidBytes(vad);
				let vadOk: number;
				try {
					vadOk = ex.tinylid_set_vad(lm, vadBuf[0], vadBuf[1]);
				} finally {
					freeLid(vadBuf);
				}
				if (vadOk !== 0) throw new Error("tinyasr: language detector rejected VAD");
				const pcmPtr = ex.tinyasr_alloc(pcm.length * 4);
				let cand: readonly [number, number] = [0, 0];
				let outPtr = 0;
				try {
					new Float32Array(ex.memory.buffer, pcmPtr, pcm.length).set(pcm);
					cand = putCString(candidates);
					outPtr = ex.tinyasr_alloc(32);
					mem()[outPtr] = 0;
					const rc = ex.tinylid_detect(
						lm,
						pcmPtr,
						pcm.length,
						cand[0],
						outPtr,
						32,
						0,
					);
					if (rc === 0) return null;
					if (rc !== 1) throw new Error("tinyasr: language detection failed");
					const lang = readCString(outPtr, 32);
					return lang === "" ? null : lang;
				} finally {
					if (cand[1] > 0) free(cand);
					if (outPtr !== 0) ex.tinyasr_dealloc(outPtr, 32);
					ex.tinyasr_dealloc(pcmPtr, pcm.length * 4);
				}
			} finally {
				ex.tinylid_free(lm);
			}
		},
		transcribe: async ({ vad, para, model, pcmChunks, language, keywords }) => {
			const err = ex.tinyasr_alloc(ERROR_BUFFER);
			let m = 0;
			let f = 0;
			try {
				const modelBuf = putBytes(model);
				const vadBuf = putBytes(vad);
				try {
					mem()[err] = 0;
					m = ex.tinyasr_load(
						modelBuf[0],
						modelBuf[1],
						vadBuf[0],
						vadBuf[1],
						err,
						ERROR_BUFFER,
					);
				} finally {
					free(modelBuf);
					free(vadBuf);
				}
				if (m === 0) throw new Error(`tinyasr: could not load model — ${errorText(err)}`);
				const paraBuf = putBytes(para);
				let paraOk: number;
				try {
					mem()[err] = 0;
					paraOk = ex.tinyasr_set_para(m, paraBuf[0], paraBuf[1], err, ERROR_BUFFER);
				} finally {
					free(paraBuf);
				}
				if (paraOk === 0) throw new Error(`tinyasr: paragraph model rejected — ${errorText(err)}`);
				const langBuf = putCString(language);
				try {
					mem()[err] = 0;
					f = ex.tinyasr_file_new(m, langBuf[0], 4, err, ERROR_BUFFER);
				} finally {
					free(langBuf);
				}
				if (f === 0) throw new Error(`tinyasr: could not start transcription — ${errorText(err)}`);
				if (keywords.length > 0) {
					const kwBuf = putCString(keywords.join(" "));
					try {
						ex.tinyasr_file_set_context(f, kwBuf[0], 0, 0, 0);
					} finally {
						free(kwBuf);
					}
				}
				const words: OutputWord[] = [];
				for await (const chunk of pcmChunks()) {
					if (chunk.length === 0) continue;
					const pcmPtr = ex.tinyasr_alloc(chunk.length * 4);
					try {
						new Float32Array(ex.memory.buffer, pcmPtr, chunk.length).set(chunk);
						ex.tinyasr_file_push(f, pcmPtr, chunk.length);
					} finally {
						ex.tinyasr_dealloc(pcmPtr, chunk.length * 4);
					}
					await sleep(1);
				}
				ex.tinyasr_file_finish(f);
				for (;;) {
					const ptr = ex.tinyasr_file_next(f);
					if (ptr === 0) break;
					words.push(...parseWords(readCString(ptr)));
					await sleep(1);
				}
				return joinWords(words);
			} finally {
				if (f !== 0) ex.tinyasr_file_free(f);
				if (m !== 0) ex.tinyasr_free(m);
				ex.tinyasr_dealloc(err, ERROR_BUFFER);
			}
		},
	};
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
			const runtime = (deps.runtime ?? wasmRuntime)(wasm);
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
					detected = runtime.detectLanguage({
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
				language: route.code,
				keywords,
			});
			return { text, language: route.code };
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
