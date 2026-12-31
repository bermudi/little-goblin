import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerOperations, makePassBroker } from "./pass-broker.ts";
import { brokerPassCli } from "./broker-pass-cli.ts";
import { waitUntil } from "./testkit.ts";

const share = "s".repeat(85) + "A==";
const item = "i".repeat(85) + "A==";
const operations = brokerOperations.parse([{
	name: "check", command: ["/bin/true"], share, item, field: "password",
}]);
const request = () => new Request("http://localhost/run/check", { method: "POST" });
const adapter = { ready: async () => true, run: async () => true };

test("revocation and replacement during authentication cancel pending execution", async () => {
	const wait = Promise.withResolvers<boolean>();
	let calls = 0;
	const broker = makePassBroker(":memory:", operations, {
		ready: () => wait.promise, run: async () => { calls++; return false; },
	});
	broker.allow("check", "always");
	const pending = broker.handle(request());
	broker.revoke("check");
	broker.allow("check", "once");
	wait.resolve(true);
	expect((await pending).status).toBe(403);
	expect(calls).toBe(0);
	expect((await broker.handle(request())).status).toBe(502);
	expect((await broker.handle(request())).status).toBe(403);
	expect(calls).toBe(1);
	broker.close();
});

test("one approval cannot start two operations or be granted over the socket", async () => {
	const wait = Promise.withResolvers<boolean>();
	const broker = makePassBroker(":memory:", operations, { ...adapter, ready: () => wait.promise });
	expect((await broker.handle(new Request("http://localhost/allow/check", { method: "POST" }))).status).toBe(404);
	broker.allow("check", "once");
	const first = broker.handle(request());
	expect((await broker.handle(request())).status).toBe(409);
	wait.resolve(true);
	expect((await first).status).toBe(200);
	expect((await broker.handle(request())).status).toBe(403);
	broker.close();
});

test("expiry, session end, restart and operation changes narrow active grants", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pass-broker-"));
	try {
		const db = join(dir, "state");
		let time = 0;
		let broker = makePassBroker(db, operations, adapter, () => time);
		broker.allow("check", "15m");
		time = 900000;
		expect((await broker.handle(request())).status).toBe(403);
		broker.allow("check", "session");
		broker.endSession();
		expect((await broker.handle(request())).status).toBe(403);
		broker.allow("check", "session");
		broker.close();
		broker = makePassBroker(db, operations, adapter);
		expect((await broker.handle(request())).status).toBe(403);
		broker.allow("check", "always");
		broker.close();
		broker = makePassBroker(db, operations, adapter);
		expect((await broker.handle(request())).status).toBe(200);
		broker.close();
		broker = makePassBroker(db, operations.map((op) => ({ ...op, field: "token" })), adapter);
		expect((await broker.handle(request())).status).toBe(403);
		broker.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("only broker agent may run a fixed consumer and its output stays private", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pass-broker-"));
	try {
		const cli = join(dir, "pass-cli");
		const broker = makePassBroker(":memory:", operations, brokerPassCli(dir, cli));
		broker.allow("check", "once");
		const fake = (agent: string) => writeFileSync(cli, `#!/bin/sh
if [ "$1" = info ]; then echo '{"personal_access_token_name":"[Agent] ${agent}"}'; exit; fi
echo private-output
test "$*" = "run -- /bin/true" && test "$GOBLIN_SECRET" = pass://${share}/${item}/password
`, { mode: 0o700 });
		fake("goblin-dev");
		expect((await broker.handle(request())).status).toBe(503);
		fake("goblin-broker");
		const res = await broker.handle(request());
		expect(await res.json()).toEqual({ result: "completed" });
		expect(JSON.stringify(broker.history())).not.toContain("private-output");
		broker.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a timed-out operation stops its credential-holding consumer before another launch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pass-broker-timeout-"));
	const cli = join(dir, "pass-cli");
	const pidFile = join(dir, "consumer.pid");
	writeFileSync(cli, `#!/bin/sh
if [ "$1" = info ]; then echo '{"personal_access_token_name":"[Agent] goblin-broker"}'; exit; fi
if [ -f consumer.pid ]; then exit 0; fi
GOBLIN_SECRET=throwaway /bin/sh -c 'printf "%s\\n" "$$" > consumer.pid; exec /bin/sleep 60' &
wait
`, { mode: 0o700 });
	const broker = makePassBroker(":memory:", operations, brokerPassCli(dir, cli, { operationTimeoutSeconds: 2 }));
	try {
		broker.allow("check", "session");
		const first = broker.handle(request());
		await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), "consumer started");
		const pid = Number(readFileSync(pidFile, "utf8"));
		expect(Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff).toBe(true);
		const stat = Bun.file(`/proc/${pid}/stat`);
		await waitUntil(async () => /\(sleep\) [RS]/.test(await stat.text()), "consumer running");
		expect((await broker.handle(request())).status).toBe(409);
		expect((await first).status).toBe(502);
		await waitUntil(async () => {
			try {
				return /\) Z /.test(await stat.text());
			} catch (error) {
				if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
				throw error;
			}
		}, "consumer stopped", 500);
		expect((await broker.handle(request())).status).toBe(200);
	} finally {
		broker.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
