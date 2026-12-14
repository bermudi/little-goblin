import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { fileActionTarget } from "./action-request-target.ts";
import { tmpDir } from "./testkit.ts";

describe("action request target snapshots", () => {
	test("refuses a FIFO without blocking", () => {
		const dir = mkdtempSync(join(tmpDir("goblin-action-target-"), "fifo-"));
		const fifo = join(dir, "pipe");
		const result = Bun.spawnSync(["mkfifo", fifo]);
		expect(result.exitCode).toBe(0);
		expect(() => fileActionTarget(dir, fifo)).toThrow("not a regular file");
	});

	test("refuses files above the bounded snapshot limit", () => {
		const dir = mkdtempSync(join(tmpDir("goblin-action-target-"), "large-"));
		const file = join(dir, "large.bin");
		writeFileSync(file, "");
		truncateSync(file, 64 * 1024 * 1024 + 1);
		expect(() => fileActionTarget(dir, file)).toThrow("64 MiB");
	});

	test("resolves the same Unicode twin as the write tool", () => {
		const dir = mkdtempSync(join(tmpDir("goblin-action-target-"), "unicode-"));
		const decomposed = "cafe\u0301.txt";
		const composed = decomposed.normalize("NFC");
		writeFileSync(join(dir, decomposed), "existing");
		expect(fileActionTarget(dir, composed).path).toBe(join(dir, decomposed));
	});

	test("binds a missing file to its real parent and detects symlink retargeting", () => {
		const dir = mkdtempSync(join(tmpDir("goblin-action-target-"), "parent-"));
		const first = join(dir, "first");
		const second = join(dir, "second");
		const parent = join(dir, "parent");
		import.meta.require?.("node:fs");
		mkdirSync(first);
		mkdirSync(second);
		symlinkSync(first, parent);
		const before = fileActionTarget(dir, join(parent, "new.txt"));
		Bun.spawnSync(["unlink", parent]);
		symlinkSync(second, parent);
		const after = fileActionTarget(dir, join(parent, "new.txt"));
		expect(after.path).not.toBe(before.path);
		expect(after.sha256).toBeNull();
	});
});
