import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { TINYASR_LID_CANDIDATES } from "../tinyasr-catalog.ts";
import { tmpDir } from "../testkit.ts";
import {
	tinyasrEngine,
	type TinyAsrDeps,
	type TinyAsrRuntimeFactory,
	type TinyAsrRuntimeSession,
} from "./transcribe-tinyasr.ts";

const auxPayloads = (): Record<string, Uint8Array> => ({
	"tinyasr.wasm": new TextEncoder().encode("fake-wasm"),
	"silero_vad.onnx.gz": new Uint8Array(gzipSync("fake-vad")),
	"tinypar.tpar.gz": new Uint8Array(gzipSync("fake-para")),
	"tinylid.bin.gz": new Uint8Array(gzipSync("fake-lid")),
});

const modelPayload = (file: string): Uint8Array => new Uint8Array(gzipSync(`model:${file}`));

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function digestsFor(payloads: Record<string, Uint8Array>): Record<string, string> {
	return Object.fromEntries(Object.entries(payloads).map(([file, bytes]) => [file, digest(bytes)]));
}

function fixtureFetch(payloads: Record<string, Uint8Array>): {
	fetches: string[];
	fetchFn: typeof fetch;
} {
	const fetches: string[] = [];
	const fetchFn = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		fetches.push(url);
		for (const [file, bytes] of Object.entries(payloads)) {
			if (url.endsWith(`/${file}`)) return new Response(bytes);
		}
		return new Response("missing", { status: 404 });
	}) as unknown as typeof fetch;
	return { fetches, fetchFn };
}

function writeWav(dir: string, sampleRate = 16_000): string {
	const path = join(dir, "seg_0000.wav");
	const samples = Int16Array.from([1000, -1000, 2000, -2000]);
	const buf = Buffer.alloc(44 + samples.length * 2);
	buf.write("RIFF", 0, "latin1");
	buf.writeUInt32LE(36 + samples.length * 2, 4);
	buf.write("WAVE", 8, "latin1");
	buf.write("fmt ", 12, "latin1");
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36, "latin1");
	buf.writeUInt32LE(samples.length * 2, 40);
	for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i]!, 44 + i * 2);
	writeFileSync(path, buf);
	return path;
}

function audioFile(dir: string, sampleRate = 16_000): { path: string; mediaType: string; filename: string } {
	return { path: writeWav(dir, sampleRate), mediaType: "audio/wav", filename: "seg_0000.wav" };
}

interface RuntimeCalls {
	detect: Array<{
		vad: Uint8Array;
		lid: Uint8Array;
		pcm: Float32Array;
		candidates: string;
	}>;
	transcribe: Array<{
		vad: Uint8Array;
		para: Uint8Array;
		model: Uint8Array;
		chunks: Float32Array[];
		language: string;
		keywords: readonly string[];
	}>;
}

function fakeRuntime(opts: {
	detected?: string | null;
	text?: string;
	wasm?: Uint8Array[];
}): { calls: RuntimeCalls; runtime: TinyAsrRuntimeFactory } {
	const calls: RuntimeCalls = { detect: [], transcribe: [] };
	const runtime: TinyAsrRuntimeFactory = (wasm) => {
		opts.wasm?.push(wasm);
		const session: TinyAsrRuntimeSession = {
			detectLanguage(input) {
				calls.detect.push(input);
				if (opts.detected === undefined) throw new Error("detect must not be called");
				return opts.detected;
			},
			async transcribe(input) {
				const chunks: Float32Array[] = [];
				for await (const chunk of input.pcmChunks()) chunks.push(chunk);
				calls.transcribe.push({
					vad: input.vad,
					para: input.para,
					model: input.model,
					language: input.language,
					keywords: input.keywords,
					chunks,
				});
				return opts.text ?? "hola goblin";
			},
		};
		return session;
	};
	return { calls, runtime };
}

function basePayloads(model: string): Record<string, Uint8Array> {
	return { ...auxPayloads(), [model]: modelPayload(model) };
}

describe("tinyasrEngine", () => {
	test("prep is 16 kHz mono wav with 14 minute segments", () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fixtureFetch(payloads).fetchFn,
				runtime: fakeRuntime({}).runtime,
			},
		);
		expect(engine.prep).toEqual({ container: "wav", sampleRateHz: 16_000, mono: true });
		expect(engine.limits).toEqual({ maxSeconds: 840 });
		expect(engine.id).toBe("tinyasr");
	});

	test("a pinned language skips language detection and passes keywords and model", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const fetched = fixtureFetch(payloads);
		const wasmSeen: Uint8Array[] = [];
		const { calls, runtime } = fakeRuntime({ wasm: wasmSeen });
		const engine = tinyasrEngine(
			{ language: "es", keywords: ["goblin", "bermudi"] },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
				runtime,
			},
		);
		const result = await engine.transcribe(audioFile(dir));
		expect(result).toEqual({ text: "hola goblin", language: "es" });
		expect(calls.detect).toHaveLength(0);
		expect(calls.transcribe).toHaveLength(1);
		const call = calls.transcribe[0]!;
		expect(call.language).toBe("es");
		expect(call.keywords).toEqual(["goblin", "bermudi"]);
		expect(call.vad).toEqual(new TextEncoder().encode("fake-vad"));
		expect(call.para).toEqual(new TextEncoder().encode("fake-para"));
		expect(call.model).toEqual(new TextEncoder().encode("model:en-es-it-pt.tzf.gz"));
		expect(wasmSeen).toEqual([auxPayloads()["tinyasr.wasm"]!]);
		const flat = new Float32Array(call.chunks.reduce((sum, chunk) => sum + chunk.length, 0));
		let at = 0;
		for (const chunk of call.chunks) {
			flat.set(chunk, at);
			at += chunk.length;
		}
		expect(flat.length).toBe(4 + 16_000 * 2);
		expect(flat[16_000]).toBeCloseTo(1000 / 32_768);
		expect(fetched.fetches.some((url) => url.endsWith("/tinylid.bin.gz"))).toBe(false);
	});

	test("auto language uses tinylid and fetches only the detected language pack", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = { ...auxPayloads(), "fr-de.tzf.gz": modelPayload("fr-de.tzf.gz") };
		const fetched = fixtureFetch(payloads);
		const { calls, runtime } = fakeRuntime({ detected: "fr" });
		const engine = tinyasrEngine(
			{},
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
				runtime,
			},
		);
		const result = await engine.transcribe(audioFile(dir));
		expect(result).toEqual({ text: "hola goblin", language: "fr" });
		expect(calls.detect).toHaveLength(1);
		expect(calls.detect[0]!.candidates).toBe(TINYASR_LID_CANDIDATES);
		expect(calls.detect[0]!.lid).toEqual(new TextEncoder().encode("fake-lid"));
		expect(calls.transcribe[0]!.language).toBe("fr");
		expect(calls.transcribe[0]!.model).toEqual(
			new TextEncoder().encode("model:fr-de.tzf.gz"),
		);
		expect(fetched.fetches.some((url) => url.endsWith("/tinylid.bin.gz"))).toBe(true);
		expect(fetched.fetches.some((url) => url.endsWith("/en-ru-uk.tzf.gz"))).toBe(false);
	});

	test("auto language scans later windows when the segment opens with silence", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const path = join(dir, "delayed.wav");
		const sampleRate = 16_000;
		const totalSamples = 320 * sampleRate;
		const markerAt = 310 * sampleRate;
		const bytes = Buffer.alloc(44);
		bytes.write("RIFF", 0, "latin1");
		bytes.writeUInt32LE(36 + totalSamples * 2, 4);
		bytes.write("WAVE", 8, "latin1");
		bytes.write("fmt ", 12, "latin1");
		bytes.writeUInt32LE(16, 16);
		bytes.writeUInt16LE(1, 20);
		bytes.writeUInt16LE(1, 22);
		bytes.writeUInt32LE(sampleRate, 24);
		bytes.writeUInt32LE(sampleRate * 2, 28);
		bytes.writeUInt16LE(2, 32);
		bytes.writeUInt16LE(16, 34);
		bytes.write("data", 36, "latin1");
		bytes.writeUInt32LE(totalSamples * 2, 40);
		const fd = openSync(path, "w");
		try {
			writeSync(fd, bytes, 0, 44, 0);
			ftruncateSync(fd, 44 + totalSamples * 2);
			const marker = Buffer.alloc(2);
			marker.writeInt16LE(12_000, 0);
			writeSync(fd, marker, 0, 2, 44 + markerAt * 2);
		} finally {
			closeSync(fd);
		}
		const payloads = basePayloads("en-ru-uk.tzf.gz");
		const fetched = fixtureFetch(payloads);
		const windows: Float32Array[] = [];
		const runtime: TinyAsrRuntimeFactory = () => ({
			detectLanguage(input) {
				windows.push(input.pcm);
				return input.pcm.some((sample) => Math.abs(sample) > 0.1) ? "en" : null;
			},
			async transcribe(input) {
				for await (const chunk of input.pcmChunks()) void chunk;
				return input.language === "en" ? "found later speech" : "wrong";
			},
		});
		const engine = tinyasrEngine(
			{},
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
				runtime,
			},
		);
		const result = await engine.transcribe({
			path,
			mediaType: "audio/wav",
			filename: "delayed.wav",
		});
		expect(result).toEqual({ text: "found later speech", language: "en" });
		expect(windows).toHaveLength(2);
		expect(windows[0]).toHaveLength(300 * sampleRate + 32_000);
		expect(windows[0]?.every((sample) => sample === 0)).toBe(true);
		expect(windows[1]).toHaveLength(25 * sampleRate + 32_000);
		expect(windows[1]?.some((sample) => Math.abs(sample) > 0.1)).toBe(true);
		expect(fetched.fetches.some((url) => url.endsWith("/en-ru-uk.tzf.gz"))).toBe(true);
	});

	test("auto language returns empty after scanning every silent window", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const path = join(dir, "silent-long.wav");
		const sampleRate = 16_000;
		const totalSamples = 320 * sampleRate;
		const bytes = Buffer.alloc(44);
		bytes.write("RIFF", 0, "latin1");
		bytes.writeUInt32LE(36 + totalSamples * 2, 4);
		bytes.write("WAVE", 8, "latin1");
		bytes.write("fmt ", 12, "latin1");
		bytes.writeUInt32LE(16, 16);
		bytes.writeUInt16LE(1, 20);
		bytes.writeUInt16LE(1, 22);
		bytes.writeUInt32LE(sampleRate, 24);
		bytes.writeUInt32LE(sampleRate * 2, 28);
		bytes.writeUInt16LE(2, 32);
		bytes.writeUInt16LE(16, 34);
		bytes.write("data", 36, "latin1");
		bytes.writeUInt32LE(totalSamples * 2, 40);
		const fd = openSync(path, "w");
		try {
			writeSync(fd, bytes, 0, 44, 0);
			ftruncateSync(fd, 44 + totalSamples * 2);
		} finally {
			closeSync(fd);
		}
		const payloads = auxPayloads();
		const fetched = fixtureFetch(payloads);
		let detects = 0;
		const runtime: TinyAsrRuntimeFactory = () => ({
			detectLanguage() {
				detects += 1;
				return null;
			},
			async transcribe() {
				throw new Error("transcribe must not run without a detected language");
			},
		});
		const engine = tinyasrEngine(
			{},
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
				runtime,
			},
		);
		expect(
			await engine.transcribe({ path, mediaType: "audio/wav", filename: "silent-long.wav" }),
		).toEqual({ text: "" });
		expect(detects).toBe(2);
		expect(fetched.fetches.some((url) => url.endsWith(".tzf.gz"))).toBe(false);
	});

	test("no speech from language detection is an empty transcript without fetching a model", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = auxPayloads();
		const fetched = fixtureFetch(payloads);
		const { calls, runtime } = fakeRuntime({ detected: null });
		const engine = tinyasrEngine(
			{},
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
				runtime,
			},
		);
		expect(await engine.transcribe(audioFile(dir))).toEqual({ text: "" });
		expect(calls.transcribe).toHaveLength(0);
		expect(fetched.fetches.some((url) => url.endsWith(".tzf.gz"))).toBe(false);
	});

	test("a language alias routes to the pack's canonical code", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("zh.tzf.gz");
		const { calls, runtime } = fakeRuntime({});
		const engine = tinyasrEngine(
			{ language: "zh" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fixtureFetch(payloads).fetchFn,
				runtime,
			},
		);
		const result = await engine.transcribe(audioFile(dir));
		expect(result).toEqual({ text: "hola goblin", language: "zh-Hans" });
		expect(calls.transcribe[0]!.language).toBe("zh-Hans");
		expect(calls.transcribe[0]!.model).toEqual(new TextEncoder().encode("model:zh.tzf.gz"));
	});

	test("an unsupported language is a config error before any fetch", () => {
		expect(() => tinyasrEngine({ language: "xx" })).toThrow(
			'tinyasr: language "xx" is not in its set (omit it for auto-detect)',
		);
	});

	test("silence is the engine's empty text — the orchestrator's null", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fixtureFetch(payloads).fetchFn,
				runtime: fakeRuntime({ text: "" }).runtime,
			},
		);
		expect(await engine.transcribe(audioFile(dir))).toEqual({ text: "", language: "es" });
	});

	test("a non-wav file, wrong sample rate, and missing data chunk fail loud", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const deps: TinyAsrDeps = {
			cacheDir: join(dir, "cache"),
			digests: digestsFor(payloads),
			fetchFn: fixtureFetch(payloads).fetchFn,
			runtime: fakeRuntime({}).runtime,
		};
		const engine = tinyasrEngine({ language: "es" }, deps);
		const bad = join(dir, "bad.wav");
		writeFileSync(bad, "not a wav");
		await expect(
			engine.transcribe({ path: bad, mediaType: "audio/wav", filename: "bad.wav" }),
		).rejects.toThrow("not a RIFF/WAVE file");
		await expect(engine.transcribe(audioFile(dir, 44_100))).rejects.toThrow(
			"expected 16 kHz mono 16-bit PCM wav",
		);
		const noData = join(dir, "no-data.wav");
		const header = Buffer.alloc(36);
		header.write("RIFF", 0, "latin1");
		header.writeUInt32LE(28, 4);
		header.write("WAVE", 8, "latin1");
		header.write("fmt ", 12, "latin1");
		header.writeUInt32LE(16, 16);
		header.writeUInt16LE(1, 20);
		header.writeUInt16LE(1, 22);
		header.writeUInt32LE(16_000, 24);
		header.writeUInt32LE(32_000, 28);
		header.writeUInt16LE(2, 32);
		header.writeUInt16LE(16, 34);
		writeFileSync(noData, header);
		await expect(
			engine.transcribe({ path: noData, mediaType: "audio/wav", filename: "no-data.wav" }),
		).rejects.toThrow("wav has no data chunk");
	});

	test("a bad wasm binary fails with a tinyasr error", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = {
			...basePayloads("en-es-it-pt.tzf.gz"),
			"tinyasr.wasm": new TextEncoder().encode("not wasm"),
		};
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fixtureFetch(payloads).fetchFn,
			},
		);
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow(
			"tinyasr: could not start wasm runtime",
		);
	});
});

describe("tinyasr artifacts", () => {
	test("cached artifacts with pinned bytes are reused without fetching", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		mkdirSync(cache);
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		for (const [file, bytes] of Object.entries(payloads)) {
			writeFileSync(join(cache, file), bytes);
		}
		let fetches = 0;
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: cache,
				digests: digestsFor(payloads),
				fetchFn: (async () => {
					fetches++;
					throw new Error("fetch must not be called for valid cached artifacts");
				}) as unknown as typeof fetch,
				runtime: fakeRuntime({}).runtime,
			},
		);
		expect((await engine.transcribe(audioFile(dir))).text).toBe("hola goblin");
		expect(fetches).toBe(0);
	});

	test("a cached model changed after transcription fails the next check", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: cache,
				digests: digestsFor(payloads),
				fetchFn: fixtureFetch(payloads).fetchFn,
				runtime: fakeRuntime({}).runtime,
			},
		);
		expect((await engine.transcribe(audioFile(dir))).text).toBe("hola goblin");
		writeFileSync(join(cache, "en-es-it-pt.tzf.gz"), "-appended", { flag: "a" });
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow("digest mismatch");
	});

	test("a tampered cached artifact fails digest verification without fetching", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		mkdirSync(cache);
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		writeFileSync(join(cache, "tinyasr.wasm"), "overwritten");
		let fetches = 0;
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: cache,
				digests: digestsFor(payloads),
				fetchFn: (async () => {
					fetches++;
					throw new Error("fetch must not be called");
				}) as unknown as typeof fetch,
				runtime: fakeRuntime({}).runtime,
			},
		);
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow(
			/digest mismatch.*tinyasr\.wasm.*wanted .*got .*trash the cached file to re-fetch/,
		);
		expect(fetches).toBe(0);
	});

	test("fetches each artifact once into the cache, then reuses", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const fetched = fixtureFetch(payloads);
		const deps: TinyAsrDeps = {
			cacheDir: cache,
			digests: digestsFor(payloads),
			fetchFn: fetched.fetchFn,
			runtime: fakeRuntime({}).runtime,
		};
		const engine = tinyasrEngine({ language: "es" }, deps);
		await engine.transcribe(audioFile(dir));
		await engine.transcribe(audioFile(dir));
		expect(fetched.fetches).toHaveLength(4);
		for (const file of [
			"tinyasr.wasm",
			"silero_vad.onnx.gz",
			"tinypar.tpar.gz",
			"en-es-it-pt.tzf.gz",
		]) {
			expect(existsSync(join(cache, file))).toBe(true);
			expect(readFileSync(join(cache, file))).toEqual(Buffer.from(payloads[file]!));
		}
	});

	test("a digest mismatch fails loud and caches nothing", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: cache,
				digests: digestsFor(payloads),
				fetchFn: (async () => new Response("tampered")) as unknown as typeof fetch,
				runtime: fakeRuntime({}).runtime,
			},
		);
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow("digest mismatch");
		expect(existsSync(join(cache, "tinyasr.wasm"))).toBe(false);
	});

	test("an oversized download is refused, whether it says its size or not", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const from = (response: () => Response): TinyAsrDeps => ({
			cacheDir: join(dir, "cache"),
			digests: digestsFor(payloads),
			fetchFn: (async () => response()) as unknown as typeof fetch,
			runtime: fakeRuntime({}).runtime,
		});
		const declared = tinyasrEngine(
			{ language: "es" },
			from(
				() =>
					new Response("tiny", {
						headers: { "content-length": String(65 * 1024 * 1024) },
					}),
			),
		);
		await expect(declared.transcribe(audioFile(dir))).rejects.toThrow("declares");
		const block = new Uint8Array(1024 * 1024);
		let sent = 0;
		const streamed = tinyasrEngine(
			{ language: "es" },
			from(
				() =>
					new Response(
						new ReadableStream<Uint8Array>({
							pull(controller) {
								if (sent++ < 100) controller.enqueue(block);
								else controller.close();
							},
						}),
					),
			),
		);
		await expect(streamed.transcribe(audioFile(dir))).rejects.toThrow("download over");
		expect(existsSync(join(dir, "cache", "tinyasr.wasm"))).toBe(false);
	});

	test("two transcriptions arriving together share one download", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		let fetches = 0;
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: (async () => {
					fetches += 1;
					return new Response("down", { status: 503 });
				}) as unknown as typeof fetch,
			},
		);
		const both = await Promise.allSettled([
			engine.transcribe(audioFile(dir)),
			engine.transcribe(audioFile(dir)),
		]);
		expect(both.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(fetches).toBe(1);
	});

	test("a failed download is tried again on the next transcription", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		let fetches = 0;
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: (async () => {
					fetches += 1;
					return new Response("down", { status: 503 });
				}) as unknown as typeof fetch,
			},
		);
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow("HTTP 503");
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow("HTTP 503");
		expect(fetches).toBe(2);
	});

	test("a corrupt cached gzip fails with the artifact name", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const cache = join(dir, "cache");
		mkdirSync(cache);
		const payloads = basePayloads("en-es-it-pt.tzf.gz");
		writeFileSync(join(cache, "tinyasr.wasm"), payloads["tinyasr.wasm"]!);
		writeFileSync(join(cache, "silero_vad.onnx.gz"), "not gzip");
		const engine = tinyasrEngine(
			{ language: "es" },
			{
				cacheDir: cache,
				digests: {
					...digestsFor(payloads),
					"silero_vad.onnx.gz": digest(new TextEncoder().encode("not gzip")),
				},
				fetchFn: (async () => new Response("must not fetch")) as unknown as typeof fetch,
				runtime: fakeRuntime({}).runtime,
			},
		);
		await expect(engine.transcribe(audioFile(dir))).rejects.toThrow(
			"tinyasr: could not decompress silero_vad.onnx.gz",
		);
	});
});
