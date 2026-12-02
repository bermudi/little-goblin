import { expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setLogFile } from "./log.ts";
import { makeTaskPass } from "./task-pass.ts";
import { useHome } from "./testkit.ts";
import { fakeTaskShare } from "./testkit/prepare-fake-task-pass.ts";

function rig() {
	const state = useHome("goblin-task-pass-");
	const session = join(state, "pass-cli-key-form");
	const ledger = join(state, "pass-test.log");
	const bin = join(state, "bin");
	mkdirSync(bin);
	const path = process.env.PATH;
	process.env.PATH = bin;
	setLogFile(ledger);
	return {
		session,
		pass: makeTaskPass(state),
		cli(script: string) {
			writeFileSync(join(bin, "pass-cli"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
		},
		logs() {
			return existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line)) : [];
		},
		[Symbol.dispose]() {
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
			setLogFile(null);
		},
	};
}

test("logs only fixed reasons for Pass preflight failures; real Proton Pass unverified", async () => {
	using env = rig();
	expect(await env.pass.prepare("invalid")).toBeNull();
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	writeFileSync(env.session, "");
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	const state = useHome("goblin-task-pass-permissions-");
	const session = join(state, "pass-cli-key-form");
	const pass = makeTaskPass(state);
	mkdirSync(session);
	chmodSync(session, 0o755);
	expect(await pass.prepare(fakeTaskShare)).toBeNull();
	chmodSync(session, 0o700);
	expect(await pass.prepare(fakeTaskShare)).toBeNull();
	env.cli("printf '%s\\n' 'not-json'");
	expect(await pass.prepare(fakeTaskShare)).toBeNull();
	env.cli(`printf '%s\\n' '{"personal_access_token_name":"not-the-agent"}'`);
	expect(await pass.prepare(fakeTaskShare)).toBeNull();
	expect(env.logs()).toEqual([
		expect.objectContaining({ operation: "prepare", reason: "invalid-share-id" }),
		expect.objectContaining({ operation: "prepare", reason: "session-stat-failed", code: "ENOENT" }),
		expect.objectContaining({ operation: "prepare", reason: "session-not-directory" }),
		expect.objectContaining({ operation: "prepare", reason: "session-not-private" }),
		expect.objectContaining({ operation: "info", reason: "spawn-failed", code: "ENOENT" }),
		expect.objectContaining({ operation: "info", reason: "invalid-json" }),
		expect.objectContaining({ operation: "info", reason: "wrong-agent" }),
	]);
});

test("logs the deadline rather than an exit failure for a timed-out Pass subprocess; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.cli("exec /bin/sleep 60");
	jest.useFakeTimers();
	try {
		const pending = env.pass.prepare(fakeTaskShare);
		jest.advanceTimersByTime(20_000);
		expect(await pending).toBeNull();
		expect(env.logs()).toEqual([expect.objectContaining({ operation: "info", reason: "timed-out" })]);
	} finally {
		jest.useRealTimers();
	}
});
