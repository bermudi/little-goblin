#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import { durableWriteFile } from "../../../../src/durable.ts";

const [portFile, upstreamBase, logFile, modeFile] = process.argv.slice(2);
if (portFile === undefined || upstreamBase === undefined || logFile === undefined) {
	process.stderr.write("usage: login-model-proxy.ts <port-file> <upstream-base> <log-file> [mode-file]\n");
	process.exit(64);
}
const upstreamOrigin = upstreamBase.replace(/\/v1\/?$/, "").replace(/\/$/, "");

const toolCallSchema = z.object({
	id: z.string(),
	function: z.object({ name: z.string(), arguments: z.string() }),
});
const messageSchema = z.object({
	role: z.string(),
	content: z.unknown(),
	tool_call_id: z.string().optional(),
	tool_calls: z.array(toolCallSchema).optional(),
});
const requestSchema = z.object({
	stream: z.boolean().optional(),
	messages: z.array(messageSchema),
});
type Json = Record<string, unknown>;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === "object" && part !== null && "text" in part) {
					const text = (part as { text?: unknown }).text;
					return typeof text === "string" ? text : "";
				}
				return "";
			})
			.join("");
	}
	return "";
}

function toolJson(content: unknown): Json | null {
	try {
		const parsed: unknown = JSON.parse(textOf(content));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const obj = parsed as Json;
		if (obj["type"] === "json" && typeof obj["value"] === "object" && obj["value"] !== null) {
			return obj["value"] as Json;
		}
		return obj;
	} catch {
		return null;
	}
}

function chunk(delta: object, finish: string | null): string {
	return `data: ${JSON.stringify({
		id: "verify-proxy",
		object: "chat.completion.chunk",
		created: 0,
		model: "verify-model",
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;
}

function parallelToolCalls(calls: Array<{ name: string; args: Json; id: string }>, stream: boolean): Response {
	const toolCalls = calls.map((call, index) => ({
		id: call.id,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.args) },
		index,
	}));
	if (!stream) {
		return Response.json({
			id: "verify-proxy",
			object: "chat.completion",
			created: 0,
			model: "verify-model",
			choices: [
				{ index: 0, message: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: "tool_calls" },
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}
	return new Response(
		[
			...toolCalls.map((call) => chunk({ role: "assistant", content: null, tool_calls: [call] }, null)),
			chunk({}, "tool_calls"),
			"data: [DONE]\n\n",
		].join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function toolCall(name: string, args: Json, stream: boolean, id = `call-login-${name}`): Response {
	return parallelToolCalls([{ name, args, id }], stream);
}

function textResponse(text: string, stream: boolean): Response {
	if (!stream) {
		return Response.json({
			id: "verify-proxy",
			object: "chat.completion",
			created: 0,
			model: "verify-model",
			choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}
	return new Response(
		[
			chunk({ role: "assistant", content: text }, null),
			chunk({}, "stop"),
			"data: [DONE]\n\n",
		].join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function proxyMode(): string {
	if (modeFile === undefined) return "";
	try {
		return readFileSync(modeFile, "utf8").trim();
	} catch {
		return "";
	}
}

async function computerLogin(body: z.infer<typeof requestSchema>): Promise<Response | null> {
	const messages = body.messages;
	const system = messages.find((message) => message.role === "system" || message.role === "developer");
	if (system === undefined || !textOf(system.content).includes("computer-use agent")) return null;
	const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
	const task = textOf(messages[lastUserIndex]?.content);
	if (!task.includes("[tool request_login")) return null;
	const currentTask = messages.slice(lastUserIndex + 1);
	const nameById = new Map<string, string>();
	for (const message of currentTask) {
		for (const call of message.tool_calls ?? []) nameById.set(call.id, call.function.name);
	}
	const results = currentTask
		.filter((message) => message.role === "tool")
		.map((message) => ({ name: nameById.get(message.tool_call_id ?? "") ?? "?", json: toolJson(message.content) }));
	const request = results.find((result) => result.name === "request_login");
	const inspect = results.find((result) => result.name === "inspect");
	const stream = body.stream === true;
	const mode = proxyMode();
	if (request === undefined) {
		if (mode === "double-login") {
			return parallelToolCalls(
				[
					{ name: "request_login", args: {}, id: "call-login-double-a" },
					{ name: "request_login", args: {}, id: "call-login-double-b" },
				],
				stream,
			);
		}
		return toolCall("request_login", {}, stream);
	}
	const outcome = typeof request.json?.["outcome"] === "string" ? request.json["outcome"] : "unknown";
	if (inspect === undefined) {
		if (outcome !== "submitted" && mode !== "inspect-terminal") {
			return textResponse(`computer-login-verify: outcome=${outcome} terminal-no-inspect`, stream);
		}
		await Bun.sleep(8_000);
		return toolCall("inspect", {}, stream);
	}
	if (mode === "slow-settle") await Bun.sleep(8_000);
	const inspectError = inspect.json?.["error"];
	const observation = inspect.json?.["observation_id"];
	const state = typeof inspect.json?.["state"] === "string" ? inspect.json["state"] : "";
	const signedIn = state.includes("signed in") ? "signed-in-visible" : "signed-in-not-visible";
	const detail = inspectError === undefined
		? `ok:${String(observation)}:${signedIn}`
		: `error:${String(inspectError)}`;
	return textResponse(`computer-login-verify: outcome=${outcome} inspect=${detail}`, stream);
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const raw = req.method === "POST" ? await req.text() : "";
		appendFileSync(logFile, `${JSON.stringify({ method: req.method, path: url.pathname, body: raw })}\n`);
		if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
			let parsedBody: unknown = null;
			try {
				parsedBody = JSON.parse(raw);
			} catch {
				return Response.json({ error: { message: "bad request" } }, { status: 400 });
			}
			const parsed = requestSchema.safeParse(parsedBody);
			if (!parsed.success) return Response.json({ error: { message: "bad request" } }, { status: 400 });
			const custom = await computerLogin(parsed.data);
			if (custom !== null) return custom;
		}
		const upstream = await fetch(`${upstreamOrigin}${url.pathname}${url.search}`, {
			method: req.method,
			headers: req.headers,
			...(req.method === "POST" ? { body: raw } : {}),
		});
		return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
	},
});
durableWriteFile(portFile, `${server.port}\n`);
process.stdout.write(`login model proxy on ${server.port}\n`);
