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

describe("tinyasr wasm runtime", () => {
	test("auto-detects the language and joins words through the worker and wasm adapter", async () => {
		const dir = tmpDir("goblin-tinyasr-");
		const wasm = tinyWasmFixture(
			JSON.stringify([
				{ text: "Hello", start: 0, end: 1 },
				{ text: "world", start: 1, end: 2 },
				{ text: "!", start: 2, end: 3, join: true },
			]),
		);
		const payloads = {
			"tinyasr.wasm": wasm,
			"silero_vad.onnx.gz": new Uint8Array(gzipSync("fixture-vad")),
			"tinypar.tpar.gz": new Uint8Array(gzipSync("fixture-para")),
			"tinylid.bin.gz": new Uint8Array(gzipSync("fixture-lid")),
			"en-ru-uk.tzf.gz": new Uint8Array(gzipSync("fixture-model")),
		};
		const fetched = fixtureFetch(payloads);
		const engine = tinyasrEngine(
			{ keywords: ["goblin", "bermudi"] },
			{
				cacheDir: join(dir, "cache"),
				digests: digestsFor(payloads),
				fetchFn: fetched.fetchFn,
			},
		);
		const result = await engine.transcribe(audioFile(dir));
		expect(result).toEqual({ text: "Hello world!", language: "en" });
		expect(fetched.fetches.some((url) => url.endsWith("/tinylid.bin.gz"))).toBe(true);
		expect(fetched.fetches.some((url) => url.endsWith("/en-ru-uk.tzf.gz"))).toBe(true);
	});
});

function wasmUleb(value: number): number[] {
	const out: number[] = [];
	let rest = value >>> 0;
	do {
		let byte = rest & 0x7f;
		rest >>>= 7;
		if (rest !== 0) byte |= 0x80;
		out.push(byte);
	} while (rest !== 0);
	return out;
}

function wasmSleb(value: number): number[] {
	const out: number[] = [];
	let rest = value | 0;
	let more = true;
	while (more) {
		let byte = rest & 0x7f;
		rest >>= 7;
		if ((rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0)) {
			more = false;
		} else {
			byte |= 0x80;
		}
		out.push(byte);
	}
	return out;
}

function wasmSection(id: number, body: number[]): number[] {
	return [id, ...wasmUleb(body.length), ...body];
}

function wasmVec(items: number[][]): number[] {
	return [...wasmUleb(items.length), ...items.flat()];
}

function wasmString(text: string): number[] {
	const bytes = new TextEncoder().encode(text);
	return [...wasmUleb(bytes.length), ...bytes];
}

function wasmType(params: number[], results: number[]): number[] {
	return [
		0x60,
		...wasmVec(params.map((type) => [type])),
		...wasmVec(results.map((type) => [type])),
	];
}

function wasmBody(locals: Array<[number, number]>, code: number[]): number[] {
	const localsEncoded =
		locals.length === 0
			? [0]
			: [
					...wasmUleb(locals.length),
					...locals.flatMap(([count, type]) => [...wasmUleb(count), type]),
				];
	const bytes = [...localsEncoded, ...code, 0x0b];
	return [...wasmUleb(bytes.length), ...bytes];
}

function tinyWasmFixture(json: string): Uint8Array {
	const i32 = 0x7f;
	const f32 = 0x7d;
	const globalGet = (index: number): number[] => [0x23, ...wasmUleb(index)];
	const globalSet = (index: number): number[] => [0x24, ...wasmUleb(index)];
	const localGet = (index: number): number[] => [0x20, ...wasmUleb(index)];
	const localSet = (index: number): number[] => [0x21, ...wasmUleb(index)];
	const constI32 = (value: number): number[] => [0x41, ...wasmSleb(value)];
	const alloc = (): number[] => [
		...globalGet(0),
		...constI32(3),
		0x6a,
		...constI32(-4),
		0x71,
		...localSet(1),
		...localGet(1),
		...localGet(0),
		0x6a,
		...globalSet(0),
		...localGet(1),
	];
	const detect = (): number[] => [
		...localGet(4),
		...constI32(101),
		0x3a,
		0x00,
		0x00,
		...localGet(4),
		...constI32(110),
		0x3a,
		0x00,
		0x01,
		...localGet(4),
		...constI32(0),
		0x3a,
		0x00,
		0x02,
		...constI32(1),
	];
	const next = (): number[] => [
		...globalGet(1),
		0x45,
		0x04,
		0x7f,
		...constI32(1),
		...globalSet(1),
		...constI32(1024),
		0x05,
		...constI32(0),
		0x0b,
	];
	const types = [
		wasmType([i32], [i32]),
		wasmType([i32, i32], []),
		wasmType([i32], []),
		wasmType([i32, i32], [i32]),
		wasmType([i32, i32, i32], []),
		wasmType([i32, i32, i32], [i32]),
		wasmType([i32, i32, i32, i32, i32, i32], [i32]),
		wasmType([i32, i32, i32, i32, i32], [i32]),
		wasmType([i32, i32, i32, i32, f32], []),
		wasmType([i32, i32, i32, i32, i32, i32, i32], [i32]),
	];
	const functions: Array<{
		name: string;
		type: number;
		locals: Array<[number, number]>;
		code: number[];
	}> = [
		{ name: "tinyasr_alloc", type: 0, locals: [[1, i32]], code: alloc() },
		{ name: "tinyasr_dealloc", type: 1, locals: [], code: [] },
		{ name: "tinyasr_load", type: 6, locals: [], code: constI32(1) },
		{ name: "tinyasr_free", type: 2, locals: [], code: [] },
		{ name: "tinyasr_set_para", type: 7, locals: [], code: constI32(1) },
		{ name: "tinyasr_file_new", type: 7, locals: [], code: constI32(1) },
		{ name: "tinyasr_file_set_context", type: 8, locals: [], code: [] },
		{ name: "tinyasr_file_push", type: 4, locals: [], code: [] },
		{ name: "tinyasr_file_finish", type: 2, locals: [], code: [] },
		{ name: "tinyasr_file_next", type: 0, locals: [], code: next() },
		{ name: "tinyasr_file_free", type: 2, locals: [], code: [] },
		{ name: "tinylid_alloc", type: 0, locals: [[1, i32]], code: alloc() },
		{ name: "tinylid_dealloc", type: 1, locals: [], code: [] },
		{ name: "tinylid_load", type: 3, locals: [], code: constI32(1) },
		{ name: "tinylid_free", type: 2, locals: [], code: [] },
		{ name: "tinylid_set_vad", type: 5, locals: [], code: constI32(0) },
		{ name: "tinylid_detect", type: 9, locals: [], code: detect() },
	];
	const bytes = new TextEncoder().encode(json);
	return new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...wasmSection(1, wasmVec(types)),
		...wasmSection(
			3,
			wasmVec(functions.map((fn) => wasmUleb(fn.type))),
		),
		...wasmSection(5, [...wasmUleb(1), 0x00, ...wasmUleb(16)]),
		...wasmSection(
			6,
			wasmVec([
				[i32, 0x01, ...constI32(4096), 0x0b],
				[i32, 0x01, ...constI32(0), 0x0b],
			]),
		),
		...wasmSection(
			7,
			wasmVec([
				[...wasmString("memory"), 0x02, ...wasmUleb(0)],
				...functions.map((fn, index) => [
					...wasmString(fn.name),
					0x00,
					...wasmUleb(index),
				]),
			]),
		),
		...wasmSection(
			10,
			wasmVec(functions.map((fn) => wasmBody(fn.locals, fn.code))),
		),
		...wasmSection(
			11,
			wasmVec([
				[
					0x00,
					...constI32(1024),
					0x0b,
					...wasmUleb(bytes.length),
					...bytes,
				],
			]),
		),
	]);
}
