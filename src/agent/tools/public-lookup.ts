import type { ActionRequest } from "../../action-requests.ts";
import { channelOf } from "../../conversation-address.ts";
import type { Conversation } from "../../conversation-read.ts";
import { log } from "../../log.ts";
import { parsePublicLookupArgs, publicLookupArgs } from "../../public-brief.ts";
import { defineTool } from "../../tool.ts";
import type { Tool } from "../../tool.ts";

export const PUBLIC_LOOKUP_TOOL = "public_lookup";

export interface PublicLookupDeps {
	spawnPublic(parent: Conversation, brief: string): Promise<{ child: { conversationId: string }; queued: boolean; spawnError?: string }>;
	actionRequest(id: number): Pick<ActionRequest, "conversationId" | "tool" | "state" | "epoch" | "args" | "key"> | null;
	epochOf(conversationId: string): number | null;
}

export type PublicLookupHintState = "mounted" | "withheld" | "unavailable";

function isEligible(conv: Pick<Conversation, "id" | "persona" | "agentType" | "parentId">): boolean {
	return (
		channelOf(conv.id) === "app" &&
		conv.persona === "personal" &&
		conv.agentType === null &&
		conv.parentId === null
	);
}

export function publicLookupTool(deps: PublicLookupDeps, conv: Conversation): Tool {
	const refuse = (reason: string, toolCallId: string): { error: string } => {
		log.warn("public lookup refused", { conversation: conv.id, toolCallId, reason });
		return { error: reason };
	};
	const approvalError = "public_lookup runs only after the operator approves it in the app";
	return defineTool({
		description:
			"Ask the operator to approve a public web lookup. Write a short brief with only the public facts the lookup needs, for example a paper's title and authors or a repository name read from a screenshot. Never put private details, people's private data, file paths or other chat content in it. The operator sees and approves this exact text in the app; nothing is sent before that. After approval a separate helper that sees only the brief can run several public searches and page reads, and its sourced findings come back to this chat as outside evidence. Use it when fetch, search or the agent tool are refused for a web lookup. One request per turn; stop after calling it.",
		input: publicLookupArgs,
		execute: async (rawInput, options) => {
			const parsed = parsePublicLookupArgs(rawInput);
			if (!parsed.ok) return refuse(parsed.reason, options.toolCallId);
			return refuse(approvalError, options.toolCallId);
		},
		executeApproved: async (rawInput, approval, options) => {
			const parsed = parsePublicLookupArgs(rawInput);
			if (!parsed.ok) return refuse(parsed.reason, options.toolCallId);
			const row = deps.actionRequest(approval.requestId);
			const rowParsed = row === null ? null : parsePublicLookupArgs(row.args);
			if (
				row === null ||
				rowParsed === null ||
				!rowParsed.ok ||
				row.state !== "running" ||
				row.key !== approval.key ||
				row.tool !== PUBLIC_LOOKUP_TOOL ||
				row.conversationId !== conv.id ||
				row.conversationId !== approval.conversationId ||
				rowParsed.brief !== parsed.brief
			) {
				return refuse(approvalError, options.toolCallId);
			}
			if (!isEligible(conv)) {
				return refuse("public_lookup runs only in an app chat", options.toolCallId);
			}
			if (deps.epochOf(conv.id) !== approval.epoch) {
				return refuse("the chat changed since approval; nothing ran", options.toolCallId);
			}
			const spawned = await deps.spawnPublic(conv, parsed.brief);
			if (spawned.spawnError !== undefined) return refuse(spawned.spawnError, options.toolCallId);
			log.info("public lookup started", {
				conversation: conv.id,
				child: spawned.child.conversationId,
				queued: spawned.queued,
			});
			return {
				started: spawned.child.conversationId,
				queued: spawned.queued,
				note: "Public lookup started. Its findings will arrive in this chat.",
			};
		},
	});
}

export function publicLookupRefusalHint(input: {
	tool: string;
	input: unknown;
	state: PublicLookupHintState;
	conv: Pick<Conversation, "id" | "persona" | "agentType" | "parentId">;
}): string | null {
	const { tool, conv, state } = input;
	const action =
		input.input !== null && typeof input.input === "object" && "action" in input.input
			? input.input.action
			: undefined;
	const wantsPublic =
		tool === "fetch" || tool === "search" || (tool === "agent" && action === "spawn");
	if (!wantsPublic) return null;
	if (state === "mounted") {
		return "For public sources, call public_lookup with a short brief of public facts only; the operator approves that exact text in the app before anything is sent.";
	}
	if (state === "withheld") {
		return "This chat started before public_lookup existed. Ask the operator to start a New conversation and repeat the request there to use it.";
	}
	if (isEligible(conv)) {
		return "public_lookup is not available on this Goblin, so no public lookup can be done here. Tell the operator.";
	}
	if (conv.agentType !== null) {
		return "Report that a public web lookup is needed; Goblin can ask the operator to approve one.";
	}
	return "Public lookups are available only in the app.";
}
