import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { bashTool } from "../agent/tools/bash.ts";
import { appAddress } from "../conversation-address.ts";
import { setLogFile } from "../log.ts";
import { makeTaskPass } from "../task-pass.ts";
import { deferred, waitUntil } from "../testkit.ts";
import { fakeTaskRef, fakeTaskShare, prepareFakeTaskPass } from "../testkit/prepare-fake-task-pass.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import type { AppAttentionResponse } from "./app-wire.ts";

const headers = { "content-type": "application/json" };
const makeKey = () => randomBytes(30).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const post = (body: unknown): RequestInit => ({ method: "POST", headers, body: JSON.stringify(body) });
const reference = new RegExp(`pass://${fakeTaskShare}/[A-Za-z0-9_-]{16,256}/api_key`, "g");

type SetupOptions = NonNullable<Parameters<typeof setup>[0]>;

function rig(pass: SetupOptions["taskSecrets"], makeTools?: SetupOptions["makeTools"]) {
	const model = sdkScript();
	const app = setup({
		token: APP_TOKEN_NAME, scriptedModel: model,
		...(pass === undefined ? {} : { taskSecrets: pass }),
		...(makeTools === undefined ? {} : { makeTools }),
	});
	const conv = app.store.resolve(appAddress("weather"), "/");
	const chat = async (id: string, text: string) => {
		expect((await app.call("/api/app/chat", post({
			conversationId: conv.id,
			message: { id, role: "user", parts: [{ type: "text", text }] },
		}))).status).toBe(202);
	};
	const request = async (messageId: string) => {
		model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "request_secret", input: { name: "Weather service" } }] },
			{ kind: "reply", parts: [{ type: "text", text: "Waiting for the secure form." }] },
		);
		await chat(messageId, "Connect weather.");
		await waitUntil(() => !app.runtime.busy(conv.id), "key request turn settles");
		const attention = await (await app.call("/api/app/attention")).json() as AppAttentionResponse;
		const request = attention.items.findLast((item) => item.kind === "task-secret");
		expect(request?.target).toEqual({ kind: "conversation", conversationId: conv.id });
		const id = z.uuid().parse(request?.id.slice("task-secret:".length));
		return `/api/app/task-secrets/${id}`;
	};
	return {
		...app, model, conv, chat, request,
		async close() {
			app.stopWakes?.();
			app.http.stop();
			await app.runtime.shutdown();
			app.store.close();
		},
	};
}

test("private keys resume as distinct references and reach only the command; real Proton Pass unverified", async () => {
	const previousPath = process.env.PATH;
	const previousOverride = process.env.PROTON_PASS_SESSION_DIR;
	let state = "";
	const app = rig({
		shareId: fakeTaskShare,
		pass: (home) => {
			process.env.PATH = `${prepareFakeTaskPass(home)}:${previousPath ?? "/usr/bin"}`;
			process.env.PROTON_PASS_SESSION_DIR = "/unused-owner-session";
			state = join(home, "state");
			return makeTaskPass(state);
		},
	}, () => ({ bash: bashTool(state) }));
	const log = join(state, "app-test.log");
	const cliLog = join(state, "fake-task-pass.log");
	const mode = join(state, "fake-task-pass-mode");
	setLogFile(log);
	try {
		const path = await app.request("request-1");
		const key = makeKey();
		const data = post({ action: "submit", value: key });
		expect((await app.call(path, data, null)).status).toBe(401);
		expect((await app.call(path, { ...data, headers: { "content-type": "text/plain" } })).status).toBe(415);
		const invalid = await app.call(path, post({ action: "submit", value: key, extra: key }));
		expect(invalid.status).toBe(422);
		expect((await invalid.text()).includes(key)).toBe(false);
		expect(existsSync(cliLog)).toBe(false);

		writeFileSync(mode, "owner");
		expect((await app.call(path, data)).status).toBe(503);
		expect(await (await app.call(path)).json()).toEqual({ state: "open" });
		expect(readFileSync(cliLog, "utf8")).toBe("info\n");
		writeFileSync(mode, "other");
		expect((await app.call(path, data)).status).toBe(503);
		expect(readFileSync(cliLog, "utf8")).toBe("info\ninfo\n");
		writeFileSync(mode, "");
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Continuing with the reference." }] });
		expect((await app.call(path, data)).status).toBe(200);
		expect(await (await app.call(path)).json()).toEqual({ state: "saved" });
		expect(await (await app.call(path, data)).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 3 && !app.runtime.busy(app.conv.id), "reference wakes the same chat");
		const ref = z.string().parse(app.model.requests()[2]?.match(reference)?.at(-1));
		expect(JSON.stringify(app.store.history(app.conv.id))).toContain(ref);
		expect(app.store.db.query("SELECT memory_eligible FROM events WHERE role = 'user' ORDER BY seq DESC LIMIT 1").get()).toEqual({
			memory_eligible: 0,
		});
		expect(readFileSync(cliLog, "utf8").match(/^create Weather service /gm)).toHaveLength(1);

		const path2 = await app.request("request-2");
		const key2 = makeKey();
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "The second reference is ready." }] });
		expect(await (await app.call(path2, post({ action: "submit", value: key2 }))).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 6 && !app.runtime.busy(app.conv.id), "second reference wakes the same chat");
		const ref2 = z.string().parse(app.model.requests()[5]?.match(reference)?.at(-1));
		expect(ref2).not.toBe(ref);
		expect(JSON.stringify(app.store.history(app.conv.id))).toContain(ref2);

		const command = `env -i PATH="$PATH" PROTON_PASS_SESSION_DIR="$PWD/pass-cli-key-form" ` +
			`PROTON_PASS_AGENT_REASON="Test the saved API key references" FIRST_KEY='${ref}' SECOND_KEY='${ref2}' ` +
			`../fake-task-bin/pass-cli run -- bun -e '` +
			`const hashes = ["FIRST_KEY", "SECOND_KEY"].map(name => new Bun.CryptoHasher("sha256").update(process.env[name] ?? "").digest("hex")); ` +
			`await Bun.write("consumed-hashes", JSON.stringify(hashes)); console.log("Command used both references.");'`;
		app.model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "bash", input: { command } }] },
			{ kind: "reply", parts: [{ type: "text", text: "Done." }] },
		);
		await app.chat("use-keys", "Use both saved references.");
		await waitUntil(() => app.model.calls() === 8 && !app.runtime.busy(app.conv.id), "key consumer finishes");
		expect(app.model.requests()[6]).toContain(ref);
		expect(app.model.requests()[6]).toContain(ref2);
		expect(app.model.requests()[7]).toContain("Command used both references.");
		expect(JSON.parse(readFileSync(join(state, "consumed-hashes"), "utf8"))).toEqual([digest(key), digest(key2)]);

		const path3 = await app.request("request-3");
		const failedKey = makeKey();
		writeFileSync(mode, "failed");
		const failure = await app.call(path3, post({ action: "submit", value: failedKey }));
		const result = await failure.text();
		expect(JSON.parse(result)).toEqual({ state: "uncertain" });
		expect(result.includes(failedKey)).toBe(false);
		expect(readFileSync(log, "utf8").includes(failedKey)).toBe(false);
		expect(await (await app.call(path3, post({ action: "submit", value: failedKey }))).json()).toEqual({ state: "uncertain" });
		expect(readFileSync(cliLog, "utf8").match(/^create Weather service /gm)).toHaveLength(3);
		expect(app.model.calls()).toBe(10);

		for (const text of [...app.model.callOptions(), JSON.stringify(app.store.history(app.conv.id)),
			readFileSync(log, "utf8"), readFileSync(cliLog, "utf8")]) {
			for (const value of [key, key2, failedKey]) expect(text.includes(value)).toBe(false);
		}
		for (const name of ["goblin.sqlite", "goblin.sqlite-wal"]) {
			const file = join(app.home, name);
			if (existsSync(file)) {
				const bytes = readFileSync(file);
				for (const value of [key, key2, failedKey]) expect(bytes.includes(Buffer.from(value))).toBe(false);
			}
		}
	} finally {
		setLogFile(null);
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousOverride === undefined) delete process.env.PROTON_PASS_SESSION_DIR;
		else process.env.PROTON_PASS_SESSION_DIR = previousOverride;
		await app.close();
	}
});

test("dismissal and transcript rewinds revoke a key submission held in preflight; real Proton Pass unverified", async () => {
	let given = deferred();
	let release = deferred();
	let writes = 0;
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({
			async prepare() {
				given.resolve();
				await release.promise;
				return { create: async () => { writes++; return fakeTaskRef; } };
			},
		}),
	});
	try {
		const path = await app.request("dismissed");
		const inFlight = app.call(path, post({ action: "submit", value: makeKey() }));
		await given.promise;
		expect((await app.call(path, post({ action: "submit", value: makeKey() }))).status).toBe(409);
		expect(await (await app.call(path, post({ action: "dismiss" }))).json()).toEqual({ state: "dismissed" });
		release.resolve();
		expect(await (await inFlight).json()).toEqual({ state: "dismissed" });
		expect(writes).toBe(0);

		given = deferred();
		release = deferred();
		const rewound = await app.request("rewound");
		const pending = app.call(rewound, post({ action: "submit", value: makeKey() }));
		await given.promise;
		expect(app.store.editUserMessage(app.conv.id, "rewound", {
			id: "edited", role: "user", parts: [{ type: "text", text: "Do not use a key." }],
		})).not.toBeNull();
		release.resolve();
		expect((await pending).status).toBe(404);
		expect(writes).toBe(0);
	} finally {
		release.resolve();
		await app.close();
	}
});

test("stopping a chat during a Pass write does not restart it; real Proton Pass unverified", async () => {
	const writing = deferred();
	const release = deferred();
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({
			prepare: async () => ({
				async create() {
					writing.resolve();
					await release.promise;
					return fakeTaskRef;
				},
			}),
		}),
	});
	try {
		const path = await app.request("stopped");
		const pending = app.call(path, post({ action: "submit", value: makeKey() }));
		await writing.promise;
		expect(await (await app.call(path)).json()).toEqual({ state: "saving" });
		await app.runtime.stop(app.conv.id).settled;
		release.resolve();
		expect(await (await pending).json()).toEqual({ state: "saved" });
		expect(await (await app.call(path)).json()).toEqual({ state: "saved" });
		expect(app.store.db.query("SELECT COUNT(*) AS count FROM work_events").get()).toEqual({ count: 0 });
		expect(app.model.calls()).toBe(2);
	} finally {
		release.resolve();
		await app.close();
	}
});
