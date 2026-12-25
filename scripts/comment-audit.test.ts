import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../src/testkit.ts";

const script = join(import.meta.dir, "comment-audit.ts");
function repo(): string {
	const dir = tmpDir();
	git(dir, "init", "-q");
	git(dir, "config", "user.email", "test@example.invalid");
	git(dir, "config", "user.name", "Test");
	return dir;
}
function git(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}
function audit(dir: string, ...args: string[]) {
	return spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
}
function put(dir: string, text: string): void {
	writeFileSync(join(dir, "sample.tsx"), text);
	git(dir, "add", "sample.tsx");
}
function commit(dir: string): void {
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "fixture");
}

test("parser counts only real comments and removable whole lines", () => {
	const dir = repo();
	put(dir, 'const url = "https://example.test/x";\r\nconst regex = /\\/\\/x/;\r\nconst template = `/* no */`;\r\nconst x = <div>{"// no"}</div>;\r\n/* first */ /* second */\r\nconst y = 1; // inline\r\n/* block\r\n * next\r\n */\r\n// @ts-expect-error reason\r\nconst z = 1;\r\n// last');
	const result = audit(dir, "--report");
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("5 comments, 5 removable lines / 12 lines");
});

test("init is exclusive and check catches replacements and stale allowances", () => {
	const dir = repo();
	put(dir, "// original\n// duplicate\n// duplicate\nconst x = 1;\n");
	expect(audit(dir, "--init").status).toBe(0);
	expect(audit(dir, "--init").status).not.toBe(0);
	expect(audit(dir).status).toBe(0);
	put(dir, "// original\n// duplicate\n// duplicate\n// duplicate\nconst x = 1;\n");
	expect(audit(dir).stderr).toContain("sample.tsx:4: new or changed prose comment");
	put(dir, "// replacement\n// duplicate\nconst x = 1;\n");
	expect(audit(dir).stderr).toContain("sample.tsx:1: new or changed prose comment");
	expect(audit(dir, "--prune").status).toBe(0);
	expect(audit(dir).status).not.toBe(0);
	put(dir, "// duplicate\nconst x = 1;\n");
	expect(audit(dir).status).toBe(0);
});

test("base comparison permits adoption but prevents committed and uncommitted growth", () => {
	const dir = repo();
	put(dir, "// original\n// removed before adoption\nconst x = 1;\n");
	commit(dir);
	const before = git(dir, "rev-parse", "HEAD");
	put(dir, "// original\nconst x = 1;\n");
	expect(audit(dir, "--init").status).toBe(0);
	commit(dir);
	expect(audit(dir, "--check", "--base", before).status).toBe(0);
	const base = git(dir, "rev-parse", "HEAD");
	put(dir, "// original\n// added\nconst x = 1;\n");
	renameSync(join(dir, ".github/comment-baseline.json"), join(dir, "baseline-backup.json"));
	expect(audit(dir, "--init").status).toBe(0);
	expect(audit(dir, "--base", base).stderr).toContain("sample.tsx: comment baseline grew");
	git(dir, "commit", "-qm", "unapproved baseline growth", ".github/comment-baseline.json", "sample.tsx");
	expect(audit(dir, "--base", base).stderr).toContain("sample.tsx: comment baseline grew");
	expect(audit(dir, "--base", "invalid-ref").status).not.toBe(0);
});

test.each([
	["added", "// original\n// added during adoption\nconst x = 1;\n"],
	["rewritten", "// rewritten during adoption\nconst x = 1;\n"],
])("first adoption rejects %s prose even with a matching baseline", (_change, source) => {
	const dir = repo();
	put(dir, "// original\nconst x = 1;\n");
	commit(dir);
	const base = git(dir, "rev-parse", "HEAD");
	put(dir, source);
	expect(audit(dir, "--init").status).toBe(0);
	commit(dir);
	expect(audit(dir).status).toBe(0);
	expect(audit(dir, "--base", base).stderr).toContain("sample.tsx: comment baseline grew");
});

test("moving a comment to a new file does not transfer its allowance", () => {
	const dir = repo();
	put(dir, "// original\nconst x = 1;\n");
	expect(audit(dir, "--init").status).toBe(0);
	put(dir, "const x = 1;\n");
	writeFileSync(join(dir, "moved.ts"), "// original\nconst y = 2;\n");
	git(dir, "add", "moved.ts");
	expect(audit(dir, "--prune").status).toBe(0);
	expect(audit(dir).stderr).toContain("moved.ts:1: new or changed prose comment");
});

test("invalid baseline and syntax fail closed; semantic directives remain exempt", () => {
	const dir = repo();
	put(dir, '/// <reference types="bun" />\n// @ts-ignore reason\n/** @deprecated use other */\n/** @see not a compiler directive */\nconst x = 1;\n// ordinary\n');
	expect(audit(dir, "--init").status).toBe(0);
	expect(audit(dir, "--report").stdout).toContain("2 comments, 2 removable lines");
	writeFileSync(join(dir, ".github/comment-baseline.json"), "{}\n");
	expect(audit(dir).status).not.toBe(0);
	put(dir, "const = ;\n");
	expect(audit(dir, "--report").status).not.toBe(0);
});

function put2(dir: string, name: string, text: string): void {
	writeFileSync(join(dir, name), text);
	git(dir, "add", name);
}
function commentBase(dir: string, env: Record<string, string>): string {
	return execFileSync(join(import.meta.dir, "comment-base.sh"), {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, GITHUB_REF_NAME: "", ...env },
	}).trim();
}

test("a base commit with a broken baseline file does not fail a head whose file is valid", () => {
	const dir = repo();
	put(dir, "// original\nconst x = 1;\n");
	expect(audit(dir, "--init").status).toBe(0);
	writeFileSync(join(dir, ".github/comment-baseline.json"), "not json");
	commit(dir);
	const broken = git(dir, "rev-parse", "HEAD");
	unlinkSync(join(dir, ".github/comment-baseline.json"));
	expect(audit(dir, "--init").status).toBe(0);
	commit(dir);
	expect(audit(dir, "--check", "--base", broken).status).toBe(0);
	put(dir, "// original\n// added\nconst x = 1;\n");
	expect(audit(dir, "--check", "--base", broken).status).not.toBe(0);
});

test("a push that merges main into an older branch compares against main, not the old head", () => {
	const dir = repo();
	git(dir, "checkout", "-q", "-b", "main");
	put2(dir, "sample.tsx", "// original\nconst x = 1;\n");
	commit(dir);
	git(dir, "checkout", "-q", "-b", "feature");
	put2(dir, "feature.ts", "const f = 1;\n");
	commit(dir);
	const before = git(dir, "rev-parse", "HEAD");
	git(dir, "checkout", "-q", "main");
	put2(dir, "other.ts", "// from main\nconst o = 1;\n");
	expect(audit(dir, "--init").status).toBe(0);
	commit(dir);
	git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(dir, "checkout", "-q", "feature");
	git(dir, "merge", "-q", "--no-edit", "main");

	expect(audit(dir, "--check", "--base", before).stderr).toContain("comment baseline grew");
	const env = {
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF_NAME: "feature",
		DEFAULT_BRANCH: "main",
		COMMENT_BASE: before,
	};
	const base = commentBase(dir, env);
	expect(base).toBe(git(dir, "rev-parse", "main"));
	expect(audit(dir, "--check", "--base", base).status).toBe(0);
});

test("the comment base is the previous head on the default branch and the PR base on a pull request", () => {
	const dir = repo();
	git(dir, "checkout", "-q", "-b", "main");
	put2(dir, "a.ts", "const a = 1;\n");
	commit(dir);
	const first = git(dir, "rev-parse", "HEAD");
	put2(dir, "b.ts", "const b = 1;\n");
	commit(dir);
	git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
	const common = { DEFAULT_BRANCH: "main", COMMENT_BASE: first };
	expect(
		commentBase(dir, { ...common, GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" }),
	).toBe(first);
	expect(commentBase(dir, { ...common, GITHUB_EVENT_NAME: "pull_request" })).toBe(first);
	expect(
		commentBase(dir, {
			...common,
			GITHUB_EVENT_NAME: "push",
			GITHUB_REF_NAME: "main",
			COMMENT_BASE: "0".repeat(40),
		}),
	).toBe(git(dir, "rev-parse", "HEAD"));
});
