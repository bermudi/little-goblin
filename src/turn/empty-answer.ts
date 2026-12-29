import { randomUUID } from "node:crypto";
import { z } from "zod";
import { artifactOf, presentationsOf } from "../agent/tools/artifact-schema.ts";
import type { Conversation } from "../conversation-read.ts";
import { HANDOVER_PART } from "../handover-message.ts";
import type { Message, MessagePart } from "../message.ts";

export const EMPTY_ANSWER_TEXT = "The model returned nothing. Send again or switch models.";

const noticeSchema = z.object({ goblinNotice: z.literal("empty-answer") });
const programSchema = z.object({ goblinOrigin: z.literal("program") });
const failedSchema = z.object({ error: z.unknown().refine((error) => error !== undefined) });
const openSchema = z.object({ action: z.literal("open") });
const reachedOperatorSchemas = new Map<string, z.ZodType>([
	["mail", z.object({ queued: z.number() })],
	[
		"program",
		z.union([
			z.object({ proposal: z.object({ state: z.literal("pending") }) }),
			z.object({ url_sent: z.literal(true) }),
		]),
	],
]);

const CARD_PARTS = new Set<string>(["file", "data-attachment", "data-approval", HANDOVER_PART]);
const SPEAKING_TOOLS = new Set(["generate_image", "post", "request_secret", "send_file", "shape", "speak", "ui"]);

export function isEmptyAnswerNotice(message: Message): boolean {
	return message.role === "system" && noticeSchema.safeParse(message.metadata).success;
}

function toolAnswers(part: MessagePart): boolean {
	if (!("state" in part) || part.state !== "output-available") return false;
	if (failedSchema.safeParse(part.output).success) return false;
	const name = part.type === "dynamic-tool" ? part.toolName : part.type.slice("tool-".length);
	if (SPEAKING_TOOLS.has(name)) return true;
	if (name === "ask") return openSchema.safeParse(part.input).success;
	if (reachedOperatorSchemas.get(name)?.safeParse(part.output).success === true) return true;
	return artifactOf(part.output) !== null || presentationsOf(part.output).length > 0;
}

function partAnswers(part: MessagePart): boolean {
	if (part.type === "text") return part.text.trim() !== "";
	return CARD_PARTS.has(part.type) || toolAnswers(part);
}

export function emptyAnswerNotice(input: {
	conv: Conversation;
	members: readonly { message: Message }[];
	replies: readonly (Message | null)[];
	added: () => readonly Message[];
}): Message | null {
	const { conv } = input;
	if (conv.agentType !== null || conv.persona === "guest") return null;
	if (
		conv.programRunId !== null &&
		input.members.every((member) => programSchema.safeParse(member.message.metadata).success)
	) {
		return null;
	}
	const answered =
		input.replies.some((reply) => reply?.parts.some(partAnswers) === true) ||
		input.added().some((message) => message.role !== "user" && message.parts.some((part) => CARD_PARTS.has(part.type)));
	if (answered) return null;
	return {
		id: randomUUID(),
		role: "system",
		parts: [{ type: "text", text: EMPTY_ANSWER_TEXT }],
		metadata: { goblinNotice: "empty-answer" },
	};
}
