import { z } from "zod";
import { APPROVAL_PART } from "./approval-part.ts";
import type { ApprovalPartKind } from "./approval-part.ts";
import { flatLine } from "./flat-line.ts";
import { HANDOVER_STOP_PART, handoverCard, handoverStopSchema } from "./handover-message.ts";
import { hasInlineParts, inlineChipLabel, proseOf } from "./inline-parts.ts";
import type { Message } from "./message.ts";
import { firedReminders } from "./tags.ts";
import { headOf } from "./text-head.ts";

const PREVIEW_CHARS = 200;

const unlandedSchema = z.object({
	unlanded: z.object({
		kind: z.enum(["failed", "aborted", "interrupted"]),
		failure: z.string().optional(),
		reply: z.array(z.unknown()).optional(),
	}),
});
const textPartSchema = z.object({ type: z.literal("text"), text: z.string() });
const attachmentSchema = z.object({
	path: z.string().optional().catch(undefined),
	filename: z.string().optional().catch(undefined),
	transcript: z.string().optional().catch(undefined),
});
const chipSchema = z.object({ title: z.string().optional(), name: z.string().optional() });
const approvalSchema = z.object({ kind: z.enum(["program", "mail", "bot", "action"]) });

const APPROVAL_WORDS: Record<ApprovalPartKind, string> = {
	program: "program",
	mail: "email",
	bot: "new bot",
	action: "action",
};

type Unlanded = z.infer<typeof unlandedSchema>["unlanded"];

function unlandedWords({ kind, failure, reply }: Unlanded): string {
	if (kind === "failed") return failure === undefined || failure === "" ? "Failed" : `Failed: ${failure}`;
	const streamed = (reply ?? []).flatMap((part) => textPartSchema.safeParse(part).data?.text ?? []).join("\n").trim();
	if (streamed !== "") return streamed;
	return kind === "aborted" ? "Stopped" : "Interrupted";
}

function handoverWords(message: Message): string | null {
	const card = handoverCard(message.parts);
	if (card !== null) {
		return card.direction === "sent" ? `Handover to ${card.to}: ${card.request}` : `Handover from ${card.from}: ${card.request}`;
	}
	const stop = message.parts.find((part) => part.type === HANDOVER_STOP_PART);
	const parsed = handoverStopSchema.safeParse(stop !== undefined && "data" in stop ? stop.data : null);
	return parsed.success ? parsed.data.question : null;
}

export function spokenWords(message: Message): string {
	const typed = hasInlineParts(message.parts)
		? proseOf(message.parts)
		: message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	const heard = message.parts.flatMap((part) =>
		part.type === "data-attachment" ? (attachmentSchema.safeParse(part.data).data?.transcript ?? []) : [],
	);
	return [typed, ...heard].join("\n").trim();
}

function carriedLabels(message: Message): string {
	return message.parts
		.flatMap((part) => {
			if (part.type === APPROVAL_PART && "data" in part) {
				const approval = approvalSchema.safeParse(part.data);
				return approval.success ? [`Approval request: ${APPROVAL_WORDS[approval.data.kind]}`] : [];
			}
			if (part.type === "data-attachment") {
				const file = attachmentSchema.safeParse(part.data).data;
				return [`[${inlineChipLabel("file", file?.filename ?? file?.path?.split("/").at(-1) ?? "")}]`];
			}
			if ((part.type === "data-note" || part.type === "data-skill") && "data" in part) {
				const kind = part.type === "data-note" ? "note" : "skill";
				const chip = chipSchema.safeParse(part.data).data;
				return [`[${inlineChipLabel(kind, chip?.title ?? chip?.name ?? "")}]`];
			}
			return [];
		})
		.join(" ");
}

function previewWords(message: Message): string {
	const reminders = firedReminders(message);
	if (reminders !== null) return reminders.map((reason) => `Reminder: ${reason}`).join(" · ");
	const unlanded = unlandedSchema.safeParse(message.metadata).data?.unlanded;
	if (unlanded !== undefined) return unlandedWords(unlanded);
	return handoverWords(message) ?? (spokenWords(message) || carriedLabels(message));
}

export function previewText(message: Message): string {
	return headOf(flatLine(previewWords(message)), PREVIEW_CHARS);
}
