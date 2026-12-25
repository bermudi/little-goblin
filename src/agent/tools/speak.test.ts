import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTools } from "./mod.ts";
import { speakInputSchema, speakTool } from "./speak.ts";

const dirs: string[] = [];
const opts = { toolCallId: "t1", messages: [], context: {} };

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
});

describe("speak", () => {
	test("is absent when tts is not configured", () => {
		expect(makeTools({ cwd: "/tmp" }).speak).toBeUndefined();
	});

	test("only text files are read aloud, and a .txt is spoken as written", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-speak-"));
		dirs.push(dir);
		writeFileSync(join(dir, "note.txt"), "# not a heading **here**");
		writeFileSync(join(dir, "data.csv"), "a,b");
		const inputs: string[] = [];
		const tool = speakTool(
			dir,
			async (text) => {
				inputs.push(text);
				return [];
			},
			async () => undefined,
		);
		expect(await tool.execute!({ path: "data.csv" }, opts)).toMatchObject({
			error: expect.stringContaining("plain-text or Markdown"),
		});
		await tool.execute!({ path: "note.txt" }, opts);
		expect(inputs).toEqual(["# not a heading **here**"]);
	});

	test("synthesizes a text file directly and delivers every chunk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-speak-"));
		dirs.push(dir);
		writeFileSync(join(dir, "note.md"), "Read this from disk.");
		const inputs: string[] = [];
		const delivered: number[] = [];
		const callIds: string[] = [];
		const t = speakTool(
			dir,
			async (text) => {
				inputs.push(text);
				return [new Uint8Array([1]), new Uint8Array([2])];
			},
			async (audio, toolCallId) => {
				delivered.push(audio[0]!);
				callIds.push(toolCallId);
				return undefined;
			},
		);
		const out = await t.execute!({ path: "note.md" }, opts);
		expect(inputs).toEqual(["Read this from disk."]);
		expect(delivered).toEqual([1, 2]);
		expect(callIds).toEqual(["t1", "t1"]);
		expect(out).toEqual({ sent: 2 });
	});

	test("Markdown is read as speech, not as symbols, and what is left out is named", async () => {
		const inputs: string[] = [];
		const t = speakTool(
			"/tmp",
			async (text) => {
				inputs.push(text);
				return [new Uint8Array([1])];
			},
			async () => undefined,
		);
		const out = await t.execute!(
			{ text: "## Plan\n\n**Two** steps, see [the guide](https://example.dev/guide).\n\n—\nThen rest.\n\n```sh\nbun test\n```" },
			opts,
		);
		expect(inputs).toEqual(["Plan\n\nTwo steps, see the guide.\n\n—\nThen rest."]);
		expect(out).toEqual({ sent: 1, not_spoken: "code blocks and long links were left out of the audio" });
	});

	test("text that is only code is refused instead of spoken as nothing", async () => {
		let synthesized = 0;
		const t = speakTool(
			"/tmp",
			async () => {
				synthesized += 1;
				return [new Uint8Array([1])];
			},
			async () => undefined,
		);
		const out = (await t.execute!({ text: "```sh\nbun test\n```" }, opts)) as { error?: string };
		expect(out.error).toContain("nothing to speak");
		expect(synthesized).toBe(0);
	});

	test("a stop between voice notes sends no more of them", async () => {
		const controller = new AbortController();
		const delivered: number[] = [];
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
			async (audio) => {
				delivered.push(audio[0]!);
				controller.abort();
				return undefined;
			},
		);
		const out = await t.execute!({ text: "three parts" }, { ...opts, abortSignal: controller.signal });
		expect(delivered).toEqual([1]);
		expect(out).toEqual({ error: "stopped after 1 of 3 voice notes" });
	});

	test("a delivery failure mid-batch says how many arrived, not that synthesis failed", async () => {
		let calls = 0;
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
			async () => {
				calls += 1;
				if (calls === 2) throw new Error("telegram said no");
				return undefined;
			},
		);
		const out = (await t.execute!({ text: "three parts" }, opts)) as { error?: string };
		expect(out.error).not.toContain("synthesis");
		expect(out.error).toContain("telegram said no");
		expect(out.error).toContain("voice note 2 of 3");
		expect(out.error).toContain("1 already arrived");
		expect(calls).toBe(2);
	});

	test("a timed-out voice note is reported as maybe arrived, not as lost", async () => {
		let calls = 0;
		const timeout = Object.assign(new Error("sendVoice timed out after 30000ms"), { name: "TelegramTimeoutError" });
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
			async () => {
				calls += 1;
				if (calls === 2) throw timeout;
				return undefined;
			},
		);
		const out = (await t.execute!({ text: "three parts" }, opts)) as { error?: string };
		expect(out.error).toContain("voice note 2 of 3 timed out and may have arrived");
		expect(out.error).toContain("ask the operator whether note 2 arrived");
		expect(out.error).not.toContain("was not delivered");
	});

	test("surfaces synthesis failure as a tool result", async () => {
		const t = speakTool(
			"/tmp",
			async () => {
				throw new Error("edge is down");
			},
			async () => undefined,
		);
		const out = (await t.execute!({ text: "hello" }, opts)) as { error?: string };
		expect(out.error).toContain("edge is down");
	});
});

describe("speak input rule", () => {
	test("input is exactly one of text or path", () => {
		expect(speakInputSchema().safeParse({ text: "hi" }).success).toBe(true);
		expect(speakInputSchema().safeParse({ path: "note.md" }).success).toBe(true);
		expect(speakInputSchema().safeParse({ text: "hi", path: "note.md" }).success).toBe(false);
		expect(speakInputSchema().safeParse({}).success).toBe(false);
	});
});

describe("speak voice choice", () => {
	const allow = ["en-US-AriaNeural", "es-ES-ElviraNeural"];

	test("threads a chosen voice to synthesize", async () => {
		const calls: Array<{ text: string; voice?: string | undefined }> = [];
		const t = speakTool(
			"/tmp",
			async (text, voice) => {
				calls.push({ text, voice });
				return [new Uint8Array([1])];
			},
			async () => undefined,
			undefined,
			allow,
		);
		const out = await t.execute!({ text: "hola", voice: "es-ES-ElviraNeural" }, opts);
		expect(out).toEqual({ sent: 1 });
		expect(calls).toEqual([{ text: "hola", voice: "es-ES-ElviraNeural" }]);
	});

	test("omitting the voice threads undefined — default synthesis", async () => {
		const calls: Array<{ text: string; voice?: string | undefined }> = [];
		const t = speakTool(
			"/tmp",
			async (text, voice) => {
				calls.push({ text, voice });
				return [new Uint8Array([1])];
			},
			async () => undefined,
			undefined,
			allow,
		);
		await t.execute!({ text: "hi" }, opts);
		expect(calls).toEqual([{ text: "hi", voice: undefined }]);
	});

	test("a voice outside the allowlist fails schema validation", () => {
		const parsed = speakInputSchema(allow).safeParse({ text: "hola", voice: "es-MX-DaliaNeural" });
		expect(parsed.success).toBe(false);
	});

	test("a voice without configured alternates fails schema validation", () => {
		expect(speakInputSchema().safeParse({ text: "hi", voice: "es-ES-ElviraNeural" }).success).toBe(
			false,
		);
	});

	test("the description offers the configured voices, and stays bare without them", () => {
		const withVoices = speakTool(
			"/tmp",
			async () => [],
			async () => undefined,
			undefined,
			allow,
		);
		expect(withVoices.description).toContain("es-ES-ElviraNeural");
		const bare = speakTool(
			"/tmp",
			async () => [],
			async () => undefined,
		);
		expect(bare.description).toBe(
			"Synthesize text or a plain-text/Markdown file and send it as voice notes.",
		);
	});
});

describe("speak recording indicator", () => {
	test("record_voice brackets synthesis — started before, stopped after delivery", async () => {
		const events: string[] = [];
		const t = speakTool(
			"/tmp",
			async () => {
				events.push("synthesize");
				return [new Uint8Array([1])];
			},
			async () => {
				events.push("deliver");
				return undefined;
			},
			() => {
				events.push("recording-start");
				return () => events.push("recording-stop");
			},
		);
		await t.execute!({ text: "hello" }, opts);
		expect(events).toEqual(["recording-start", "synthesize", "deliver", "recording-stop"]);
	});

	test("a failed synthesis still stops the indicator", async () => {
		const events: string[] = [];
		const t = speakTool(
			"/tmp",
			async () => {
				throw new Error("edge is down");
			},
			async () => undefined,
			() => {
				events.push("recording-start");
				return () => events.push("recording-stop");
			},
		);
		const out = (await t.execute!({ text: "x" }, opts)) as { error?: string };
		expect(out.error).toContain("edge is down");
		expect(events).toEqual(["recording-start", "recording-stop"]);
	});
});

describe("speak titles and saved files", () => {
	const capture = (parts = 1, cwd = "/tmp") => {
		const titles: string[] = [];
		const t = speakTool(
			cwd,
			async () => Array.from({ length: parts }, () => new Uint8Array([1])),
			async (_audio, _toolCallId, title) => {
				titles.push(title);
				return undefined;
			},
		);
		return { t, titles };
	};

	test("an explicit title is trimmed and passed to delivery", async () => {
		const { t, titles } = capture();
		const out = await t.execute!({ text: "hello", title: "  Episode 1  " }, opts);
		expect(titles).toEqual(["Episode 1"]);
		expect(out).toEqual({ sent: 1 });
	});

	test("title is trimmed and must be 1 to 120 characters", () => {
		const parsed = speakInputSchema().safeParse({ text: "hi", title: "  Ep 1  " });
		expect(parsed.success).toBe(true);
		if (parsed.success) expect(parsed.data.title).toBe("Ep 1");
		expect(speakInputSchema().safeParse({ text: "hi", title: "   " }).success).toBe(false);
		expect(speakInputSchema().safeParse({ text: "hi", title: "x".repeat(120) }).success).toBe(true);
		expect(speakInputSchema().safeParse({ text: "hi", title: "x".repeat(121) }).success).toBe(false);
	});

	test("a markdown source takes its first ATX heading, inline markup stripped", async () => {
		const { t, titles } = capture();
		await t.execute!({ text: "Intro\n\n```\n# Not this\n```\n\n# **Bold** _title_\n\nbody" }, opts);
		expect(titles).toEqual(["Bold title"]);
	});

	test("a heading in a file with Windows line endings is the title", async () => {
		const { t, titles } = capture();
		await t.execute!({ text: "Intro\r\n\r\n# Rivers\r\n\r\nbody" }, opts);
		expect(titles).toEqual(["Rivers"]);
	});

	test("a markdown file without a heading uses its basename", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-speak-"));
		dirs.push(dir);
		writeFileSync(join(dir, "chapter_one.md"), "plain words");
		const { t, titles } = capture(1, dir);
		await t.execute!({ path: "chapter_one.md" }, opts);
		expect(titles).toEqual(["chapter_one"]);
	});

	test("text with no heading gets the default title Voice note", async () => {
		const { t, titles } = capture();
		await t.execute!({ text: "just words" }, opts);
		expect(titles).toEqual(["Voice note"]);
	});

	test("a .txt file with a heading-like line uses its basename", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-speak-"));
		dirs.push(dir);
		writeFileSync(join(dir, "shopping.txt"), "# x\nmilk");
		const { t, titles } = capture(1, dir);
		await t.execute!({ path: "shopping.txt" }, opts);
		expect(titles).toEqual(["shopping"]);
	});

	test("several parts title each part with its position", async () => {
		const { t, titles } = capture(3);
		await t.execute!({ text: "hello", title: "Episode" }, opts);
		expect(titles).toEqual(["Episode (1 of 3)", "Episode (2 of 3)", "Episode (3 of 3)"]);
	});

	test("a derived title is capped at 120 characters", async () => {
		const { t, titles } = capture();
		await t.execute!({ text: `# ${"word ".repeat(40)}` }, opts);
		expect(titles).toEqual(["word ".repeat(40).trim().slice(0, 120).trim()]);
		expect(titles[0]!.length).toBeLessThanOrEqual(120);
	});

	test("the success result lists the saved paths", async () => {
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2])],
			async (_audio, _toolCallId, title) => `/saved/${title}.ogg`,
		);
		const out = await t.execute!({ text: "hello", title: "Ep" }, opts);
		expect(out).toEqual({ sent: 2, files: ["/saved/Ep (1 of 2).ogg", "/saved/Ep (2 of 2).ogg"] });
	});

	test("a partial delivery failure lists the delivered files", async () => {
		let calls = 0;
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
			async (_audio, _toolCallId, title) => {
				calls += 1;
				if (calls === 2) throw new Error("telegram said no");
				return `/saved/${title}.ogg`;
			},
		);
		const out = (await t.execute!({ text: "three parts", title: "Ep" }, opts)) as {
			error?: string;
			files?: string[];
		};
		expect(out.error).toContain("voice note 2 of 3");
		expect(out.files).toEqual(["/saved/Ep (1 of 3).ogg"]);
	});

	test("a stop after some parts lists the files already delivered", async () => {
		const controller = new AbortController();
		const t = speakTool(
			"/tmp",
			async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
			async (_audio, _toolCallId, title) => {
				controller.abort();
				return `/saved/${title}.ogg`;
			},
		);
		const out = await t.execute!({ text: "three parts", title: "Ep" }, { ...opts, abortSignal: controller.signal });
		expect(out).toEqual({
			error: "stopped after 1 of 3 voice notes",
			files: ["/saved/Ep (1 of 3).ogg"],
		});
	});
});
