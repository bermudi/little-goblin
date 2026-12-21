import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuthRecord, invokesPassCliDirectly, loadAuth, loadAuthFile } from "./auth.ts";
import { useHome } from "./testkit.ts";

// auth.jsonl must be mode 0600 to load at all — write, then harden.
function writeAuth(dir: string, content: string): void {
	const p = join(dir, "auth.jsonl");
	writeFileSync(p, content);
	chmodSync(p, 0o600);
}

describe("auth.jsonl", () => {
	test("ENOENT → empty store, resolve rejects", async () => {
		useHome("goblin-auth-");
		const auth = loadAuth();
		expect(auth.has("x")).toBe(false);
		await expect(auth.resolve("x")).rejects.toThrow('no secret named "x"');
	});

	test("group or world bits refuse to load", () => {
		const dir = useHome("goblin-auth-");
		const p = join(dir, "auth.jsonl");
		writeFileSync(p, '{"name":"a","value":"s3cret"}\n');
		chmodSync(p, 0o640);
		expect(() => loadAuth()).toThrow("insecure permissions");
	});

	test("literal values resolve", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"a","value":"s3cret"}\n');
		expect(await loadAuth().resolve("a")).toBe("s3cret");
	});

	for (const ending of ["", "\n", "\r\n"]) {
		test(`append preserves records with ${JSON.stringify(ending)} ending`, async () => {
			const dir = useHome("goblin-auth-");
			const file = join(dir, "auth.jsonl");
			writeAuth(dir, `{"name":"first","value":"fixture-first"}${ending}`);
			appendAuthRecord(file, "second", "fixture-second");
			const auth = loadAuthFile(file);
			expect(auth.names()).toEqual(["first", "second"]);
			expect(await auth.resolve("first")).toBe("fixture-first");
			expect(await auth.resolve("second")).toBe("fixture-second");
		});
	}

	test("append creates a missing file and accepts an empty file", async () => {
		const dir = useHome("goblin-auth-");
		const file = join(dir, "auth.jsonl");
		appendAuthRecord(file, "first", "fixture-first");
		expect(await loadAuthFile(file).resolve("first")).toBe("fixture-first");
		writeAuth(dir, "");
		appendAuthRecord(file, "second", "fixture-second");
		expect(await loadAuthFile(file).resolve("second")).toBe("fixture-second");
	});

	test("!command resolves via stdout", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"b","value":"!echo resolved-value"}\n');
		expect(await loadAuth().resolve("b")).toBe("resolved-value");
	});

	test("failing !command rejects with the secret name, not the value", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"c","value":"!exit 3"}\n');
		await expect(loadAuth().resolve("c")).rejects.toThrow('"c"');
	});

	test("a failing !command's stderr stays out of the error", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"f","value":"!echo hunter2 >&2; exit 1"}\n');
		const err = await loadAuth()
			.resolve("f")
			.catch((e: unknown) => e);
		expect((err as Error).message).toContain("exited 1");
		expect((err as Error).message).not.toContain("hunter2");
	});

	test("a lingering child can't wedge !command resolution", async () => {
		const dir = useHome("goblin-auth-");
		// The shell exits instantly; the orphaned sleep holds the pipe's
		// write end for 60s. The cut drain means possibly-incomplete output
		// — a maybe-partial secret must fail loud, bounded in time.
		writeAuth(dir, '{"name":"d","value":"!sleep 60 & echo partial"}\n');
		const started = Date.now();
		await expect(loadAuth().resolve("d")).rejects.toThrow('"d"');
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("oversized !command output is refused, not truncated into use", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"e","value":"!seq 1 500000"}\n');
		await expect(loadAuth().resolve("e")).rejects.toThrow('"e"');
	});

	test("malformed line fails loud with line number", () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"a","value":"x"}\nnot json\n');
		expect(() => loadAuth()).toThrow("auth.jsonl:2");
	});
});

describe("pass-cli poison (design/auth.md: Proton Pass)", () => {
	test("a !command invoking pass-cli directly is poisoned — rejects without spawning", async () => {
		const dir = useHome("goblin-auth-");
		const marker = join(dir, "spawned");
		// If the command ever ran, the marker file would exist — the
		// rejection alone can't prove the spawn was skipped.
		writeAuth(
			dir,
			`{"name":"p","value":"!pass-cli item view --vault-name k --item-title i; touch ${marker}"}\n`,
		);
		const auth = loadAuth(); // boot must not fail — the poison is per-record
		expect(auth.has("p")).toBe(true);
		expect(auth.names()).toContain("p");
		await expect(auth.resolve("p")).rejects.toThrow(
			'"p" invokes pass-cli directly — that runs as the owner session; route it through pass-keys (design/auth.md: Proton Pass)',
		);
		expect(existsSync(marker)).toBe(false);
	});

	test("a path-prefixed pass-cli is still poisoned", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"q","value":"!/opt/tools/bin/pass-cli item view x"}\n');
		await expect(loadAuth().resolve("q")).rejects.toThrow('"q" invokes pass-cli directly');
	});

	test("a literal value containing 'pass-cli' is not poisoned", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(dir, '{"name":"lit","value":"the pass-cli docs say so"}\n');
		expect(await loadAuth().resolve("lit")).toBe("the pass-cli docs say so");
	});

	test("a pass-keys record resolves like any !command", async () => {
		const dir = useHome("goblin-auth-");
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "pass-keys"), "#!/bin/sh\nprintf 'from-pass-keys'\n", {
			mode: 0o755,
		});
		const prevPath = process.env.PATH;
		process.env.PATH = `${bin}:${prevPath}`;
		try {
			writeAuth(dir, '{"name":"k","value":"!pass-keys run goblin-dev -- printenv K"}\n');
			expect(await loadAuth().resolve("k")).toBe("from-pass-keys");
		} finally {
			process.env.PATH = prevPath;
		}
	});

	test("a snapshot-only key never executes a literal, shell expression or sync command", async () => {
		const dir = useHome("goblin-auth-snapshot-");
		const executable = join(dir, "pass-keys");
		const marker = join(dir, "spawned");
		writeFileSync(executable, "#!/bin/sh\n[ \"$*\" = 'get test-profile TEST_KEY' ] || exit 1\nprintf 'fixture-value\\n'\n", { mode: 0o700 });
		writeAuth(dir, [
			{ name: "mailbox", value: `!${executable} get test-profile TEST_KEY` },
			{ name: "shell", value: `!${executable} get test-profile TEST_KEY; touch ${marker}` },
			{ name: "literal", value: "fixture-value" },
			{ name: "warm", value: `!${executable} warm test-profile` },
		].map((item) => JSON.stringify(item)).join("\n"));
		const auth = loadAuth();
		for (const name of ["shell", "literal", "warm"]) {
			await expect(auth.resolveSnapshot(name)).rejects.toThrow("local pass-keys get");
		}
		expect(existsSync(marker)).toBe(false);
		expect(await auth.resolveSnapshot("mailbox")).toBe("fixture-value");
		auth.put("mailbox", "fixture-value");
		await expect(auth.resolveSnapshot("mailbox")).rejects.toThrow("local pass-keys get");
	});

	test("a clean duplicate overrides the poison — last wins", async () => {
		const dir = useHome("goblin-auth-");
		writeAuth(
			dir,
			'{"name":"d","value":"!pass-cli item view x"}\n{"name":"d","value":"!printf ok"}\n',
		);
		expect(await loadAuth().resolve("d")).toBe("ok");
	});
});

describe("invokesPassCliDirectly", () => {
	test.each([
		"pass-cli item view --vault-name k --item-title i",
		"pass-cli",
		"/home/u/bin/pass-cli item view",
		"~/bin/pass-cli info",
		"echo hi; pass-cli item view x",
		"x && pass-cli login",
		"$(pass-cli item view x)",
		"echo `pass-cli info`",
		// Conservative by design (see auth.ts): a bare word after
		// whitespace trips even when it's an argument, not a command.
		"echo pass-cli",
		"sh -c 'pass-cli item view x'",
		'p""ass-cli item view x',
		"pass-cl''i item view x",
		"pa\\ss-cli item view x",
		"'pass-cli' item view x",
		'"pass-cli" item view x',
		"p${GOBLIN_UNSET_9F3C}ass-cli item view x",
		"pass-${UNSET_VAR}cli item view x",
		// $1-style positional/special params expand empty in the resolver's
		// /bin/sh -c (src/auth.ts), degenerating to the bare token.
		'/bin/sh -c "pass-cli$1"',
		"pa$1ss-cli item view x",
		"pass-cli$@",
		"pass-cli$12",
		"pass-cli$$",
		// Backtick side-effect groups strip to the bare token — the same
		// conservative read that poisons `echo pass-cli`.
		"pa`echo s`ss-cli",
		"pass`x`-cli",
	])("poisons %s", (cmd) => {
		expect(invokesPassCliDirectly(cmd)).toBe(true);
	});

	test.each([
		"pass-keys run goblin-dev -- printenv K",
		"printenv PASS_CLI_SESSION_DIR",
		"mypass-cli --help",
		"cat ~/.pass-cli-env",
		"printf pass-cli-extra",
		"pass-clix --help",
		"my-pass-cli-tool --help",
		"echo nothing relevant",
		// Documented residual gap: substitution output that supplies
		// letters of the token is not simulated (a lint, not a sandbox).
		"p`echo a`ss-cli item view x",
	])("ignores %s", (cmd) => {
		expect(invokesPassCliDirectly(cmd)).toBe(false);
	});
});
