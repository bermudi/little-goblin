import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ProviderError, readJson } from "./agent/tools/web.ts";
import { ownedReader } from "./dispose.ts";
import { log } from "./log.ts";
import { AmbiguousSendError } from './mail.ts';
import type { MailDraft } from './mail.ts';
import { mintMailAccessToken } from './mail-oauth.ts';
import type { MailOAuthDeps } from './mail-oauth.ts';

const protocolVersion = "2026-07-28";
const method = "tools/call";
const name = "send_message";
const endpoint = "https://gmailmcp.googleapis.com/mcp/v1";
const MAX_EVENT_STREAM_CHARS = 8 * 1024 * 1024;
const meta = {
	"io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
	"io.modelcontextprotocol/protocolVersion": protocolVersion,
	"io.modelcontextprotocol/clientInfo": { name: "Goblin", version: "2" },
};

export const gmailMailChoice = z.enum(["ALLOW_ONCE", "DENY_ONCE"]);
export type GmailMailChoice = z.infer<typeof gmailMailChoice>;

export interface GmailMailForm {
	title: string;
	message: string;
	choices: { value: GmailMailChoice; label: string }[];
}

const formResponse = z.object({
	requestState: z.string().min(1),
	inputRequests: z.strictObject({
		approval_choice: z.object({
			method: z.literal("elicitation/create"),
			params: z.object({
				mode: z.literal("form"),
				message: z.string().min(1),
				requestedSchema: z.object({
					type: z.literal("object"),
					required: z.tuple([z.literal("approval_choice")]),
					properties: z.strictObject({
						approval_choice: z.object({
							type: z.literal("string"),
							title: z.string().min(1),
							enum: z.array(z.string().min(1)),
							enumNames: z.array(z.string().min(1)),
						}).refine(({ enum: values, enumNames }) =>
							values.length === enumNames.length && new Set(values).size === values.length,
						),
					}),
				}),
			}),
		}),
	}),
});

const resultEnvelope = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.string(),
}).and(z.union([
	z.object({ error: z.object({ code: z.number().int(), message: z.string() }), result: z.never().optional() }),
	z.object({
		error: z.never().optional(),
		result: z.looseObject({ resultType: z.enum(["input_required", "complete"]) }),
	}),
]));

const sentResponse = z.object({ id: z.string().min(1), threadId: z.string().min(1) });
const toolError = z.object({
	isError: z.literal(true),
	content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
	_meta: z.object({
		"google.com/error": z.object({
			status: z.string(),
			details: z.array(z.object({ reason: z.string().optional() })).optional(),
		}).optional(),
	}).optional(),
});
const toolSuccess = z.object({
	isError: z.literal(false).optional(),
	structuredContent: z.unknown().optional(),
	content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).optional(),
});

export interface GmailMailChallenge {
	form: GmailMailForm;
	requestState: string;
	argumentsJson: string;
	credential: string;
}

type GmailMcpOutcome =
	| { kind: "form"; challenge: GmailMailChallenge }
	| { kind: "denied" }
	| { kind: "sent"; id: string; threadId: string };

export interface GmailMcpSender {
	sendWithApproval(
		draft: MailDraft,
		authorize: () => void,
		answer?: { challenge: GmailMailChallenge; choice: GmailMailChoice },
	): Promise<GmailMcpOutcome>;
}

export function makeGmailMcpSender(deps: MailOAuthDeps & { mcpEndpoint?: string }): GmailMcpSender {
	return {
		async sendWithApproval(draft, authorize, answer) {
			const args = {
				to: draft.to,
				...(draft.cc?.length ? { cc: draft.cc } : {}),
				subject: draft.subject || "(no subject)",
				body: draft.body,
				...(draft.threadId === undefined ? {} : { replyThreadId: draft.threadId }),
			};
			const argumentsJson = JSON.stringify(args);
			if (answer !== undefined && (
				answer.challenge.argumentsJson !== argumentsJson ||
				!gmailMailChoice.safeParse(answer.choice).success ||
				!answer.challenge.form.choices.some(({ value }) => value === answer.choice)
			)) {
				throw new ProviderError("gmail-mcp", "approval no longer matches this send");
			}
			const grant = () => Promise.all([
				deps.auth.resolve(deps.clientSecretAuth),
				deps.auth.resolve(deps.sendAuth),
			] as const);
			const fingerprint = (current: readonly [string, string]) =>
				createHash("sha256").update(JSON.stringify(current)).digest("hex");
			const credentials = await grant();
			const credential = fingerprint(credentials);
			if (answer !== undefined && answer.challenge.credential !== credential)
				throw new ProviderError("gmail-mcp", "send credentials changed — get a new form");
			const token = await mintMailAccessToken(deps, credentials);
			const id = randomUUID();
			const requestBody = JSON.stringify({
				jsonrpc: "2.0", id, method,
				params: {
					name, arguments: args, _meta: meta,
					...(answer === undefined ? {} : {
						requestState: answer.challenge.requestState,
						inputResponses: {
							approval_choice: { action: "accept", content: { approval_choice: answer.choice } },
						},
					}),
				},
			});
			if (fingerprint(await grant()) !== credential)
				throw new ProviderError("gmail-mcp", "send credentials changed — get a new form");
			authorize();
			const unclear = (reason: string): GmailMcpOutcome => {
				if (answer?.choice !== "DENY_ONCE") throw new AmbiguousSendError(reason, undefined);
				log.warn("gmail mcp denial reply unclear — a denial cannot send, treating as denied", { reason });
				return { kind: "denied" };
			};
			const started = performance.now();
			let data: unknown;
			try {
				const res = await fetch(deps.mcpEndpoint ?? endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						"MCP-Protocol-Version": protocolVersion,
						"Mcp-Method": method,
						"Mcp-Name": name,
					},
					body: requestBody,
					redirect: "error",
					signal: AbortSignal.timeout(15_000),
				});
				log.info("gmail mcp call", {
					phase: answer === undefined ? "initial" : "answer",
					status: res.status,
					ms: Math.round(performance.now() - started),
				});
				if (!res.ok) {
					await res.body?.cancel().catch(() => {});
					throw new ProviderError("gmail-mcp", `HTTP ${res.status}`, res.status);
				}
				data = await readRpc(res, id);
			} catch (err) {
				if (err instanceof ProviderError && err.httpStatus !== undefined &&
					err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408) throw err;
				return unclear("Gmail MCP response could not be read");
			}
			const parsed = resultEnvelope.safeParse(data);
			if (!parsed.success || parsed.data.id !== id) return unclear("Gmail MCP returned an invalid reply");
			const { error, result } = parsed.data;
			if (error !== undefined) {
				if (error.code === -32020) throw new ProviderError("gmail-mcp", "Header mismatch (-32020)");
				if ([-32021, -32600, -32601, -32602].includes(error.code))
					throw new ProviderError("gmail-mcp", `request refused (${error.code})`);
				return unclear(`Gmail MCP returned RPC error ${error.code}`);
			}
			if (result.resultType === "input_required") {
				const prompt = formResponse.safeParse(result);
				if (!prompt.success) throw new ProviderError("gmail-mcp", "unsupported approval form");
				const { message, requestedSchema } = prompt.data.inputRequests.approval_choice.params;
				const field = requestedSchema.properties.approval_choice;
				const choices = field.enum.flatMap((entry, i) => {
					const choice = gmailMailChoice.safeParse(entry);
					// oxlint-disable-next-line typescript/no-non-null-assertion -- the form schema refines enumNames to the same length as enum
					return choice.success ? [{ value: choice.data, label: field.enumNames[i]! }] : [];
				});
				if (choices.length !== 2) throw new ProviderError("gmail-mcp", "unsupported approval choices");
				return { kind: "form", challenge: {
					form: { title: field.title, message, choices },
					argumentsJson,
					requestState: prompt.data.requestState,
					credential,
				} };
			}
			const failure = toolError.safeParse(result);
			if (failure.success) {
				const google = failure.data._meta?.["google.com/error"];
				const denyText = "Action canceled. The user declined the confirmation request.";
				const blockText = "Action could not be completed. Your administrator has blocked third-party agents from performing this action.";
				if (google?.details?.some(({ reason }) => reason === "AdminPolicyBlock") ||
					failure.data.content.some(({ text }) => text === blockText))
					throw new ProviderError("gmail-mcp", "blocked by your Google Workspace admin policy");
				if (answer?.choice === "DENY_ONCE" || google?.details?.some(({ reason }) => reason === "UserDeniedAction") ||
					failure.data.content.some(({ text }) => text === denyText))
					return { kind: "denied" };
				const status = google?.status;
				if (status === "FAILED_PRECONDITION" || status === "PERMISSION_DENIED" || status === "INVALID_ARGUMENT")
					throw new ProviderError("gmail-mcp", `send rejected (${status})`);
				throw new AmbiguousSendError("Gmail MCP returned a tool error without a definitive send status", undefined);
			}
			const success = toolSuccess.safeParse(result);
			const sent = sentResponse.safeParse(success.success ? structuredSend(success.data) : undefined);
			if (!sent.success || answer?.choice === "DENY_ONCE")
				throw new AmbiguousSendError("Gmail MCP returned an unexpected send result", undefined);
			return { kind: "sent", ...sent.data };
		},
	};
}

async function readRpc(response: Response, id: string): Promise<unknown> {
	if (response.headers.get("content-type")?.split(";")[0]?.trim() !== "text/event-stream")
		return (await readJson("gmail-mcp", response)).data;
	if (response.body === null) throw new ProviderError("gmail-mcp", "empty event stream");
	await using owner = ownedReader(response.body.pipeThrough(new TextDecoderStream()));
	let buffer = "";
	let afterCr = false;
	for (;;) {
		const chunk = await owner.reader.read();
		const value: string = chunk.done ? "" : chunk.value;
		const raw: string = afterCr && value.startsWith("\n") ? value.slice(1) : value;
		if (value !== "") afterCr = raw === "" ? false : raw.endsWith("\r");
		buffer += raw.replace(/\r\n?/g, "\n");
		if (buffer.length > MAX_EVENT_STREAM_CHARS) throw new ProviderError("gmail-mcp", "event stream too large");
		for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const lines = block.split("\n").filter((line) => line === "data" || line.startsWith("data:"));
			const text = lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n");
			if (text === "") continue;
			const data: unknown = JSON.parse(text);
			if (typeof data === "object" && data !== null && "id" in data && data.id === id) return data;
		}
		if (chunk.done) throw new ProviderError("gmail-mcp", "event stream ended without a reply");
	}
}

function structuredSend(result: z.infer<typeof toolSuccess>): unknown {
	if (result.structuredContent !== undefined) return result.structuredContent;
	if (result.content === undefined) return undefined;
	try {
		return JSON.parse(result.content[0].text) as unknown;
	} catch {
		return undefined;
	}
}
