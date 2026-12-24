import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { ProviderError } from "./agent/tools/web.ts";
import type { AuthStore } from "./auth.ts";
import { makeGmailMcpSender } from "./mail-mcp.ts";
import { AmbiguousSendError, type MailDraft } from "./mail.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop(true);
});

const draft: MailDraft = { to: ["ana@example.test"], subject: "Dinner", body: "At 8" };
const requestSchema = z.object({ id: z.string(), params: z.looseObject({ arguments: z.record(z.string(), z.unknown()) }) });
type Request_ = z.infer<typeof requestSchema>;

const rpc = (body: Request_, payload: object) => Response.json({ jsonrpc: "2.0", id: body.id, ...payload });
const complete = (body: Request_, result: object) => rpc(body, { result: { resultType: "complete", ...result } });
const sent = (body: Request_) => complete(body, { structuredContent: { id: "g1", threadId: "t1" } });
const toolError = (body: Request_, text: string, error?: { status: string; details?: { reason: string }[] }) =>
	complete(body, {
		isError: true,
		content: [{ type: "text", text }],
		...(error === undefined ? {} : { _meta: { "google.com/error": error } }),
	});
const form = (body: Request_, choices: string[]) => rpc(body, {
	result: {
		resultType: "input_required",
		requestState: "state-1",
		inputRequests: { approval_choice: { method: "elicitation/create", params: {
			mode: "form", message: "Send this?", requestedSchema: {
				type: "object", required: ["approval_choice"],
				properties: { approval_choice: { type: "string", title: "Approve", enum: choices, enumNames: choices.map((choice) => `label ${choice}`) } },
			},
		} } },
	},
});

function gmail(token: () => Response = () => Response.json({ access_token: "token" })) {
	const posts: Request_[] = [];
	let respond: (body: Request_) => Response = sent;
	let secrets = ["secret", "refresh"];
	let authorized = 0;
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/token") return token();
			const body = requestSchema.parse(await request.json());
			posts.push(body);
			return respond(body);
		},
	});
	servers.push(server);
	const base = `http://127.0.0.1:${server.port}`;
	const sender = makeGmailMcpSender({
		auth: { resolve: async (name: string) => (name === "client" ? secrets[0] : secrets[1]) } as unknown as AuthStore,
		clientId: "id", clientSecretAuth: "client", sendAuth: "send", oauthBase: base, mcpEndpoint: `${base}/mcp`,
	});
	return {
		sender, posts,
		authorized: () => authorized,
		rotate() { secrets = ["secret", "another refresh"]; },
		answerWith(next: (body: Request_) => Response) { respond = next; },
		send: (input: MailDraft = draft, answer?: Parameters<typeof sender.sendWithApproval>[2]) =>
			sender.sendWithApproval(input, () => { authorized += 1; }, answer),
	};
}

const outcome = (work: Promise<{ kind: string }>) => work.then(
	(value) => value.kind,
	(err: unknown) => err instanceof AmbiguousSendError ? "unknown" : err instanceof ProviderError ? "not sent" : "crash",
);

test("the request carries the whole draft, and a plain-text reply counts as sent", async () => {
	const g = gmail();
	g.answerWith((body) => complete(body, { content: [{ type: "text", text: JSON.stringify({ id: "g2", threadId: "t2" }) }] }));
	expect(await g.send({ ...draft, subject: "", cc: ["ben@example.test"], threadId: "thread-7" }))
		.toEqual({ kind: "sent", id: "g2", threadId: "t2" });
	expect(g.posts.map((post) => post.params.arguments)).toEqual([
		{ to: ["ana@example.test"], cc: ["ben@example.test"], subject: "(no subject)", body: "At 8", replyThreadId: "thread-7" },
	]);
	expect(g.authorized()).toBe(1);
});

const replies: [string, (body: Request_) => Response, string][] = [
	["a server error", () => new Response("no", { status: 503 }), "unknown"],
	["a request timeout", () => new Response("no", { status: 408 }), "unknown"],
	["a reply to another request", (body) => sent({ ...body, id: "other" }), "unknown"],
	["an internal RPC error", (body) => rpc(body, { error: { code: -32603, message: "x" } }), "unknown"],
	["a tool error with no status", (body) => toolError(body, "broke"), "unknown"],
	["a tool error that may have sent", (body) => toolError(body, "broke", { status: "UNAVAILABLE" }), "unknown"],
	["a success with no message id", (body) => complete(body, { structuredContent: {} }), "unknown"],
	["a refused sign-in", () => new Response("no", { status: 401 }), "not sent"],
	["a rate limit", () => new Response("no", { status: 429 }), "not sent"],
	["a refused request", (body) => rpc(body, { error: { code: -32602, message: "x" } }), "not sent"],
	["a header mismatch", (body) => rpc(body, { error: { code: -32020, message: "x" } }), "not sent"],
	["a rejected message", (body) => toolError(body, "bad", { status: "INVALID_ARGUMENT" }), "not sent"],
	["an admin block", (body) => toolError(body, "no", { status: "UNKNOWN", details: [{ reason: "AdminPolicyBlock" }] }), "not sent"],
	["a form without both one-time choices", (body) => form(body, ["ALLOW_ONCE", "ALLOW_ALWAYS"]), "not sent"],
	["a decline", (body) => toolError(body, "no", { status: "UNKNOWN", details: [{ reason: "UserDeniedAction" }] }), "denied"],
	["a decline in words", (body) => toolError(body, "Action canceled. The user declined the confirmation request."), "denied"],
];

test.each(replies)("after %s the outcome is right", async (_name, respond, expected) => {
	const g = gmail();
	g.answerWith(respond);
	expect(await outcome(g.send())).toBe(expected);
	expect(g.posts).toHaveLength(1);
});

async function asked() {
	const g = gmail();
	g.answerWith((body) => form(body, ["ALLOW_ONCE", "ALLOW_ALWAYS", "DENY_ONCE"]));
	const first = await g.send();
	if (first.kind !== "form") throw new Error(first.kind);
	g.answerWith(sent);
	return { g, challenge: first.challenge };
}

test("a form offers only the one-time choices, and answers only the send it asked about", async () => {
	const { g, challenge } = await asked();
	expect(challenge.form.choices).toEqual([
		{ value: "ALLOW_ONCE", label: "label ALLOW_ONCE" },
		{ value: "DENY_ONCE", label: "label DENY_ONCE" },
	]);
	const answer = { challenge, choice: "ALLOW_ONCE" as const };
	expect(await outcome(g.send({ ...draft, body: "At 9" }, answer))).toBe("not sent");
	expect(await outcome(g.send(draft, { challenge: { ...challenge, form: { ...challenge.form, choices: [] } }, choice: "ALLOW_ONCE" }))).toBe("not sent");
	g.rotate();
	expect(await outcome(g.send(draft, answer))).toBe("not sent");
	expect(g.posts).toHaveLength(1);
});

test.each([
	["an unreadable reply", () => new Response("garbled", { status: 200 }), "denied"],
	["a success", sent, "unknown"],
] as const)("after Don't allow, %s is %s", async (_name, respond, expected) => {
	const { g, challenge } = await asked();
	g.answerWith(respond);
	expect(await outcome(g.send(draft, { challenge, choice: "DENY_ONCE" }))).toBe(expected);
});

test("an event stream is read past other events, even when a line break is split between chunks", async () => {
	const g = gmail();
	g.answerWith((body) => {
		const reply = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", structuredContent: { id: "g3", threadId: "t3" } } });
		const cut = reply.indexOf(",") + 1;
		const chunks = [
			`data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ${reply.slice(0, cut)}\r`,
			`\ndata: ${reply.slice(cut)}\r\n\r\n`,
		];
		return new Response(new ReadableStream({
			async start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(new TextEncoder().encode(chunk));
					await Bun.sleep(5);
				}
				controller.close();
			},
		}), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
	});
	expect(await g.send()).toEqual({ kind: "sent", id: "g3", threadId: "t3" });
});

test.each([
	["a token reply without a token", () => Response.json({ error: "no" })],
	["a refused refresh token", () => new Response("no", { status: 400 })],
])("%s stops the send before anything is posted", async (_name, token) => {
	const g = gmail(token);
	expect(await outcome(g.send())).toBe("not sent");
	expect(g.posts).toEqual([]);
	expect(g.authorized()).toBe(0);
});

test("credentials replaced while the token is minted stop the send before it is posted", async () => {
	let rotate = () => {};
	const g = gmail(() => {
		rotate();
		return Response.json({ access_token: "token" });
	});
	rotate = g.rotate;
	expect(await outcome(g.send())).toBe("not sent");
	expect(g.posts).toEqual([]);
});
