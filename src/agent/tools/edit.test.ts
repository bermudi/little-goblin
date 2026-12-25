import { describe, expect, test } from "bun:test";
import {
	closeSync,
	existsSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { editFileTool } from "./edit.ts";
import { tmpDir } from "../../testkit.ts";

const opts = { toolCallId: "t1", messages: [], context: {} };

describe("edit_file", () => {
	test("a file that mixes line endings is edited byte for byte", async () => {
		const dir = tmpDir("goblin-edit-mixed-");
		writeFileSync(join(dir, "f.txt"), "one\r\ntwo\nthree\n");
		const out = await editFileTool(dir).execute!({ path: "f.txt", old_string: "two\nthree", new_string: "2\n3" }, opts);
		expect(out).toMatchObject({ replaced: 1 });
		expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("one\r\n2\n3\n");
	});

	test("edited file source records include the prior bytes", async () => {
		const dir = tmpDir("goblin-edit-source-");
		writeFileSync(join(dir, "f.txt"), "outside source\n");
		const records: Array<{ content: string; prior: string | undefined }> = [];
		const t = editFileTool(dir, undefined, (_path, content, prior) => {
			records.push({ content, prior });
		});
		const result = await t.execute!(
			{ path: "f.txt", old_string: "source", new_string: "text" },
			opts,
		);
		expect(result).toMatchObject({ replaced: 1 });
		expect(records).toEqual([{ content: "outside text\n", prior: "outside source\n" }]);
	});

	test("a Windows file is edited with line ends and byte order mark kept", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "f.csv"), "\uFEFFname;city\r\nZoë;Köln\r\nBo;Oslo\r\n");
		const records: Array<{ content: string; prior: string | undefined }> = [];
		const t = editFileTool(dir, undefined, (_path, content, prior) => {
			records.push({ content, prior });
		});
		const out = await t.execute!(
			{ path: "f.csv", old_string: "name;city\nZoë;Köln\n", new_string: "name;town\nZoë;Bonn\nAl;Rome\n" },
			opts,
		);
		expect(out).toMatchObject({ replaced: 1 });
		expect(readFileSync(join(dir, "f.csv"), "utf8")).toBe("\uFEFFname;town\r\nZoë;Bonn\r\nAl;Rome\r\nBo;Oslo\r\n");
		expect(records).toEqual([{ content: "\uFEFFname;town\r\nZoë;Bonn\r\nAl;Rome\r\nBo;Oslo\r\n", prior: "\uFEFFname;city\r\nZoë;Köln\r\nBo;Oslo\r\n" }]);
	});

	test("new_string is literal — $&, $1, $` are not interpolated", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "f.txt"), "hello world\n");
		const t = editFileTool(dir);
		const out = (await t.execute!(
			{ path: "f.txt", old_string: "world", new_string: "cost is $& plus $1" },
			opts,
		)) as { path?: string; error?: string };
		expect(out.error).toBeUndefined();
		expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("hello cost is $& plus $1\n");
	});

	test("unique match required unless replace_all", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "f.txt"), "x x\n");
		const t = editFileTool(dir);
		const dup = (await t.execute!({ path: "f.txt", old_string: "x", new_string: "y" }, opts)) as {
			error?: string;
		};
		expect(dup.error).toContain("2 times");
		const all = (await t.execute!(
			{ path: "f.txt", old_string: "x", new_string: "y", replace_all: true },
			opts,
		)) as { error?: string };
		expect(all.error).toBeUndefined();
		expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("y y\n");
	});

	test("oversized file is refused before it is read", async () => {
		const dir = tmpDir("goblin-edit-");
		const fd = openSync(join(dir, "big.log"), "w");
		ftruncateSync(fd, 9 * 1024 * 1024);
		closeSync(fd);
		const t = editFileTool(dir);
		const out = (await t.execute!({ path: "big.log", old_string: "x", new_string: "y" }, opts)) as {
			error?: string;
		};
		expect(out.error).toContain("file too large");
	});

	test("binary file is refused, not mangled by a utf8 round-trip", async () => {
		const dir = tmpDir("goblin-edit-");
		const bytes = Buffer.from([0x89, 0x00, 0x50, 0x4e, 0x47]);
		writeFileSync(join(dir, "b.bin"), bytes);
		const t = editFileTool(dir);
		const out = (await t.execute!({ path: "b.bin", old_string: "x", new_string: "y" }, opts)) as {
			error?: string;
		};
		expect(out.error).toContain("binary file");
		expect(readFileSync(join(dir, "b.bin"))).toEqual(bytes); // untouched
	});

	test("a no-match returns an error and leaves the file untouched", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "f.txt"), "original content\n");
		const t = editFileTool(dir);
		const out = (await t.execute!(
			{ path: "f.txt", old_string: "not in file", new_string: "replacement" },
			opts,
		)) as { error?: string };
		expect(out.error).toContain("not found");
		expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("original content\n");
	});
});

describe("edit_file through leaf symlinks", () => {
	// Symlinked files are written through to the managed target, never
	// replaced — tmp+rename over the link path silently forks the config.
	test("relative leaf symlink: edit lands on the target, link survives", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "real.txt"), "one\ntwo\n");
		symlinkSync("real.txt", join(dir, "link.txt"));
		const out = (await editFileTool(dir).execute!(
			{ path: "link.txt", old_string: "two", new_string: "TWO" },
			opts,
		)) as { path?: string; error?: string; replaced?: number };
		expect(out.error).toBeUndefined();
		expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("one\nTWO\n");
		expect(lstatSync(join(dir, "link.txt")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(dir, "link.txt"), "utf8")).toBe("one\nTWO\n");
		expect(out.path).toBe(join(dir, "real.txt"));
	});

	test("absolute leaf symlink: edit lands on the target", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "real.txt"), "alpha\n");
		symlinkSync(join(dir, "real.txt"), join(dir, "abs-link.txt"));
		const out = (await editFileTool(dir).execute!(
			{ path: "abs-link.txt", old_string: "alpha", new_string: "beta" },
			opts,
		)) as { error?: string };
		expect(out.error).toBeUndefined();
		expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("beta\n");
		expect(lstatSync(join(dir, "abs-link.txt")).isSymbolicLink()).toBe(true);
	});

	test("symlink chain resolves to the file it manages", async () => {
		const dir = tmpDir("goblin-edit-");
		writeFileSync(join(dir, "real.txt"), "x\n");
		symlinkSync("real.txt", join(dir, "link1.txt"));
		symlinkSync("link1.txt", join(dir, "link2.txt"));
		const out = (await editFileTool(dir).execute!(
			{ path: "link2.txt", old_string: "x", new_string: "y" },
			opts,
		)) as { error?: string };
		expect(out.error).toBeUndefined();
		expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("y\n");
		expect(lstatSync(join(dir, "link1.txt")).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(dir, "link2.txt")).isSymbolicLink()).toBe(true);
	});

	test("dangling leaf symlink fails loudly and the link is untouched", async () => {
		const dir = tmpDir("goblin-edit-");
		symlinkSync("missing.txt", join(dir, "dangling.txt"));
		const out = (await editFileTool(dir).execute!(
			{ path: "dangling.txt", old_string: "x", new_string: "y" },
			opts,
		)) as { error?: string };
		expect(out.error).toContain("dangling");
		expect(lstatSync(join(dir, "dangling.txt")).isSymbolicLink()).toBe(true);
		expect(existsSync(join(dir, "missing.txt"))).toBe(false);
	});
});

test("edit_file reports the lexical skill symlink path for attribution", async () => {
	const dir = tmpDir("goblin-edit-");
	mkdirSync(join(dir, "skills", "demo"), { recursive: true });
	writeFileSync(join(dir, "external.md"), "old\n");
	symlinkSync(join(dir, "external.md"), join(dir, "skills", "demo", "SKILL.md"));
	const writes: string[] = [];
	const out = (await editFileTool(dir, (abs) => writes.push(abs)).execute!(
		{ path: "skills/demo/SKILL.md", old_string: "old", new_string: "new" },
		opts,
	)) as { error?: string };
	expect(out.error).toBeUndefined();
	expect(writes).toEqual([join(dir, "skills", "demo", "SKILL.md")]);
});
