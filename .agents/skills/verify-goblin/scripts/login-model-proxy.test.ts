import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../../../../src/testkit.ts";

type Completion = {
	choices?: Array<{
		message?: {
			content?: string | null;
			tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
		};
	}>;
};

async function waitForPort(path: string): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (existsSync(path)) {
			const port = Number(readFileSync(path, "utf8"));
			if (Number.isSafeInteger(port) && port > 0) return port;
		}
		await Bun.sleep(10);
	}
	throw new Error("proxy did not write its port");
}

async function post(baseUrl: string, body: unknown): Promise<{ status: number; json: Completion | { upstream?: boolean } }> {
	const response = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, json: (await response.json()) as Completion };
}

test("login model proxy scripts computer child steps and forwards everything else", async () => {
	const dir = tmpDir("verify-login-proxy-");
	const portFile = join(dir, "login-proxy-port");
	const logFile = join(dir, "model-bodies.jsonl");
	const modeFile = join(dir, "proxy-mode");
	const upstreamCalls: string[] = [];
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			upstreamCalls.push(`${request.method} ${url.pathname}`);
			const body = await request.json();
			return Response.json({ upstream: true, body });
		},
	});
	const proxy = Bun.spawn(
		[
			"bun",
			"--no-env-file",
			join(import.meta.dir, "login-model-proxy.ts"),
			portFile,
			`http://127.0.0.1:${upstream.port}/v1`,
			logFile,
			modeFile,
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	try {
		const port = await waitForPort(portFile);
		const baseUrl = `http://127.0.0.1:${port}`;

		const forwarded = await post(baseUrl, {
			stream: false,
			messages: [{ role: "user", content: "hello" }],
		});
		expect(forwarded.status).toBe(200);
		expect(forwarded.json).toMatchObject({ upstream: true });
		expect(upstreamCalls).toEqual(["POST /v1/chat/completions"]);

		const spawnRequest = {
			stream: false,
			messages: [
				{ role: "system", content: "You are goblin's computer-use agent." },
				{ role: "user", content: "[tool request_login {}]" },
			],
		};
		const requested = await post(baseUrl, spawnRequest);
		expect(requested.status).toBe(200);
		expect((requested.json as Completion).choices?.[0]?.message?.tool_calls?.[0]).toMatchObject({
			function: { name: "request_login", arguments: "{}" },
		});
		expect(upstreamCalls).toEqual(["POST /v1/chat/completions"]);

		const terminal = await post(baseUrl, {
			stream: false,
			messages: [
				...spawnRequest.messages,
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call-login-1", function: { name: "request_login", arguments: "{}" } }],
				},
				{
					role: "tool",
					tool_call_id: "call-login-1",
					content: JSON.stringify({ type: "json", value: { outcome: "handover", reason: "saved logins could not be listed" } }),
				},
			],
		});
		expect((terminal.json as Completion).choices?.[0]?.message?.content).toBe(
			"computer-login-verify: outcome=handover terminal-no-inspect",
		);

		const secondTask = await post(baseUrl, {
			stream: false,
			messages: [
				...spawnRequest.messages,
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call-login-1", function: { name: "request_login", arguments: "{}" } }],
				},
				{
					role: "tool",
					tool_call_id: "call-login-1",
					content: JSON.stringify({ type: "json", value: { outcome: "handover", reason: "saved logins could not be listed" } }),
				},
				{ role: "user", content: "[tool request_login {}]" },
			],
		});
		expect(secondTask.status).toBe(200);
		expect((secondTask.json as Completion).choices?.[0]?.message?.tool_calls?.[0]).toMatchObject({
			function: { name: "request_login", arguments: "{}" },
		});
		expect((secondTask.json as Completion).choices?.[0]?.message?.content).toBeNull();

		writeFileSync(modeFile, "double-login\n");
		const doubled = await post(baseUrl, spawnRequest);
		expect((doubled.json as Completion).choices?.[0]?.message?.tool_calls).toHaveLength(2);

		const streamed = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...spawnRequest, stream: true }),
		});
		expect(streamed.status).toBe(200);
		expect(await streamed.text()).toContain('"tool_calls"');

		const logged = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string });
		expect(logged.length).toBeGreaterThanOrEqual(4);
		expect(logged.every((entry) => entry.method === "POST")).toBe(true);
	} finally {
		proxy.kill("SIGTERM");
		await proxy.exited;
		upstream.stop(true);
	}
});
