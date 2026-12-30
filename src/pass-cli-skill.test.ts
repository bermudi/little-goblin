import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
});

const skill = readFileSync(join(import.meta.dir, "../deploy/skills/pass-cli/SKILL.md"), "utf8");
const guard = /```bash\n(set \+x\n[\s\S]*?)```/.exec(skill)?.[1];

const discovery = /```bash\n(set -o pipefail\n[\s\S]*?)```/.exec(skill)?.[1];

function rig(agents: string[], items = "", listStatus = 0) {
	const root = mkdtempSync(join(tmpdir(), "goblin-pass-skill-"));
	dirs.push(root);
	const bin = join(root, "bin");
	mkdirSync(bin);
	symlinkSync(process.execPath, join(bin, "bun"));
	writeFileSync(join(root, "items"), items);
	mkdirSync(join(root, "home"));
	const calls = join(root, "calls");
	const infoCount = join(root, "info-count");
	writeFileSync(infoCount, "0");
	writeFileSync(
		join(bin, "pass-cli"),
		`#!/bin/bash
if [ "$*" = "item list --share-id requested-share --filter-state active --output json" ]; then
  [ "$PROTON_PASS_SESSION_DIR" = "$GOBLIN_HOME/state/pass-cli-task" ] && [ -n "$PROTON_PASS_AGENT_REASON" ] || exit 3
  cat "${root}/items"
  exit ${listStatus}
fi
n=$(cat "${infoCount}"); echo $((n + 1)) > "${infoCount}"
agents=(${agents.map((a) => `'${a}'`).join(" ")})
name="\${agents[$n]-\${agents[\${#agents[@]}-1]}}"
[ "$1 $2 $3" = "info --output json" ] || exit 2
printf '{ "personal_access_token_name": "%s" }' "$name"
`,
	);
	writeFileSync(join(bin, "pass-keys"), `#!/bin/bash\necho "$*" >> "${calls}"\n`);
	chmodSync(join(bin, "pass-cli"), 0o755);
	chmodSync(join(bin, "pass-keys"), 0o755);
	const run = (command = "echo guard-passed") => {
		const proc = Bun.spawnSync(["bash", "-c", `${guard}\n${command}`], {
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
		return { status: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString(), logins };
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

function search() {
	if (discovery === undefined) throw new Error("Missing Pass discovery example");
	return discovery.replace("SHARE_ID", "requested-share").replace("SEARCH_TEXT", "aPi");
}

test("the guarded search renews and returns only matching titles and IDs", () => {
	const items = [
		{ title: "Example API", id: "matching", password: "private" },
		{ title: "Other", id: "unrelated" },
	];
	for (const result of [items, { items, folders: [] }]) {
		const { run } = rig(["", "[Agent] goblin-dev"], JSON.stringify(result));
		const out = run(search());
		expect(out.status).toBe(0);
		expect(out.logins).toBe("login goblin-task\n");
		expect(out.stdout).toBe(JSON.stringify([{ title: "Example API", id: "matching" }]));
		expect(out.stderr).toBe("");
	}
});

test("a successful empty search differs from a failed or malformed list", () => {
	const agents = ["[Agent] goblin-dev"];
	const empty = rig(agents, "[]").run(search());
	expect(empty.status).toBe(0);
	expect(empty.stdout).toBe("[]");
	expect(rig(agents, "[]", 2).run(search()).status).not.toBe(0);
	const malformed = rig(agents, "private").run(search());
	expect(malformed.status).not.toBe(0);
	expect(malformed.stdout + malformed.stderr).not.toContain("private");
});
