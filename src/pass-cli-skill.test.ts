import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
});

const skill = readFileSync(join(import.meta.dir, "../deploy/skills/pass-cli/SKILL.md"), "utf8");
const guard = /```bash\n(set \+x\n[\s\S]*?)```/.exec(skill)?.[1];

function rig(agents: string[]) {
	const root = mkdtempSync(join(tmpdir(), "goblin-pass-skill-"));
	dirs.push(root);
	const bin = join(root, "bin");
	mkdirSync(bin);
	mkdirSync(join(root, "home"));
	const calls = join(root, "calls");
	const infoCount = join(root, "info-count");
	writeFileSync(infoCount, "0");
	writeFileSync(
		join(bin, "pass-cli"),
		`#!/bin/bash
n=$(cat "${infoCount}"); echo $((n + 1)) > "${infoCount}"
agents=(${agents.map((a) => `'${a}'`).join(" ")})
name="\${agents[$n]:-\${agents[\${#agents[@]}-1]}}"
[ "$1 $2 $3" = "info --output json" ] || exit 2
printf '{ "personal_access_token_name": "%s" }' "$name"
`,
	);
	writeFileSync(join(bin, "pass-keys"), `#!/bin/bash\necho "$*" >> "${calls}"\n`);
	chmodSync(join(bin, "pass-cli"), 0o755);
	chmodSync(join(bin, "pass-keys"), 0o755);
	const run = (): { status: number | null; stderr: string; logins: string } => {
		const proc = Bun.spawnSync(["bash", "-c", `${guard}\necho guard-passed`], {
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				HOME: join(root, "home"),
				GOBLIN_HOME: join(root, "goblin"),
			},
		});
		let logins = "";
		try {
			logins = readFileSync(calls, "utf8");
		} catch {
			logins = "";
		}
		return { status: proc.exitCode, stderr: proc.stderr.toString(), logins };
	};
	return { run };
}

test("the guard was extracted from the seeded skill", () => {
	expect(guard).toContain("pass-keys login goblin-task");
});

test("goblin's own agent session passes without a renewal", () => {
	const { run } = rig(["[Agent] goblin-dev"]);
	const out = run();
	expect(out.status).toBe(0);
	expect(out.logins).toBe("");
});

test("another agent's session is renewed, then refused when it stays wrong", () => {
	const { run } = rig(["[Agent] another-agent"]);
	const out = run();
	expect(out.status).toBe(1);
	expect(out.logins).toBe("login goblin-task\n");
	expect(out.stderr).toContain("could not be renewed");
});

test("another agent's session passes once the renewal switches it to goblin's", () => {
	const { run } = rig(["[Agent] another-agent", "[Agent] goblin-dev"]);
	const out = run();
	expect(out.status).toBe(0);
	expect(out.logins).toBe("login goblin-task\n");
});

test("a longer agent name that merely starts with goblin-dev is refused", () => {
	const { run } = rig(["[Agent] goblin-dev-other"]);
	expect(run().status).toBe(1);
});
