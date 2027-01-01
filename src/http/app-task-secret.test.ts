import { expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { bashTool } from "../agent/tools/bash.ts";
import { appAddress } from "../conversation-address.ts";
import { setLogFile } from "../log.ts";
import { makeTaskPass } from "../task-pass.ts";
import { deferred, waitUntil } from "../testkit.ts";
import { fakeTaskShare, prepareFakeTaskPass } from "../testkit/prepare-fake-task-pass.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { handleTaskSecretRoute } from "./app-task-secret.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import type { AppAttentionResponse } from "./app-wire.ts";

const headers = { "content-type": "application/json" };
const makeKey = () => randomBytes(30).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const post = (body: unknown): RequestInit => ({ method: "POST", headers, body: JSON.stringify(body) });
const reference = new RegExp(`pass://${fakeTaskShare}/[A-Za-z0-9_-]{86}==/api_key`, "g");
const stubRef = `pass://${fakeTaskShare}/stub-item-1011-aa/api_key`;
const unusedTaskPassMethods = {
	listKeys: async () => [],
	listLogins: async () => [],
	readLogin: async () => null,
	totp: async () => null,
	createLogin: async () => null,
};

type SetupOptions = NonNullable<Parameters<typeof setup>[0]>;

function rig(pass: SetupOptions["taskSecrets"], makeTools?: SetupOptions["makeTools"]) {
	const model = sdkScript();
	const app = setup({
		token: APP_TOKEN_NAME, scriptedModel: model,
		...(pass === undefined ? {} : { taskSecrets: pass }),
		...(makeTools === undefined ? {} : { makeTools }),
	});
	const conv = app.store.resolve(appAddress("weather"), "/");
	const chat = async (id: string, text: string, target = conv) => {
		expect((await app.call("/api/app/chat", post({
			conversationId: target.id,
			message: { id, role: "user", parts: [{ type: "text", text }] },
		}))).status).toBe(202);
	};
	const request = async (messageId: string, target = conv) => {
		const before = await (await app.call("/api/app/attention")).json() as AppAttentionResponse;
		model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "request_secret", input: { name: "Weather service" } }] },
			{ kind: "reply", parts: [{ type: "text", text: "Waiting for the secure form." }] },
		);
		await chat(messageId, "Connect weather.", target);
		await waitUntil(() => !app.runtime.busy(target.id), "key request turn settles");
		const attention = await (await app.call("/api/app/attention")).json() as AppAttentionResponse;
		const request = attention.items.find((item) => item.kind === "task-secret" &&
			!before.items.some((existing) => existing.id === item.id));
		expect(request?.target).toEqual({ kind: "conversation", conversationId: target.id });
		const id = z.uuid().parse(request?.id.slice("task-secret:".length));
		return `/api/app/task-secrets/${id}?conversationId=${encodeURIComponent(target.id)}`;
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
		expect(readFileSync(cliLog, "utf8")).toBe("info\ninfo\n");
		writeFileSync(mode, "other");
		expect((await app.call(path, data)).status).toBe(503);
		expect(readFileSync(cliLog, "utf8")).toBe("info\ninfo\ninfo\ninfo\n");
		writeFileSync(mode, "");
		writeFileSync(join(state, "pass-cli-task", ".ended"), "");
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Continuing with the reference." }] });
		expect((await app.call(path, data)).status).toBe(200);
		expect(await (await app.call(path)).json()).toEqual({ state: "saved" });
		expect(await (await app.call(path, data)).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 3 && !app.runtime.busy(app.conv.id), "reference wakes the same chat");
		const ref = z.string().parse(app.model.requests()[2]?.match(reference)?.at(-1));
		expect(JSON.stringify(app.store.history(app.conv.id)).includes(ref)).toBe(true);
		const savedKeyNotice = app.store.history(app.conv.id).find((m) => m.parts.some((p) => p.type === "text" && p.text.startsWith("The operator saved the API key")));
		expect(savedKeyNotice?.metadata).toEqual({ goblinOrigin: "task-secret" });
		expect(app.store.db.query("SELECT memory_eligible FROM events WHERE role = 'user' ORDER BY seq DESC LIMIT 1").get()).toEqual({
			memory_eligible: 0,
		});
		expect(readFileSync(cliLog, "utf8").match(/^create Weather service /gm)).toHaveLength(1);
		const ledger = readFileSync(join(state, "fake-pass-keys-ledger.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const entry = { argv: ["login", "goblin-task"], goblinHome: true, protonPass: false };
		expect(ledger).toEqual([entry, entry, entry]);

		const followupConv = app.store.resolve(appAddress("weather-followup"), "/");
		const path2 = await app.request("request-2", followupConv);
		const key2 = makeKey();
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "The second reference is ready." }] });
		expect(await (await app.call(path2, post({ action: "submit", value: key2 }))).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 6 && !app.runtime.busy(followupConv.id), "second reference wakes the follow-up chat");
		const ref2 = z.string().parse(app.model.requests()[5]?.match(reference)?.at(-1));
		expect(ref2 === ref).toBe(false);
		expect(JSON.stringify(app.store.history(followupConv.id)).includes(ref2)).toBe(true);

		const command = `env -i PATH="$PATH" PROTON_PASS_SESSION_DIR="$PWD/pass-cli-task" ` +
			`PROTON_PASS_AGENT_REASON="Test the saved API key references" FIRST_KEY='${ref}' SECOND_KEY='${ref2}' ` +
			`../fake-task-bin/pass-cli run -- bun -e '` +
			`const hashes = ["FIRST_KEY", "SECOND_KEY"].map(name => new Bun.CryptoHasher("sha256").update(process.env[name] ?? "").digest("hex")); ` +
			`await Bun.write("consumed-hashes", JSON.stringify(hashes)); console.log("Command used both references.");'`;
		app.model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "bash", input: { command } }] },
			{ kind: "reply", parts: [{ type: "text", text: "Done." }] },
		);
		const commandConv = app.store.resolve(appAddress("weather-command"), "/");
		await app.chat("use-keys", "Use both saved references.", commandConv);
		await waitUntil(() => app.model.calls() === 8 && !app.runtime.busy(commandConv.id), "key consumer finishes");
		expect(app.model.requests().some((request) => request.includes(ref) && request.includes(ref2))).toBe(true);
		expect(app.model.requests().some((request) => request.includes("Command used both references."))).toBe(true);
		expect(readFileSync(join(state, "consumed-hashes"), "utf8") === JSON.stringify([digest(key), digest(key2)])).toBe(true);

		const values = [key, key2];
		for (const failureMode of ["failed", "echo"]) {
			const failureConv = app.store.resolve(appAddress(`weather-${failureMode}`), "/");
			const path = await app.request(`request-${failureMode}`, failureConv);
			const value = makeKey();
			values.push(value);
			writeFileSync(mode, failureMode);
			const data = post({ action: "submit", value });
			for (let attempt = 0; attempt < 2; attempt++) {
				const result = await (await app.call(path, data)).text();
				expect(result.includes(value)).toBe(false);
				expect(JSON.parse(result)).toEqual({ state: "uncertain" });
			}
		}
		expect(readFileSync(cliLog, "utf8").match(/^create Weather service /gm)).toHaveLength(4);
		expect(app.model.calls()).toBe(12);
		const reuseConv = app.store.resolve(appAddress("weather-reuse"), "/");
		const reusePath = await app.request("reuse-padded-id", reuseConv);
		const choices = z.object({ candidates: z.array(z.object({ id: z.string() })).length(2) })
			.parse(await (await app.call(reusePath, post({ action: "list" }))).json());
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Reusing the saved key." }] });
		const selection = await app.call(reusePath, post({ action: "choose", candidateId: choices.candidates[0]!.id }));
		expect(await selection.json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 15 && !app.runtime.busy(reuseConv.id), "padded reference resumes chat");
		const reused = z.string().parse(app.model.requests()[14]?.match(reference)?.at(-1));
		expect([ref, ref2]).toContain(reused);
		expect(readFileSync(cliLog, "utf8").match(/^create Weather service /gm)).toHaveLength(4);

		const chat = await app.call("/api/app/conversations/weather-command/messages");
		expect(chat.status).toBe(200);
		const chatBody = await chat.text();
		expect(chatBody.includes("Use both saved references.")).toBe(true);
		const appLog = readFileSync(log, "utf8");
		for (const text of [chatBody, ...app.model.callOptions(), JSON.stringify(app.store.history(commandConv.id)),
			appLog, readFileSync(cliLog, "utf8")]) {
			for (const value of values) expect(text.includes(value)).toBe(false);
		}
		const boundary = z.object({ operation: z.literal("create"), reason: z.string(), exitCode: z.number().optional() });
		const writeFailures = appLog.trim().split("\n").flatMap((line) => {
			const event = boundary.safeParse(JSON.parse(line));
			return event.success ? [event.data] : [];
		});
		expect(writeFailures).toEqual([
			{ operation: "create", reason: "nonzero-exit", exitCode: 19 },
			{ operation: "create", reason: "invalid-item-id" },
		]);
		const session = join(state, "pass-cli-task");
		const items = readdirSync(session).filter((name) => name.startsWith("item-"));
		expect(items).toHaveLength(2);
		for (const file of [join(app.home, "goblin.sqlite"), join(app.home, "goblin.sqlite-wal"),
			...items.map((name) => join(session, name))]) {
			if (existsSync(file)) {
				const bytes = readFileSync(file);
				for (const value of values) expect(bytes.includes(Buffer.from(value))).toBe(false);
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

test("a branched chat cannot act on the copied key request; real Proton Pass unverified", async () => {
	let preparations = 0;
	let writes = 0;
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({
			...unusedTaskPassMethods,
			async prepare() {
				preparations++;
				return { create: async () => { writes++; return stubRef; } };
			},
		}),
	});
	try {
		const ownerPath = await app.request("branch-source");
		const original = app.store.history(app.conv.id);
		const reply = original.find((message) => message.role === "assistant");
		const branch = await app.call("/api/app/conversations/weather/branch", post({ messageId: z.string().parse(reply?.id) }));
		expect(branch.status).toBe(201);
		const branchId = z.object({ id: z.string() }).parse(await branch.json()).id;
		const path = new URL(ownerPath, "http://127.0.0.1").pathname;
		const branchPath = `${path}?conversationId=${encodeURIComponent(branchId)}`;
		const copied = app.store.history(branchId);
		expect(JSON.stringify(copied).includes(path.split("/").at(-1)!)).toBe(true);

		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Continuing with the saved reference." }] });
		const value = makeKey();
		for (const action of [post({ action: "submit", value }), post({ action: "dismiss" }), undefined]) {
			expect((await app.call(path, action)).status).toBe(400);
			const refused = await app.call(branchPath, action);
			expect(refused.status).toBe(403);
			expect(await refused.json()).toEqual({ code: "other-chat", error: "This request belongs to another chat." });
		}
		expect(await (await app.call(ownerPath)).json()).toEqual({ state: "open" });
		expect(preparations).toBe(0);
		expect(writes).toBe(0);
		expect(app.model.calls()).toBe(2);
		expect(app.store.history(app.conv.id)).toEqual(original);
		expect(app.store.history(branchId)).toEqual(copied);

		expect(await (await app.call(ownerPath, post({ action: "submit", value }))).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 3 && !app.runtime.busy(app.conv.id), "only the owning chat resumes");
		expect(writes).toBe(1);
		expect(app.store.history(branchId)).toEqual(copied);
	} finally {
		await app.close();
	}
});

test("saving a key leaves the asking chat able to use it with the shell; real Proton Pass unverified", async () => {
	let state = "";
	const app = rig({
		shareId: fakeTaskShare,
		pass: (home) => {
			state = join(home, "state");
			mkdirSync(state, { recursive: true });
			return { ...unusedTaskPassMethods, prepare: async () => ({ create: async () => stubRef }) };
		},
	}, () => ({ bash: bashTool(state) }));
	try {
		const path = await app.request("asked");
		app.model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "bash", input: { command: "echo shell-ran-$((40 + 2))" } }] },
			{ kind: "reply", parts: [{ type: "text", text: "Done." }] },
		);
		expect((await app.call(path, post({ action: "submit", value: makeKey() }))).status).toBe(200);
		await waitUntil(() => app.model.calls() === 4 && !app.runtime.busy(app.conv.id), "the saved key continuation finishes");
		expect(app.model.requests()[3]).toContain("shell-ran-42");
	} finally {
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
			...unusedTaskPassMethods,
			async prepare() {
				given.resolve();
				await release.promise;
				return { create: async () => { writes++; return stubRef; } };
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
			...unusedTaskPassMethods,
			prepare: async () => ({
				async create() {
					writing.resolve();
					await release.promise;
					return stubRef;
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

test("a key form from another chat, or a blank or oversized key, stores nothing", async () => {
	let submitted = 0;
	let status: "open" | "other-chat" = "open";
	const owner = {
		status: () => status,
		submit: async () => {
			submitted++;
			return "saved";
		},
		dismiss: () => "dismissed",
		attention: () => [],
	} as unknown as Parameters<typeof handleTaskSecretRoute>[2];
	const send = (body: unknown) => {
		const url = new URL(`http://x/api/app/task-secrets/${randomUUID()}?conversationId=app/weather`);
		return handleTaskSecretRoute(new Request(url.href, post(body)), url, owner);
	};
	expect((await send({ action: "submit", value: "   " }))?.status).toBe(422);
	expect((await send({ action: "submit", value: "k".repeat(40_000) }))?.status).toBe(413);
	status = "other-chat";
	expect((await send({ action: "submit", value: "fake-key" }))?.status).toBe(403);
	expect(submitted).toBe(0);
});

test("private picker rechecks the selected item and resumes with only its reference", async () => {
	let title = "Private item title";
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({
			...unusedTaskPassMethods,
			prepare: async () => { throw new Error("unexpected create"); },
			listKeys: async () => [{ ref: stubRef, title }],
		}),
	});
	try {
		const path = await app.request("pick");
		const response = await app.call(path, post({ action: "list" }));
		expect(response.headers.get("cache-control")).toContain("no-store");
		const picker = z.strictObject({
			state: z.literal("open"),
			candidates: z.tuple([z.strictObject({ id: z.string(), title: z.literal(title) })]),
		}).parse(await response.json());
		const choose = post({ action: "choose", candidateId: picker.candidates[0].id });
		title = "Renamed";
		expect((await app.call(path, choose)).status).toBe(409);
		title = "Private item title";
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Ready." }] });
		expect(await (await app.call(path, choose)).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 3 && !app.runtime.busy(app.conv.id), "selection resumes chat");
		expect(app.model.requests()[2]).toContain(stubRef);
		expect(JSON.stringify(app.model.requests())).not.toContain(title);
		expect(await (await app.call(path, choose)).json()).toEqual({ state: "saved" });
		expect(app.model.calls()).toBe(3);
	} finally {
		await app.close();
	}
});

test.each([
	["extra whitespace", "Weather API", "Weather  API"],
	["a tab and line break", "Weather API", "Weather\t\nAPI"],
	["canonically equivalent accents", "Caf\u00e9 API", "Cafe\u0301 API"],
	["a zero-width space", "Weather API", "Weather\u200b API"],
	["a word joiner", "Invisible API", "Invisible\u2060 API"],
	["a variation selector", "Map API", "Map\ufe0f API"],
	["a delete control", "Del API", "Del\u007f API"],
	["an annotation anchor", "Annotated API", "Annotated\ufff9 API"],
	["an annotation separator", "Annotated API", "Annotated\ufffa API"],
	["an annotation terminator", "Annotated API", "Annotated\ufffb API"],
	["compatible letter forms", "Key API", "\uff2bey API"],
])("private picker blocks duplicate display titles with %s during listing and selection", async (_case, title, duplicateTitle) => {
	const original = { ref: stubRef, title };
	const duplicate = { ref: `pass://${fakeTaskShare}/duplicate-item-1011/api_key`, title: duplicateTitle };
	const unique = { ref: `pass://${fakeTaskShare}/another-item-1011/api_key`, title: "Maps \u2139\ufe0f" };
	const blank = { ref: `pass://${fakeTaskShare}/unnamed-item-1011/api_key`, title: "\u2060\u200b" };
	let keys = [original, unique];
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({ ...unusedTaskPassMethods, prepare: async () => null, listKeys: async () => keys }),
	});
	try {
		const path = await app.request("duplicate-titles");
		const list = () => app.call(path, post({ action: "list" }));
		const option = z.strictObject({ id: z.string(), title: z.string() });
		const before = z.object({ candidates: z.tuple([option, option]) }).parse(await (await list()).json());
		keys = [original, duplicate, unique, blank];
		expect((await app.call(path, post({ action: "choose", candidateId: before.candidates[0].id }))).status).toBe(409);
		expect(await (await list()).json()).toEqual({
			state: "open",
			candidates: [{ id: null, title: original.title }, before.candidates[1], { id: null, title: "" }],
		});
		expect(before.candidates[1].title).toBe(unique.title);
		expect(app.model.calls()).toBe(2);

		keys = [original, { ...duplicate, title: "Weather backup" }, unique];
		const after = z.object({ candidates: z.tuple([option, option, option]) }).parse(await (await list()).json());
		app.model.script({ kind: "reply", parts: [{ type: "text", text: "Ready." }] });
		expect(await (await app.call(path, post({ action: "choose", candidateId: after.candidates[1].id }))).json()).toEqual({ state: "saved" });
		await waitUntil(() => app.model.calls() === 3 && !app.runtime.busy(app.conv.id), "selection resumes chat");
		expect(app.model.requests()[2]).toContain(duplicate.ref);
		expect(app.model.requests()[2]).not.toContain(original.ref);
	} finally {
		await app.close();
	}
});

test("dismissal while the picker rechecks an item prevents the continuation", async () => {
	const given = deferred();
	const release = deferred();
	let calls = 0;
	const app = rig({
		shareId: fakeTaskShare,
		pass: () => ({
			...unusedTaskPassMethods,
			prepare: async () => null,
			async listKeys() {
				if (++calls === 2) {
					given.resolve();
					await release.promise;
				}
				return [{ ref: stubRef, title: "Private item" }];
			},
		}),
	});
	try {
		const path = await app.request("pick");
		const picker = z.object({ candidates: z.tuple([z.object({ id: z.string() })]) })
			.parse(await (await app.call(path, post({ action: "list" }))).json());
		const pending = app.call(path, post({ action: "choose", candidateId: picker.candidates[0].id }));
		await given.promise;
		expect(await (await app.call(path, post({ action: "dismiss" }))).json()).toEqual({ state: "dismissed" });
		release.resolve();
		expect(await (await pending).json()).toEqual({ state: "dismissed" });
		expect(JSON.stringify(app.store.history(app.conv.id))).not.toContain(stubRef);
	} finally {
		release.resolve();
		await app.close();
	}
});
