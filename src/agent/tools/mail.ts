import { z } from "zod";
import type { WaitingDraft } from "../../mail-approval.ts";
import { defineTool } from "../../tool.ts";

const addressSchema = z.email().max(320);

// Line-break rejection survives encoder refactors — header injection stays closed.
const subjectSchema = z
	.string()
	.max(500)
	.refine((s) => !/[\r\n]/.test(s), { message: "subject must not contain line breaks" });

export interface MailDraftInput {
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	replyToId?: string;
	replaces?: number;
}

export interface MailToolDeps {
	requestDraft(
		input: MailDraftInput,
	): Promise<{ queued: number; status: string } | { error: string }>;
	withdrawDraft(id: number): Promise<{ cancelled: number; status: string } | { error: string }>;
	waitingDrafts(): { drafts: WaitingDraft[] };
}

const sendSchema = z.object({
	action: z.literal("send"),
	to: z.array(addressSchema).min(1).max(10),
	cc: z.array(addressSchema).max(10).optional(),
	subject: subjectSchema.optional(),
	body: z.string().min(1).max(200_000),
	replyToId: z.string().min(1).max(256).optional(),
	replaces: z.number().int().positive().optional(),
});

const cancelSchema = z.object({
	action: z.literal("cancel"),
	id: z.number().int().positive(),
});

const waitingSchema = z.object({ action: z.literal("waiting") });

const actionSchema = z.discriminatedUnion("action", [sendSchema, cancelSchema, waitingSchema]);

export const mailInputSchema = z
	.object({
		action: z.enum(["send", "cancel", "waiting"]),
		id: cancelSchema.shape.id.optional(),
		to: sendSchema.shape.to.optional(),
		cc: sendSchema.shape.cc,
		subject: sendSchema.shape.subject,
		body: sendSchema.shape.body.optional(),
		replyToId: sendSchema.shape.replyToId,
		replaces: sendSchema.shape.replaces,
	})
	.superRefine((value, ctx) => {
		const result = actionSchema.safeParse(value);
		if (!result.success)
			for (const issue of result.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
			}
	});

export const mailTool = (deps: MailToolDeps) =>
	defineTool({
		description:
			"Draft a mail for the operator to send. Send never sends directly: it queues a draft, and the operator gets a card with a Send button. The result tells you it is awaiting approval, and you wait for the operator instead of announcing a sent mail. The queued number in the result is the draft's number. To change a draft that is still waiting, send the new version with that number in replaces: the old draft is cancelled and the new one waits for approval. When the operator no longer wants it, use cancel with that number as id. Use waiting to see the drafts that still wait for the operator, with their numbers. Never guess a number.",
		input: mailInputSchema,
		execute: async (raw) => {
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const where =
					issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
				return {
					error: `invalid arguments — ${where}${issue?.message ?? "does not match any action"}`,
				};
			}
			const input = parsed.data;
			if (input.action === "cancel") return deps.withdrawDraft(input.id);
			if (input.action === "waiting") return deps.waitingDrafts();
			return deps.requestDraft({
				to: input.to,
				...(input.cc !== undefined ? { cc: input.cc } : {}),
				subject: input.subject ?? "",
				body: input.body,
				...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
				...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
			});
		},
	});
