import { existsSync, linkSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { auditSummary } from "../../../../src/agent/compaction-summary.ts";
import { isContextOverflow } from "../../../../src/agent/provider-errors.ts";
import { tmpDir } from "../../../../src/testkit.ts";

async function withFakeServer<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
	const dir = tmpDir("verify-fake-model-");
	const portFile = join(dir, "port");
	const server = Bun.spawn(
		["bun", "--no-env-file", join(import.meta.dir, "fake-model.ts"), portFile],
		{ stdout: "ignore", stderr: "ignore" },
	);
	try {
		let port: number | null = null;
		for (let attempt = 0; attempt < 200; attempt += 1) {
			if (existsSync(portFile)) {
				port = Number(readFileSync(portFile, "utf8"));
				break;
			}
			await Bun.sleep(10);
		}
		if (port === null || !Number.isSafeInteger(port) || port < 1)
			throw new Error("fake model did not publish its port");
		return await run(`http://127.0.0.1:${port}`);
	} finally {
		server.kill("SIGTERM");
		await server.exited;
	}
}

async function modelCall(baseUrl: string, message: string) {
	const response = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ stream: false, messages: [{ role: "user", content: message }] }),
	});
	return response.json() as Promise<{
		choices: {
			message: {
				content?: string | null;
				tool_calls?: { id: string; function: { name: string; arguments: string } }[];
			};
		}[];
	}>;
}

test("held stream stays open past the server idle cutoff and can be aborted", async () => {
	await withFakeServer(async (baseUrl) => {
		const request = httpRequest(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const ended = new Promise<string>((resolve) => {
			request.on("error", () => resolve("ended"));
			request.on("response", (response) => {
				response.on("end", () => resolve("ended"));
				response.on("error", () => resolve("ended"));
				response.resume();
			});
		});
		request.end(JSON.stringify({ stream: true, messages: [{ role: "user", content: "[hold]" }] }));
		try {
			const result = await Promise.race([ended, Bun.sleep(16_000).then(() => "held")]);
			expect(result).toBe("held");
		} finally {
			request.destroy();
		}
		const normal = await modelCall(baseUrl, "hello");
		expect(normal.choices[0]?.message.content).toContain("verify-reply: hello");
	});
}, 25_000);

test("fake model markers call ask open and close with app time suffixes", async () => {
	await withFakeServer(async (baseUrl) => {
		const suffix = "[2026-11-26 14:53 -06:00 · app]";
		const opened = await modelCall(baseUrl, `[ask When should the nudge fire?|9:00|11:00]${suffix}`);
		const openCall = opened.choices[0]?.message.tool_calls?.[0];
		expect(openCall?.function.name).toBe("ask");
		expect(JSON.parse(openCall!.function.arguments)).toEqual({
			action: "open",
			question: "When should the nudge fire?",
			options: ["9:00", "11:00"],
		});
		const closed = await modelCall(baseUrl, `[ask-close 17]${suffix}`);
		const closeCall = closed.choices[0]?.message.tool_calls?.[0];
		expect(closeCall?.function.name).toBe("ask");
		expect(JSON.parse(closeCall!.function.arguments)).toEqual({ action: "close", id: 17 });
	});
});

type ChatMessage = { role: string; content: unknown; tool_call_id?: string; tool_calls?: object[] };

async function modelCallMessages(baseUrl: string, messages: ChatMessage[]) {
	const response = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ stream: false, messages }),
	});
	return response.json() as ReturnType<typeof modelCall>;
}

test("fake model hands over a nested tool marker intact for the receiving bot", async () => {
	await withFakeServer(async (baseUrl) => {
		const args = { action: "create", title: 'a\\"]b[', body: "Fixture only" };
		const body = `Draft this [tool note ${JSON.stringify(args)}] then stop.`;
		const user = { role: "user", content: `[handover Drafts|${body}][2026-11-26 14:53 -06:00 · app]` };
		const listed = await modelCallMessages(baseUrl, [user]);
		const listCall = listed.choices[0]?.message.tool_calls?.[0];
		expect(listCall?.function.name).toBe("handover");
		expect(JSON.parse(listCall!.function.arguments)).toEqual({ action: "list" });

		const sent = await modelCallMessages(baseUrl, [
			user,
			{ role: "assistant", content: null, tool_calls: [listCall!] },
			{ role: "tool", content: '{"bots":[{"id":"drafts-id","name":"Drafts"}]}' },
		]);
		const sendCall = sent.choices[0]?.message.tool_calls?.[0];
		expect(sendCall?.function.name).toBe("handover");
		const handover = JSON.parse(sendCall!.function.arguments);
		expect(handover).toEqual({ action: "send", to: "drafts-id", request: body });

		const draft = await modelCall(baseUrl, `<bot_handover>\n${handover.request}\n</bot_handover>`);
		const draftCall = draft.choices[0]?.message.tool_calls?.[0];
		expect(draftCall?.function.name).toBe("note");
		expect(JSON.parse(draftCall!.function.arguments)).toEqual(args);
	});
});

for (const body of ['use {"x', "see [a", '[tool mailbox {"action":"search"}] then use {"x', '[tool mailbox {"action":"search"}] then see [a']) {
	test(`fake model hands over unbalanced free text ${JSON.stringify(body)} as before`, async () => {
		await withFakeServer(async (baseUrl) => {
			const user = { role: "user", content: `[handover Drafts|${body}]` };
			const listed = await modelCallMessages(baseUrl, [user]);
			const listCall = listed.choices[0]?.message.tool_calls?.[0];
			expect(listCall?.function.name).toBe("handover");
			const sent = await modelCallMessages(baseUrl, [
				user,
				{ role: "assistant", content: null, tool_calls: [listCall!] },
				{ role: "tool", content: '{"bots":[{"id":"drafts-id","name":"Drafts"}]}' },
			]);
			const sendCall = sent.choices[0]?.message.tool_calls?.[0];
			expect(JSON.parse(sendCall!.function.arguments)).toEqual({ action: "send", to: "drafts-id", request: body });
		});
	});
}

test("fake model tool marker calls the named tool with the exact arguments", async () => {
	await withFakeServer(async (baseUrl) => {
		const suffix = "[2026-11-26 14:53 -06:00 · app]";
		const listed = await modelCall(baseUrl, `[tool note {"action":"list"}]${suffix}`);
		const calls = listed.choices[0]?.message.tool_calls;
		expect(calls?.length).toBe(1);
		expect(calls?.[0]?.function.name).toBe("note");
		expect(JSON.parse(calls?.[0]?.function.arguments ?? "null")).toEqual({ action: "list" });
	});
});

test("fake model tool marker accepts a closing bracket inside its JSON", async () => {
	await withFakeServer(async (baseUrl) => {
		const suffix = "[2026-11-26 14:53 -06:00 · app]";
		const created = await modelCall(baseUrl, `[tool note {"action":"create","title":"a]b"}]${suffix}`);
		const call = created.choices[0]?.message.tool_calls?.[0];
		expect(call?.function.name).toBe("note");
		expect(JSON.parse(call!.function.arguments)).toEqual({ action: "create", title: "a]b" });
	});
});

test("fake model tool marker with bad JSON makes no tool call", async () => {
	await withFakeServer(async (baseUrl) => {
		const response = await modelCall(baseUrl, "[tool note {bad}]");
		expect(response.choices[0]?.message.tool_calls).toBeUndefined();
		expect(response.choices[0]?.message.content?.startsWith("verify-reply: bad [tool] marker JSON:")).toBe(true);
	});
});

test("fake model tool marker answers with the tool result", async () => {
	await withFakeServer(async (baseUrl) => {
		const response = await modelCallMessages(baseUrl, [
			{ role: "user", content: `[tool note {"action":"list"}][2026-11-26 14:53 -06:00 · app]` },
			{
				role: "assistant",
				content: null,
				tool_calls: [{
					id: "call-verify-note",
					type: "function",
					function: { name: "note", arguments: '{"action":"list"}' },
				}],
			},
			{ role: "tool", content: '{"notes":[]}', tool_call_id: "call-verify-note" },
		]);
		expect(response.choices[0]?.message.tool_calls).toBeUndefined();
		expect(response.choices[0]?.message.content).toBe('Tool result: {"notes":[]}');
	});
});

test("fake model tool marker says when it cuts a long tool result", async () => {
	await withFakeServer(async (baseUrl) => {
		const long = "x".repeat(2500);
		const response = await modelCallMessages(baseUrl, [
			{ role: "user", content: `[tool note {"action":"read","id":1}]` },
			{
				role: "assistant",
				content: null,
				tool_calls: [{
					id: "call-verify-note",
					type: "function",
					function: { name: "note", arguments: '{"action":"read","id":1}' },
				}],
			},
			{ role: "tool", content: long, tool_call_id: "call-verify-note" },
		]);
		expect(response.choices[0]?.message.content).toBe(`Tool result: ${"x".repeat(2000)}\n[cut at 2000 of 2500 chars]`);
	});
});

test("fake model tool marker cuts a long tool result between whole characters", async () => {
	await withFakeServer(async (baseUrl) => {
		const long = `x${"😀".repeat(2100)}`;
		const response = await modelCallMessages(baseUrl, [
			{ role: "user", content: `[tool note {"action":"read","id":1}]` },
			{
				role: "assistant",
				content: null,
				tool_calls: [{
					id: "call-verify-note",
					type: "function",
					function: { name: "note", arguments: '{"action":"read","id":1}' },
				}],
			},
			{ role: "tool", content: long, tool_call_id: "call-verify-note" },
		]);
		expect(response.choices[0]?.message.content).toBe(`Tool result: x${"😀".repeat(1999)}\n[cut at 2000 of 2101 chars]`);
	});
});

for (const marker of ["[ask When?|Now]", "[post hi]", "[note Groceries]", "[agent look]", "[delegate codex /tmp go]", "[handover Drafts|Hi]"]) {
	test(`fake model tool marker passes ${marker} inside its JSON to the named tool`, async () => {
		await withFakeServer(async (baseUrl) => {
			const args = { action: "create", title: marker, body: "x" };
			const response = await modelCall(baseUrl, `[tool note ${JSON.stringify(args)}]`);
			const call = response.choices[0]?.message.tool_calls?.[0];
			expect(call?.function.name).toBe("note");
			expect(JSON.parse(call!.function.arguments)).toEqual(args);
		});
	});
}

test("[quota <model-id>] refuses only that model and other models reply normally", async () => {
	await withFakeServer(async (baseUrl) => {
		const send = (model: string) =>
			fetch(`${baseUrl}/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model,
					stream: true,
					messages: [
						{ role: "user", content: "hello [quota claude-opus-5.6]" },
						{ role: "user", content: "[context: 272k token limit]" },
					],
				}),
			});
		const refused = await send("claude-opus-5.6");
		expect(refused.status).toBe(429);
		expect(((await refused.json()) as { error: { type: string } }).error.type).toBe(
			"usage_limit_reached",
		);
		const answered = await send("deepseek-v4.1-flash");
		expect(answered.status).toBe(200);
		expect(await answered.text()).toContain(JSON.stringify("verify-reply: hello [quota claude-opus-5.6]"));
	});
});

const quotaSend = (baseUrl: string, model: string, content: string) =>
	fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content }] }),
	});

for (const [marker, tool] of [
	["[post hello]", "post"],
	["[agent look]", "agent"],
	['[tool note {"action":"read","id":1}]', "note"],
	["[handover Drafts|Hi]", "handover"],
] as const) {
	test(`[quota <model-id>] refuses before ${marker} runs, and another model runs it`, async () => {
		await withFakeServer(async (baseUrl) => {
			const text = `[quota primary] ${marker}`;
			expect((await quotaSend(baseUrl, "primary", text)).status).toBe(429);
			const answered = await quotaSend(baseUrl, "backup", text);
			expect(answered.status).toBe(200);
			expect(await answered.text()).toContain(`"name":"${tool}"`);
		});
	});
}

for (const text of [
	'[tool note {"action":"create","title":"[quota primary]"}]',
	"[handover Drafts|Try [quota primary] now]",
	"<bot_handover>\n[quota primary]\n</bot_handover>",
]) {
	test(`[quota <model-id>] stays plain text inside ${JSON.stringify(text)}`, async () => {
		await withFakeServer(async (baseUrl) => {
			expect((await quotaSend(baseUrl, "primary", text)).status).toBe(200);
		});
	});
}

for (const control of ["[hold]", "[slow]", "[fail]", "[quota]"]) {
	test(`fake model tool marker streams a tool result holding ${control} as plain text`, async () => {
		await withFakeServer(async (baseUrl) => {
			const response = await fetch(`${baseUrl}/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				signal: AbortSignal.timeout(3000),
				body: JSON.stringify({
					stream: true,
					messages: [
						{ role: "user", content: `[tool note {"action":"read","id":1}]` },
						{
							role: "assistant",
							content: null,
							tool_calls: [{
								id: "call-verify-note",
								type: "function",
								function: { name: "note", arguments: '{"action":"read","id":1}' },
							}],
						},
						{ role: "tool", content: `body ${control}`, tool_call_id: "call-verify-note" },
					],
				}),
			});
			const text = await response.text();
			expect(text).toContain(JSON.stringify(`Tool result: body ${control}`));
			expect(text).toContain("data: [DONE]");
		});
	});
}

test("fake model tool marker keeps a control written outside its JSON", async () => {
	await withFakeServer(async (baseUrl) => {
		const request = httpRequest(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const ended = new Promise<string>((resolve) => {
			request.on("error", () => resolve("ended"));
			request.on("response", (response) => {
				response.on("end", () => resolve("ended"));
				response.on("error", () => resolve("ended"));
				response.resume();
			});
		});
		request.end(JSON.stringify({
			stream: true,
			messages: [
				{ role: "user", content: `[tool note {"action":"read","id":1}] [hold]` },
				{
					role: "assistant",
					content: null,
					tool_calls: [{
						id: "call-verify-note",
						type: "function",
						function: { name: "note", arguments: '{"action":"read","id":1}' },
					}],
				},
				{ role: "tool", content: "body", tool_call_id: "call-verify-note" },
			],
		}));
		try {
			expect(await Promise.race([ended, Bun.sleep(1000).then(() => "held")])).toBe("held");
		} finally {
			request.destroy();
		}
	});
});

test("fake model does not treat an ask tap message as an open marker", async () => {
	await withFakeServer(async (baseUrl) => {
		const response = await modelCall(baseUrl, "[ask] Q → 9:00[2026-11-26 14:53 -06:00 · app]");
		expect(response.choices[0]?.message.tool_calls).toBeUndefined();
		expect(response.choices[0]?.message.content).toContain("verify-reply:");
	});
});

test("fake System1 endpoint scores the exact serialized checkState shape", async () => {
	await withFakeServer(async (baseUrl) => {
		const request = (next: string) =>
			fetch(`${baseUrl}/api/alpha/decisions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "fake-decision-model",
					state: JSON.stringify({ next }),
					questions: {
						follow_up: {
							type: "noul",
							instructions: "Check whether it follows up.",
							criteria: { true: "Same subject.", false: "New subject." },
						},
					},
				}),
			});
		const fresh = await request("[new topic] another subject");
		expect(fresh.status).toBe(200);
		expect(await fresh.json()).toEqual({
			answers: { follow_up: { type: "noul", noul: 0.05 } },
		});
		const continuation = await request("and one more detail");
		expect(continuation.status).toBe(200);
		expect(await continuation.json()).toEqual({
			answers: { follow_up: { type: "noul", noul: 0.9 } },
		});
	});
});

test("fake System1 endpoint rejects a non-string or malformed state", async () => {
	await withFakeServer(async (baseUrl) => {
		const invalid = await fetch(`${baseUrl}/api/alpha/decisions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "fake", state: { next: "[new topic]" }, questions: {} }),
		});
		expect(invalid.status).toBe(400);
		const malformed = await fetch(`${baseUrl}/api/alpha/decisions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "fake", state: "{", questions: {} }),
		});
		expect(malformed.status).toBe(400);
	});
});

test("every chat request body is kept in model-requests.jsonl under GOBLIN_HOME", async () => {
	const dir = tmpDir("verify-fake-model-requests-");
	const portFile = join(dir, "port");
	const server = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "fake-model.ts"), portFile], {
		env: { PATH: process.env.PATH ?? "", GOBLIN_HOME: dir },
		stdout: "ignore",
		stderr: "ignore",
	});
	try {
		for (let attempt = 0; attempt < 200 && !existsSync(portFile); attempt += 1) await Bun.sleep(10);
		const baseUrl = `http://127.0.0.1:${Number(readFileSync(portFile, "utf8"))}`;
		await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				stream: false,
				tools: [{ type: "function", function: { name: "probe" } }],
				messages: [{ role: "system", content: "S" }, { role: "user", content: "what do you get" }],
			}),
		});
		const lines = readFileSync(join(dir, "model-requests.jsonl"), "utf8").trim().split("\n");
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0] ?? "{}") as { path: string; body: { tools: unknown[]; messages: { role: string; content: string }[] } };
		expect(entry.path).toBe("/v1/chat/completions");
		expect(entry.body.messages.map((m) => m.role)).toEqual(["system", "user"]);
		expect(entry.body.tools).toHaveLength(1);
	} finally {
		server.kill("SIGTERM");
		await server.exited;
	}
});

async function rawCall(baseUrl: string, messages: { role: string; content: string }[]) {
	return fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ stream: false, tools: [{ type: "function", function: { name: "probe" } }], messages }),
	});
}

test("[overflow] answers every request with a context-length error the runtime classifies as overflow", async () => {
	await withFakeServer(async (baseUrl) => {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const response = await rawCall(baseUrl, [{ role: "user", content: "big [overflow]" }]);
			expect(response.status).toBe(400);
			const text = await response.text();
			expect(isContextOverflow(new Error(text))).toBe(true);
		}
	});
});

test("[overflow-once] overflows the first request only, and a compaction request gets a summary that passes the audit", async () => {
	await withFakeServer(async (baseUrl) => {
		const marked = [{ role: "user", content: "big [overflow-once]" }];
		expect((await rawCall(baseUrl, marked)).status).toBe(400);
		const retry = await rawCall(baseUrl, marked);
		expect(retry.status).toBe(200);
		const summary = await rawCall(baseUrl, [{ role: "user", content: "[goblin compaction request — written by goblin, not by the operator]\nbig [overflow]" }]);
		expect(summary.status).toBe(200);
		const body = (await summary.json()) as { choices: { message: { content: string } }[] };
		expect(auditSummary(body.choices[0]?.message.content ?? "")).toEqual([]);
	});
});

for (const [script, ...args] of [["fake-model.ts"], ["fake-hindsight.ts"], ["login-model-proxy.ts", "http://127.0.0.1:1/v1", "log.jsonl"]] as const) {
	test(`${script} replaces its port file whole, so a reader never sees a half-written one`, async () => {
		const dir = tmpDir("verify-port-file-");
		const portFile = join(dir, "port");
		const before = join(dir, "before");
		writeFileSync(portFile, "stale");
		linkSync(portFile, before);
		const server = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, script), portFile, ...args], {
			cwd: dir,
			env: { PATH: process.env.PATH ?? "" },
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			for (let attempt = 0; attempt < 500 && ["stale", ""].includes(readFileSync(portFile, "utf8")); attempt += 1)
				await Bun.sleep(10);
			expect(Number(readFileSync(portFile, "utf8"))).toBeGreaterThan(0);
			expect(readFileSync(before, "utf8")).toBe("stale");
		} finally {
			server.kill("SIGTERM");
			await server.exited;
		}
	});
}
