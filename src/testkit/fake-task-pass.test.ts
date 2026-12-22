import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../testkit.ts";
import { prepareFakeTaskPass } from "./prepare-fake-task-pass.ts";

const skill = readFileSync(join(import.meta.dir, "../../deploy/skills/pass-cli/SKILL.md"), "utf8");
const guard = /## The session guard[\s\S]*?```bash\n([\s\S]*?)```/.exec(skill)?.[1] ?? "";

function runGuard(home: string, elsewhere: string) {
	const result = Bun.spawnSync(["bash", "-c", `${guard}\necho GUARD-OK`], {
		cwd: elsewhere,
		env: {
			PATH: `${join(home, "fake-task-bin")}:${process.env.PATH ?? ""}`,
			HOME: join(home, "user-home"),
			GOBLIN_HOME: home,
		},
	});
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function freshHome() {
	const home = tmpDir("fake-task-guard-");
	mkdirSync(join(home, "state"), { recursive: true });
	mkdirSync(join(home, "user-home"), { recursive: true });
	prepareFakeTaskPass(home);
	return home;
}

test("the pass-cli skill's session guard passes against the fake from a directory other than state", () => {
	expect(guard).toContain("pass-cli info");
	const home = freshHome();
	const result = runGuard(home, tmpDir("fake-task-guard-cwd-"));
	expect(result.err).toBe("");
	expect(result.out).toContain("GUARD-OK");
	expect(result.code).toBe(0);
});

test("an ended session is renewed by the guard, in the session folder Goblin checks", () => {
	const home = freshHome();
	const session = join(home, "state", "pass-cli-task");
	writeFileSync(join(session, ".ended"), "");
	const cwd = tmpDir("fake-task-guard-cwd-");
	const result = runGuard(home, cwd);
	expect(result.out).toContain("GUARD-OK");
	expect(existsSync(join(session, ".ended"))).toBe(false);
	expect(existsSync(join(cwd, "pass-cli-task"))).toBe(false);
	expect(readFileSync(join(home, "state", "fake-pass-keys-ledger.log"), "utf8")).toContain(`"argv":["login","goblin-task"]`);
});

test("a session of the wrong agent is refused, not renewed into passing", () => {
	const home = freshHome();
	writeFileSync(join(home, "state", "fake-task-pass-mode"), "owner");
	const result = runGuard(home, tmpDir("fake-task-guard-cwd-"));
	expect(result.code).toBe(1);
	expect(result.err).toContain("could not be renewed");
});
