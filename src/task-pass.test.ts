import { expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setLogFile } from "./log.ts";
import { makeTaskPass } from "./task-pass.ts";
import { useHome } from "./testkit.ts";
import { fakeTaskShare } from "./testkit/prepare-fake-task-pass.ts";

function rig() {
	const state = useHome("goblin-task-pass-");
	const session = join(state, "pass-cli-task");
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
		keysLog: join(state, "pass-keys-ledger.log"),
		keys(script: string) {
			writeFileSync(join(bin, "pass-keys"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
		},
		end() {
			writeFileSync(join(session, ".ended"), "");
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
	writeFileSync(env.session, "");
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	const state = useHome("goblin-task-pass-permissions-");
	const session = join(state, "pass-cli-task");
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
		expect.objectContaining({ operation: "prepare", reason: "session-not-directory" }),
		expect.objectContaining({ operation: "prepare", reason: "session-not-private" }),
		expect.objectContaining({ operation: "info", reason: "spawn-failed", code: "ENOENT" }),
		expect.objectContaining({ operation: "info", reason: "invalid-json" }),
		expect.objectContaining({ operation: "info", reason: "wrong-agent" }),
		expect.objectContaining({ operation: "login", reason: "login-spawn-failed", code: "ENOENT" }),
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
		expect(existsSync(env.keysLog)).toBe(false);
	} finally {
		jest.useRealTimers();
	}
});

test("renews an ended task session once for concurrent prepares; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.end();
	const release = join(dirname(env.session), "release");
	env.cli(`PATH=/usr/bin:/bin\nif [ -f "${env.session}/.ended" ]; then exit 14; fi
case "$1" in
	info) printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}';;
	item) cat >/dev/null; printf 'verifyshare1011abcd\n';;
esac`);
	env.keys(`PATH=/usr/bin:/bin\necho "argv:$*" >> "${env.keysLog}"
echo "goblin-home:\${GOBLIN_HOME:+set}" >> "${env.keysLog}"
if env | grep -q '^PROTON_PASS_'; then echo "proton:yes" >> "${env.keysLog}"; else echo "proton:no" >> "${env.keysLog}"; fi
for i in $(seq 200); do [ -f "${release}" ] && break; sleep 0.05; done
[ -f "${release}" ] || exit 9
rm -f "${env.session}/.ended"
exit 0`);
	const pending = Promise.all([env.pass.prepare(fakeTaskShare), env.pass.prepare(fakeTaskShare)]);
	let both = false;
	for (let i = 0; i < 500 && !both; i++) {
		await Bun.sleep(10);
		both = env.logs().filter((line) => {
			const entry = line as { operation?: string; reason?: string };
			return entry.operation === "info" && entry.reason === "nonzero-exit";
		}).length === 2;
	}
	expect(both).toBe(true);
	writeFileSync(release, "");
	const [a, b] = await pending;
	expect(a).not.toBeNull();
	expect(b).not.toBeNull();
	const ledger = readFileSync(env.keysLog, "utf8");
	expect(ledger.match(/^argv:login goblin-task$/gm)).toHaveLength(1);
	expect(ledger).toContain("goblin-home:set");
	expect(ledger).toContain("proton:no");
	expect(await a?.create("Weather", "FAKE-value-1")).toBe(`pass://${fakeTaskShare}/verifyshare1011abcd/api_key`);
});

test("does not renew a live task session; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.cli(`printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}'`);
	expect(await env.pass.prepare(fakeTaskShare)).not.toBeNull();
	expect(existsSync(env.keysLog)).toBe(false);
});

test("creates a missing task session directory privately, then renews it; real Proton Pass unverified", async () => {
	using env = rig();
	env.cli(`PATH=/usr/bin:/bin
if [ ! -f "${env.session}/.live" ]; then exit 14; fi
printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}'`);
	env.keys(`PATH=/usr/bin:/bin
echo "argv:$*" >> "${env.keysLog}"
: > "${env.session}/.live"
exit 0`);
	expect(await env.pass.prepare(fakeTaskShare)).not.toBeNull();
	expect(statSync(env.session).mode & 0o777).toBe(0o700);
	expect(readFileSync(env.keysLog, "utf8").match(/^argv:login goblin-task$/gm)).toHaveLength(1);
});

test("prepare fails when login fails or the session stays ended; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.end();
	env.cli(`PATH=/usr/bin:/bin\nif [ -f "${env.session}/.ended" ]; then exit 14; fi
printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}'`);
	env.keys("exit 3");
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	expect(env.logs()).toEqual([
		expect.objectContaining({ operation: "info", reason: "nonzero-exit", exitCode: 14 }),
		expect.objectContaining({ operation: "login", reason: "login-failed", exitCode: 3 }),
	]);
	env.keys(`PATH=/usr/bin:/bin\necho "argv:$*" >> "${env.keysLog}"\nexit 0`);
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	expect(env.logs().at(-1)).toEqual(
		expect.objectContaining({ operation: "info", reason: "nonzero-exit", exitCode: 14 }));
});

test("renews after a wrong-agent report, then fails if the agent is still wrong; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.cli(`printf '%s' '{"personal_access_token_name":"[Agent] other-agent"}'`);
	env.keys(`PATH=/usr/bin:/bin\necho "argv:$*" >> "${env.keysLog}"\nexit 0`);
	expect(await env.pass.prepare(fakeTaskShare)).toBeNull();
	expect(readFileSync(env.keysLog, "utf8")).toContain("argv:login goblin-task");
	expect(env.logs()).toEqual([
		expect.objectContaining({ operation: "info", reason: "wrong-agent" }),
		expect.objectContaining({ msg: "task Pass session renewed" }),
		expect.objectContaining({ operation: "info", reason: "wrong-agent" }),
	]);
});

test("logs the deadline for a hung pass-keys login; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.end();
	env.cli("exit 14");
	env.keys(`printf 'spawned\n' >> "${env.keysLog}"
exec /bin/sleep 90`);
	jest.useFakeTimers();
	try {
		const pending = env.pass.prepare(fakeTaskShare);
		for (let i = 0; i < 2_000 && !existsSync(env.keysLog); i++) await Bun.file("/dev/null").text();
		jest.advanceTimersByTime(60_000);
		expect(await pending).toBeNull();
		expect(env.logs()).toEqual([
			expect.objectContaining({ operation: "info", reason: "nonzero-exit", exitCode: 14 }),
			expect.objectContaining({ operation: "login", reason: "login-timed-out" }),
		]);
	} finally {
		jest.useRealTimers();
	}
});

test("lists saved login metadata, reads fields and TOTP, and sends new values only on stdin", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	const calls = join(dirname(env.session), "pass-call.log");
	env.cli(`printf '%s\\n' "$*" >> "${calls}"
case "$*" in
  "info --output json") printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}';;
  "item list --filter-type login --output json") printf '%s' '[{"share_id":"${fakeTaskShare}","id":"login-item-123456","title":"Example","username":"throwaway-user","urls":["https://example.test/login"],"has_totp":true}]';;
  "item view pass://${fakeTaskShare}/login-item-123456/password") printf '%s' 'throwaway-password';;
  "item view pass://${fakeTaskShare}/login-item-123456/username") printf '%s' 'throwaway-user';;
  "item totp pass://${fakeTaskShare}/login-item-123456") printf '%s' '123456';;
  "item create login --share-id ${fakeTaskShare} --from-template -")
    /bin/cat >"${calls}.stdin"
    printf '%s' 'created-item-123456';;
esac`);
	expect(await env.pass.listLogins()).toEqual([{
		ref: `pass://${fakeTaskShare}/login-item-123456`,
		title: "Example",
		username: "throwaway-user",
		urls: ["https://example.test/login"],
		hasTotp: true,
	}]);
	expect(await env.pass.readLogin(`pass://${fakeTaskShare}/login-item-123456`)).toEqual({
		username: "throwaway-user",
		password: "throwaway-password",
	});
	expect(await env.pass.totp(`pass://${fakeTaskShare}/login-item-123456`)).toBe("123456");
	expect(await env.pass.createLogin({
		shareId: fakeTaskShare,
		title: "Example login",
		username: "throwaway-user",
		password: "throwaway-password",
		url: "https://example.test/login",
	})).toBe(`pass://${fakeTaskShare}/created-item-123456`);
	expect(readFileSync(`${calls}.stdin`, "utf8")).toBe(JSON.stringify({
		title: "Example login",
		username: "throwaway-user",
		password: "throwaway-password",
		urls: ["https://example.test/login"],
	}));
	const childArguments = readFileSync(calls, "utf8");
	expect(childArguments).toContain("item create login --share-id");
	expect(childArguments).not.toContain("throwaway-user");
	expect(childArguments).not.toContain("throwaway-password");
	expect(env.logs().join(" ")).not.toContain("throwaway-password");
	expect(env.logs().join(" ")).not.toContain("throwaway-user");
});

test("listLogins renews an ended task session before listing; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	env.end();
	env.cli(`PATH=/usr/bin:/bin
if [ -f "${env.session}/.ended" ]; then exit 14; fi
case "$*" in
  "info --output json") printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}';;
  "item list --filter-type login --output json") printf '%s' '[{"share_id":"${fakeTaskShare}","id":"login-item-123456","title":"Example","username":"throwaway-user","urls":["https://example.test/login"],"has_totp":true}]';;
esac`);
	env.keys(`PATH=/usr/bin:/bin
echo "argv:$*" >> "${env.keysLog}"
rm -f "${env.session}/.ended"
exit 0`);
	expect(await env.pass.listLogins()).toEqual([{
		ref: `pass://${fakeTaskShare}/login-item-123456`,
		title: "Example",
		username: "throwaway-user",
		urls: ["https://example.test/login"],
		hasTotp: true,
	}]);
	expect(readFileSync(env.keysLog, "utf8")).toContain("argv:login goblin-task");
});

test("listLogins throws on command failure, invalid JSON or a bad shape, and returns [] for an empty vault; real Proton Pass unverified", async () => {
	using env = rig();
	mkdirSync(env.session, { mode: 0o700 });
	const info = `case "$*" in
  "info --output json") printf '%s' '{"personal_access_token_name":"[Agent] goblin-dev"}';;
`;
	env.cli(`${info}  *) exit 3;;\nesac`);
	await expect(env.pass.listLogins()).rejects.toThrow();
	expect(env.logs()).toContainEqual(expect.objectContaining({ operation: "list", reason: "nonzero-exit", exitCode: 3 }));
	env.cli(`${info}  *) printf '%s' 'not-json';;\nesac`);
	await expect(env.pass.listLogins()).rejects.toThrow();
	expect(env.logs()).toContainEqual(expect.objectContaining({ operation: "list", reason: "invalid-json" }));
	env.cli(`${info}  *) printf '%s' '{"items":"bad"}';;\nesac`);
	await expect(env.pass.listLogins()).rejects.toThrow();
	expect(env.logs()).toContainEqual(expect.objectContaining({ operation: "list", reason: "invalid-login-list" }));
	env.cli(`${info}  *) printf '%s' '[]';;\nesac`);
	expect(await env.pass.listLogins()).toEqual([]);
});
