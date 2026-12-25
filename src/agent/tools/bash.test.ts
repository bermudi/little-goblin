import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../../home-layout.ts";
import { bashTool, MAX_CAPTURE } from "./bash.ts";
import { MAX_FILE_BYTES } from "./read.ts";

const opts = { toolCallId: "t1", messages: [], context: {} };

interface BashResult {
	exit_code?: number | null;
	timed_out?: boolean;
	truncated?: boolean;
	output?: string;
}

test("a spilled capture of both streams stays readable with the read tool", () => {
	expect(2 * MAX_CAPTURE).toBeLessThanOrEqual(MAX_FILE_BYTES);
});

let home: string;
let originalHome: string | undefined;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "goblin-bash-"));
	originalHome = process.env.HOME;
	process.env.GOBLIN_HOME = home;
});
afterEach(() => {
	delete process.env.GOBLIN_HOME;
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	rmSync(home, { recursive: true, force: true });
});

function holdFileStats(file: string, count: number) {
	const gates = Array.from({ length: count }, () => ({
		entered: Promise.withResolvers<boolean>(),
		release: Promise.withResolvers<void>(),
	}));
	let visits = 0;
	const lstat = fs.lstat;
	const gatedStat = async (...args: Parameters<typeof lstat>) => {
		const [path] = args;
		const gate = path === file ? gates[visits++] : undefined;
		if (gate !== undefined) {
			gate.entered.resolve(true);
			await gate.release.promise;
		}
		return lstat(...args);
	};
	const stat = spyOn(fs, "lstat").mockImplementation(gatedStat as typeof lstat);
	return {
		gates,
		async restoreAfter(running: Promise<unknown>) {
			for (const gate of gates) gate.release.resolve();
			try {
				await running;
			} finally {
				stat.mockRestore();
			}
		},
	};
}

describe("bash", () => {
	test("what a command prints to stderr is in the output", async () => {
		const out = (await bashTool(home).execute!({ command: "echo out; echo oops >&2; exit 3" }, opts)) as BashResult;
		expect(out.exit_code).toBe(3);
		expect(out.output).toContain("out");
		expect(out.output).toContain("oops");
	});

	test("a command that names a SKILL.md under ~ records the read of the home file", async () => {
		const seen: string[] = [];
		await bashTool(home, home, { onRead: (abs) => seen.push(abs) }).execute!(
			{ command: "true ~/goblin-test-skill/SKILL.md" },
			opts,
		);
		expect(seen).toEqual([join(homedir(), "goblin-test-skill/SKILL.md")]);
	});

	test("a failed skill provenance record loses neither the result nor the other records", async () => {
		const skills = join(home, "skills");
		for (const name of ["first", "second"]) {
			mkdirSync(join(skills, name), { recursive: true });
			writeFileSync(join(skills, name, "SKILL.md"), "one");
		}
		const tried: string[] = [];
		const out = (await bashTool(home, home, {
			skillWrites: {
				dirs: [skills],
				conversation: "c",
				record: (name) => {
					tried.push(name);
					throw new Error("database is locked");
				},
			},
		}).execute!(
			{ command: `for f in '${skills}'/*/SKILL.md; do echo two >> "$f"; done; echo done` },
			opts,
		)) as BashResult;
		expect(out.exit_code).toBe(0);
		expect(out.output).toContain("done");
		expect(tried.toSorted()).toEqual(["first", "second"]);
	});

	test("advertises the read-only doctor — the workspace form keeps ../doctor, other cwds get the shim absolute", () => {
		// The workspace form: ../doctor resolves from the deployment
		// workspace only.
		const ws = bashTool(paths.workspace());
		expect(ws.description).toContain("../doctor --json");
		expect(ws.description).toContain("does not authorize repairs or restarts");

		// Any other cwd is a project dir — the shim must be absolute, and
		// nothing embeds the cwd itself: two project dirs render the same
		// bytes.
		const tool = bashTool("/tmp");
		expect(tool.description).toContain(`${paths.doctorShim()} --json`);
		expect(tool.description).toContain("does not authorize repairs or restarts");
		expect(tool.description).toBe(bashTool("/another-workspace").description);
		expect(tool.description).not.toBe(ws.description);
		const commandSentence = " Some of Goblin's tools run as commands here: speak, transcribe, program, watch, post, mail, memory_search, memory_reflect, history_search, note. `goblin --help` shows how to call them.";
		expect(bashTool(paths.workspace(), paths.workspace(), { commands: true }).description.endsWith(commandSentence)).toBe(true);
		expect(bashTool("/tmp", "/tmp", { commands: true }).description.endsWith(commandSentence)).toBe(true);
	});

	test("returns output and exit code", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "echo hello" }, opts)) as BashResult;
		expect(out.output).toBe("hello\n");
		expect(out.exit_code).toBe(0);
		expect(out.truncated).toBeUndefined();
	});

	test("records SKILL.md command mentions as reads, whatever the exit code", async () => {
		const root = join(home, "project");
		const skill = join(root, "skills", "demo", "SKILL.md");
		const homeSkill = join(home, "home-skills", "demo", "SKILL.md");
		mkdirSync(join(root, "skills", "demo"), { recursive: true });
		mkdirSync(join(home, "home-skills", "demo"), { recursive: true });
		writeFileSync(skill, "demo");
		writeFileSync(homeSkill, "demo");
		process.env.HOME = home;
		const reads: string[] = [];
		const tool = bashTool(root, root, { onRead: (abs) => reads.push(abs) });
		await tool.execute({ command: `cat "${skill}"` }, opts);
		expect(reads).toEqual([skill]);
		reads.length = 0;
		await tool.execute({ command: "cat skills/demo/SKILL.md; cat skills/demo/SKILL.md" }, opts);
		expect(reads).toEqual([skill]);
		reads.length = 0;
		if (homedir() === home) {
			await tool.execute({ command: "cat ~/home-skills/demo/SKILL.md" }, opts);
			expect(reads).toEqual([homeSkill]);
		}
		reads.length = 0;
		await tool.execute({ command: "cat skills/demo/SKILL.md >/dev/null; exit 2" }, opts);
		expect(reads).toEqual([skill]);
		reads.length = 0;
		await tool.execute({ command: "echo ordinary" }, opts);
		expect(reads).toEqual([]);
		const spaced = join(home, "spaced home", "skills", "demo", "SKILL.md");
		mkdirSync(join(home, "spaced home", "skills", "demo"), { recursive: true });
		writeFileSync(spaced, "demo");
		await tool.execute({ command: `cat "${spaced}"; cat '${spaced}'` }, opts);
		expect(reads).toEqual([spaced]);
	});

	test("records skill edits and proposals, but not new catalog folders, deletions, or symlink targets", async () => {
		const root = join(home, "project");
		const skills = join(root, "skills");
		const proposed = join(root, "proposed");
		mkdirSync(skills, { recursive: true });
		mkdirSync(proposed, { recursive: true });
		const records: string[] = [];
		const tool = bashTool(root, root, {
			skillWrites: { dirs: [skills, proposed], conversation: "c", record: (name) => records.push(name) },
		});
		const run = async (command: string) => tool.execute({ command }, opts);
		await run("mkdir -p skills/demo; echo x > skills/demo/SKILL.md");
		expect(records).toEqual([]);
		await run("echo changed >> skills/demo/SKILL.md");
		expect(records).toEqual(["demo"]);
		records.length = 0;
		await run("mkdir -p proposed/y; echo y > proposed/y/SKILL.md");
		expect(records).toEqual(["y"]);
		records.length = 0;
		mkdirSync(join(proposed, "x"), { recursive: true });
		writeFileSync(join(proposed, "x", "SKILL.md"), "x\n");
		await run("mv proposed/x skills/x");
		expect(records).toEqual([]);
		await run("rm -rf skills/x");
		mkdirSync(join(proposed, "x"), { recursive: true });
		writeFileSync(join(proposed, "x", "SKILL.md"), "x\n");
		await run("cp -r proposed/x skills/x");
		expect(records).toEqual([]);
		await run("mkdir -p clone/z; echo z > clone/z/SKILL.md; cp -r clone/z skills/z");
		expect(records).toEqual([]);
		await run("true");
		expect(records).toEqual([]);
		await run("rm -rf skills/x");
		await run("rm -rf skills/demo");
		expect(records).toEqual([]);
		mkdirSync(join(skills, "demo"), { recursive: true });
		writeFileSync(join(skills, "demo", "SKILL.md"), "x\n");
		await run("echo hi >> skills/demo/SKILL.md; exit 3");
		expect(records).toEqual(["demo"]);
		records.length = 0;
		await run("mkdir -p outside/target; echo s > outside/target/SKILL.md; ln -s ../outside/target skills/linked");
		expect(records).toEqual([]);
	});

	test("a command counts as the writer only of skills it names", async () => {
		const root = join(home, "project");
		const skills = join(root, "skills");
		const proposed = join(root, "proposed");
		mkdirSync(join(skills, "demo"), { recursive: true });
		mkdirSync(proposed, { recursive: true });
		writeFileSync(join(skills, "demo", "SKILL.md"), "old\n");
		const wrote: string[] = [];
		const tool = bashTool(root, root, {
			skillWrites: { dirs: [skills, proposed], conversation: "c", record: () => {}, wroteByCall: (name) => wrote.push(name) },
		});
		const run = async (command: string) => {
			wrote.length = 0;
			await tool.execute({ command }, opts);
			return [...wrote];
		};
		const bystander = tool.execute({ command: "until test -f done; do sleep 0.01; done" }, opts);
		await Bun.sleep(100);
		expect(await run("mkdir proposed/other; echo x > proposed/other/SKILL.md")).toEqual(["other"]);
		wrote.length = 0;
		writeFileSync(join(root, "done"), "");
		await bystander;
		expect(wrote).toEqual([]);
		expect(await run("mkdir skills/fresh; echo x > skills/fresh/SKILL.md")).toEqual(["fresh"]);
		expect(await run("cat skills/demo/SKILL.md")).toEqual([]);
	});

	test("chmod on an installed skill counts as neither a write nor a call attribution", async () => {
		const root = join(home, "project");
		const skills = join(root, "skills");
		mkdirSync(join(skills, "demo"), { recursive: true });
		writeFileSync(join(skills, "demo", "SKILL.md"), "x\n");
		const records: string[] = [];
		const wrote: string[] = [];
		const tool = bashTool(root, root, {
			skillWrites: {
				dirs: [skills],
				conversation: "c",
				record: (name) => records.push(name),
				wroteByCall: (name) => wrote.push(name),
			},
		});
		await tool.execute({ command: "chmod +x skills/demo/SKILL.md" }, opts);
		expect(records).toEqual([]);
		expect(wrote).toEqual([]);
	});

	test("files vanishing in another skill during a snapshot do not drop this call's writes", async () => {
		const root = join(home, "project");
		const skills = join(root, "skills");
		const proposed = join(root, "proposed");
		mkdirSync(join(skills, "churn"), { recursive: true });
		mkdirSync(proposed, { recursive: true });
		const churner = Bun.spawn(["/bin/bash", "-c", "while :; do for i in $(seq 1 200); do : > f$i; done; rm -f f*; done"], {
			cwd: join(skills, "churn"),
		});
		try {
			const records: string[] = [];
			const tool = bashTool(root, root, {
				skillWrites: { dirs: [skills, proposed], conversation: "c", record: (name) => records.push(name) },
			});
			for (let i = 0; i < 20; i++) {
				await tool.execute({ command: `mkdir -p proposed/w${i}; echo hi > proposed/w${i}/SKILL.md` }, opts);
			}
			expect(Array.from({ length: 20 }, (_, i) => `w${i}`).filter((name) => !records.includes(name))).toEqual([]);
		} finally {
			churner.kill();
			await churner.exited;
		}
	});

	test("other work runs while the before and after skill scans are in progress", async () => {
		const skills = join(home, "skills");
		const nested = join(skills, "demo", "node_modules");
		const file = join(nested, "file");
		mkdirSync(nested, { recursive: true });
		writeFileSync(file, "original\n");
		const records: string[] = [];
		const tool = bashTool(home, home, {
			skillWrites: { dirs: [skills], conversation: "c", record: (name) => records.push(name) },
		});
		const { gates, restoreAfter } = holdFileStats(file, 2);
		const running = Promise.resolve(tool.execute({ command: "echo changed >> skills/demo/node_modules/file" }, opts));
		try {
			const finished = running.then(() => false);
			for (const [i, gate] of gates.entries()) {
				expect(await Promise.race([gate.entered.promise, finished])).toBe(true);
				expect(readFileSync(file, "utf8")).toBe(i === 0 ? "original\n" : "original\nchanged\n");
				expect(records).toEqual([]);
				gate.release.resolve();
			}
			expect(await running).toMatchObject({ exit_code: 0 });
			expect(records).toEqual(["demo"]);
		} finally {
			await restoreAfter(running);
		}
	});

	test("cancelling during the first skill scan does not spawn the shell", async () => {
		const skills = join(home, "skills");
		const file = join(skills, "demo", "SKILL.md");
		mkdirSync(join(skills, "demo"), { recursive: true });
		writeFileSync(file, "original\n");
		const records: string[] = [];
		const tool = bashTool(home, home, {
			skillWrites: { dirs: [skills], conversation: "c", record: (name) => records.push(name) },
		});
		const { gates: [gate], restoreAfter } = holdFileStats(file, 1);
		const spawn = spyOn(Bun, "spawn");
		const controller = new AbortController();
		const command = "echo changed >> skills/demo/SKILL.md";
		const running = Promise.resolve(tool.execute({ command }, { ...opts, abortSignal: controller.signal }));
		try {
			expect(await Promise.race([gate!.entered.promise, running.then(() => false)])).toBe(true);
			controller.abort();
			gate!.release.resolve();
			const result = await running;
			expect(spawn.mock.calls.some(([args]) => Array.isArray(args) && args[2] === command)).toBe(false);
			expect(result).toEqual({ error: "bash cancelled before starting" });
			expect(readFileSync(file, "utf8")).toBe("original\n");
			expect(records).toEqual([]);
		} finally {
			try {
				await restoreAfter(running);
			} finally {
				spawn.mockRestore();
			}
		}
	});

	test("a flooded stream is reported as truncated, not silently cut", async () => {
		const t = bashTool("/tmp");
		const started = Date.now();
		// ~15 MB of output — the 4 MiB per-stream capture cap kills the
		// process long before it finishes.
		const out = (await t.execute!({ command: "seq 1 2000000" }, opts)) as BashResult;
		// The reader kills at the cap; its partial capture must not read as complete.
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(out.truncated).toBe(true);
		expect(out.output).toContain("more than the 4 MiB capture cap and was stopped");
		expect(out.output).toContain("incomplete");
		// The capture still spills — the model gets a window plus the file.
		expect(out.output).toContain("[TRUNCATED");
		const file = /saved to: (\S+)/.exec(out.output!)?.[1] ?? "";
		expect(file.startsWith(join(home, "state", "bashcache"))).toBe(true);
		// The saved file is the partial capture — under the cap.
		expect(readFileSync(file, "utf8").length).toBeLessThanOrEqual(4 * 1024 * 1024);
	});

	test("over-budget output is windowed head+tail and spills the full text to state/bashcache", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "seq 1 20000" }, opts)) as BashResult;
		expect(out.truncated).toBe(true);
		// Tail-heavy window: the head survives (the old tail cut dropped it
		// for good), the middle elides on line boundaries.
		expect(out.output!.startsWith("1\n")).toBe(true);
		expect(out.output).toContain("[…]");
		expect(out.output).toContain("\n20000\n");
		expect(out.output).not.toContain("the process was stopped");
		const match = /saved to: (\S+)/.exec(out.output!);
		expect(match).not.toBeNull();
		const file = match![1]!;
		expect(file.startsWith(join(home, "state", "bashcache"))).toBe(true);
		expect(file.endsWith(".txt")).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(
			`${Array.from({ length: 20000 }, (_, i) => `${i + 1}`).join("\n")}\n`,
		);
	});

	test("a failed spill keeps the window and exit code — the footer reports the lost save", async () => {
		// A regular file where bashcache belongs: mkdirSync can't recover.
		mkdirSync(join(home, "state"), { recursive: true });
		writeFileSync(join(home, "state", "bashcache"), "x");
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "seq 1 20000" }, opts)) as BashResult;
		expect(out.exit_code).toBe(0);
		expect(out.truncated).toBe(true);
		expect(out.output).toContain("[…]");
		expect(out.output).toContain("\n20000\n");
		expect(out.output).toContain("could not be saved");
		expect(out.output).not.toContain("saved to:");
	});

	test("a long newline-terminated line retains its final status in the display and spill", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!(
			{
				command: "printf '%20000sFINAL_STATUS\\n' ''",
			},
			opts,
		)) as BashResult;
		expect(out.truncated).toBe(true);
		expect(out.output).toContain("FINAL_STATUS\n");
		const file = /saved to: (\S+)/.exec(out.output!)![1]!;
		expect(readFileSync(file, "utf8")).toBe(`${" ".repeat(20_000)}FINAL_STATUS\n`);
	});

	test("small output stays whole — no footer, and the cache dir is never created", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "echo hi" }, opts)) as BashResult;
		expect(out.output).toBe("hi\n");
		expect(out.truncated).toBeUndefined();
		expect(existsSync(join(home, "state", "bashcache"))).toBe(false);
	});

	test("nonzero exit propagates", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "exit 3" }, opts)) as BashResult;
		expect(out.exit_code).toBe(3);
	});

	test("a pipe-drain cutoff reports incomplete capture without claiming the surviving child stopped", async () => {
		const t = bashTool("/tmp");
		const started = Date.now();
		// The shell exits instantly; the orphaned sleep would hold stdout's
		// write end open for 10s — capture must return without waiting for EOF.
		const out = (await t.execute!({ command: "sleep 10 & echo $!" }, opts)) as BashResult;
		const pid = Number(out.output!.split("\n")[0]);
		expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
		try {
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(out.exit_code).toBe(0);
			expect(process.kill(pid, 0)).toBe(true);
			expect(out.truncated).toBe(true);
			expect(out.output).toContain("later output is not captured");
			expect(out.output).toContain("may still be running");
			expect(out.output).not.toContain("the process was stopped");
		} finally {
			process.kill(pid, "SIGTERM");
		}
	});

	test("a long single line can be paged to its middle with the command the footer names", async () => {
		const t = bashTool("/tmp");
		const first = (await t.execute!(
			{ command: "head -c 30000 /dev/zero | tr '\\0' a; printf MIDDLE; head -c 30000 /dev/zero | tr '\\0' b" },
			opts,
		)) as BashResult;
		expect(first.output).not.toContain("MIDDLE");
		const paging = /(tail -c \+1 '[^']+' \| head -c (\d+))/.exec(first.output!);
		expect(paging).not.toBeNull();
		const [, command, size] = paging!;
		let found = false;
		for (let from = 1; from < 60_006 && !found; from += Number(size)) {
			const page = (await t.execute!({ command: command!.replace("+1 ", `+${from} `) }, opts)) as BashResult;
			expect(page.truncated).toBeUndefined();
			found = page.output!.includes("MIDDLE");
		}
		expect(found).toBe(true);
	});

	test("a letter cut at the edge of one page is whole on the next page the footer names", async () => {
		const t = bashTool("/tmp");
		const first = (await t.execute!(
			{ command: "head -c 11999 /dev/zero | tr '\\0' a; printf 'é'; head -c 11994 /dev/zero | tr '\\0' b; printf '🙂'; head -c 30000 /dev/zero | tr '\\0' c" },
			opts,
		)) as BashResult;
		const footer = /(tail -c \+1 '[^']+' \| head -c \d+) \(then \+(\d+), \+(\d+), and so on/.exec(first.output!);
		expect(footer).not.toBeNull();
		const [, command, second, third] = footer!;
		const pages = await Promise.all(
			["1", second!, third!].map(async (from) => (await t.execute!({ command: command!.replace("+1 ", `+${from} `) }, opts)) as BashResult),
		);
		expect(pages.some((page) => page.output!.includes("aéb"))).toBe(true);
		expect(pages.some((page) => page.output!.includes("b🙂c"))).toBe(true);
	});

	test("a command that leaves a server running is not reported as over the output cap", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "sleep 10 & echo $!" }, opts)) as BashResult;
		const pid = Number(out.output!.split("\n")[0]);
		try {
			expect(out.output).not.toContain("capture cap");
			expect(out.output).toContain("still held its output open");
			expect(out.output).toContain("redirect");
		} finally {
			process.kill(pid, "SIGTERM");
		}
	});

	test("a command stopped at its time limit says the limit and how to get more time", async () => {
		const t = bashTool("/tmp");
		const out = (await t.execute!({ command: "echo started; sleep 60", timeout_ms: 1500 }, opts)) as BashResult;
		expect(out.output).toContain("started");
		expect(out.output).toContain("after 1.5 s");
		expect(out.output).toContain("timeout_ms");
		expect(out.output).toContain("600000");
	});

	test("a working folder that is gone is named, not reported as a missing shell", async () => {
		const gone = join(home, "gone");
		const t = bashTool(gone);
		const out = (await t.execute!({ command: "echo hi" }, opts)) as { error?: string };
		expect(out.error).toContain(gone);
		expect(out.error).toContain("does not exist");
	});

	test("a SIGTERM-ignoring process is escalated to SIGKILL", async () => {
		const t = bashTool("/tmp");
		const started = Date.now();
		const out = (await t.execute!(
			{ command: "trap '' TERM; sleep 60", timeout_ms: 200 },
			opts,
		)) as BashResult;
		expect(out.timed_out).toBe(true);
		expect(out.exit_code).toBeNull();
		// timeout + TERM grace + KILL — bounded, not the 60s sleep
		expect(Date.now() - started).toBeLessThan(10_000);
	});

	test("abort kills the process", async () => {
		const t = bashTool("/tmp");
		const controller = new AbortController();
		const started = Date.now();
		const p = (async () =>
			(await t.execute!(
				{ command: "sleep 60" },
				{ ...opts, abortSignal: controller.signal },
			)) as BashResult)();
		setTimeout(() => controller.abort(), 100);
		const out = await p;
		expect(Date.now() - started).toBeLessThan(10_000);
	});
});
