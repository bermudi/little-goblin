import { describe, expect, test } from "bun:test";
import {
	chunkSpeech,
	detectLanguage,
	joinSpeech,
	pickVoice,
	STATUS_TAIL_MARK,
	speakable,
	speechContent,
	synthesizeSpeech,
} from "./tts.ts";

// Unpaired surrogate units in a piece: a high surrogate not followed by
// its low half, or a low half whose high went to a different piece.
// Splitting an emoji in two corrupts every downstream byte boundary.
function loneSurrogates(s: string): string[] {
	const bad: string[] = [];
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		const prev = s.charCodeAt(i - 1);
		const next = s.charCodeAt(i + 1);
		const high = code >= 0xd800 && code <= 0xdbff;
		const low = code >= 0xdc00 && code <= 0xdfff;
		const nextIsLow = next >= 0xdc00 && next <= 0xdfff;
		const prevIsHigh = prev >= 0xd800 && prev <= 0xdbff;
		if (high && !nextIsLow) bad.push(`high@${i}`);
		if (low && !prevIsHigh) bad.push(`low@${i}`);
	}
	return bad;
}

describe("tts", () => {
	test("chunks long input at sentence boundaries under the service guard", () => {
		const sentence = `${"word ".repeat(900)}done.`;
		const chunks = chunkSpeech(`${sentence} ${sentence} ${sentence}`, 10_000);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.every((chunk) => chunk.length <= 10_000)).toBe(true);
		expect(chunks.join(" ")).toBe(`${sentence} ${sentence} ${sentence}`);
	});

	// limit ≤ 2 with a surrogate pair at the head drove the cutter's
	// surrogate guard to end=0 — slice(0, 0) left `rest` untouched and the
	// loop pushed "" forever. These tests terminating is the assertion.
	test("limit 2 with a leading emoji terminates without halving the pair", () => {
		const chunks = chunkSpeech("\ud83d\ude00 hi there more text", 2);
		expect(chunks.length).toBeGreaterThan(0);
		expect(chunks.every((chunk) => chunk !== "")).toBe(true);
		for (const chunk of chunks) expect(loneSurrogates(chunk)).toEqual([]);
		expect(chunks.join("")).toContain("\ud83d\ude00");
		// The originally-reported repro: a lone leading high surrogate (an
		// unpaired unit by construction — it can only pass through, not be
		// halved) must not hang either.
		const lone = chunkSpeech("\ud83d hi there more text", 2);
		expect(lone.every((chunk) => chunk !== "")).toBe(true);
		expect(lone.join("")).toContain("\ud83d");
	});

	test("limit 1 with a leading emoji terminates and emits the pair whole", () => {
		const chunks = chunkSpeech("\ud83d\ude00 hi there more text", 1);
		expect(chunks).toContain("\ud83d\ude00");
		expect(chunks.every((chunk) => chunk !== "")).toBe(true);
		for (const chunk of chunks) expect(loneSurrogates(chunk)).toEqual([]);
	});

	test("an onemin config chunks at 1min's 4,096-char text cap, not the global 10k", async () => {
		// 1min's TTS feature rejects text over 4,096 characters — the
		// per-kind limit (4k, with margin) must apply without a caller
		// passing chunkLimit.
		const calls: string[] = [];
		const synth = async (text: string) => {
			calls.push(text);
			return new Uint8Array([1]);
		};
		const text = `${"Filler words to carry the sentence along. ".repeat(120)}End.`;
		await synthesizeSpeech(
			text,
			{ kind: "onemin", model: "tts-1", auth: "onemin", voice: "alloy" },
			{
				synthesize: synth,
				remux: async () => new Uint8Array([79, 103, 103, 83]),
			},
		);
		expect(calls.length).toBeGreaterThan(1);
		expect(calls.every((chunk) => chunk.length <= 4_000)).toBe(true);
		expect(calls.join(" ")).toBe(text);
	});

	test("button speech strips the status tail and markdown", () => {
		// Built with the shared marker — this test is the cross-file
		// contract: what delivery appends, speakable strips.
		expect(
			speakable(
				`## Hello **there**\n\nRead [the guide](https://example.com).${STATUS_TAIL_MARK}⚙ bash pwd`,
			),
		).toBe("Hello there\n\nRead the guide.");
	});

	test("symbols that would read aloud become speech-shaped text", () => {
		// The voice says "asterisk", "bar", "minus" — markdown furniture
		// must leave the text, not just hide from the renderer.
		expect(
			speakable(
				"## Rules\n\n---\n\n| name | value |\n| --- | :-: |\n| alpha | 1 |\n| beta | 2 |\n\nsnake_case_name and `_ital_`",
			),
		).toBe("Rules\n\nname, value\n\nalpha, 1\nbeta, 2\n\nsnake case name and ital");
		expect(speakable("Tom &amp; Jerry &quot;quoted&quot;")).toBe(`Tom & Jerry "quoted"`);
		// Idempotent — tg callers pre-strip, the speaker boundary strips again.
		const once = speakable("| a | b |\n| --- | --- |\n| c | d |");
		expect(speakable(once)).toBe(once);
	});

	test("less-than and greater-than signs do not swallow the words between them", () => {
		expect(speakable("Keep it <$20 and buy sizes >40.")).toContain("20 and buy sizes");
		expect(speakable("Use it when x < 5 or y > 3.")).toContain("5 or y");
		expect(speakable('One<br/>two <b class="x">bold</b> <!-- hidden --> <https://example.com/a> end')).toBe(
			"Onetwo bold   end",
		);
	});

	test("voice mode keeps code blocks and long urls as supplemental text", () => {
		const url = `https://example.com/${"a".repeat(80)}`;
		const content = speechContent(`Start.\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n${url}\n\nDone.`);
		expect(content.spoken).toBe("Start.\n\nDone.");
		expect(content.supplemental).toContain("const x = 1;");
		expect(content.supplemental).toContain(url);
	});

	test("triple backticks on one line still send their command as text", () => {
		expect(speechContent("```ls -la```")).toEqual({ spoken: "", supplemental: "```\nls -la\n```" });
		const content = speechContent("Use ```alpha``` and then ```beta``` after.");
		expect(content.spoken).toContain("and then");
		expect(content.supplemental).toBe("```\nalpha\n```\n\n```\nbeta\n```");
		expect(speechContent("````\nx\n````").supplemental).toBe("```\nx\n```");
	});

	test("a multiplication is not spoken as one long number", () => {
		expect(speakable("2*3 is six, 3 * 4 is twelve and 2**10 is 1024.")).toBe(
			"2*3 is six, 3 * 4 is twelve and 2**10 is 1024.",
		);
		expect(speakable("**Total**: *5* files, ~~old~~ 2 **new** 3")).toBe("Total: 5 files, old 2 new 3");
	});

	test("a tilde that is not strikethrough stays in the words", () => {
		expect(speakable("Edit ~/notes.txt, it costs about ~$5, ~~not~~ ten.")).toBe(
			"Edit ~/notes.txt, it costs about ~$5, not ten.",
		);
		expect(speechContent("Run:\n\n~~~sh\nls -la\n~~~\n\nDone.")).toEqual({
			spoken: "Run:\n\nDone.",
			supplemental: "```\nls -la\n```",
		});
	});

	test("a very long blank run does not stall a spoken reply", () => {
		const started = performance.now();
		expect(speakable(`${" ".repeat(40_000)}x`)).toBe("x");
		expect(speakable(`a${" \t".repeat(20_000)}b`)).toBe("a b");
		expect(performance.now() - started).toBeLessThan(500);
	});

	test("synthesizes every internal chunk as ogg/opus", async () => {
		const calls: Array<{ text: string; outputFormat: string; voice: string; lang: string }> = [];
		const synth = async (
			text: string,
			options: { voice: string; lang: string; outputFormat: string },
		) => {
			calls.push({
				text,
				outputFormat: options.outputFormat,
				voice: options.voice,
				lang: options.lang,
			});
			return new Uint8Array([26, 69, 223, 163]);
		};
		const audio = await synthesizeSpeech(
			"One sentence. Two sentence.",
			{
				kind: "edge",
				voice: "en-US-AriaNeural",
				rate: "+10%",
			},
			{
				synthesize: synth,
				chunkLimit: 15,
				remux: async () => new Uint8Array([79, 103, 103, 83]),
			},
		);
		expect(calls).toEqual([
			{
				text: "One sentence.",
				outputFormat: "webm-24khz-16bit-mono-opus",
				voice: "en-US-AriaNeural",
				lang: "en-US",
			},
			{
				text: "Two sentence.",
				outputFormat: "webm-24khz-16bit-mono-opus",
				voice: "en-US-AriaNeural",
				lang: "en-US",
			},
		]);
		expect(audio).toHaveLength(2);
		expect(new TextDecoder().decode(audio[0]!.slice(0, 4))).toBe("OggS");
	});

	test("chunks synthesize with bounded parallelism, output stays in chunk order", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		let callIndex = 0;
		const synth = async () => {
			const i = callIndex++;
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, (7 - i) * 10));
			inFlight--;
			return new Uint8Array([i]);
		};
		const audio = await synthesizeSpeech(
			"One. Two. Three. Four. Five. Six. Seven.",
			{ kind: "edge", voice: "en-US-AriaNeural" },
			{ synthesize: synth, chunkLimit: 7, remux: async (b: Uint8Array) => b },
		);
		expect(maxInFlight).toBeGreaterThan(1);
		expect(maxInFlight).toBeLessThanOrEqual(3);
		expect(audio.map((a) => a[0])).toEqual([0, 1, 2, 3, 4, 5, 6]);
	});

	test("a worker failure stops new chunks and joins in-flight work before rejecting", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let fail!: (err: Error) => void;
		const failure = new Promise<Uint8Array>((_resolve, reject) => {
			fail = reject;
		});
		const calls: string[] = [];
		let finished = false;
		const speech = synthesizeSpeech(
			"One. Two. Three. Four. Five.",
			{ kind: "edge", voice: "en-US-AriaNeural" },
			{
				chunkLimit: 7,
				synthesize: async (chunk) => {
					calls.push(chunk);
					if (chunk === "One.") return failure;
					await gate;
					return new Uint8Array([1]);
				},
				remux: async (audio) => audio,
			},
		);
		const observed = speech.then(
			() => {
				finished = true;
			},
			() => {
				finished = true;
			},
		);
		expect(calls).toEqual(["One.", "Two.", "Three."]);
		const err = new Error("provider failed");
		fail(err);
		await Promise.resolve();
		await Promise.resolve();
		expect(finished).toBe(false);
		release();
		await expect(speech).rejects.toBe(err);
		await observed;
		expect(calls).toEqual(["One.", "Two.", "Three."]);
	});

	test("an overridden voice carries its language into the SSML", async () => {
		// The speak tool swaps the whole config voice exactly like index.ts
		// does — the invariant this pins: a Spanish voice name must yield a
		// Spanish SSML lang.
		const config = {
			kind: "edge" as const,
			voice: "en-US-AriaNeural",
			voices: ["es-ES-ElviraNeural"],
		};
		const calls: Array<{ voice: string; lang: string }> = [];
		await synthesizeSpeech(
			"Hola.",
			{ ...config, voice: "es-ES-ElviraNeural" },
			{
				synthesize: async (_text, options) => {
					calls.push({ voice: options.voice, lang: options.lang });
					return new Uint8Array([1]);
				},
				remux: async () => new Uint8Array([79, 103, 103, 83]),
			},
		);
		expect(calls).toEqual([{ voice: "es-ES-ElviraNeural", lang: "es-ES" }]);
	});
});

describe("voice cast", () => {
	test("the reply's language casts its voice; the default speaks english", () => {
		expect(
			pickVoice("¿Listo para mañana? Sí, claro.", "en-US-AndrewNeural", ["es-MX-JorgeNeural"]),
		).toBe("es-MX-JorgeNeural");
		expect(
			pickVoice("Sure — done and working. Let me know if you need more.", "en-US-AndrewNeural", [
				"es-MX-JorgeNeural",
			]),
		).toBe("en-US-AndrewNeural");
	});

	test("short or ambiguous text falls back to the default voice", () => {
		// One spanish signal each — under the decision bar.
		expect(pickVoice("Listo.", "en-US-AndrewNeural", ["es-MX-JorgeNeural"])).toBe(
			"en-US-AndrewNeural",
		);
		expect(pickVoice("OK, done.", "en-US-AndrewNeural", ["es-MX-JorgeNeural"])).toBe(
			"en-US-AndrewNeural",
		);
		expect(pickVoice("42 + 58 = 100", "en-US-AndrewNeural", ["es-MX-JorgeNeural"])).toBe(
			"en-US-AndrewNeural",
		);
	});

	test("unaccented spanish still sniffs via function words", () => {
		expect(detectLanguage("Listo, gracias. El cambio esta hecho")).toBe("es");
		expect(detectLanguage("Sure, the work is done and the build is green")).toBe("en");
	});

	test("an accented loanword or name in english doesn't cast spanish", () => {
		// é/á/ü ride english text (résumé, café, José) — a borrowed word is
		// weak evidence, never a whole-sentence verdict.
		for (const text of [
			"José fixed it.",
			"Send me your résumé.",
			"Meet me at the café after lunch.",
			"The piñata was the best part of the party.",
		]) {
			expect(detectLanguage(text), text).not.toBe("es");
		}
		// The strong marks stay decisive on their own.
		expect(detectLanguage("Mañana.")).toBe("es");
		expect(detectLanguage("¿Seguro?")).toBe("es");
		expect(detectLanguage("Está lindísimo todo esto")).toBe("es");
	});

	test("without a cast, the default voice speaks everything", () => {
		expect(pickVoice("Hola, ¿qué tal?", "en-US-AndrewNeural", undefined)).toBe(
			"en-US-AndrewNeural",
		);
	});

	test("synthesis auto-matches a configured cast", async () => {
		const calls: Array<{ voice: string; lang: string }> = [];
		await synthesizeSpeech(
			"¿Listo para mañana? Sí, claro.",
			{ kind: "edge", voice: "en-US-AndrewNeural", voices: ["es-MX-JorgeNeural"] },
			{
				synthesize: async (_text, options) => {
					calls.push({ voice: options.voice, lang: options.lang });
					return new Uint8Array([1]);
				},
				remux: async () => new Uint8Array([79, 103, 103, 83]),
			},
		);
		expect(calls).toEqual([{ voice: "es-MX-JorgeNeural", lang: "es-MX" }]);
	});
});

describe("joinSpeech", () => {
	const tone = (seconds: number): Uint8Array => {
		const made = Bun.spawnSync([
			"ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
			"-ac", "1", "-c:a", "libopus", "-f", "ogg", "pipe:1",
		]);
		expect(made.exitCode).toBe(0);
		return new Uint8Array(made.stdout);
	};
	const seconds = (audio: Uint8Array): number => {
		const decoded = Bun.spawnSync(
			["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
			{ stdin: audio },
		);
		expect(decoded.exitCode).toBe(0);
		return decoded.stdout.byteLength / 2 / 16_000;
	};

	test("the parts of a long text become one playable voice note, in order and full length", async () => {
		const joined = await joinSpeech([tone(1), tone(2)]);
		expect(joined).toHaveLength(1);
		expect(seconds(joined[0] ?? new Uint8Array())).toBeCloseTo(3, 0);
	});

	test("one part is returned untouched", async () => {
		const only = new Uint8Array([1, 2, 3]);
		expect(await joinSpeech([only])).toEqual([only]);
	});

	test("a failed join keeps every part", async () => {
		const parts = [new Uint8Array([1]), new Uint8Array([2])];
		expect(await joinSpeech(parts)).toEqual(parts);
	});
});
