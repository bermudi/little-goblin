import { describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthStore } from "../auth.ts";
import {
	elevenlabsEngine,
	geminiEngine,
	groqEngine,
	logfareEngine,
	mimoEngine,
	mistralEngine,
	openaiEngine,
	openrouterEngine,
} from "./transcribe-cloud.ts";
import { tmpDir } from "../testkit.ts";

const auth: AuthStore = {
	resolve: async (name) => {
		if (name === "gone") throw new Error("no such secret: gone");
		return "test-key-material";
	},
	has: () => true,
	names: () => ["groq"],
};

interface SeenRequest {
	url: string;
	headers: Record<string, string>;
	body: FormData;
}

// Records the request, answers a canned response — the pinned bodies
// below are the verbatim shapes probed live 2026-10-09.
const fakeFetch = (status: number, body: string) => {
	const seen: SeenRequest[] = [];
	const fn = (async (url: string | URL | Request, init?: RequestInit) => {
		seen.push({
			url: String(url),
			headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})),
			body: init?.body as FormData,
		});
		return new Response(body, { status });
	}) as typeof fetch;
	const last = (): SeenRequest => {
		const req = seen.at(-1);
		if (req === undefined) throw new Error("fake fetch saw no request");
		return req;
	};
	return { fn, seen, last };
};

function voiceFile(): { path: string; mediaType: string; filename: string } {
	const f = join(tmpDir("goblin-cloud-"), "v.ogg");
	writeFileSync(f, "ogg-bytes");
	return { path: f, mediaType: "audio/ogg", filename: "v.ogg" };
}

describe("groqEngine", () => {
	test("posts multipart with the resolved key and returns the text", async () => {
		const { fn, last } = fakeFetch(
			200,
			// Groq without verbose_json answers the minimal shape.
			JSON.stringify({ text: " Hey Goblin, please turn off the kitchen lights." }),
		);
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq" },
			auth,
			{
				fetchFn: fn,
			},
		);
		const result = await engine.transcribe(voiceFile());
		expect(result.text).toBe(" Hey Goblin, please turn off the kitchen lights.");
		const req = last();
		expect(req.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
		expect(req.headers.authorization).toBe("Bearer test-key-material");
		expect(req.body.get("model")).toBe("whisper-large-v3-turbo");
		const uploaded = req.body.get("file");
		expect(uploaded).toBeInstanceOf(File);
		expect((uploaded as File).name).toBe("v.ogg");
		expect(req.body.get("language")).toBeNull();
	});

	test("language config rides the form when set", async () => {
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "hola" }));
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq", language: "es" },
			auth,
			{ fetchFn: fn },
		);
		await engine.transcribe(voiceFile());
		expect(last().body.get("language")).toBe("es");
	});

	test("the pinned 401 body renders as a loud, named error", async () => {
		const { fn } = fakeFetch(
			401,
			JSON.stringify({
				error: {
					message: "Invalid API Key",
					type: "invalid_request_error",
					code: "invalid_api_key",
				},
			}),
		);
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow(
			"groq: HTTP 401 — Invalid API Key",
		);
	});

	test("a network failure names the provider, never the key", async () => {
		const fn = (async () => {
			throw new Error("ECONNRESET");
		}) as unknown as typeof fetch;
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow(
			"groq: request failed (https://api.groq.com/openai/v1/audio/transcriptions) — ECONNRESET",
		);
	});

	test("a non-JSON success body fails loud", async () => {
		const { fn } = fakeFetch(200, "<html>gateway oops</html>");
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow("response is not JSON");
	});

	test("a JSON body without text fails loud with the head", async () => {
		const { fn } = fakeFetch(200, JSON.stringify({ task: "transcribe", segments: [] }));
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "groq" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow("unexpected response shape");
	});

	test("a missing auth record propagates before any request", async () => {
		const { fn, seen } = fakeFetch(200, JSON.stringify({ text: "x" }));
		const engine = groqEngine(
			{ kind: "groq", model: "whisper-large-v3-turbo", auth: "gone" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

// Pinned live bodies; openrouter-ogg and mimo probed during implementation.
describe("openaiEngine", () => {
	test("success returns the text; 401 renders the pinned shape", async () => {
		const ok = fakeFetch(200, JSON.stringify({ text: "call me back" }));
		const engine = openaiEngine(
			{ kind: "openai", model: "gpt-4o-mini-transcribe", auth: "openai" },
			auth,
			{
				fetchFn: ok.fn,
			},
		);
		expect((await engine.transcribe(voiceFile())).text).toBe("call me back");
		expect(ok.last().url).toBe("https://api.openai.com/v1/audio/transcriptions");
		expect(ok.last().body.get("model")).toBe("gpt-4o-mini-transcribe");

		const bad = fakeFetch(
			401,
			JSON.stringify({
				error: {
					message: "Incorrect API key provided: sk-…",
					type: "invalid_request_error",
					param: null,
					code: "invalid_api_key",
				},
			}),
		);
		const failing = openaiEngine(
			{ kind: "openai", model: "gpt-4o-mini-transcribe", auth: "openai" },
			auth,
			{
				fetchFn: bad.fn,
			},
		);
		await expect(failing.transcribe(voiceFile())).rejects.toThrow(
			"openai: HTTP 401 — Incorrect API key provided: sk-…",
		);
	});
});

describe("mistralEngine", () => {
	test("success returns the text; the FastAPI detail error renders", async () => {
		const ok = fakeFetch(200, JSON.stringify({ text: "rappelle-moi" }));
		const engine = mistralEngine(
			{ kind: "mistral", model: "mistralai/voxtral-mini-3b-2507", auth: "mistral" },
			auth,
			{
				fetchFn: ok.fn,
			},
		);
		expect((await engine.transcribe(voiceFile())).text).toBe("rappelle-moi");
		expect(ok.last().url).toBe("https://api.mistral.ai/v1/audio/transcriptions");

		const bad = fakeFetch(401, JSON.stringify({ detail: "Invalid API Key" }));
		const failing = mistralEngine(
			{ kind: "mistral", model: "mistralai/voxtral-mini-3b-2507", auth: "mistral" },
			auth,
			{
				fetchFn: bad.fn,
			},
		);
		await expect(failing.transcribe(voiceFile())).rejects.toThrow(
			"mistral: HTTP 401 — Invalid API Key",
		);
	});
});

// Logfare's documented wire (logfare.ai/docs) — unverified live until
// an operator provisions a logfare auth record.
describe("logfareEngine", () => {
	test("posts multipart with the resolved key and returns the text", async () => {
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "call me back" }));
		const engine = logfareEngine(
			{ kind: "logfare", model: "whisper-large-v3-turbo", auth: "logfare" },
			auth,
			{ fetchFn: fn },
		);
		expect((await engine.transcribe(voiceFile())).text).toBe("call me back");
		const req = last();
		expect(req.url).toBe("https://logfare.ai/v1/audio/transcriptions");
		expect(req.headers.authorization).toBe("Bearer test-key-material");
		expect(req.body.get("model")).toBe("whisper-large-v3-turbo");
		const uploaded = req.body.get("file");
		expect(uploaded).toBeInstanceOf(File);
		expect((uploaded as File).name).toBe("v.ogg");
	});

	test("language config rides the form when set", async () => {
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "hola" }));
		const engine = logfareEngine(
			{ kind: "logfare", model: "nova-3", auth: "logfare", language: "es" },
			auth,
			{ fetchFn: fn },
		);
		await engine.transcribe(voiceFile());
		expect(last().body.get("language")).toBe("es");
	});

	test("an api error renders its message with the provider named", async () => {
		const { fn } = fakeFetch(
			401,
			JSON.stringify({ error: { message: "Invalid API Key", code: "invalid_api_key" } }),
		);
		const engine = logfareEngine(
			{ kind: "logfare", model: "whisper-large-v3-turbo", auth: "logfare" },
			auth,
			{ fetchFn: fn },
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow(
			"logfare: HTTP 401 — Invalid API Key",
		);
	});

	test("a missing auth record propagates before any request", async () => {
		const { fn, seen } = fakeFetch(200, JSON.stringify({ text: "x" }));
		const engine = logfareEngine(
			{ kind: "logfare", model: "whisper-large-v3-turbo", auth: "gone" },
			auth,
			{ fetchFn: fn },
		);
		await expect(engine.transcribe(voiceFile())).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

describe("openrouterEngine", () => {
	test("posts base64 audio with the format mapped from the extension", async () => {
		// Verbatim 200 from the 2026-10-09 probe (wav input).
		const { fn, last } = fakeFetch(
			200,
			JSON.stringify({
				text: " Hey Goblin, please turn off the kitchen lights and set a timer for 10 minutes.",
				usage: { seconds: 5.603, cost: 0.0000420225 },
			}),
		);
		const engine = openrouterEngine(
			{ kind: "openrouter", model: "openai/whisper-large-v3", auth: "openrouter" },
			auth,
			{
				fetchFn: fn,
			},
		);
		const result = await engine.transcribe(voiceFile());
		expect(result.text).toBe(
			" Hey Goblin, please turn off the kitchen lights and set a timer for 10 minutes.",
		);
		const req = last();
		expect(req.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
		const body = JSON.parse(String(req.body)) as {
			model: string;
			input_audio: { data: string; format: string };
		};
		expect(body.model).toBe("openai/whisper-large-v3");
		expect(body.input_audio.format).toBe("ogg");
		expect(body.input_audio.data).toBe(Buffer.from("ogg-bytes").toString("base64"));
	});

	test(".oga maps to ogg, .wav to wav; .mp4 extracts to ogg", async () => {
		if (Bun.which("ffmpeg") === null) return; // environment dep
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "x" }));
		const engine = openrouterEngine(
			{ kind: "openrouter", model: "openai/whisper-large-v3", auth: "openrouter" },
			auth,
			{
				fetchFn: fn,
			},
		);
		for (const [name, format] of [
			["n.oga", "ogg"],
			["n.wav", "wav"],
		] as const) {
			const f = join(tmpDir("goblin-cloud-"), name);
			writeFileSync(f, "x");
			await engine.transcribe({ path: f, mediaType: "audio/ogg", filename: name });
			const body = JSON.parse(String(last().body)) as { input_audio: { format: string } };
			expect(body.input_audio.format).toBe(format);
		}
		// .mp4: ffmpeg extracts the audio track; the bytes ride
		// input_audio as ogg.
		const dir = tmpDir("goblin-cloud-");
		const mp4 = join(dir, "video-note-u1.mp4");
		const gen = Bun.spawnSync([
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=1",
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=1:size=64x64:rate=10",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-shortest",
			mp4,
		]);
		if (gen.exitCode !== 0) throw new Error(`test mp4 gen: ${gen.stderr.toString()}`);
		await engine.transcribe({ path: mp4, mediaType: "video/mp4", filename: "video-note-u1.mp4" });
		const body = JSON.parse(String(last().body)) as {
			input_audio: { data: string; format: string };
		};
		expect(body.input_audio.format).toBe("ogg");
		// OggS magic — the upload is container audio, not mp4.
		expect(Buffer.from(body.input_audio.data, "base64").subarray(0, 4).toString()).toBe("OggS");
	});

	test("an unextractable file fails loud with the provider named", async () => {
		if (Bun.which("ffmpeg") === null) return; // environment dep
		const { fn, seen } = fakeFetch(200, JSON.stringify({ text: "x" }));
		const engine = openrouterEngine(
			{ kind: "openrouter", model: "openai/whisper-large-v3", auth: "openrouter" },
			auth,
			{
				fetchFn: fn,
			},
		);
		const f = join(tmpDir("goblin-cloud-"), "junk.mp4");
		writeFileSync(f, "definitely not media");
		await expect(
			engine.transcribe({ path: f, mediaType: "video/mp4", filename: "junk.mp4" }),
		).rejects.toThrow('openrouter: audio extraction failed for "junk.mp4"');
		// The failure is before the wire — no request went out.
		expect(seen.length).toBe(0);
	});
});

describe("elevenlabsEngine", () => {
	test("uses the xi-api-key header, model_id field, and returns language_code", async () => {
		// Verbatim 200 shape from the API reference (scribe_v2).
		const { fn, last } = fakeFetch(
			200,
			JSON.stringify({
				language_code: "en",
				language_probability: 1,
				text: "call me back please",
				words: [{ text: "call", start: 0.1, end: 0.4, type: "word" }],
			}),
		);
		const engine = elevenlabsEngine(
			{ kind: "elevenlabs", model: "scribe_v2", auth: "elevenlabs" },
			auth,
			{
				fetchFn: fn,
			},
		);
		const result = await engine.transcribe(voiceFile());
		expect(result).toEqual({ text: "call me back please", language: "en" });
		const req = last();
		expect(req.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
		expect(req.headers.authorization).toBeUndefined();
		expect(req.headers["xi-api-key"]).toBe("test-key-material");
		expect(req.body.get("model_id")).toBe("scribe_v2");
	});
});

describe("geminiEngine", () => {
	const file = (): { path: string; mediaType: string; filename: string } => voiceFile();

	function candidates(parts: Array<{ text?: string }>, finishReason?: string): string {
		return JSON.stringify({
			candidates: [
				{
					content: { parts },
					...(finishReason !== undefined ? { finishReason } : {}),
				},
			],
		});
	}

	test("joins parts into the transcript with the prompt as a text part", async () => {
		const { fn, last } = fakeFetch(200, candidates([{ text: "hello " }, { text: "goblin" }]));
		const engine = geminiEngine(
			{ kind: "gemini", model: "gemini-flash-latest", auth: "gemini" },
			auth,
			{
				fetchFn: fn,
			},
		);
		expect((await engine.transcribe(file())).text).toBe("hello goblin");
		const req = last();
		expect(req.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent",
		);
		expect(req.headers["x-goog-api-key"]).toBe("test-key-material");
		const body = JSON.parse(String(req.body)) as {
			contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
			generationConfig: { temperature: number; maxOutputTokens: number };
		};
		expect(body.contents[0]?.role).toBe("user");
		expect(body.contents[0]?.parts[0]?.inlineData).toEqual({
			mimeType: "audio/ogg",
			data: Buffer.from("ogg-bytes").toString("base64"),
		});
		expect(
			(body.contents[0]?.parts[1]?.text as string).startsWith("Transcribe the audio verbatim."),
		).toBe(true);
		expect(body.generationConfig.temperature).toBe(0);
	});

	test("a transcript cut at the output limit says so", async () => {
		const { fn } = fakeFetch(200, candidates([{ text: "and then we" }], "MAX_TOKENS"));
		const engine = geminiEngine({ kind: "gemini", model: "gemini-flash-latest", auth: "gemini" }, auth, { fetchFn: fn });
		expect((await engine.transcribe(file())).text).toBe(
			"and then we [transcription incomplete: the model hit its output limit]",
		);
	});

	test("a safety block with no text fails loud, never reads as silence", async () => {
		const { fn } = fakeFetch(200, candidates([], "PROHIBITED_CONTENT"));
		const engine = geminiEngine(
			{ kind: "gemini", model: "gemini-flash-latest", auth: "gemini" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(file())).rejects.toThrow(
			"gemini: no transcript — finishReason PROHIBITED_CONTENT",
		);
	});

	test("an api error renders its message", async () => {
		const { fn } = fakeFetch(
			400,
			JSON.stringify({
				error: { code: 400, message: "Invalid JSON payload.", status: "INVALID_ARGUMENT" },
			}),
		);
		const engine = geminiEngine(
			{ kind: "gemini", model: "gemini-flash-latest", auth: "gemini" },
			auth,
			{
				fetchFn: fn,
			},
		);
		await expect(engine.transcribe(file())).rejects.toThrow(
			"gemini: HTTP 400 — Invalid JSON payload.",
		);
	});
});

// The mimo first-party wire is pinned from published API docs —
// unverified live until an operator provisions a mimo auth record.
describe("mimoEngine", () => {
	function wavFile(): { path: string; mediaType: string; filename: string } {
		const f = join(tmpDir("goblin-cloud-"), "seg_0000.wav");
		writeFileSync(f, "wav-bytes");
		return { path: f, mediaType: "audio/wav", filename: "seg_0000.wav" };
	}

	test("asks for 16 kHz mono wav segments sized under the base64 cap", () => {
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo" }, auth);
		expect(engine.prep).toEqual({ container: "wav", sampleRateHz: 16_000, mono: true });
		// MiMo caps the base64 data field at 10 MB — 180 s of 16 kHz
		// mono pcm_s16le encodes to ≈7.7 MB.
		expect(engine.limits.maxSeconds).toBe(180);
	});

	test("a blocked reply is not read as silence", async () => {
		const { fn } = fakeFetch(200, JSON.stringify({ choices: [{ finish_reason: "content_filter", message: { content: "" } }] }));
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo" }, auth, { fetchFn: fn });
		await expect(engine.transcribe(wavFile())).rejects.toThrow("mimo: no transcript — finish_reason content_filter");
	});

	test("a transcript cut at the output limit says so", async () => {
		const { fn } = fakeFetch(200, JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "and then we" } }] }));
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo" }, auth, { fetchFn: fn });
		expect((await engine.transcribe(wavFile())).text).toBe(
			"and then we [transcription incomplete: the model hit its output limit]",
		);
	});

	test("posts the documented request and returns the content", async () => {
		const { fn, last } = fakeFetch(
			200,
			JSON.stringify({
				id: "chatcmpl-8k2f9d1a3b4c",
				object: "chat.completion",
				created: 1760000000,
				model: "mimo-v2.5-asr",
				choices: [
					{
						index: 0,
						finish_reason: "stop",
						message: { role: "assistant", content: "call me back" },
					},
				],
				usage: { prompt_tokens: 128, completion_tokens: 3, total_tokens: 131, seconds: 4 },
			}),
		);
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo" }, auth, {
			fetchFn: fn,
		});
		expect((await engine.transcribe(wavFile())).text).toBe("call me back");
		const req = last();
		expect(req.url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(req.headers["api-key"]).toBe("test-key-material");
		const body = JSON.parse(String(req.body)) as {
			model: string;
			messages: Array<{
				role: string;
				content: Array<{
					type: string;
					input_audio?: { data: string; format: string };
					text?: string;
				}>;
			}>;
			asr_options?: { language: string };
		};
		expect(body.model).toBe("mimo-v2.5-asr");
		expect(body.messages).toHaveLength(1);
		const parts = body.messages[0]?.content ?? [];
		// The dedicated ASR model takes one audio part and no text part.
		expect(parts).toHaveLength(1);
		expect(parts[0]?.type).toBe("input_audio");
		expect(parts[0]?.input_audio?.format).toBe("wav");
		expect(parts[0]?.input_audio?.data).toBe(Buffer.from("wav-bytes").toString("base64"));
		expect(body.asr_options).toBeUndefined();
	});

	test("a configured language rides as asr_options.language", async () => {
		const { fn, last } = fakeFetch(
			200,
			JSON.stringify({
				choices: [
					{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hola" } },
				],
			}),
		);
		const engine = mimoEngine(
			{ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo", language: "en" },
			auth,
			{ fetchFn: fn },
		);
		await engine.transcribe(wavFile());
		expect(JSON.parse(String(last().body))).toMatchObject({
			asr_options: { language: "en" },
		});
	});

	test("empty model output is silence, not failure", async () => {
		const { fn } = fakeFetch(
			200,
			JSON.stringify({
				choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "" } }],
			}),
		);
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "mimo" }, auth, {
			fetchFn: fn,
		});
		expect(await engine.transcribe(wavFile())).toEqual({ text: "" });
	});

	test("a missing auth record propagates before any request", async () => {
		const { fn, seen } = fakeFetch(200, JSON.stringify({ choices: [] }));
		const engine = mimoEngine({ kind: "mimo", model: "mimo-v2.5-asr", auth: "gone" }, auth, {
			fetchFn: fn,
		});
		await expect(engine.transcribe(wavFile())).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

describe("every cloud engine", () => {
	const engines = [
		["groq", groqEngine],
		["elevenlabs", elevenlabsEngine],
		["openrouter", openrouterEngine],
		["gemini", geminiEngine],
		["mimo", mimoEngine],
	] as const;

	test("names itself and the status when the provider refuses", async () => {
		for (const [kind, build] of engines) {
			const { fn } = fakeFetch(429, JSON.stringify({ error: { message: "slow down" } }));
			const engine = build({ kind, model: "m", auth: "groq" }, auth, { fetchFn: fn });
			await expect(engine.transcribe(voiceFile())).rejects.toThrow(`${kind}: HTTP 429 — slow down`);
		}
	});

	test("keeps an HTML error page out of the failure text", async () => {
		const page = `<html>${"nope ".repeat(5_000)}</html>`;
		for (const status of [200, 502]) {
			const { fn } = fakeFetch(status, page);
			const engine = groqEngine({ kind: "groq", model: "m", auth: "groq" }, auth, { fetchFn: fn });
			const failure = await engine.transcribe(voiceFile()).catch((err: unknown) => String(err));
			expect(String(failure).length).toBeLessThan(500);
		}
	});

	test("refuses a runaway response instead of reading it all", async () => {
		const { fn } = fakeFetch(200, JSON.stringify({ text: "a".repeat(9 * 1024 * 1024) }));
		const engine = groqEngine({ kind: "groq", model: "m", auth: "groq" }, auth, { fetchFn: fn });
		await expect(engine.transcribe(voiceFile())).rejects.toThrow("groq: response over");
	});

	test("elevenlabs sends the configured language", async () => {
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "hola" }));
		const engine = elevenlabsEngine(
			{ kind: "elevenlabs", model: "scribe_v1", auth: "groq", language: "es" },
			auth,
			{ fetchFn: fn },
		);
		await engine.transcribe(voiceFile());
		expect(last().body.get("language_code")).toBe("es");
	});
});

describe("openrouter audio preparation", () => {
	const openrouter = (fn: typeof fetch) =>
		openrouterEngine({ kind: "openrouter", model: "m", auth: "groq" }, auth, { fetchFn: fn });

	test("an upper-case extension is sent as it is, without re-encoding", async () => {
		const path = join(tmpDir("goblin-cloud-"), "SONG.MP3");
		writeFileSync(path, "not-really-mp3");
		const { fn, last } = fakeFetch(200, JSON.stringify({ text: "ok" }));
		await openrouter(fn).transcribe({ path, mediaType: "audio/mpeg", filename: "SONG.MP3" });
		expect(JSON.parse(String(last().body))).toMatchObject({
			input_audio: { format: "mp3", data: Buffer.from("not-really-mp3").toString("base64") },
		});
	});

	test("an extracted audio track is removed afterwards, even when the upload fails", async () => {
		const dir = tmpDir("goblin-cloud-");
		const path = join(dir, "note.mp4");
		const made = Bun.spawnSync([
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"sine=duration=1",
			path,
		]);
		expect(made.exitCode).toBe(0);
		const scratch = tmpDir("goblin-scratch-");
		const before = process.env.TMPDIR;
		process.env.TMPDIR = scratch;
		try {
			const note = { path, mediaType: "video/mp4", filename: "note.mp4" };
			const { fn } = fakeFetch(200, JSON.stringify({ text: "ok" }));
			await openrouter(fn).transcribe(note);
			await expect(openrouter(fakeFetch(500, "down").fn).transcribe(note)).rejects.toThrow(
				"HTTP 500",
			);
			await expect(
				openrouter(fn).transcribe({ ...note, path: join(dir, "gone.mp4") }),
			).rejects.toThrow("audio extraction failed");
		} finally {
			if (before === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = before;
		}
		expect(readdirSync(scratch)).toEqual([]);
	});
});
