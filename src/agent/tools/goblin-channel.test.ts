import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openStore } from "../../conversation.ts";
import { localTime } from "../../local-time.ts";
import { setLogFile } from "../../log.ts";
import { openNotes } from "../../notes.ts";
import { fenceTools } from "../../turn/tool-fence.ts";
import { openSources } from "../../sources.ts";
import { useHome, waitUntil } from "../../testkit.ts";
import { mailTool } from "./mail.ts";
import { noteTool } from "./note.ts";
import { bashTool } from "./bash.ts";
import { commandRuntime, withGoblinCommands } from "./goblin-channel.ts";
import { declarationsOf } from "../tool-declarations.ts";
import { policyOf as realPolicyOf } from "../tool-policy.ts";

setLogFile("/dev/null");

const waitForFile = (path: string): string => `for i in $(seq 1 500); do [ -e ${path} ] && break; sleep 0.02; done`;

function setup(
	allowed = true,
	checkAuthority: () => void = () => {},
	afterNote?: () => void,
	block?: { started(): void; aborted(): void },
	hold?: { started(): void; release: Promise<void> },
): {
	bash: { execute(input: unknown, context: never): Promise<unknown> };
	notes: ReturnType<typeof openNotes>;
	home: string;
	close(): void;
} {
	const home = useHome("goblin-command-test-");
	mkdirSync(join(home, "state"), { recursive: true });
	const store = openStore(join(home, "state", "goblin.sqlite"));
	const conversation = store.resolve({ kind: "dm", chatId: 1234 }, "/tmp");
	const notes = openNotes(store);
	const note = noteTool({ notes, conversation: conversation.id });
	const tools = {
		bash: bashTool("/tmp", "/tmp", { commands: true }),
		...(allowed ? {
			note: {
				...note,
				execute: async (input: Parameters<typeof note.execute>[0], context: Parameters<typeof note.execute>[1]) => {
					if (block !== undefined) {
						block.started();
						await new Promise<never>((_resolve, reject) => {
							const signal = context.abortSignal;
							if (signal?.aborted) {
								block.aborted();
								reject(new Error("aborted"));
								return;
							}
							signal?.addEventListener("abort", () => {
								block.aborted();
								reject(new Error("aborted"));
							}, { once: true });
						});
					}
					if (hold !== undefined) {
						hold.started();
						await hold.release;
					}
					const output = await note.execute(input, context);
					afterNote?.();
					return output;
				},
			},
		} : {}),
	};
	withGoblinCommands(tools);
	const fenced = fenceTools({
		tools,
		convId: conversation.id,
		epoch: 1,
		journal: undefined,
		checkAuthority,
		sources: openSources(store.db),
		policyOf: (name) => ({
			...realPolicyOf(name),
			rule: () => ({ read: "none", acts: false }),
		}),
	});
	return {
		bash: fenced.bash as { execute(input: unknown, context: never): Promise<unknown> },
		notes,
		home,
		close: () => store.db.close(),
	};
}

async function run(
	harness: ReturnType<typeof setup>,
	command: string,
	context: { toolCallId?: string; abortSignal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
	return await harness.bash.execute(
		{ command },
		{ toolCallId: context.toolCallId ?? "bash1", messages: [], context: {}, ...context } as never,
	) as Record<string, unknown>;
}

describe("a goblin command channel", () => {
	const channel = () => {
		let dispatched = 0;
		const replies: { id: number; code: number; stderr: string }[] = [];
		const replied = Promise.withResolvers<boolean>();
		const runtime = commandRuntime({
			tools: { note: noteTool({ notes: {} as never, conversation: "c" }) },
			dispatch: () => {
				dispatched++;
				return {};
			},
			toolCallId: "bash1",
		});
		return {
			runtime,
			replies,
			replied: replied.promise,
			dispatched: () => dispatched,
			say: (argv: string[]) =>
				runtime.handle({ id: 1, argv }, (value) => {
					replies.push(value as (typeof replies)[number]);
					replied.resolve(true);
				}),
		};
	};

	test("a call arriving after its bash call ended runs nothing", async () => {
		const h = channel();
		await h.runtime.settle();
		h.say(["note", "list"]);
		await h.replied;
		expect(h.replies).toMatchObject([{ code: 75 }]);
		expect(h.dispatched()).toBe(0);
		h.runtime.close();
	});

	test("a call whose bash call ends while it is being checked runs nothing", async () => {
		const h = channel();
		h.say(["note", "list"]);
		await h.runtime.settle();
		await h.replied;
		expect(h.replies).toMatchObject([{ code: 75 }]);
		expect(h.dispatched()).toBe(0);
		h.runtime.close();
	});

	test.each([
		["help for a tool that is not here", ["nope", "--help"], "not available in this chat"],
		["a list passed as --json", ["note", "list", "--json", "[1]"], "--json needs an object"],
		["a second action after the first", ["note", "read", "--action", "archive", "--id", "n"], "unknown option --action"],
	])("%s is answered with a refusal and runs nothing", async (_name, argv, message) => {
		const h = channel();
		h.say(argv);
		await h.replied;
		expect(h.replies[0]?.stderr).toContain(message);
		expect(h.replies[0]?.code).toBe(2);
		expect(h.dispatched()).toBe(0);
		h.runtime.close();
	});

	test("a mail draft written through the command stays out of the log", async () => {
		const file = join(useHome("goblin-command-log-"), "goblin.log");
		const replied = Promise.withResolvers<unknown>();
		const drafts: unknown[] = [];
		const runtime = commandRuntime({
			tools: {
				mail: mailTool({
					requestDraft: async () => ({ queued: 1, status: "waiting" }),
					withdrawDraft: async (id) => ({ cancelled: id, status: "cancelled" }),
					waitingDrafts: () => ({ drafts: [] }),
				}),
			},
			dispatch: (_name, input) => {
				drafts.push(input);
				return { queued: 1, status: "waiting" };
			},
			toolCallId: "bash1",
		});
		setLogFile(file);
		try {
			runtime.handle({ id: 1, argv: ["mail", "send", "--to", "a@example.com", "--subject", "S", "--body", "private words"] }, replied.resolve);
			await replied.promise;
		} finally {
			setLogFile("/dev/null");
			runtime.close();
		}
		expect(drafts).toMatchObject([{ body: "private words" }]);
		const line: unknown = JSON.parse(readFileSync(file, "utf8").trim());
		expect(line).toMatchObject({ msg: "tool call", tool: "mail", parent: "bash1", arg: "[omitted]" });
	});

	test("closing removes the channel's files", () => {
		const h = channel();
		const env = h.runtime.env.BASH_ENV ?? "";
		expect(existsSync(env)).toBe(true);
		h.runtime.close();
		expect(existsSync(dirname(env))).toBe(false);
	});
});

describe("goblin command channel at the bash boundary", () => {
	test("pipes, stdin, help, and hides the inherited channel from ordinary Bun", async () => {
		const h = setup();
		try {
			const output = await run(h, "goblin note list | tr a-z A-Z; n=$(goblin note list | wc -c); echo count=$n; printf 'hello' | goblin note create --title T --body -; bun -e 'console.log(typeof process.send)'; goblin --help; goblin note --help");
			expect(output.output).toContain("NOTES");
			expect(output.output).toContain("count=");
			expect(output.output).toContain('"title": "T"');
			expect(output.output).toContain("undefined");
			expect(output.output).toContain("note");
			expect(output.output).toContain("--title");
			expect(output.calls).toHaveLength(3);
			const created = h.notes.list().find((note) => note.title === "T");
			expect(created).toBeDefined();
			expect(h.notes.get(created!.id)?.body).toBe("hello");
		} finally {
			h.close();
		}
	});

	test("note read shows the note's revision, and keeps it out of a pipe", async () => {
		const h = setup();
		try {
			const note = h.notes.create({ title: "Shopping", body: "eggs and rye bread", conversation: "" }, "agent");
			const shown = await run(h, `goblin note read --id ${note.id}`);
			expect(shown.output).toContain("eggs and rye bread");
			expect(shown.output).toContain(`"updated": "${localTime(note.updatedAt)}"`);
			const piped = await run(h, `goblin note read --id ${note.id} 2>/dev/null | grep -c updated`);
			expect(piped.output).toStartWith("0\n");
		} finally {
			h.close();
		}
	});

	test("a mistyped option says how to write it", async () => {
		const h = setup();
		try {
			const cases = [
				["goblin note create --title=A --body x", "write the value after a space: --title A"],
				["goblin note create --title My note --body x", "unexpected \"note\". Quote a value that has spaces"],
				["goblin note create --title A --body", "--body needs a value"],
				["goblin note create --heading A", "unknown option --heading. Run goblin note --help"],
			] as const;
			for (const [command, expected] of cases) {
				const output = await run(h, command);
				expect(output.exit_code, command).toBe(2);
				expect(output.output, command).toContain(expected);
			}
			expect(h.notes.list()).toHaveLength(0);
		} finally {
			h.close();
		}
	});

	test("top-level help lists every command with its actions and flags in one call", async () => {
		const h = setup();
		try {
			const output = await run(h, "goblin --help");
			expect(output.output).toContain("Usage: goblin note <action> [options]");
			expect(output.output).toContain("Actions: list, read, create, append");
			expect(output.output).toContain("--title <string>");
			expect(output.output).toContain("goblin <command> <action> --<option> - <<'EOF'");
			expect(output.calls).toBeUndefined();
		} finally {
			h.close();
		}
	});

	test("help after an action still prints usage, with the stdin form", async () => {
		const h = setup();
		try {
			const output = await run(h, "goblin note create --help; echo code=$?");
			expect(output.output).toContain("Usage: goblin note <action> [options]");
			expect(output.output).toContain("reads that option from stdin");
			expect(output.output).toContain("code=0");
			expect(output.calls).toBeUndefined();
		} finally {
			h.close();
		}
	});

	test("parallel commands serialize and retain their own replies", async () => {
		const h = setup();
		try {
			const output = await run(h, "goblin note create --title A --body x & goblin note create --title B --body x & wait");
			const ids = [...String(output.output).matchAll(/\"id\": \"([^\"]+)\"/g)].map((match) => match[1]);
			expect(ids).toHaveLength(2);
			expect(new Set(ids).size).toBe(2);
			expect(output.calls).toHaveLength(2);
		} finally {
			h.close();
		}
	});

	test("commands are refused when note is not in the assembled tools", async () => {
		const h = setup(false);
		try {
			const output = await run(h, "goblin note list");
			expect(output.output).toContain("goblin: note is not available in this chat");
			expect(output.exit_code).toBe(2);
			expect(output.calls).toBeUndefined();
		} finally {
			h.close();
		}
	});

	test("an unbound commands-on bash still runs and reports the missing command binding", async () => {
		const tool = bashTool("/tmp", "/tmp", { commands: true });
		const result = await tool.execute!(
			{ command: "printf shell; goblin note list" },
			{ toolCallId: "unbound" },
		) as Record<string, unknown>;
		expect(result.exit_code).toBe(2);
		expect(result.output).toContain("shellgoblin:");
		expect(result.calls).toBeUndefined();
	});

	test("schema flags coerce numbers, JSON arrays merge, and tool refusals exit one", async () => {
		const h = setup();
		try {
			await run(h, "goblin note create --title RANGE --body abc");
			const created = h.notes.list().find((note) => note.title === "RANGE")!;
			const page = await run(h, `goblin note read --id ${created.id} --offset 1`);
			expect(page.exit_code).toBe(0);
			expect(page.output).toContain("Showing chars 1");
			const piped = await run(h, `printf 1 | goblin note read --id ${created.id} --offset -`);
			expect(piped.exit_code, String(piped.output)).toBe(0);
			expect(piped.output).toContain("Showing chars 1");
			const edited = await run(
				h,
				`goblin note replace_range --id ${created.id} --json '{"edits":[{"start":1,"end":2,"expected":"b","text":"B"}]}'`,
			);
			expect(edited.exit_code).toBe(0);
			expect(h.notes.get(created.id)?.body).toBe("aBc");
			const missing = await run(h, "goblin note read --id does-not-exist");
			expect(missing.exit_code).toBe(1);
			expect(missing.output).toContain("no such note");
			expect(missing.calls).toHaveLength(1);
		} finally {
			h.close();
		}
	});

	test("the 51st call and an over-size stdin request return usage errors", async () => {
		const h = setup();
		try {
			const limited = await run(h, "for i in $(seq 1 51); do goblin note list >/dev/null || { code=$?; echo code=$code; exit $code; }; done");
			expect(limited.exit_code).toBe(2);
			expect(limited.output).toContain("call limit reached");
			expect(limited.calls).toHaveLength(50);
			const oversized = await run(h, "head -c 1048577 /dev/zero | goblin note create --title BIG --body -");
			expect(oversized.exit_code).toBe(2);
			expect(oversized.output).toContain("stdin exceeds 1 MiB");
			const oversizedRequest = await run(
				h,
				`big=$(printf '%120000s' x); goblin note list ${Array.from({ length: 9 }, () => `--bad "$big"`).join(" ")}`,
			);
			expect(oversizedRequest.exit_code).toBe(2);
			expect(oversizedRequest.output).toContain("request exceeds 1 MiB");
			expect(h.notes.list().some((note) => note.title === "BIG")).toBe(false);
		} finally {
			h.close();
		}
	}, 20_000);

	test("a background process cannot call after its bash call returns", async () => {
		const h = setup();
		try {
			const resultPath = join(h.home, "late.result");
			const codePath = join(h.home, "late.code");
			const goPath = join(h.home, "go");
			await run(h, `(${waitForFile(goPath)}; goblin note create --title LATE --body x >${resultPath} 2>&1; echo $? >${codePath}) >/dev/null 2>&1 &`);
			writeFileSync(goPath, "");
			await waitUntil(() => existsSync(codePath) && readFileSync(codePath, "utf8").trim() !== "", "late job finished", 10_000);
			expect(h.notes.list().some((note) => note.title === "LATE")).toBe(false);
			expect(existsSync(resultPath)).toBe(true);
			expect(readFileSync(resultPath, "utf8")).toContain("goblin: the bash call that owned this channel has ended");
			expect(readFileSync(codePath, "utf8").trim()).toBe("75");
		} finally {
			h.close();
		}
	}, 20_000);

	test("a call accepted before bash exits finishes before bash returns", async () => {
		let start!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => { start = resolve; });
		const released = new Promise<void>((resolve) => { release = resolve; });
		let accepted = "";
		const h = setup(true, () => {}, undefined, undefined, {
			started: () => {
				writeFileSync(accepted, "");
				start();
			},
			release: released,
		});
		accepted = join(h.home, "accepted");
		try {
			let settled = false;
			const result = run(h, `goblin note create --title INFLIGHT --body x >/dev/null 2>&1 & ${waitForFile(accepted)}`).then((output) => {
				settled = true;
				return output;
			});
			await started;
			await Bun.sleep(600);
			expect(settled).toBe(false);
			expect(h.notes.list()).toHaveLength(0);
			release();
			const output = await result;
			expect(output.exit_code).toBe(0);
			expect((output.calls as { tool: string; ok: boolean }[]).map((call) => [call.tool, call.ok])).toEqual([["note", true]]);
			expect(h.notes.list().map((note) => note.title)).toEqual(["INFLIGHT"]);
		} finally {
			h.close();
		}
	});

	test("authority is checked again before each nested call", async () => {
		let authorized = true;
		const h = setup(true, () => {
			if (!authorized) throw new Error("authority changed");
		}, () => { authorized = false; });
		try {
			const output = await run(h, "goblin note create --title FIRST --body x; goblin note create --title SECOND --body x");
			expect((output.calls as { ok: boolean }[]).map((call) => call.ok)).toEqual([true, false]);
			expect(h.notes.list().map((note) => note.title)).toEqual(["FIRST"]);
			expect(output.output).toContain("authority changed");
		} finally {
			h.close();
		}
	});

	test("stop aborts an active dispatch and returns promptly", async () => {
		let start!: () => void;
		let aborted = false;
		const started = new Promise<void>((resolve) => { start = resolve; });
		const h = setup(true, () => {}, undefined, {
			started: start,
			aborted: () => { aborted = true; },
		});
		const resultPath = join(h.home, "late.result");
		const codePath = join(h.home, "late.code");
		const readyPath = join(h.home, "ready");
		const goPath = join(h.home, "go");
		const controller = new AbortController();
		try {
			const startedAt = Date.now();
			const result = run(
				h,
				`setsid /bin/bash -c ': >${readyPath}; ${waitForFile(goPath)}; goblin note create --title LATE --body x >${resultPath} 2>&1; echo $? >${codePath}' >/dev/null 2>&1 & ${waitForFile(readyPath)}; goblin note create --title HELD --body x`,
				{ abortSignal: controller.signal },
			);
			await started;
			controller.abort();
			await result;
			const returnedAfter = Date.now() - startedAt;
			writeFileSync(goPath, "");
			await waitUntil(() => existsSync(codePath) && readFileSync(codePath, "utf8").trim() !== "", "late job finished", 10_000);
			expect(aborted).toBe(true);
			expect(returnedAfter).toBeLessThan(5000);
			expect(h.notes.list()).toHaveLength(0);
			expect(readFileSync(resultPath, "utf8")).toContain("goblin: the bash call that owned this channel has ended");
			expect(readFileSync(codePath, "utf8").trim()).toBe("75");
		} finally {
			writeFileSync(goPath, "");
			h.close();
		}
	}, 20_000);

	test("a bash timeout aborts a nested call that is still running", async () => {
		let start!: () => void;
		let aborted = false;
		const started = new Promise<void>((resolve) => { start = resolve; });
		const h = setup(true, () => {}, undefined, {
			started: start,
			aborted: () => { aborted = true; },
		});
		try {
			const startedAt = Date.now();
			const result = h.bash.execute(
				{ command: "goblin note create --title HELD --body x", timeout_ms: 1000 },
				{ toolCallId: "timeout", messages: [], context: {} } as never,
			) as Promise<Record<string, unknown>>;
			await started;
			const output = await result;
			expect(aborted).toBe(true);
			expect(output.timed_out).toBe(true);
			expect(Date.now() - startedAt).toBeLessThan(5000);
			expect(h.notes.list()).toHaveLength(0);
		} finally {
			h.close();
		}
	}, 20_000);

	test("a stop still reaches a nested call that bash waits on after it exits", async () => {
		let aborted = false;
		const h = setup(true, () => {}, undefined, {
			started: () => writeFileSync(join(h.home, "started"), ""),
			aborted: () => { aborted = true; },
		});
		const controller = new AbortController();
		try {
			const startedAt = Date.now();
			const result = run(h, `goblin note create --title HELD --body x >/dev/null 2>&1 & ${waitForFile(join(h.home, "started"))}`, { abortSignal: controller.signal });
			await waitUntil(() => existsSync(join(h.home, "started")), "nested call started", 10_000);
			await Bun.sleep(300);
			controller.abort();
			await result;
			expect(aborted).toBe(true);
			expect(Date.now() - startedAt).toBeLessThan(5000);
		} finally {
			h.close();
		}
	}, 20_000);

	test("a capture-cap kill aborts a nested call that is still running", async () => {
		let aborted = false;
		const h = setup(true, () => {}, undefined, {
			started: () => writeFileSync(join(h.home, "started"), ""),
			aborted: () => { aborted = true; },
		});
		try {
			const output = await h.bash.execute(
				{ command: `goblin note create --title HELD --body x >/dev/null 2>&1 & ${waitForFile(join(h.home, "started"))}; head -c 6000000 /dev/zero | tr '\\0' x; sleep 10`, timeout_ms: 15_000 },
				{ toolCallId: "cap", messages: [], context: {} } as never,
			) as Record<string, unknown>;
			expect(aborted).toBe(true);
			expect(output.truncated).toBe(true);
			expect(output.timed_out).toBeUndefined();
		} finally {
			h.close();
		}
	}, 30_000);

	test("a call that ignores the abort does not hold bash past a short grace", async () => {
		let release!: () => void;
		let start!: () => void;
		const started = new Promise<void>((resolve) => { start = resolve; });
		const h = setup(true, () => {}, undefined, undefined, {
			started: () => start(),
			release: new Promise<void>((resolve) => { release = resolve; }),
		});
		const controller = new AbortController();
		try {
			const startedAt = Date.now();
			const result = run(h, "goblin note create --title STUCK --body x", { abortSignal: controller.signal });
			await started;
			controller.abort();
			const output = await result;
			expect(Date.now() - startedAt).toBeLessThan(6000);
			expect(output.calls).toEqual([expect.objectContaining({ tool: "note", ok: false, result: expect.stringContaining("still running") })]);
		} finally {
			release();
			h.close();
		}
	}, 20_000);

	test("a pipe from one goblin command into another's stdin does not deadlock", async () => {
		const h = setup();
		try {
			await run(h, "goblin note create --title Source --body abc");
			const output = await h.bash.execute(
				{ command: "{ sleep 0.3; goblin note list; } | goblin note create --title Copy --body -", timeout_ms: 8000 },
				{ toolCallId: "pipe", messages: [], context: {} } as never,
			) as Record<string, unknown>;
			expect(output.timed_out).toBeUndefined();
			expect(output.exit_code, String(output.output)).toBe(0);
			const copy = h.notes.list().find((entry) => entry.title === "Copy");
			expect(h.notes.get(copy!.id)?.body).toContain("Source");
		} finally {
			h.close();
		}
	}, 20_000);

	test("an option value of -h or --help is a value, not a help request", async () => {
		const h = setup();
		try {
			const created = await run(h, "goblin note create --title -h --body --help");
			expect(created.exit_code).toBe(0);
			const note = h.notes.list().find((entry) => entry.title === "-h");
			expect(note).toBeDefined();
			expect(h.notes.get(note!.id)?.body).toBe("--help");
			const help = await run(h, "goblin note create --title X --help");
			expect(help.output).toContain("Usage: goblin note <action> [options]");
			expect(help.calls).toBeUndefined();
		} finally {
			h.close();
		}
	});

	test("a tool set without bash keeps its command tools declared", () => {
		const home = useHome("goblin-command-nobash-");
		mkdirSync(join(home, "state"), { recursive: true });
		const store = openStore(join(home, "state", "goblin.sqlite"));
		try {
			const note = noteTool({ notes: openNotes(store), conversation: "test" });
			expect(declarationsOf(withGoblinCommands({ note })).map((declaration) => declaration.name)).toEqual(["note"]);
			expect(declarationsOf(withGoblinCommands({ bash: bashTool("/tmp", "/tmp", { commands: true }), note })).map((declaration) => declaration.name)).toEqual(["bash"]);
		} finally {
			store.db.close();
		}
	});

	test("the commands-off bash output stays the legacy shape", async () => {
		const off = bashTool("/tmp");
		const output = await off.execute!({ command: "printf x; command -v goblin || true" }, { toolCallId: "off" });
		expect(off.description).not.toContain("goblin --help");
		expect(output).toEqual({ exit_code: 0, timed_out: undefined, truncated: undefined, output: "x" });
		expect(output).not.toHaveProperty("calls");
	});
});
