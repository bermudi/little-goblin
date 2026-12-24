import { describe, expect, test } from "bun:test";
import type { AuthStore } from "../auth.ts";
import { synthesizeSpeech } from "./tts.ts";
import { logfareSpeech, mimoSpeech, openrouterSpeech, timeoutMs } from "./tts-cloud.ts";

const auth: AuthStore = {
	resolve: async (name) => {
		if (name === "gone") throw new Error("no such secret: gone");
		return "test-key-material";
	},
	has: () => true,
	names: () => ["openrouter"],
};

interface SeenRequest {
	url: string;
	headers: Record<string, string>;
	body: string;
}

// The pinned shapes are OpenRouter's documented TTS contract: JSON in,
// raw audio bytes out, {"error": {code, message}} on failure.
const fakeFetch = (status: number, body: Uint8Array | string) => {
	const seen: SeenRequest[] = [];
	const fn = (async (url: string | URL | Request, init?: RequestInit) => {
		seen.push({
			url: String(url),
			headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})),
			body: String(init?.body),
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

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]); // "ID3" head
const options = { voice: "", lang: "", outputFormat: "mp3" };
const cfg = {
	kind: "openrouter" as const,
	model: "fish-audio/s2.1-pro-free:free",
	auth: "openrouter",
};

describe("openrouterSpeech", () => {
	test("posts the speech request and returns the raw audio bytes", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const synth = openrouterSpeech(cfg, auth, { fetchFn: fn });
		const audio = await synth("Say the thing.", options);
		expect(audio).toEqual(MP3);
		const req = last();
		expect(req.url).toBe("https://openrouter.ai/api/v1/audio/speech");
		expect(req.headers.authorization).toBe("Bearer test-key-material");
		expect(req.headers["content-type"]).toBe("application/json");
		const body = JSON.parse(req.body) as {
			model: string;
			input: string;
			voice?: string;
			response_format: string;
		};
		expect(body).toEqual({
			model: "fish-audio/s2.1-pro-free:free",
			input: "Say the thing.",
			response_format: "mp3",
		});
	});

	test("a configured voice rides the body; empty asks for the default", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const synth = openrouterSpeech({ ...cfg, voice: "b347db033a6549378b48d00acb0d06cd" }, auth, {
			fetchFn: fn,
		});
		await synth("hi", { ...options, voice: "b347db033a6549378b48d00acb0d06cd" });
		expect(JSON.parse(last().body)).toMatchObject({ voice: "b347db033a6549378b48d00acb0d06cd" });
		await synth("hi", options);
		expect(JSON.parse(last().body).voice).toBeUndefined();
	});

	test("the pinned error envelope renders as a loud, named error", async () => {
		const { fn } = fakeFetch(
			429,
			JSON.stringify({
				error: {
					code: 429,
					message:
						"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
				},
			}),
		);
		const synth = openrouterSpeech(cfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow(
			"openrouter: HTTP 429 — Rate limit exceeded: free-models-per-day",
		);
	});

	test("a 200 with no bytes fails loud", async () => {
		const { fn } = fakeFetch(200, "");
		const synth = openrouterSpeech(cfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("openrouter: empty audio response");
	});

	test("a resolve failure propagates before the wire", async () => {
		const { fn, seen } = fakeFetch(200, MP3);
		const synth = openrouterSpeech({ ...cfg, auth: "gone" }, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

// Logfare documents the same wire minus response_format — its
// /audio/speech table lists only model/input/voice
// (https://logfare.ai/docs). Doc-pinned, unverified live until an
// operator provisions a logfare auth record.
describe("logfareSpeech", () => {
	const logfareCfg = {
		kind: "logfare" as const,
		model: "aura-2-en",
		auth: "logfare",
	};

	test("posts the documented three-field body and returns the raw audio bytes", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const synth = logfareSpeech(logfareCfg, auth, { fetchFn: fn });
		const audio = await synth("Say the thing.", options);
		expect(audio).toEqual(MP3);
		const req = last();
		expect(req.url).toBe("https://logfare.ai/v1/audio/speech");
		expect(req.headers.authorization).toBe("Bearer test-key-material");
		expect(req.headers["content-type"]).toBe("application/json");
		// toEqual pins the absence of response_format — undocumented fields
		// must not ride a doc-pinned wire.
		expect(JSON.parse(req.body)).toEqual({
			model: "aura-2-en",
			input: "Say the thing.",
		});
	});

	test("a configured voice rides the body; empty asks for the default", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const synth = logfareSpeech({ ...logfareCfg, voice: "aura-2-asteria-en" }, auth, {
			fetchFn: fn,
		});
		await synth("hi", { ...options, voice: "aura-2-asteria-en" });
		expect(JSON.parse(last().body)).toMatchObject({ voice: "aura-2-asteria-en" });
		await synth("hi", options);
		expect(JSON.parse(last().body).voice).toBeUndefined();
	});

	test("the error envelope renders as a loud, named error", async () => {
		const { fn } = fakeFetch(
			429,
			JSON.stringify({ error: { code: 429, message: "Rate limit exceeded" } }),
		);
		const synth = logfareSpeech(logfareCfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("logfare: HTTP 429 — Rate limit exceeded");
	});

	test("a 200 with no bytes fails loud", async () => {
		const { fn } = fakeFetch(200, "");
		const synth = logfareSpeech(logfareCfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("logfare: empty audio response");
	});

	test("a resolve failure propagates before the wire", async () => {
		const { fn, seen } = fakeFetch(200, MP3);
		const synth = logfareSpeech({ ...logfareCfg, auth: "gone" }, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

describe("synthesizeSpeech openrouter dispatch", () => {
	test("chunks flow through the cloud synth to the mp3 remux", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const remuxed: Uint8Array[] = [];
		const audio = await synthesizeSpeech("One sentence. Two sentence.", cfg, {
			auth,
			fetchFn: fn,
			chunkLimit: 15,
			remux: async (bytes) => {
				remuxed.push(bytes);
				return new Uint8Array([79, 103, 103, 83]);
			},
		});
		expect(audio).toHaveLength(2);
		expect(remuxed).toEqual([MP3, MP3]);
		expect(JSON.parse(last().body).input).toBe("Two sentence.");
	});

	test("no auth store fails loud, not at the wire", async () => {
		const { fn, seen } = fakeFetch(200, MP3);
		await expect(synthesizeSpeech("hi", cfg, { fetchFn: fn })).rejects.toThrow(
			"openrouter tts needs an auth store",
		);
		expect(seen.length).toBe(0);
	});
});

// Doc-pinned wire (api-key auth, assistant message carries the target
// text, audio comes back base64), unverified live until an operator
// provisions a mimo auth record.
describe("mimoSpeech", () => {
	const mimoCfg = { kind: "mimo" as const, model: "mimo-v2.5-tts", auth: "mimo" };
	const mimoBody = JSON.stringify({
		id: "chatcmpl-8k2f9d1a3b4c",
		object: "chat.completion",
		model: "mimo-v2.5-tts",
		choices: [
			{
				index: 0,
				finish_reason: "stop",
				message: {
					role: "assistant",
					audio: { id: "audio-1", data: Buffer.from(MP3).toString("base64") },
				},
			},
		],
	});

	test("posts the documented request and decodes the base64 audio", async () => {
		const { fn, last } = fakeFetch(200, mimoBody);
		const synth = mimoSpeech(mimoCfg, auth, { fetchFn: fn });
		const audio = await synth("Say the thing.", options);
		expect(audio).toEqual(MP3);
		const req = last();
		expect(req.url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(req.headers["api-key"]).toBe("test-key-material");
		expect(JSON.parse(req.body)).toEqual({
			model: "mimo-v2.5-tts",
			messages: [{ role: "assistant", content: "Say the thing." }],
			audio: { format: "mp3" },
		});
	});

	test("a configured voice rides the audio object; blank omits it", async () => {
		const { fn, last } = fakeFetch(200, mimoBody);
		const synth = mimoSpeech({ ...mimoCfg, voice: "Mia" }, auth, { fetchFn: fn });
		await synth("hi", { ...options, voice: "Mia" });
		expect(JSON.parse(last().body)).toMatchObject({ audio: { format: "mp3", voice: "Mia" } });
		await synth("hi", options);
		expect((JSON.parse(last().body) as { audio: { voice?: string } }).audio.voice).toBeUndefined();
	});

	test("a 200 without audio fails loud", async () => {
		const { fn } = fakeFetch(
			200,
			JSON.stringify({
				choices: [
					{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "text only" } },
				],
			}),
		);
		const synth = mimoSpeech(mimoCfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("mimo: no audio in response");
	});

	test("the error envelope renders as a loud, named error", async () => {
		const { fn } = fakeFetch(
			401,
			JSON.stringify({ error: { message: "Invalid API Key", type: "invalid_request_error" } }),
		);
		const synth = mimoSpeech(mimoCfg, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("mimo: HTTP 401 — Invalid API Key");
	});

	test("a resolve failure propagates before the wire", async () => {
		const { fn, seen } = fakeFetch(200, mimoBody);
		const synth = mimoSpeech({ ...mimoCfg, auth: "gone" }, auth, { fetchFn: fn });
		await expect(synth("hi", options)).rejects.toThrow("no such secret: gone");
		expect(seen.length).toBe(0);
	});
});

describe("synthesizeSpeech logfare dispatch", () => {
	test("the logfare arm reaches the logfare endpoint through the shared synthesizer", async () => {
		const { fn, last } = fakeFetch(200, MP3);
		const audio = await synthesizeSpeech(
			"One sentence.",
			{ kind: "logfare", model: "aura-2-en", auth: "logfare" },
			{
				auth,
				fetchFn: fn,
				remux: async (bytes) => bytes,
			},
		);
		expect(audio).toEqual([MP3]);
		expect(last().url).toBe("https://logfare.ai/v1/audio/speech");
	});
});

describe("cloud speech when the provider misbehaves", () => {
	test("a long reply is given longer to synthesize, up to five minutes", () => {
		expect(timeoutMs(4_000)).toBeGreaterThan(timeoutMs(100) + 60_000);
		expect(timeoutMs(1_000_000)).toBe(300_000);
	});

	test("a dead connection names the provider", async () => {
		const fetchFn = (async () => {
			throw new Error("socket closed");
		}) as unknown as typeof fetch;
		await expect(openrouterSpeech(cfg, auth, { fetchFn })("hi", options)).rejects.toThrow(
			"openrouter: request failed",
		);
		await expect(
			mimoSpeech({ ...cfg, kind: "mimo" }, auth, { fetchFn })("hi", options),
		).rejects.toThrow("mimo: request failed");
	});

	test("a runaway or empty answer never becomes a voice note", async () => {
		const huge = new Uint8Array(33 * 1024 * 1024);
		await expect(
			openrouterSpeech(cfg, auth, { fetchFn: fakeFetch(200, huge).fn })("hi", options),
		).rejects.toThrow("openrouter: response over");
		const mimo = (body: Uint8Array | string) =>
			mimoSpeech({ ...cfg, kind: "mimo" }, auth, { fetchFn: fakeFetch(200, body).fn })(
				"hi",
				options,
			);
		await expect(mimo(huge)).rejects.toThrow("mimo: response over");
		await expect(
			mimo(JSON.stringify({ choices: [{ message: { audio: { data: "" } } }] })),
		).rejects.toThrow("mimo: empty audio response");
	});
});
