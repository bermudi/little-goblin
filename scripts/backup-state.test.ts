import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "backup-state.sh");
const homes: string[] = [];

function scratchHome(): string {
	const home = mkdtempSync(join(tmpdir(), "goblin-backup-test-"));
	homes.push(home);
	mkdirSync(join(home, "state"));
	const db = new Database(join(home, "state", "goblin.sqlite"));
	db.run("create table t (x integer)");
	db.close();
	return home;
}

function run(home: string, ...args: string[]) {
	const result = Bun.spawnSync(["bash", script, ...args], {
		env: { PATH: process.env.PATH ?? "", HOME: home, GOBLIN_HOME: home },
	});
	return {
		status: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
}

afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("backup-state.sh keep count", () => {
	test("a leading-zero count is a number, not an octal error", () => {
		const home = scratchHome();
		const result = run(home, "08");
		expect(result.stderr).not.toContain("value too great for base");
		expect(result.status).toBe(0);
		expect(readdirSync(join(home, "state", "backups")).some((f) => f.endsWith(".sqlite"))).toBe(
			true,
		);
	});
	test("zero or a non-number prints usage", () => {
		const home = scratchHome();
		for (const bad of ["0", "00", "abc", "-1"]) {
			const result = run(home, bad);
			expect(result.status, bad).toBe(2);
			expect(result.stderr).toContain("usage: backup-state.sh [keep]");
		}
	});
});
