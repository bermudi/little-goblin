import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tmpDir } from "../../../../src/testkit.ts";
import { isolatedEnv, modeChanges, readInstanceUrl, trustPromptInputs } from "./instance.ts";

const home = join(tmpdir(), "verify-mailbox-env");
const source = {
	DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
	XDG_RUNTIME_DIR: "/fixture/runtime",
};
const flags = {
	fakeMail: false,
	fakeMailbox: false,
	fakeTaskPass: false,
	delegation: false,
	desktops: false,
	realModel: false,
	realMailbox: false,
};

test("readInstanceUrl returns the recorded URL without touching the instance", () => {
	const scratchRoot = join(tmpDir("verify-instance-url-"), "goblin-verify");
	const instHome = join(scratchRoot, "inst1");
	mkdirSync(instHome, { recursive: true });
	const url = "http://127.0.0.1:46335/app/";
	writeFileSync(join(instHome, "instance.json"), JSON.stringify({
		name: "inst1",
		repo: "/tmp/repo",
		commit: "abc123",
		home: instHome,
		port: 46335,
		url,
		goblinPid: 12345,
		fakePid: 12346,
	}));
	expect(readInstanceUrl("inst1", scratchRoot)).toBe(url);
	expect(() => readInstanceUrl("missing", scratchRoot)).toThrow(/no instance named missing/);
	expect(() => readInstanceUrl("Bad_Name", scratchRoot)).toThrow(/bad instance name/);
});

test("real mailbox opt-in passes the session bus variables", () => {
	const optedIn = { ...flags, realMailbox: true };
	expect(isolatedEnv(home, "mailbox-env", optedIn, source)).toMatchObject(source);
});

test("default and fixture mailbox runs do not pass the session bus variables", () => {
	for (const fakeMailbox of [false, true]) {
		const env = isolatedEnv(home, "mailbox-env", { ...flags, fakeMailbox }, source);
		expect(env).not.toHaveProperty("DBUS_SESSION_BUS_ADDRESS");
		expect(env).not.toHaveProperty("XDG_RUNTIME_DIR");
	}
});

test("trustPromptInputs trusts untrusted readable inputs inside the throwaway workspace", async () => {
	const calls: Array<{ url: string; method: string; body?: string; contentType?: string | null }> = [];
	const inputs = [
		{ key: join(home, "workspace", "SOUL.md"), sha256: "a".repeat(64), trust: "untrusted" },
		{ key: join(home, "workspace", "USER.md"), sha256: "b".repeat(64), trust: "trusted" },
		{ key: join(home, "workspace", "skills", "demo", "SKILL.md"), sha256: "c".repeat(64), trust: "untrusted" },
		{ key: "/real/goblin/workspace/USER.md", sha256: "d".repeat(64), trust: "untrusted" },
		{ key: join(home, "workspace", "UNREADABLE.md"), sha256: null, trust: "untrusted" },
	];
	const fakeFetch = async (input: URL | string, init?: RequestInit): Promise<Response> => {
		const url = String(input);
		const body = typeof init?.body === "string" ? init.body : undefined;
		calls.push({
			url,
			method: init?.method ?? "GET",
			...(body === undefined ? {} : { body }),
			contentType: init?.headers === undefined ? null : new Headers(init.headers).get("content-type"),
		});
		if (init?.method === "POST") return Response.json({ status: "trusted" });
		return Response.json({ inputs });
	};
	const trusted = await trustPromptInputs("http://127.0.0.1:1234/app/", home, fakeFetch);
	expect(trusted).toBe(2);
	const posts = calls.filter((call) => call.method === "POST");
	expect(posts.map((call) => new URL(call.url).pathname)).toEqual([
		"/api/app/prompt-inputs/trust",
		"/api/app/prompt-inputs/trust",
	]);
	expect(posts.map((call) => JSON.parse(call.body ?? "{}"))).toEqual([
		{ key: inputs[0]!.key, sha256: inputs[0]!.sha256 },
		{ key: inputs[2]!.key, sha256: inputs[2]!.sha256 },
	]);
	expect(posts.every((call) => call.contentType === "application/json")).toBe(true);
});

test("trustPromptInputs fails on list or trust errors", async () => {
	const listFailure = async (): Promise<Response> => new Response("nope", { status: 503 });
	await expect(trustPromptInputs("http://127.0.0.1:1", home, listFailure)).rejects.toThrow(
		"GET /api/app/prompt-inputs returned 503",
	);
	const trustFailure = async (_input: URL | string, init?: RequestInit): Promise<Response> => {
		if (init?.method === "POST") return new Response("no", { status: 409 });
		return Response.json({
			inputs: [{ key: join(home, "workspace", "SOUL.md"), sha256: "a".repeat(64), trust: "untrusted" }],
		});
	};
	await expect(trustPromptInputs("http://127.0.0.1:1", home, trustFailure)).rejects.toThrow(
		"POST /api/app/prompt-inputs/trust for ",
	);
});

test("a mode that differs from the running instance is named with its flag", () => {
	const modes = { fakeMail: true, fakeMailbox: false, fakeTaskPass: false, desktops: false, realModel: false, realMailbox: false };
	expect(modeChanges(modes, modes)).toEqual([]);
	expect(modeChanges(modes, { ...modes, fakeMail: false })).toEqual([
		"fake mail mode changed: it started with GOBLIN_VERIFY_MAIL set, this shell does not set it",
	]);
	expect(modeChanges({ ...modes, fakeMail: false }, { ...modes, fakeMail: false, fakeTaskPass: true })).toEqual([
		"fake Proton Pass mode changed: it started without GOBLIN_TRY_TASK_SECRETS, this shell sets it",
	]);
});

test("fake mail mode puts the fake gws first on PATH, so no real Gmail account is reachable", () => {
	const env = isolatedEnv(home, "mail-path", { ...flags, fakeMail: true, fakeTaskPass: true }, { PATH: "/usr/bin" });
	expect(env.PATH).toBe(`${join(home, "fake-gws-bin")}:${join(home, "fake-task-bin")}:/usr/bin`);
	expect(isolatedEnv(home, "mail-path", flags, { PATH: "/usr/bin" }).PATH).toBe("/usr/bin");
});
