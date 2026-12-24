import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { safeValidateTypes } from "@ai-sdk/provider-utils";
import { readFileTool, readTextFile, sniffImage, MAX_FILE_BYTES } from "./read.ts";
import { tmpDir } from "../../testkit.ts";

const opts = { toolCallId: "t1" };

describe("read_file", () => {
	test("guards large pages against the remaining context", async () => {
		const dir = tmpDir("goblin-read-context-");
		writeFileSync(
			join(dir, "large.txt"),
			Array.from({ length: 24 }, () => "x".repeat(2_000)).join("\n"),
		);
		const fill = { used: 170_000, limit: 256_000 };
		const guarded = readFileTool(dir, false, undefined, () => fill);
		const refused = (await guarded.execute!({ path: "large.txt" }, opts)) as { error?: string };
		expect(refused.error).toBe(
			"read_file refused: this page is ~12k tokens and your context is at 170k of 256k (66%) — reading it would pass 70%. Hand it to a child instead: agent spawn with background: false, a task naming the path and your question; keep only its answer. Or read a smaller range with offset/limit.",
		);
		fill.used = 50_000;
		const allowed = (await guarded.execute!({ path: "large.txt" }, opts)) as { content?: string };
		expect(allowed.content).toContain("xxxxxxxx");
	});

	test("a context-guard refusal without the agent tool names no spawn", async () => {
		const dir = tmpDir("goblin-read-context-");
		writeFileSync(
			join(dir, "large.txt"),
			Array.from({ length: 24 }, () => "x".repeat(2_000)).join("\n"),
		);
		const fill = { used: 170_000, limit: 256_000 };
		const noAgent = readFileTool(dir, false, undefined, () => fill, undefined, () => false);
		const refused = (await noAgent.execute!({ path: "large.txt" }, opts)) as { error?: string };
		expect(refused.error).toBe(
			"read_file refused: this page is ~12k tokens and your context is at 170k of 256k (66%) — reading it would pass 70%. Read a smaller range with offset/limit.",
		);
		expect(refused.error).not.toContain("agent spawn");
		const withAgent = readFileTool(dir, false, undefined, () => fill, undefined, () => true);
		const refusedWithAgent = (await withAgent.execute!({ path: "large.txt" }, opts)) as { error?: string };
		expect(refusedWithAgent.error).toContain("Hand it to a child instead: agent spawn");
	});

	test("small pages and tools without live context fill remain readable", async () => {
		const dir = tmpDir("goblin-read-context-");
		writeFileSync(join(dir, "small.txt"), "x".repeat(4_000));
		const guarded = readFileTool(dir, false, undefined, () => ({ used: 250_000, limit: 256_000 }));
		const small = (await guarded.execute!({ path: "small.txt" }, opts)) as { error?: string };
		expect(small.error).toBeUndefined();
		const unguarded = (await readFileTool(dir).execute!({ path: "small.txt" }, opts)) as {
			error?: string;
		};
		expect(unguarded.error).toBeUndefined();
	});
	test("the command suggested for a huge line reads that file, whatever its name holds", async () => {
		const dir = tmpDir("goblin-read-");
		const name = "price $5 `id` \"x\".json";
		writeFileSync(join(dir, name), `{"a":"${"y".repeat(70_000)}"}\n`);
		const out = (await readFileTool(dir).execute!({ path: name }, opts)) as { content: string };
		const command = out.content.slice(out.content.indexOf("sed -n"));
		expect(execFileSync("bash", ["-c", command], { cwd: dir }).toString()).toStartWith('{"a":"yyy');
	});

	test("cutting a long line never leaves half of a character pair", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "emoji.txt"), `${"a".repeat(1999)}\u{1F600}${"b".repeat(100)}\n`);
		const out = (await readFileTool(dir).execute!({ path: "emoji.txt" }, opts)) as { content: string };
		expect(out.content.isWellFormed()).toBe(true);
	});

	test("every page read, an empty file included, reports what its source says about it", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "empty.txt"), "");
		writeFileSync(join(dir, "full.txt"), "words\n");
		const sources = {
			lookup: () => ({ trust: "trusted", origins: ["test"] }),
		} as unknown as Parameters<typeof readFileTool>[4];
		const reads: unknown[] = [];
		const tool = readFileTool(dir, false, undefined, undefined, sources);
		for (const path of ["empty.txt", "full.txt"]) {
			await tool.execute!({ path }, { ...opts, noteRead: (read: unknown) => reads.push(read) } as typeof opts);
		}
		expect(reads).toEqual([
			{ trust: "trusted", origins: ["test"] },
			{ trust: "trusted", origins: ["test"] },
		]);
	});

	test("a page the context guard refuses does not count as a read", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "SKILL.md"), Array.from({ length: 24 }, () => "x".repeat(2_000)).join("\n"));
		const seen: string[] = [];
		const fill = { used: 170_000, limit: 256_000 };
		const tool = readFileTool(dir, false, (abs) => seen.push(abs), () => fill);
		await tool.execute!({ path: "SKILL.md" }, opts);
		expect(seen).toEqual([]);
		fill.used = 1_000;
		await tool.execute!({ path: "SKILL.md" }, opts);
		expect(seen).toEqual([join(dir, "SKILL.md")]);
	});

	test("reads a file with line numbers", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), "one\ntwo\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt" }, opts)) as {
			content?: string;
			lines?: number;
			error?: string;
		};
		expect(out.error).toBeUndefined();
		expect(out.content).toBe("1\tone\n2\ttwo\n");
		expect(out.lines).toBe(2);
	});

	test("oversized file is refused before it is read", async () => {
		const dir = tmpDir("goblin-read-");
		const fd = openSync(join(dir, "big.log"), "w");
		ftruncateSync(fd, 9 * 1024 * 1024);
		closeSync(fd);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "big.log" }, opts)) as { error?: string };
		expect(out.error).toContain("file too large");
	});

	test("a limit that cannot page is refused at the schema, not coerced", async () => {
		const t = readFileTool(tmpDir("goblin-read-"));
		for (const limit of [0, -1]) {
			const res = await safeValidateTypes({
				value: { path: "f.txt", limit },
				schema: t.input,
			});
			expect(res.success).toBe(false);
		}
		const ok = await safeValidateTypes({
			value: { path: "f.txt", limit: 1 },
			schema: t.input,
		});
		expect(ok.success).toBe(true);
	});

	test("a file exactly at the size cap is read; one byte more is refused", async () => {
		const dir = tmpDir("goblin-read-");
		const t = readFileTool(dir);
		writeFileSync(join(dir, "at-cap.txt"), "a".repeat(MAX_FILE_BYTES));
		const atCap = (await t.execute!({ path: "at-cap.txt" }, opts)) as { error?: string };
		expect(atCap.error).toBeUndefined();
		writeFileSync(join(dir, "over-cap.txt"), "a".repeat(MAX_FILE_BYTES + 1));
		const over = (await t.execute!({ path: "over-cap.txt" }, opts)) as { error?: string };
		expect(over.error).toContain("file too large");
	});

	test("byte-cap truncation emits complete lines plus a continuation notice", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(
			join(dir, "f.txt"),
			Array.from({ length: 3000 }, (_, i) => `line-${i}-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`).join("\n"),
		);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt" }, opts)) as {
			content?: string;
			shown?: number;
			lines?: number;
		};
		expect(out.shown!).toBeLessThan(3000);
		expect(out.lines!).toBe(3000);
		const emitted = out.content!.split("\n").filter((l) => /^\d+\t/.test(l));
		expect(emitted.length).toBe(out.shown!);
		expect(out.content).toMatch(
			/\[Showing lines 1–\d+ of 3000 \(64KB limit\)\. Use offset=\d+ to continue\.\]/,
		);
		const next = Number(out.content!.match(/Use offset=(\d+)/)![1]);
		const page2 = (await t.execute!({ path: "f.txt", offset: next }, opts)) as { content?: string };
		expect(page2.content!.startsWith(`${next}\tline-${next - 1}-`)).toBe(true);
	});

	test("an offset past EOF is an error carrying the real line count", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), "a\nb\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt", offset: 99 }, opts)) as { error?: string };
		expect(out.error).toContain("offset 99 is beyond end of file (2 lines)");
	});

	test("a single line bigger than the cap gets a bash fallback, not a marker", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "min.txt"), `x`.repeat(100 * 1024));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "min.txt" }, opts)) as {
			content?: string;
			shown?: number;
		};
		expect(out.shown).toBe(0);
		expect(out.content).toContain("exceeds the 64KB read_file cap");
		expect(out.content).toContain("sed -n '1p'");
	});

	test("a user limit that stops early says how many lines remain", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n"));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt", offset: 2, limit: 3 }, opts)) as {
			content?: string;
			shown?: number;
		};
		expect(out.content!.startsWith("2\tl1\n3\tl2\n4\tl3\n")).toBe(true);
		expect(out.content).toContain("[6 more lines in file. Use offset=5 to continue.]");
	});

	test("a NUL past the first 8KB still marks the file binary", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.bin"), Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.bin" }, opts)) as { error?: string };
		expect(out.error).toContain("binary file");
	});

	test("invalid utf-8 is refused, not lossily decoded", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.bin"), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.bin" }, opts)) as { error?: string };
		expect(out.error).toContain("binary file");
	});

	test("missing file and directory errors", async () => {
		const dir = tmpDir("goblin-read-");
		const t = readFileTool(dir);
		const missing = (await t.execute!({ path: "nope" }, opts)) as { error?: string };
		expect(missing.error).toContain("file not found");
		const asDir = (await t.execute!({ path: "." }, opts)) as { error?: string };
		expect(asDir.error).toContain("is a directory");
	});
});

describe("read_file special files", () => {
	test("a FIFO is refused, not blocked on forever", () => {
		const dir = tmpDir("goblin-read-");
		const fifo = join(dir, "pipe");
		execFileSync("mkfifo", [fifo]);
		const out = readTextFile(fifo, fifo);
		expect("error" in out).toBe(true);
		expect((out as { error: string }).error).toContain("refusing to read special file");
	});
});

describe("read_file line clamping", () => {
	test("jumbo lines are clamped with a truncation marker", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(
			join(dir, "wide.txt"),
			Array.from({ length: 30 }, (_, i) => `${i}:` + "x".repeat(3000)).join("\n"),
		);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "wide.txt" }, opts)) as {
			content?: string;
			shown?: number;
		};
		expect(out.shown).toBe(30);
		const emitted = out.content!.split("\n").filter((l) => /^\d+\t/.test(l));
		expect(emitted.length).toBe(30);
		expect(out.content).toContain("chars truncated — see the full line with bash");
		for (const line of emitted) {
			expect(line.length).toBeLessThan(2200);
		}
		expect(out.content!.length).toBeLessThan(30 * 2500);
	});
});

describe("read_file negative offsets", () => {
	test("offset=-5 shows exactly the last 5 lines with real line numbers", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n"));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt", offset: -5 }, opts)) as { content?: string };
		expect(out.content).toBe("26\tl25\n27\tl26\n28\tl27\n29\tl28\n30\tl29\n");
	});

	test("offset=-1 on a trailing-newline file returns the last real line, not a blank", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), "a\nb\nc\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt", offset: -1 }, opts)) as { content?: string };
		expect(out.content).toBe("3\tc\n");
	});

	test("a negative offset beyond the file clamps to the whole file, no error", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.txt"), "a\nb\nc\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.txt", offset: -500 }, opts)) as {
			content?: string;
			error?: string;
			lines?: number;
			shown?: number;
		};
		expect(out.error).toBeUndefined();
		expect(out.content!.startsWith("1\ta\n")).toBe(true);
		expect(out.lines).toBe(3);
		expect(out.shown).toBe(3);
	});
});

describe("read_file empty files", () => {
	test("a 0-byte file gets the empty note instead of a blank numbered line", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "empty.txt"), "");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "empty.txt" }, opts)) as {
			content?: string;
			lines?: number;
			shown?: number;
		};
		expect(out.content).toBe("[file is empty — 0 bytes]");
		expect(out.lines).toBe(0);
		expect(out.shown).toBe(0);
	});

	test("a whitespace-only file is not empty and keeps numbering", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "ws.txt"), " \n\t\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "ws.txt" }, opts)) as {
			content?: string;
			lines?: number;
		};
		expect(out.lines).toBe(2);
		expect(out.content!.startsWith("1\t \n")).toBe(true);
	});
});

describe("read_file did-you-mean", () => {
	test("a near-miss gets a suggestion", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "AGENTS.md"), "x");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "AGENT.md" }, opts)) as { error?: string };
		expect(out.error).toContain("file not found: AGENT.md");
		expect(out.error).toContain("did you mean: AGENTS.md");
	});

	test("a folder that can be entered but not listed is an error, not a silent miss", async () => {
		const dir = tmpDir("goblin-read-");
		const locked = join(dir, "locked");
		mkdirSync(locked);
		chmodSync(locked, 0o100);
		try {
			await expect(readFileTool(dir).execute!({ path: "locked/AGENT.md" }, opts)).rejects.toThrow("EACCES");
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	test("a totally unrelated miss gets no suggestion", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "AGENTS.md"), "x");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "zzzzzzzzz" }, opts)) as { error?: string };
		expect(out.error).toBe("file not found: zzzzzzzzz");
	});
});

describe("read_file images", () => {
	test("a PNG gets a structured image note with dimensions", async () => {
		const dir = tmpDir("goblin-read-");
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.from([0x00, 0x00, 0x00, 0x0d]),
			Buffer.from("IHDR", "latin1"),
			Buffer.from([0, 0, 0, 8, 0, 0, 0, 4, 8, 6, 0, 0, 0]),
		]);
		writeFileSync(join(dir, "img.png"), png);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "img.png" }, opts)) as {
			content?: string;
			lines?: number;
			shown?: number;
		};
		expect(out.lines).toBe(0);
		expect(out.content).toContain("[image file image/png 8x4");
		expect(out.content).toContain(`${png.length} bytes`);
		expect(out.content).toContain("cannot show images");
		expect(out.content).toContain("send it via Telegram");
	});

	test("the image note points at the vision tool when it is configured", async () => {
		const dir = tmpDir("goblin-read-");
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.from([0x00, 0x00, 0x00, 0x0d]),
			Buffer.from("IHDR", "latin1"),
			Buffer.from([0, 0, 0, 8, 0, 0, 0, 4, 8, 6, 0, 0, 0]),
		]);
		writeFileSync(join(dir, "img.png"), png);
		const t = readFileTool(dir, true);
		const out = (await t.execute!({ path: "img.png" }, opts)) as { content?: string };
		expect(out.content).toContain("Use the vision tool");
		expect(out.content).not.toContain("send it via Telegram");
	});

	test("a non-image binary still errors plainly", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "f.bin"), Buffer.from([0xff, 0x00, 0xfe, 0x62]));
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "f.bin" }, opts)) as { error?: string };
		expect(out.error).toContain("binary file");
	});
});

describe("unicode twins — read, edit, and write land on one file", () => {
	const nfc = "café.txt";
	const nfd = "cafe\u0301.txt";

	test("read_file resolves an NFD-named file from its NFC spelling", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, nfd), "hola\n");
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: nfc }, opts)) as { content?: string };
		expect(out.content).toContain("hola");
	});

	test("edit_file resolves the twin too — one file, content changed in place", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, nfd), "one\ntwo\n");
		const { editFileTool } = await import("./edit.ts");
		const out = (await editFileTool(dir).execute!(
			{ path: nfc, old_string: "two", new_string: "TWO" },
			opts,
		)) as { replaced?: number; error?: string; path?: string };
		expect(out.error).toBeUndefined();
		expect(out.replaced).toBe(1);
		expect(out.path).toBe(join(dir, nfd));
		expect(readdirSync(dir)).toEqual([nfd]);
		expect(readFileSync(join(dir, nfd), "utf8")).toBe("one\nTWO\n");
		expect(existsSync(join(dir, nfc))).toBe(false);
	});

	test("write_file targets the twin instead of forking a second file", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, nfd), "old");
		const { writeFileTool } = await import("./write.ts");
		const out = (await writeFileTool(dir).execute!({ path: nfc, content: "new" }, opts)) as {
			path?: string;
		};
		expect(out.path).toBe(join(dir, nfd));
		expect(existsSync(join(dir, nfc))).toBe(false);
	});
});

describe("sniffImage — JPEG marker walk", () => {
	const jpegWithSof = Buffer.from([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x1e, 0x00, 0x32, 0x00,
	]);

	test("SOF0 within the first 64 bytes yields dimensions", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(join(dir, "a.jpg"), jpegWithSof);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "a.jpg" }, opts)) as { content?: string };
		expect(out.content).toContain("[image file image/jpeg 50x30");
	});

	test("EXIF pushing SOF past 64 bytes still names the type, without dims", async () => {
		const dir = tmpDir("goblin-read-");
		const app1 = Buffer.alloc(64);
		app1[0] = 0xff;
		app1[1] = 0xd8;
		app1[2] = 0xff;
		app1[3] = 0xe1;
		app1.writeUInt16BE(0x1000, 4);
		writeFileSync(join(dir, "b.jpg"), app1);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "b.jpg" }, opts)) as { content?: string };
		expect(out.content).toContain("[image file image/jpeg,");
		expect(out.content).not.toMatch(/\d+x\d+/);
	});

	test("EXIF-sized prefix before SOF — dims found within the 4KB window", async () => {
		const dir = tmpDir("goblin-read-");
		const buf = Buffer.alloc(220);
		buf[0] = 0xff;
		buf[1] = 0xd8;
		buf[2] = 0xff;
		buf[3] = 0xe1;
		buf.writeUInt16BE(200, 4);
		buf[204] = 0xff;
		buf[205] = 0xc0;
		buf.writeUInt16BE(0x0011, 206);
		buf[208] = 0x08;
		buf.writeUInt16BE(30, 209);
		buf.writeUInt16BE(50, 211);
		writeFileSync(join(dir, "c.jpg"), buf);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "c.jpg" }, opts)) as { content?: string };
		expect(out.content).toContain("[image file image/jpeg 50x30");
	});

	test("the 2000-line ceiling caps short-line files before bytes do", async () => {
		const dir = tmpDir("goblin-read-");
		writeFileSync(
			join(dir, "many.txt"),
			Array.from({ length: 2500 }, (_, i) => `l${i}`).join("\n"),
		);
		const t = readFileTool(dir);
		const out = (await t.execute!({ path: "many.txt" }, opts)) as {
			content?: string;
			shown?: number;
			lines?: number;
		};
		expect(out.lines).toBe(2500);
		expect(out.shown).toBe(2000);
		expect(out.content).toMatch(
			/\[Showing lines 1–2000 of 2500 \(2000-line limit\)\. Use offset=2001 to continue\.\]/,
		);
		const page2 = (await t.execute!({ path: "many.txt", offset: 2001 }, opts)) as {
			content?: string;
		};
		expect(page2.content!.startsWith("2001\tl2000")).toBe(true);
	});
});

test("image sniffing distinguishes missing/non-image files from an open failure", () => {
	const dir = tmpDir("goblin-read-");
	expect(sniffImage(join(dir, "missing"))).toBeNull();
	writeFileSync(join(dir, "text"), "not an image");
	expect(sniffImage(join(dir, "text"))).toBeNull();
	const loop = join(dir, "loop");
	symlinkSync("loop", loop);
	expect(() => sniffImage(loop)).toThrow(`cannot open image candidate ${loop}`);
});
