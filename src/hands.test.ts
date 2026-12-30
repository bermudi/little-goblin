import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	HAND_DEFAULT_TIMEOUT_MS,
	handServerFrameSchema,
} from "./hand-protocol.ts";
import type { HandServerFrame } from "./hand-protocol.ts";
import { handTool } from "./agent/tools/hand.ts";
import {
	HANDS_DEFAULT_TIMING,
	HandCallError,
	redactHandPath,
	startHandsServer,
} from "./hands.ts";
import type { HandsServer, HandsTiming } from "./hands.ts";
import { openHandsStore } from "./hands-store.ts";
import { buildHandInstallScript } from "./hand-installer.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { tmpDir, useHome, waitUntil } from "./testkit.ts";

const HAND_MAIN = join(import.meta.dir, "..", "hand", "main.ts");

interface TrackedProc {
	proc: Bun.Subprocess;
	stderr: () => string;
}

const procs: TrackedProc[] = [];
const servers: HandsServer[] = [];

afterEach(async () => {
	const tracked = procs.splice(0);
	for (const entry of tracked) {
		try {
			entry.proc.kill();
		} catch (err) {
			void err;
		}
	}
	await Promise.all(
		tracked.map(async (entry) => {
			const exited = await Promise.race([
				entry.proc.exited.then(() => true),
				Bun.sleep(800).then(() => false),
			]);
			if (exited) return;
			try {
				entry.proc.kill("SIGKILL");
			} catch (err) {
				void err;
			}
			await Promise.race([entry.proc.exited, Bun.sleep(200)]);
		}),
	);
	for (const server of servers.splice(0)) {
		server.stop();
		await server.stopped;
	}
});

function shellQuote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		void err;
		return false;
	}
}

async function waitDead(pid: number, label: string): Promise<void> {
	try {
		await waitUntil(() => !alive(pid), label, 4000);
	} finally {
		if (alive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (err) {
				void err;
			}
		}
	}
}

function readPid(file: string): number | null {
	try {
		const text = readFileSync(file, "utf8").trim();
		if (!/^\d+$/.test(text)) return null;
		const pid = Number(text);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
	} catch (err) {
		void err;
		return null;
	}
}

function makeRig(
	opts: {
		timing?: Partial<HandsTiming>;
		clock?: () => number;
		publicUrl?: string;
		exePath?: string;
		maxHeldBytes?: number;
	} = {},
) {
	const home = useHome("goblin-hands-");
	const stateDir = join(home, "state");
	mkdirSync(stateDir, { recursive: true });
	const xdg = join(home, "xdg");
	mkdirSync(xdg, { recursive: true });
	const workspace = join(home, "workspace");
	mkdirSync(workspace, { recursive: true });
	const file = join(stateDir, "hands.json");
	const store = openHandsStore(file, opts.clock);
	const server = startHandsServer({
		store,
		port: 0,
		...(opts.timing === undefined ? {} : { timing: opts.timing }),
		...(opts.publicUrl === undefined ? {} : { publicUrl: opts.publicUrl }),
		...(opts.exePath === undefined ? {} : { exePath: opts.exePath }),
		...(opts.maxHeldBytes === undefined ? {} : { maxHeldBytes: opts.maxHeldBytes }),
	});
	servers.push(server);
	const tool = handTool({ workspace, hands: server });
	const env = { ...process.env, XDG_STATE_HOME: xdg };
	return { home, xdg, workspace, file, store, server, tool, env };
}

async function pairHttp(
	rig: ReturnType<typeof makeRig>,
	body: unknown,
	rawBody?: string,
): Promise<{ status: number; text: string; json: () => Promise<unknown> }> {
	const res = await fetch(`http://127.0.0.1:${rig.server.port}/hand/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: rawBody ?? JSON.stringify(body),
	});
	const text = await res.text();
	return {
		status: res.status,
		text,
		json: async () => JSON.parse(text) as unknown,
	};
}

async function pairNewHandHttp(
	rig: ReturnType<typeof makeRig>,
	name: string,
): Promise<{ id: string; key: string }> {
	const res = await pairHttp(rig, {
		code: rig.store.mintPairingCode(),
		name,
		os: "linux",
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: string; key: string };
}

function handEnv(rig: ReturnType<typeof makeRig>, name: string): NodeJS.ProcessEnv {
	return { ...rig.env, HOME: rig.home, XDG_STATE_HOME: join(rig.xdg, name) };
}

function handStateFile(rig: ReturnType<typeof makeRig>, name: string): string {
	return join(rig.xdg, name, "goblin-hand", "hand.json");
}

function spawnHandRun(
	rig: ReturnType<typeof makeRig>,
	name: string,
): { proc: Bun.Subprocess; stderr: () => string } {
	const proc = Bun.spawn([process.execPath, HAND_MAIN, "run"], {
		env: handEnv(rig, name),
		stdout: "pipe",
		stderr: "pipe",
	});
	let stderrText = "";
	const reader = proc.stderr.getReader();
	const decoder = new TextDecoder();
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				stderrText += decoder.decode(value, { stream: true });
			}
		} catch (err) {
			void err;
		}
	})();
	const stdoutReader = proc.stdout.getReader();
	void (async () => {
		try {
			for (;;) {
				const { done } = await stdoutReader.read();
				if (done) break;
			}
		} catch (err) {
			void err;
		}
	})();
	procs.push({ proc, stderr: () => stderrText });
	return { proc, stderr: () => stderrText };
}

async function pairCliArgs(
	rig: ReturnType<typeof makeRig>,
	args: string[],
	stateName: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const proc = Bun.spawn([process.execPath, HAND_MAIN, "pair", ...args], {
		env: handEnv(rig, stateName),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

async function pairCliRun(
	rig: ReturnType<typeof makeRig>,
	name: string,
	code: string,
	stateName = name,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	return await pairCliArgs(
		rig,
		[`http://127.0.0.1:${rig.server.port}`, code, "--name", name],
		stateName,
	);
}

async function pairViaCli(rig: ReturnType<typeof makeRig>, name: string): Promise<string> {
	const code = rig.store.mintPairingCode();
	const result = await pairCliRun(rig, name, code);
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain(`paired as ${name}`);
	expect(result.stdout).not.toContain(code);
	expect(result.stderr).not.toContain(code);
	return code;
}

async function onlineHand(rig: ReturnType<typeof makeRig>, server: HandsServer, name: string): Promise<void> {
	await waitUntil(
		() => server.list().some((hand) => hand.name === name && hand.online),
		`${name} online`,
		6000,
	);
}

interface FakeHand {
	ws: WebSocket;
	messages: unknown[];
	close: () => { code: number; reason: string } | null;
	error: () => string;
}

function connectFake(url: string, headers: Record<string, string>): FakeHand {
	const ws = new WebSocket(url, { headers });
	const messages: unknown[] = [];
	let closed: { code: number; reason: string } | null = null;
	let errorText = "";
	ws.addEventListener("message", (event) => {
		if (typeof event.data === "string") messages.push(JSON.parse(event.data));
	});
	ws.addEventListener("close", (event) => {
		closed = { code: event.code, reason: event.reason };
	});
	ws.addEventListener("error", (event) => {
		errorText = event.message;
	});
	return {
		ws,
		messages,
		close: () => closed,
		error: () => errorText,
	};
}

function parsedFrames(fake: FakeHand): HandServerFrame[] {
	const frames: HandServerFrame[] = [];
	for (const message of fake.messages) {
		const parsed = handServerFrameSchema.safeParse(message);
		if (parsed.success) frames.push(parsed.data);
	}
	return frames;
}

async function waitFrame(
	fake: FakeHand,
	predicate: (frame: HandServerFrame) => boolean,
	label: string,
): Promise<HandServerFrame> {
	await waitUntil(() => parsedFrames(fake).some(predicate), label);
	const frame = parsedFrames(fake).find(predicate);
	if (frame === undefined) throw new Error(`missing frame: ${label}`);
	return frame;
}

const FAKE_HELLO = {
	type: "hello",
	protocol: 1,
	os: "linux",
	user: "tester",
	hostname: "fake",
	home: "/home/tester",
};

describe("hand pairing HTTP", () => {
	test("pair succeeds once; reused, wrong and expired codes share the 401 body", async () => {
		let clock = Date.parse("2026-12-29T10:00:00.000Z");
		const rig = makeRig({ clock: () => clock });
		const code = rig.store.mintPairingCode();
		const first = await pairHttp(rig, { code, name: "desk", os: "windows" });
		expect(first.status).toBe(200);
		const body = (await first.json()) as { id: string; key: string };
		expect(body.id.length).toBeGreaterThan(0);
		expect(body.key.length).toBeGreaterThanOrEqual(43);
		const stored = readFileSync(rig.file, "utf8");
		expect(stored).not.toContain(code);
		expect(stored).not.toContain(body.key);
		const used = await pairHttp(rig, { code, name: "other", os: "linux" });
		const wrong = await pairHttp(rig, { code: "WRONGCODE", name: "other", os: "linux" });
		expect(used.status).toBe(401);
		expect(wrong.status).toBe(401);
		expect(used.text).toBe(wrong.text);
		const expiredCode = rig.store.mintPairingCode();
		clock += 10 * 60_000;
		const expired = await pairHttp(rig, { code: expiredCode, name: "late", os: "linux" });
		expect(expired.status).toBe(401);
		expect(expired.text).toBe(wrong.text);
	});

	test("two simultaneous pairs with one code give exactly one success", async () => {
		const rig = makeRig();
		const code = rig.store.mintPairingCode();
		const [a, b] = await Promise.all([
			pairHttp(rig, { code, name: "race-a", os: "linux" }),
			pairHttp(rig, { code, name: "race-b", os: "linux" }),
		]);
		expect([a.status, b.status].sort()).toEqual([200, 401]);
		expect(rig.store.list()).toHaveLength(1);
	});

	test("replaces updates in place, returns the final name, closes old-key sockets with 4001 and logs no keys", async () => {
		const rig = makeRig();
		const lines: string[] = [];
		setLogFile(join(rig.home, "capture.log"));
		setLogWriter((_path, line) => lines.push(line));
		try {
			const first = await pairHttp(rig, {
				code: rig.store.mintPairingCode(),
				name: "desk",
				os: "windows",
			});
			expect(first.status).toBe(200);
			const initial = (await first.json()) as { id: string; key: string; name: string };
			expect(initial.name).toBe("desk");
			const url = `ws://127.0.0.1:${rig.server.port}/hand/connect`;
			const live = connectFake(url, { Authorization: `Bearer ${initial.key}` });
			await waitUntil(() => live.ws.readyState === WebSocket.OPEN, "old live open");
			live.ws.send(JSON.stringify(FAKE_HELLO));
			await onlineHand(rig, rig.server, "desk");
			const preHello = connectFake(url, { Authorization: `Bearer ${initial.key}` });
			await waitUntil(() => preHello.ws.readyState === WebSocket.OPEN, "old pre-hello open");
			const code = rig.store.mintPairingCode();
			const resumed = await pairHttp(rig, {
				code,
				name: "desk",
				os: "windows",
				replaces: initial.key,
			});
			expect(resumed.status).toBe(200);
			const updated = (await resumed.json()) as { id: string; key: string; name: string };
			expect(updated.id).toBe(initial.id);
			expect(updated.name).toBe("desk");
			expect(updated.key).not.toBe(initial.key);
			expect(rig.store.verifyKey(initial.key)).toBeNull();
			expect(rig.store.verifyKey(updated.key)?.id).toBe(initial.id);
			expect(rig.store.list()).toHaveLength(1);
			await waitUntil(() => live.close() !== null, "old live closed", 3000);
			await waitUntil(() => preHello.close() !== null, "old pre-hello closed", 3000);
			expect(live.close()?.code).toBe(4001);
			expect(preHello.close()?.code).toBe(4001);
			expect(rig.store.codeValid(code)).toBe(false);
			const text = lines.join("\n");
			expect(text).not.toContain(initial.key);
			expect(text).not.toContain(updated.key);
			expect(text).not.toContain(code);
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
	});

	test("duplicate name is 409 and body errors are 400/413, leaving the code usable", async () => {
		const rig = makeRig();
		const firstCode = rig.store.mintPairingCode();
		expect((await pairHttp(rig, { code: firstCode, name: "dup", os: "linux" })).status).toBe(200);
		const secondCode = rig.store.mintPairingCode();
		expect((await pairHttp(rig, { code: secondCode, name: "dup", os: "linux" })).status).toBe(409);
		const invalid = await pairHttp(rig, { code: secondCode, name: "Bad Name", os: "linux" });
		expect(invalid.status).toBe(400);
		expect((await pairHttp(rig, { code: secondCode, name: "dup-2", os: "linux" })).status).toBe(200);
		const huge = await pairHttp(rig, null, JSON.stringify({ code: "x".repeat(5000), name: "a", os: "linux" }));
		expect(huge.status).toBe(413);
		expect((await pairHttp(rig, null, "{")).status).toBe(400);
	});
});

describe("hand install door", () => {
	test("serves the script and exe with a valid code without consuming it, and refuses bad codes", async () => {
		const rig = makeRig({ publicUrl: "https://goblin.example" });
		const exePath = join(rig.home, "fake-hand.exe");
		const exeBytes = new Uint8Array([0x4d, 0x5a, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		writeFileSync(exePath, exeBytes);
		await rig.server.stop();
		await rig.server.stopped;
		const store = rig.store;
		const server = startHandsServer({
			store,
			port: 0,
			publicUrl: "https://goblin.example",
			exePath,
		});
		servers.push(server);
		const base = `http://127.0.0.1:${server.port}`;
		const minted = store.mintPairingCodeWithExpiry();
		const code = minted.code;
		const install = await fetch(`${base}/hand/install/${code}`);
		expect(install.status).toBe(200);
		expect(install.headers.get("content-type")).toContain("text/plain");
		expect(await install.text()).toBe(buildHandInstallScript("https://goblin.example", code));
		expect(store.codeValid(code)).toBe(true);
		const exe = await fetch(`${base}/hand/goblin-hand.exe`, {
			headers: { Authorization: `Bearer ${code}` },
		});
		expect(exe.status).toBe(200);
		expect(exe.headers.get("content-length")).toBe(String(exeBytes.byteLength));
		expect(new Uint8Array(await exe.arrayBuffer())).toEqual(exeBytes);
		expect(store.codeValid(code)).toBe(true);
		expect((await fetch(`${base}/hand/install/WRONG`)).status).toBe(404);
		expect(
			(await fetch(`${base}/hand/goblin-hand.exe`)).status,
		).toBe(401);
		expect(
			(
				await fetch(`${base}/hand/goblin-hand.exe`, {
					headers: { Authorization: "Bearer WRONG" },
				})
			).status,
		).toBe(401);
		const paired = await pairHttp({ ...rig, server }, { code, name: "desk", os: "windows" });
		expect(paired.status).toBe(200);
		expect((await fetch(`${base}/hand/install/${code}`)).status).toBe(404);
		expect(
			(
				await fetch(`${base}/hand/goblin-hand.exe`, {
					headers: { Authorization: `Bearer ${code}` },
				})
			).status,
		).toBe(401);
		const missing = startHandsServer({
			store,
			port: 0,
			publicUrl: "https://goblin.example",
			exePath: join(rig.home, "missing.exe"),
		});
		servers.push(missing);
		const freshCode = store.mintPairingCode();
		expect(
			(
				await fetch(`http://127.0.0.1:${missing.port}/hand/goblin-hand.exe`, {
					headers: { Authorization: `Bearer ${freshCode}` },
				})
			).status,
		).toBe(404);
		expect((await fetch(`http://127.0.0.1:${missing.port}/hand/install/${freshCode}`)).status).toBe(200);
	});

	test("expired codes refuse the script and exe", async () => {
		let clock = Date.parse("2026-12-29T10:00:00.000Z");
		const rig = makeRig({
			clock: () => clock,
			publicUrl: "https://goblin.example",
			exePath: join(tmpDir("goblin-hand-exe-"), "goblin-hand.exe"),
		});
		writeFileSync(rig.server.exePath, "exe");
		const code = rig.store.mintPairingCode();
		const base = `http://127.0.0.1:${rig.server.port}`;
		expect((await fetch(`${base}/hand/install/${code}`)).status).toBe(200);
		clock += 10 * 60_000;
		expect((await fetch(`${base}/hand/install/${code}`)).status).toBe(404);
		expect(
			(
				await fetch(`${base}/hand/goblin-hand.exe`, {
					headers: { Authorization: `Bearer ${code}` },
				})
			).status,
		).toBe(401);
	});

	test("the code never reaches a log and install paths are redacted", async () => {
		const rig = makeRig({ publicUrl: "https://goblin.example" });
		const lines: string[] = [];
		setLogFile(join(rig.home, "capture.log"));
		setLogWriter((_path, line) => lines.push(line));
		const code = rig.store.mintPairingCode();
		try {
			const base = `http://127.0.0.1:${rig.server.port}`;
			await fetch(`${base}/hand/install/${code}`);
			await fetch(`${base}/hand/install/${code}`, {
				headers: { Origin: "https://evil.example" },
			});
			await fetch(`${base}/hand/install/WRONGCODE`);
			await fetch(`${base}/hand/goblin-hand.exe`, {
				headers: { Authorization: "Bearer WRONGCODE" },
			});
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		const text = lines.join("\n");
		expect(text).not.toContain(code);
		expect(text).not.toContain("WRONGCODE");
		expect(text).toContain("/hand/install/<code>");
		expect(redactHandPath("/hand/install/SECRET")).toBe("/hand/install/<code>");
		expect(redactHandPath("/hand/pair")).toBe("/hand/pair");
	});

	test("pair CLI exits 2 on a bad code and 3 on a duplicate name, leaving the code valid", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "taken");
		const bad = await pairCliRun(rig, "other", "WRONGCODE");
		expect(bad.exitCode).toBe(2);
		const duplicateCode = rig.store.mintPairingCode();
		const duplicate = await pairCliRun(rig, "taken", duplicateCode, "other-client");
		expect(duplicate.exitCode).toBe(3);
		const retried = await pairCliRun(rig, "taken-2", duplicateCode);
		expect(retried.exitCode).toBe(0);
		expect(retried.stdout).toContain("paired as taken-2");
	});

	test("pair CLI reinstalls in place without --name and keeps the old custom name", async () => {
		const rig = makeRig();
		const base = `http://127.0.0.1:${rig.server.port}`;
		await pairViaCli(rig, "custom-name");
		const stateFile = handStateFile(rig, "custom-name");
		const before = JSON.parse(readFileSync(stateFile, "utf8")) as {
			id: string;
			key: string;
			name: string;
		};
		const code = rig.store.mintPairingCode();
		const again = await pairCliArgs(rig, [base, code], "custom-name");
		expect(again.exitCode).toBe(0);
		expect(again.stdout).toContain("paired as custom-name");
		expect(again.stderr).not.toContain(code);
		const after = JSON.parse(readFileSync(stateFile, "utf8")) as {
			id: string;
			key: string;
			name: string;
		};
		expect(after.id).toBe(before.id);
		expect(after.name).toBe("custom-name");
		expect(after.key).not.toBe(before.key);
		expect(rig.store.list()).toHaveLength(1);
		expect(rig.store.list()[0]?.id).toBe(before.id);
		expect(rig.store.verifyKey(before.key)).toBeNull();
		expect(rig.store.verifyKey(after.key)?.name).toBe("custom-name");

		const renamedCode = rig.store.mintPairingCode();
		const renamed = await pairCliRun(rig, "renamed", renamedCode, "custom-name");
		expect(renamed.exitCode).toBe(0);
		expect(renamed.stdout).toContain("paired as renamed");
		const final = JSON.parse(readFileSync(stateFile, "utf8")) as {
			id: string;
			key: string;
			name: string;
		};
		expect(final.id).toBe(before.id);
		expect(final.name).toBe("renamed");
		expect(rig.store.list()).toHaveLength(1);
	});

	test("pair CLI sends replaces only when hand.json names the same server URL", async () => {
		const rig = makeRig();
		const bodies: Array<{ name: string; replaces?: string }> = [];
		const fake = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as { name: string; replaces?: string };
				bodies.push(body);
				return Response.json({ id: "fake-id", key: "fake-key", name: body.name });
			},
		});
		try {
			const base = `http://127.0.0.1:${fake.port}`;
			const state = handStateFile(rig, "switch");
			mkdirSync(join(state, ".."), { recursive: true });
			writeFileSync(
				state,
				JSON.stringify({ url: `${base}/`, key: "old-key", id: "old-id", name: "old-name" }),
			);
			const first = await pairCliArgs(rig, [base, "CODE1"], "switch");
			expect(first.exitCode).toBe(0);
			expect(first.stdout).toContain("paired as old-name");
			expect(bodies[0]?.replaces).toBe("old-key");
			expect(bodies[0]?.name).toBe("old-name");
			writeFileSync(
				state,
				JSON.stringify({
					url: "http://127.0.0.1:1/",
					key: "other-key",
					id: "other-id",
					name: "other-name",
				}),
			);
			const second = await pairCliArgs(rig, [base, "CODE2"], "switch");
			expect(second.exitCode).toBe(0);
			expect(bodies[1]?.replaces).toBeUndefined();
			const saved = JSON.parse(readFileSync(state, "utf8")) as { name: string; id: string };
			expect(saved.id).toBe("fake-id");
			expect(bodies[1]).toBeDefined();
			expect(saved.name).toBe(bodies[1]!.name);
		} finally {
			await fake.stop(true);
		}
	});
});

describe("hand connection and HTTP surface", () => {
	test("wrong key 401, Origin refused, unknown paths and app config 404 on the hands port", async () => {
		const rig = makeRig();
		const base = `http://127.0.0.1:${rig.server.port}`;
		expect((await fetch(`${base}/hand/connect`)).status).toBe(401);
		expect(
			(await fetch(`${base}/hand/connect`, { headers: { Authorization: "Bearer wrong" } })).status,
		).toBe(401);
		const paired = await pairNewHandHttp(rig, "desk");
		const valid = await fetch(`${base}/hand/connect`, {
			headers: { Authorization: `Bearer ${paired.key}` },
		});
		expect(valid.status).toBe(400);
		const origin = await fetch(`${base}/hand/connect`, {
			headers: { Authorization: `Bearer ${paired.key}`, Origin: "https://evil.example" },
		});
		expect(origin.status).toBe(403);
		const pairOrigin = await fetch(`${base}/hand/pair`, {
			method: "POST",
			headers: { Origin: "https://evil.example", "content-type": "application/json" },
			body: JSON.stringify({ code: "x", name: "a", os: "linux" }),
		});
		expect(pairOrigin.status).toBe(403);
		expect((await fetch(`${base}/api/app/config`)).status).toBe(404);
		expect((await fetch(`${base}/api/app/hands`)).status).toBe(404);
		expect((await fetch(`${base}/anything`)).status).toBe(404);
	});

	test("a connect without a valid hello closes and never lists online", async () => {
		const rig = makeRig({ timing: { helloMs: 80 } });
		const paired = await pairNewHandHttp(rig, "quiet");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${paired.key}`,
		});
		await waitUntil(() => fake.close() !== null, "hello timeout close", 3000);
		expect(rig.server.list()[0]?.online).toBe(false);
	});

	test("an invalid frame closes the socket and logs refusal without payloads", async () => {
		const rig = makeRig();
		const paired = await pairNewHandHttp(rig, "badframe");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${paired.key}`,
		});
		await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "fake open");
		fake.ws.send(JSON.stringify(FAKE_HELLO));
		await onlineHand(rig, rig.server, "badframe");
		fake.ws.send(JSON.stringify({ type: "not-a-frame", secret: "x" }));
		await waitUntil(() => fake.close() !== null, "invalid frame close", 3000);
		expect(rig.server.list()[0]?.online).toBe(false);
	});

	test("a new socket for the same hand replaces the old one and fails its pending call", async () => {
		const rig = makeRig();
		const paired = await pairNewHandHttp(rig, "replace");
		const url = `ws://127.0.0.1:${rig.server.port}/hand/connect`;
		const first = connectFake(url, { Authorization: `Bearer ${paired.key}` });
		await waitUntil(() => first.ws.readyState === WebSocket.OPEN, "first open");
		first.ws.send(JSON.stringify(FAKE_HELLO));
		await onlineHand(rig, rig.server, "replace");
		await waitUntil(
			() => parsedFrames(first).some((frame) => frame.type === "ping"),
			"ping after hello",
			2000,
		);
		expect(parsedFrames(first)[0]).toEqual({ type: "ping" });
		const pending = rig.server.run("replace", "echo hi", 5000);
		const pendingError = pending.then(
			() => null,
			(err: unknown) => err,
		);
		const run = await waitFrame(first, (frame) => frame.type === "run", "run frame");
		if (run.type !== "run") throw new Error("expected run");
		const second = connectFake(url, { Authorization: `Bearer ${paired.key}` });
		await waitUntil(() => second.ws.readyState === WebSocket.OPEN, "second open");
		second.ws.send(JSON.stringify(FAKE_HELLO));
		await waitUntil(() => first.close() !== null, "first replaced close", 3000);
		expect(first.close()?.code).toBe(4002);
		expect(await pendingError).toMatchObject({ code: "connection-lost" });
		await waitUntil(() => rig.server.list().some((h) => h.name === "replace" && h.online), "still online");
	});

	test("a silent hand goes offline after the silence bound", async () => {
		const rig = makeRig({ timing: { helloMs: 500, pingMs: 25, silentMs: 80 } });
		const paired = await pairNewHandHttp(rig, "silent");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${paired.key}`,
		});
		await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "silent open");
		fake.ws.send(JSON.stringify(FAKE_HELLO));
		await onlineHand(rig, rig.server, "silent");
		fake.ws.pause();
		await waitUntil(
			() => rig.server.list().every((hand) => !hand.online),
			"silent offline",
			3000,
		);
	});
});

describe("hand calls with a real hand process", () => {
	test("pair CLI, online list, run output and exit code", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "linux-box");
		const stateFile = handStateFile(rig, "linux-box");
		const state = JSON.parse(readFileSync(stateFile, "utf8")) as { key: string };
		expect(statSync(stateFile).mode & 0o777).toBe(0o600);
		const hand = spawnHandRun(rig, "linux-box");
		await onlineHand(rig, rig.server, "linux-box");
		const listed = await rig.tool.execute({ action: "list" }, { toolCallId: "list" });
		expect(JSON.stringify(listed)).not.toContain(state.key);
		expect(listed).toMatchObject({
			hands: [
				{
					name: "linux-box",
					os: "linux",
					online: true,
				},
			],
		});
		const run = await rig.tool.execute(
			{ action: "run", hand: "linux-box", command: "echo hello; exit 7" },
			{ toolCallId: "run" },
		);
		expect(run).toEqual({
			exit_code: 7,
			timed_out: undefined,
			truncated: undefined,
			output: "hello\n",
		});
		await waitUntil(() => hand.stderr().includes("call id="), "hand call log", 3000);
		expect(hand.stderr()).not.toContain("echo hello");
		expect(hand.stderr()).not.toContain(state.key);
	});

	test("two hands route to the right one and concurrent runs do not mix output", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "alpha");
		await pairViaCli(rig, "beta");
		spawnHandRun(rig, "alpha");
		spawnHandRun(rig, "beta");
		await onlineHand(rig, rig.server, "alpha");
		await onlineHand(rig, rig.server, "beta");
		const alpha = await rig.tool.execute(
			{ action: "run", hand: "alpha", command: "echo alpha-marker" },
			{ toolCallId: "a" },
		);
		const beta = await rig.tool.execute(
			{ action: "run", hand: "beta", command: "echo beta-marker" },
			{ toolCallId: "b" },
		);
		expect(alpha).toMatchObject({ exit_code: 0, output: "alpha-marker\n" });
		expect(beta).toMatchObject({ exit_code: 0, output: "beta-marker\n" });
		const [first, second] = await Promise.all([
			rig.tool.execute(
				{ action: "run", hand: "alpha", command: "echo A1; sleep 0.1; echo A2" },
				{ toolCallId: "c1" },
			),
			rig.tool.execute(
				{ action: "run", hand: "alpha", command: "echo B1; sleep 0.05; echo B2" },
				{ toolCallId: "c2" },
			),
		]);
		expect(first).toMatchObject({ exit_code: 0, output: "A1\nA2\n" });
		expect(second).toMatchObject({ exit_code: 0, output: "B1\nB2\n" });
	});

	test("timeout and cancel each kill the whole process tree", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "killer");
		spawnHandRun(rig, "killer");
		await onlineHand(rig, rig.server, "killer");
		const stubborn = `bash -c 'trap "" TERM; while true; do sleep 1; done'`;
		const timed = await rig.tool.execute(
			{ action: "run", hand: "killer", command: `${stubborn} & echo $!; wait`, timeout_ms: 200 },
			{ toolCallId: "timeout" },
		);
		if (!("output" in timed)) throw new Error("expected run result");
		expect(timed.timed_out).toBe(true);
		const timedPid = Number(/^(\d+)/m.exec(timed.output)?.[1]);
		expect(timedPid).toBeGreaterThan(0);
		await waitDead(timedPid, "timed out grandchild dead");

		const pidFile = join(rig.home, "cancel.pid");
		const controller = new AbortController();
		const pending = rig.tool.execute(
			{
				action: "run",
				hand: "killer",
				command: `${stubborn} & echo $! > ${shellQuote(pidFile)}; wait`,
			},
			{ toolCallId: "cancel", abortSignal: controller.signal },
		);
		await waitUntil(() => readPid(pidFile) !== null, "cancel child pid written", 3000);
		const cancelPid = readPid(pidFile);
		if (cancelPid === null) throw new Error("missing cancel pid");
		controller.abort();
		const cancelled = await pending;
		if (!("output" in cancelled)) throw new Error("expected run result");
		expect(cancelled.exit_code).toBeNull();
		await waitDead(cancelPid, "cancelled grandchild dead");
	}, 15_000);

	test("socket drop mid-run gives the may-have-run message, kills the process, and resends nothing", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "dropper");
		spawnHandRun(rig, "dropper");
		await onlineHand(rig, rig.server, "dropper");
		const marker = join(rig.home, "marker.txt");
		const pidFile = join(rig.home, "drop.pid");
		const stubborn = `bash -c 'trap "" TERM; while true; do sleep 1; done'`;
		const pending = rig.tool.execute(
			{
				action: "run",
				hand: "dropper",
				command: `echo once >> ${shellQuote(marker)}; ${stubborn} & echo $! > ${shellQuote(pidFile)}; wait`,
			},
			{ toolCallId: "drop" },
		);
		await waitUntil(() => existsSync(marker) && readPid(pidFile) !== null, "drop child started", 3000);
		const dropPid = readPid(pidFile);
		if (dropPid === null) throw new Error("missing drop pid");
		const port = rig.server.port;
		rig.server.stop();
		await rig.server.stopped;
		const result = await pending;
		if (!("error" in result)) throw new Error("expected an error result");
		expect(result.error).toContain("may have run");
		expect(result.error).toContain("must not be blindly repeated");
		await waitDead(dropPid, "dropped grandchild dead");
		expect(readFileSync(marker, "utf8")).toBe("once\n");
		const restarted = startHandsServer({ store: rig.store, port });
		servers.push(restarted);
		await onlineHand(rig, restarted, "dropper");
		await Bun.sleep(300);
		expect(readFileSync(marker, "utf8")).toBe("once\n");
		const tool = handTool({ workspace: rig.workspace, hands: restarted });
		const after = await tool.execute(
			{ action: "run", hand: "dropper", command: "echo back" },
			{ toolCallId: "after" },
		);
		expect(after).toMatchObject({ exit_code: 0, output: "back\n" });
	}, 15_000);

	test("revoke during a pending run fails it, kills the process, refuses late results, and reconnect gets 401", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "revoked");
		const state = JSON.parse(readFileSync(handStateFile(rig, "revoked"), "utf8")) as {
			key: string;
		};
		const hand = spawnHandRun(rig, "revoked");
		await onlineHand(rig, rig.server, "revoked");
		const pidFile = join(rig.home, "revoke.pid");
		const stubborn = `bash -c 'trap "" TERM; while true; do sleep 1; done'`;
		const pending = rig.tool.execute(
			{
				action: "run",
				hand: "revoked",
				command: `${stubborn} & echo $! > ${shellQuote(pidFile)}; wait`,
			},
			{ toolCallId: "revoke" },
		);
		await waitUntil(() => readPid(pidFile) !== null, "revoked child started", 3000);
		const pid = readPid(pidFile);
		if (pid === null) throw new Error("missing revoke pid");
		const record = rig.store.findByName("revoked");
		if (record === null) throw new Error("missing hand record");
		expect(rig.server.revoke(record.id)).toBe(true);
		const result = await pending;
		expect(result).toMatchObject({ error: expect.stringContaining("may have run") });
		await waitDead(pid, "revoked grandchild dead");
		expect(rig.store.list()).toEqual([]);
		const reconnect = await fetch(`http://127.0.0.1:${rig.server.port}/hand/connect`, {
			headers: { Authorization: `Bearer ${state.key}` },
		});
		expect(reconnect.status).toBe(401);
		await waitUntil(() => hand.proc.exitCode !== null, "revoked hand stops", 5000);
		expect(hand.proc.exitCode).toBe(1);
	});

	test("a removal that fails after it reached the disk still cuts the computer off", async () => {
		const rig = makeRig();
		const paired = await pairNewHandHttp(rig, "half");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${paired.key}`,
		});
		await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "half open");
		fake.ws.send(JSON.stringify(FAKE_HELLO));
		await onlineHand(rig, rig.server, "half");
		const pending = rig.server.run("half", "echo hi", 5000);
		await waitFrame(fake, (item) => item.type === "run", "half run frame");
		const revoke = rig.store.revoke.bind(rig.store);
		rig.store.revoke = (id) => {
			revoke(id);
			throw new Error("directory sync failed");
		};
		expect(() => rig.server.revoke(paired.id)).toThrow("directory sync failed");
		await expect(pending).rejects.toBeInstanceOf(HandCallError);
		await waitUntil(() => fake.close() !== null, "half close", 3000);
	});

	test("revoked socket ignores a late result frame", async () => {
		const rig = makeRig();
		const paired = await pairNewHandHttp(rig, "late");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${paired.key}`,
		});
		await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "late open");
		fake.ws.send(JSON.stringify(FAKE_HELLO));
		await onlineHand(rig, rig.server, "late");
		const pending = rig.server.run("late", "echo hi", 5000);
		const frame = await waitFrame(fake, (item) => item.type === "run", "late run frame");
		if (frame.type !== "run") throw new Error("expected run");
		expect(rig.server.revoke(paired.id)).toBe(true);
		await expect(pending).rejects.toBeInstanceOf(HandCallError);
		try {
			fake.ws.send(
				JSON.stringify({
					type: "result",
					id: frame.id,
					exitCode: 0,
					output: "late",
					timedOut: false,
					truncated: null,
				}),
			);
		} catch (err) {
			void err;
		}
		await waitUntil(() => fake.close() !== null, "revoked fake close", 3000);
		expect(rig.server.list()).toEqual([]);
		const reconnect = await fetch(`http://127.0.0.1:${rig.server.port}/hand/connect`, {
			headers: { Authorization: `Bearer ${paired.key}` },
		});
		expect(reconnect.status).toBe(401);
	});

	test("a hostile hand cannot grow a get with empty chunks, and its error text is cut", async () => {
		const rig = makeRig();
		const { key } = await pairNewHandHttp(rig, "hostile");
		const open = async () => {
			const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
				Authorization: `Bearer ${key}`,
			});
			await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "hostile socket open");
			fake.ws.send(
				JSON.stringify({ type: "hello", protocol: 1, os: "linux", user: "u", hostname: "h", home: "/home/u" }),
			);
			await waitUntil(() => rig.server.list().some((hand) => hand.online), "hostile online");
			return fake;
		};
		const getId = async (fake: FakeHand) => {
			const find = () =>
				fake.messages.find(
					(message): message is { id: string } =>
						typeof message === "object" && message !== null && "type" in message && message.type === "get",
				);
			await waitUntil(() => find() !== undefined, "get frame");
			return find()!.id;
		};

		const flood = await open();
		const flooded = rig.server.get("hostile", "/x").then(
			() => null,
			(err: unknown) => err,
		);
		const id = await getId(flood);
		for (let index = 0; index < 3; index++) {
			flood.ws.send(JSON.stringify({ type: "get_chunk", id, index, data: "" }));
		}
		expect(String(await flooded)).toContain("get_chunk after the last chunk");
		await waitUntil(() => flood.close() !== null, "flood closed");
		expect(flood.close()?.code).toBe(1008);

		const loud = await open();
		const failed = rig.server.get("hostile", "/x").then(
			() => null,
			(err: unknown) => err,
		);
		loud.ws.send(JSON.stringify({ type: "error", id: await getId(loud), message: "e".repeat(60_000) }));
		const err = await failed;
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message.length).toBe(2000);
		loud.ws.close();
	});

	test("copies running at once share one memory limit, and give it back when they end", async () => {
		const chunk = Buffer.alloc(1024 * 1024, 7);
		const rig = makeRig({ maxHeldBytes: 2 * chunk.byteLength });
		const { key } = await pairNewHandHttp(rig, "greedy");
		const fake = connectFake(`ws://127.0.0.1:${rig.server.port}/hand/connect`, {
			Authorization: `Bearer ${key}`,
		});
		await waitUntil(() => fake.ws.readyState === WebSocket.OPEN, "greedy socket open");
		fake.ws.send(
			JSON.stringify({ type: "hello", protocol: 1, os: "linux", user: "u", hostname: "h", home: "/home/u" }),
		);
		await waitUntil(() => rig.server.list().some((hand) => hand.online), "greedy online");
		const idsOf = (type: string) =>
			fake.messages.flatMap((message) =>
				typeof message === "object" &&
				message !== null &&
				"type" in message &&
				message.type === type &&
				"id" in message
					? [String(message.id)]
					: [],
			);
		const sendChunk = (id: string, index: number, bytes: Uint8Array) =>
			fake.ws.send(
				JSON.stringify({ type: "get_chunk", id, index, data: Buffer.from(bytes).toString("base64") }),
			);
		const finish = (id: string, bytes: Uint8Array) =>
			fake.ws.send(
				JSON.stringify({
					type: "get_done",
					id,
					size: bytes.byteLength,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				}),
			);
		const start = async (path: string) => {
			const before = idsOf("get").length;
			const result = rig.server.get("greedy", path).then(
				(data) => data.byteLength,
				(err: unknown) => String(err),
			);
			await waitUntil(() => idsOf("get").length > before, "get frame");
			return { id: idsOf("get")[before]!, result };
		};

		const first = await start("/1");
		const second = await start("/2");
		const third = await start("/3");
		sendChunk(first.id, 0, chunk);
		sendChunk(second.id, 0, chunk);
		sendChunk(third.id, 0, chunk);
		expect(await third.result).toContain("too many file copies at once");
		await waitUntil(() => idsOf("cancel").includes(third.id), "cancel frame");
		expect(idsOf("cancel")).toEqual([third.id]);
		finish(first.id, chunk);
		fake.ws.send(JSON.stringify({ type: "error", id: second.id, message: "gone" }));
		expect(await first.result).toBe(chunk.byteLength);
		expect(await second.result).toContain("gone");

		const whole = Buffer.concat([chunk, chunk]);
		const again = await start("/4");
		sendChunk(again.id, 0, chunk);
		sendChunk(again.id, 1, chunk);
		finish(again.id, whole);
		expect(await again.result).toBe(whole.byteLength);

		const copyUp = async (path: string, data: Uint8Array): Promise<string> => {
			writeFileSync(join(rig.workspace, "up.bin"), data);
			return JSON.stringify(
				await rig.tool.execute(
					{ action: "put", hand: "greedy", from: "up.bin", to: path },
					{ toolCallId: path },
				),
			);
		};
		const putUp = async (path: string, data: Uint8Array) => {
			const before = idsOf("put").length;
			const result = copyUp(path, data);
			await waitUntil(() => idsOf("put").length > before, "put frame");
			return { id: idsOf("put")[before]!, result };
		};
		const up = await putUp("/5", chunk);
		const down = await start("/6");
		sendChunk(down.id, 0, chunk);
		await waitUntil(() => idsOf("get_ack").includes(down.id), "held chunk");
		expect(await copyUp("/7", chunk)).toContain("too many file copies at once");
		fake.ws.send(JSON.stringify({ type: "error", id: up.id, message: "disk full" }));
		fake.ws.send(JSON.stringify({ type: "error", id: down.id, message: "gone" }));
		expect(await up.result).toContain("disk full");
		expect(await down.result).toContain("gone");
		const full = await putUp("/8", whole);
		fake.ws.send(JSON.stringify({ type: "put_ack", id: full.id, index: 0 }));
		fake.ws.send(JSON.stringify({ type: "put_ack", id: full.id, index: 1 }));
		fake.ws.send(JSON.stringify({ type: "put_done", id: full.id }));
		expect(await full.result).toContain(`"bytes":${whole.byteLength}`);
		fake.ws.close();
		await waitUntil(() => rig.server.list().every((hand) => !hand.online), "greedy offline");
		const offline = await Promise.all(["/9", "/10", "/11"].map((path) => copyUp(path, chunk)));
		expect(offline.filter((text) => text.includes("too many file copies at once"))).toHaveLength(1);
		expect(await copyUp("/12", whole)).not.toContain("too many file copies at once");
	});

	test("put/get roundtrip binary over 1 MiB, with sha256 and default workspace path", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "files");
		spawnHandRun(rig, "files");
		await onlineHand(rig, rig.server, "files");
		const bytes = new Uint8Array(2_500_000);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
		const digest = createHash("sha256").update(bytes).digest("hex");
		writeFileSync(join(rig.workspace, "blob.bin"), bytes);
		const remote = join(rig.home, "remote.bin");
		const put = await rig.tool.execute(
			{ action: "put", hand: "files", from: "blob.bin", to: remote },
			{ toolCallId: "put" },
		);
		expect(put).toEqual({ path: remote, bytes: bytes.byteLength });
		const remoteBytes = new Uint8Array(await Bun.file(remote).arrayBuffer());
		expect(createHash("sha256").update(remoteBytes).digest("hex")).toBe(digest);
		const get = await rig.tool.execute(
			{ action: "get", hand: "files", from: remote },
			{ toolCallId: "get" },
		);
		expect(get).toEqual({ path: join("hand-in", "remote.bin"), bytes: bytes.byteLength });
		const back = new Uint8Array(
			await Bun.file(join(rig.workspace, "hand-in", "remote.bin")).arrayBuffer(),
		);
		expect(createHash("sha256").update(back).digest("hex")).toBe(digest);
		const explicit = await rig.tool.execute(
			{ action: "get", hand: "files", from: remote, to: "nested/copy.bin" },
			{ toolCallId: "get2" },
		);
		expect(explicit).toEqual({ path: "nested/copy.bin", bytes: bytes.byteLength });
		expect(existsSync(join(rig.workspace, "nested", "copy.bin"))).toBe(true);
	});

	test("over-cap files are refused in both directions", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "caps");
		spawnHandRun(rig, "caps");
		await onlineHand(rig, rig.server, "caps");
		const hugeWorkspace = join(rig.workspace, "huge.bin");
		writeFileSync(hugeWorkspace, "");
		truncateSync(hugeWorkspace, 100 * 1024 * 1024 + 1);
		const put = await rig.tool.execute(
			{ action: "put", hand: "caps", from: "huge.bin", to: join(rig.home, "never.bin") },
			{ toolCallId: "put-big" },
		);
		expect(put).toMatchObject({ error: expect.stringContaining("100 MiB") });
		expect(existsSync(join(rig.home, "never.bin"))).toBe(false);
		const hugeRemote = join(rig.home, "huge-remote.bin");
		writeFileSync(hugeRemote, "");
		truncateSync(hugeRemote, 100 * 1024 * 1024 + 1);
		const get = await rig.tool.execute(
			{ action: "get", hand: "caps", from: hugeRemote },
			{ toolCallId: "get-big" },
		);
		expect(get).toMatchObject({ error: expect.stringContaining("100 MiB") });
	});

	test("interrupted put leaves the old target intact and deletes the temp file", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "atomic");
		spawnHandRun(rig, "atomic");
		await onlineHand(rig, rig.server, "atomic");
		const bytes = new Uint8Array(16 * 1024 * 1024);
		for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
		writeFileSync(join(rig.workspace, "large.bin"), bytes);
		const target = join(rig.home, "target.bin");
		writeFileSync(target, "old target");
		const pending = rig.tool.execute(
			{ action: "put", hand: "atomic", from: "large.bin", to: target },
			{ toolCallId: "interrupt-put" },
		);
		const tempPattern = `.${"target.bin"}.goblin-hand-`;
		await waitUntil(
			() =>
				readdirSync(rig.home).some(
					(name) => name.startsWith(tempPattern) && name.endsWith(".tmp"),
				),
			"put temp appears",
			3000,
		);
		rig.server.stop();
		await rig.server.stopped;
		const result = await pending;
		expect(result).toMatchObject({ error: expect.stringContaining("connection") });
		expect(readFileSync(target, "utf8")).toBe("old target");
		await waitUntil(
			() => !readdirSync(rig.home).some((name) => name.startsWith(tempPattern)),
			"put temp removed",
			3000,
		);
	});

	test("server restart: the hand reconnects by itself with the stored key", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "restart");
		spawnHandRun(rig, "restart");
		await onlineHand(rig, rig.server, "restart");
		const port = rig.server.port;
		rig.server.stop();
		await rig.server.stopped;
		const restarted = startHandsServer({ store: rig.store, port });
		servers.push(restarted);
		await onlineHand(rig, restarted, "restart");
		const tool = handTool({ workspace: rig.workspace, hands: restarted });
		const result = await tool.execute(
			{ action: "run", hand: "restart", command: "echo restarted" },
			{ toolCallId: "restarted" },
		);
		expect(result).toMatchObject({ exit_code: 0, output: "restarted\n" });
	});

	test("pair CLI refuses a non-loopback http URL", async () => {
		const rig = makeRig();
		const proc = Bun.spawn(
			[process.execPath, HAND_MAIN, "pair", "http://192.0.2.10:8788", "CODE", "--name", "x"],
			{ env: handEnv(rig, "x"), stdout: "pipe", stderr: "pipe" },
		);
		const [exitCode, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stderr).text(),
		]);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("https");
	});

	test("default timeout constant matches bash default in tool calls", () => {
		expect(HAND_DEFAULT_TIMEOUT_MS).toBe(60_000);
		expect(HANDS_DEFAULT_TIMING.runGraceMs).toBe(30_000);
	});

	test("background output is pipe-held with its own wording, and slow drain captures all lines", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "pipes");
		spawnHandRun(rig, "pipes");
		await onlineHand(rig, rig.server, "pipes");
		const held = await rig.tool.execute(
			{ action: "run", hand: "pipes", command: "echo started; sleep 30 & echo $!" },
			{ toolCallId: "held" },
		);
		if (!("output" in held)) throw new Error("expected run result");
		const heldPid = Number(/^started\n(\d+)/m.exec(held.output)?.[1]);
		if (Number.isSafeInteger(heldPid) && heldPid > 0) {
			try {
				expect(held.truncated).toBe(true);
				expect(held.output).toContain("held its output open");
				expect(held.output).not.toContain("4 MiB capture cap");
			} finally {
				if (alive(heldPid)) {
					try {
						process.kill(heldPid, "SIGKILL");
					} catch (err) {
						void err;
					}
				}
			}
		} else {
			throw new Error(`missing held pid in ${held.output}`);
		}
		const slow = await rig.tool.execute(
			{
				action: "run",
				hand: "pipes",
				command: "(for i in 1 2 3 4 5; do sleep 0.1; echo line$i; done) &",
			},
			{ toolCallId: "slow" },
		);
		if (!("output" in slow)) throw new Error("expected run result");
		expect(slow.exit_code).toBe(0);
		expect(slow.truncated).toBeUndefined();
		expect(slow.output).toContain("line1");
		expect(slow.output).toContain("line5");
	}, 15_000);

	test("4 MiB of NUL output returns through the wire", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "nul");
		spawnHandRun(rig, "nul");
		await onlineHand(rig, rig.server, "nul");
		const result = await rig.server.run("nul", "head -c 4194304 /dev/zero", 10_000);
		expect(result.exitCode).toBe(0);
		expect(result.truncated).toBeNull();
		expect(result.output.length).toBe(4 * 1024 * 1024);
		expect(result.output.charCodeAt(0)).toBe(0);
		expect(result.output.charCodeAt(result.output.length - 1)).toBe(0);
	}, 15_000);

	test("oversize command and paths return errors and keep the hand online", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "lengths");
		spawnHandRun(rig, "lengths");
		await onlineHand(rig, rig.server, "lengths");
		writeFileSync(join(rig.workspace, "small.txt"), "small");
		const longCommand = await rig.tool.execute(
			{ action: "run", hand: "lengths", command: "x".repeat(1024 * 1024 + 1) },
			{ toolCallId: "long-cmd" },
		);
		expect(longCommand).toMatchObject({ error: expect.any(String) });
		const longPath = "p".repeat(32_769);
		const put = await rig.tool.execute(
			{ action: "put", hand: "lengths", from: "small.txt", to: longPath },
			{ toolCallId: "long-put" },
		);
		expect(put).toMatchObject({ error: expect.any(String) });
		const get = await rig.tool.execute(
			{ action: "get", hand: "lengths", from: longPath },
			{ toolCallId: "long-get" },
		);
		expect(get).toMatchObject({ error: expect.any(String) });
		expect(rig.server.list().find((hand) => hand.name === "lengths")?.online).toBe(true);
		const ok = await rig.tool.execute(
			{ action: "run", hand: "lengths", command: "echo still-online" },
			{ toolCallId: "ok" },
		);
		expect(ok).toMatchObject({ exit_code: 0, output: "still-online\n" });
	});

	test("two hand processes with one key: the replaced one exits non-zero and the new one stays", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "shared");
		const first = spawnHandRun(rig, "shared");
		await onlineHand(rig, rig.server, "shared");
		const second = spawnHandRun(rig, "shared");
		await waitUntil(() => first.proc.exitCode !== null, "replaced hand exits", 6000);
		expect(first.proc.exitCode).toBe(1);
		await waitUntil(
			() => first.stderr().includes("another copy") && first.stderr().includes("took over"),
			"takeover log",
			2000,
		);
		await waitUntil(
			() => rig.server.list().some((hand) => hand.name === "shared" && hand.online),
			"new hand online",
			3000,
		);
		await Bun.sleep(1600);
		expect(second.proc.exitCode).toBeNull();
		expect(rig.server.list().some((hand) => hand.name === "shared" && hand.online)).toBe(true);
	}, 15_000);

	test("relative and tilde remote paths resolve against the hand user's home", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "paths");
		spawnHandRun(rig, "paths");
		await onlineHand(rig, rig.server, "paths");
		expect(rig.server.list().find((hand) => hand.name === "paths")?.home).toBe(rig.home);
		mkdirSync(join(rig.home, "subdir"), { recursive: true });
		writeFileSync(join(rig.workspace, "rel-src.bin"), "rel-data");
		const putRel = await rig.tool.execute(
			{ action: "put", hand: "paths", from: "rel-src.bin", to: "subdir/nested.bin" },
			{ toolCallId: "put-rel" },
		);
		expect(putRel).toEqual({ path: "subdir/nested.bin", bytes: 8 });
		expect(readFileSync(join(rig.home, "subdir", "nested.bin"), "utf8")).toBe("rel-data");
		await rig.tool.execute(
			{ action: "put", hand: "paths", from: "rel-src.bin", to: "~/tilde-one.bin" },
			{ toolCallId: "put-tilde" },
		);
		expect(readFileSync(join(rig.home, "tilde-one.bin"), "utf8")).toBe("rel-data");
		await rig.tool.execute(
			{ action: "put", hand: "paths", from: "rel-src.bin", to: "~\\tilde-two.bin" },
			{ toolCallId: "put-tilde-back" },
		);
		expect(readFileSync(join(rig.home, "tilde-two.bin"), "utf8")).toBe("rel-data");
		const getRel = await rig.tool.execute(
			{ action: "get", hand: "paths", from: "subdir/nested.bin" },
			{ toolCallId: "get-rel" },
		);
		expect(getRel).toEqual({ path: join("hand-in", "nested.bin"), bytes: 8 });
		expect(readFileSync(join(rig.workspace, "hand-in", "nested.bin"), "utf8")).toBe("rel-data");
		const getTilde = await rig.tool.execute(
			{ action: "get", hand: "paths", from: "~/tilde-one.bin", to: "from-tilde.bin" },
			{ toolCallId: "get-tilde" },
		);
		expect(getTilde).toEqual({ path: "from-tilde.bin", bytes: 8 });
		expect(readFileSync(join(rig.workspace, "from-tilde.bin"), "utf8")).toBe("rel-data");
	});

	test("put preserves an existing target's mode and creates new files with 0666 under the umask", async () => {
		const rig = makeRig();
		await pairViaCli(rig, "modes");
		spawnHandRun(rig, "modes");
		await onlineHand(rig, rig.server, "modes");
		writeFileSync(join(rig.workspace, "mode-src.bin"), "new-mode");
		const newTarget = join(rig.home, "new-mode-target.bin");
		await rig.tool.execute(
			{ action: "put", hand: "modes", from: "mode-src.bin", to: newTarget },
			{ toolCallId: "new-mode" },
		);
		const mask = process.umask();
		expect(statSync(newTarget).mode & 0o777).toBe(0o666 & ~mask);
		const oldTarget = join(rig.home, "old-mode-target.bin");
		writeFileSync(oldTarget, "old-mode");
		chmodSync(oldTarget, 0o640);
		await rig.tool.execute(
			{ action: "put", hand: "modes", from: "mode-src.bin", to: oldTarget },
			{ toolCallId: "old-mode" },
		);
		expect(readFileSync(oldTarget, "utf8")).toBe("new-mode");
		expect(statSync(oldTarget).mode & 0o777).toBe(0o640);
	});
});
