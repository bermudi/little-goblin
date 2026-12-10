import { z } from "zod";

const protocolVersion = "2026-07-28";
const method = "tools/call";
const name = "send_message";
const args = z.strictObject({
	to: z.array(z.string()).min(1),
	cc: z.array(z.string()).optional(),
	subject: z.string(),
	body: z.string(),
	replyThreadId: z.string().optional(),
});
const request = z.strictObject({
	jsonrpc: z.literal("2.0"),
	id: z.string(),
	method: z.literal(method),
	params: z.strictObject({
		name: z.literal(name),
		arguments: args,
		_meta: z.strictObject({
			"io.modelcontextprotocol/clientCapabilities": z.object({ elicitation: z.object({ form: z.object({}) }) }),
			"io.modelcontextprotocol/protocolVersion": z.literal(protocolVersion),
			"io.modelcontextprotocol/clientInfo": z.object({ name: z.string().min(1), version: z.string().min(1) }),
		}),
		requestState: z.string().optional(),
		inputResponses: z.strictObject({
			approval_choice: z.strictObject({
				action: z.literal("accept"),
				content: z.strictObject({ approval_choice: z.enum(["ALLOW_ONCE", "DENY_ONCE"]) }),
			}),
		}).optional(),
	}),
});

export const FAKE_FORM_TITLE = "Allow Goblin to use send_message for this recipient?";

export function fakeGmailMcp(opts: {
	beforeMint?: (count: number) => Promise<void>;
	headerMismatch?: boolean;
	eventStream?: boolean | "split-crlf" | "trailing-cr" | "open-cr";
	onEvent?: (event: string) => void;
	brokenDenyReply?: boolean;
	adminBlock?: boolean;
} = {}) {
	const calls: z.infer<typeof request>["params"][] = [];
	const delivered: z.infer<typeof args>[] = [];
	const outstanding = new Map<string, string>();
	let mints = 0;
	return {
		calls,
		delivered,
		get mints() { return mints; },
		async fetch(req: Request): Promise<Response> {
			const path = new URL(req.url).pathname;
			if (req.method !== "POST") return new Response(null, { status: 405 });
			if (path === "/token") {
				const body = new URLSearchParams(await req.text());
				if (
					body.get("grant_type") !== "refresh_token" ||
					body.get("client_id") !== "fixture-client" ||
					body.get("client_secret") !== "fixture-client-secret" ||
					body.get("refresh_token") !== "fixture-send-refresh"
				) return new Response(null, { status: 401 });
				mints++;
				await opts.beforeMint?.(mints);
				return Response.json({ access_token: "fixture-access" });
			}
			if (path !== "/mcp/v1") return new Response(null, { status: 404 });
			if (req.headers.get("Authorization") !== "Bearer fixture-access")
				return new Response(null, { status: 401 });
			const wire: unknown = await req.json();
			const parsed = request.safeParse(wire);
			const id = typeof wire === "object" && wire !== null && "id" in wire ? wire.id : null;
			const rpcError = (code: number, message: string) => Response.json({
				jsonrpc: "2.0", id, error: { code, message },
			});
			if (opts.headerMismatch || req.headers.get("MCP-Protocol-Version") !== protocolVersion ||
				req.headers.get("Mcp-Method") !== method || req.headers.get("Mcp-Name") !== name)
				return rpcError(-32020, "Header mismatch");
			if (!parsed.success) return rpcError(-32602, "Invalid params");
			const params = parsed.data.params;
			calls.push(params);
			const { requestState, inputResponses, ...call } = params;
			const rpc = (result: object) => {
				const envelope = { jsonrpc: "2.0", id, result };
				if (opts.eventStream === "open-cr") {
					const line = new TextEncoder().encode(`data: ${JSON.stringify(envelope)}\r\r`);
					return new Response(new ReadableStream({ start: (controller) => controller.enqueue(line) }), {
						headers: { "content-type": "text/event-stream" },
					});
				}
				if (opts.eventStream === "split-crlf" || opts.eventStream === "trailing-cr") {
					const json = JSON.stringify(envelope);
					const cut = json.indexOf(",") + 1;
					const chunks = opts.eventStream === "trailing-cr"
						? [`data: ${json}\r\n\r`]
						: [
							"id: prime\r\ndata:\r\n\r\n",
							`data: ${json.slice(0, cut)}\r`,
							`\ndata: ${json.slice(cut)}\r\n\r`,
							"\n",
						];
					const encoder = new TextEncoder();
					return new Response(new ReadableStream({
						start(controller) {
							for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
							controller.close();
						},
					}), { headers: { "content-type": "text/event-stream" } });
				}
				return opts.eventStream
					? new Response(`data: ${JSON.stringify(envelope)}\n\n`, {
						headers: { "content-type": "text/event-stream" },
					})
					: Response.json(envelope);
			};
			if (requestState === undefined && inputResponses === undefined) {
				const state = `fake-request-state-${calls.length}`;
				outstanding.set(state, JSON.stringify(call));
				opts.onEvent?.("input_required");
				const { to, subject, body } = call.arguments;
				return rpc({
					resultType: "input_required",
					requestState: state,
					inputRequests: {
						approval_choice: {
							jsonrpc: "2.0",
							id: "approval_choice",
							method: "elicitation/create",
							params: {
								mode: "form",
								message: `**To:** ${to.join(", ")}\n\n**Subject:** ${subject}\n\n**Body:**\n\n${body}`,
								requestedSchema: {
									type: "object",
									required: ["approval_choice"],
									properties: {
										approval_choice: {
											type: "string",
											title: FAKE_FORM_TITLE,
											enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
											enumNames: ["Allow once", "Always allow for this recipient", "Always allow this tool", "Don't allow"],
										},
									},
								},
							},
						},
					},
				});
			}
			if (requestState === undefined || outstanding.get(requestState) !== JSON.stringify(call) ||
				inputResponses === undefined)
				return rpcError(-32021, "Invalid request state or arguments");
			outstanding.delete(requestState);
			const { approval_choice: answer } = inputResponses.approval_choice.content;
			opts.onEvent?.(`complete ${answer}`);
			if (answer === "DENY_ONCE") {
				if (opts.brokenDenyReply) return new Response("{not json", { headers: { "content-type": "application/json" } });
				return rpc({
					resultType: "complete",
					isError: true,
					content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }],
					_meta: { "google.com/error": { status: "PERMISSION_DENIED", details: [{ reason: "UserDeniedAction" }] } },
				});
			}
			if (opts.adminBlock) {
				return rpc({
					resultType: "complete",
					isError: true,
					content: [{ type: "text", text: "Action could not be completed. Your administrator has blocked third-party agents from performing this action." }],
				});
			}
			delivered.push(call.arguments);
			const sent = { id: `fixture-sent-${delivered.length}`, threadId: "fixture-thread", viewUrl: "https://example.invalid/mail" };
			return rpc({
				resultType: "complete",
				content: [{ type: "text", text: JSON.stringify(sent) }],
				structuredContent: sent,
			});
		},
	};
}
