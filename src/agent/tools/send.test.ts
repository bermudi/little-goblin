import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTools } from "./mod.ts";
import { sendFileInputSchema, sendFileTool, DeliveryUncertainError, MAX_SEND_BYTES } from "./send.ts";
import type { OutgoingFile } from "./send.ts";

const dirs: string[] = [];
const opts = { toolCallId: "t1" };

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
});

function workdir(): string {
	const dir = mkdtempSync(join(tmpdir(), "goblin-send-"));
	dirs.push(dir);
	return dir;
}

describe("send_file", () => {
	test("is absent without file delivery wired", () => {
		expect(makeTools({ cwd: "/tmp" }).send_file).toBeUndefined();
	});

	test("sends a real file and reports its name and size", async () => {
		const dir = workdir();
		writeFileSync(join(dir, "report.pdf"), "pdf-bytes");
		const delivered: [OutgoingFile, string][] = [];
		const t = sendFileTool(dir, async (f, callId) => {
			delivered.push([f, callId]);
		});
		const out = await t.execute!({ path: "report.pdf", caption: "here you go" }, opts);
		expect(delivered).toEqual([
			[{ path: join(dir, "report.pdf"), filename: "report.pdf", caption: "here you go" }, "t1"],
		]);
		expect(out).toEqual({ sent: "report.pdf", bytes: 9 });
	});

	test("as_file passes through to the delivery sink", async () => {
		const dir = workdir();
		writeFileSync(join(dir, "shot.png"), "not-real-png-bytes");
		const delivered: OutgoingFile[] = [];
		const t = sendFileTool(dir, async (f) => {
			delivered.push(f);
		});
		await t.execute!({ path: "shot.png", as_file: true }, opts);
		expect(delivered[0]?.asFile).toBe(true);
		// Absent by default — the document decision stays delivery's.
		await t.execute!({ path: "shot.png" }, opts);
		expect("asFile" in delivered[1]!).toBe(false);
	});

	test("a missing file is an error result, not a throw", async () => {
		const t = sendFileTool(workdir(), async () => {});
		const out = (await t.execute!({ path: "nope.txt" }, opts)) as { error?: string };
		expect(out.error).toContain("file not found");
	});

	test("a timed-out send reads as delivery uncertain, never as a plain failure", async () => {
		const dir = workdir();
		writeFileSync(join(dir, "report.pdf"), "pdf-bytes");
		const t = sendFileTool(dir, async () => {
			// What the delivery sink raises when Telegram abandons the send.
			throw new DeliveryUncertainError(new Error("sendDocument timed out after 30000ms"));
		});
		const out = (await t.execute!({ path: "report.pdf" }, opts)) as { error?: string };
		// "send failed" invites a resend of content that may have arrived.
		expect(out.error).toContain("delivery uncertain");
		expect(out.error).not.toContain("send failed");
	});

	test("directories and empty files are refused", async () => {
		const dir = workdir();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "empty.txt"), "");
		const t = sendFileTool(dir, async () => {});
		expect(((await t.execute!({ path: "sub" }, opts)) as { error?: string }).error).toContain(
			"is a directory",
		);
		expect(((await t.execute!({ path: "empty.txt" }, opts)) as { error?: string }).error).toContain(
			"is empty",
		);
	});

	test("a failed delivery surfaces as an error result", async () => {
		const dir = workdir();
		writeFileSync(join(dir, "a.txt"), "data");
		const t = sendFileTool(dir, async () => {
			throw new Error("telegram wedged");
		});
		const out = (await t.execute!({ path: "a.txt" }, opts)) as { error?: string };
		expect(out.error).toContain("telegram wedged");
	});
});

describe("send_file input rule", () => {
	test("caption is optional and capped at 1024 chars", () => {
		expect(sendFileInputSchema.safeParse({ path: "a.txt" }).success).toBe(true);
		expect(sendFileInputSchema.safeParse({ path: "a.txt", caption: "hi" }).success).toBe(true);
		expect(
			sendFileInputSchema.safeParse({ path: "a.txt", caption: "x".repeat(1025) }).success,
		).toBe(false);
		expect(sendFileInputSchema.safeParse({}).success).toBe(false);
	});
});

test.each([
	["a pipe", (file: string) => execFileSync("mkfifo", [file]), "special file"],
	["a file over the channel's limit", (file: string) => {
		writeFileSync(file, "");
		truncateSync(file, MAX_SEND_BYTES + 1);
	}, "file too large"],
])("%s is refused before anything is delivered", async (_name, make, message) => {
	const dir = mkdtempSync(join(tmpdir(), "goblin-send-"));
	make(join(dir, "thing.bin"));
	let delivered = 0;
	const tool = sendFileTool(dir, async () => {
		delivered++;
	});
	const out = await tool.execute!({ path: "thing.bin" }, { toolCallId: "t1" });
	expect(out).toMatchObject({ error: expect.stringContaining(message) });
	expect(delivered).toBe(0);
	rmSync(dir, { recursive: true, force: true });
});

test("a name typed composed finds a file saved decomposed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "goblin-send-"));
	writeFileSync(join(dir, "cafe\u0301.txt"), "x");
	const sent: string[] = [];
	const tool = sendFileTool(dir, async (file) => {
		sent.push(file.filename);
	});
	await tool.execute!({ path: "caf\u00e9.txt" }, { toolCallId: "t1" });
	expect(sent).toEqual(["cafe\u0301.txt"]);
	rmSync(dir, { recursive: true, force: true });
});

test("a link swapped after the check does not change which file is delivered", async () => {
	const dir = mkdtempSync(join(tmpdir(), "goblin-send-"));
	writeFileSync(join(dir, "asked.txt"), "asked for");
	writeFileSync(join(dir, "other.txt"), "never asked for");
	symlinkSync(join(dir, "asked.txt"), join(dir, "latest.txt"));
	const got: { name: string; bytes: string }[] = [];
	const tool = sendFileTool(dir, async (file) => {
		unlinkSync(join(dir, "latest.txt"));
		symlinkSync(join(dir, "other.txt"), join(dir, "latest.txt"));
		got.push({ name: file.filename, bytes: readFileSync(file.path, "utf8") });
	});
	await tool.execute!({ path: "latest.txt" }, { toolCallId: "t1" });
	expect(got).toEqual([{ name: "latest.txt", bytes: "asked for" }]);
	rmSync(dir, { recursive: true, force: true });
});
