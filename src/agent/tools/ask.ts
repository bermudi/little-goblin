import { z } from "zod";
import { defineTool } from "../../tool.ts";
import type { Asks } from "../../asks.ts";

const baseFields = {
	action: z.enum(["open", "list", "close"]),
	question: z.string().optional(),
	options: z.array(z.string()).optional(),
	id: z.number().int().positive().optional(),
};

const refineAsk = (
	input: { action: "open" | "list" | "close"; question?: string | undefined; id?: number | undefined },
	ctx: z.RefinementCtx,
) => {
	if (input.action === "open" && input.question === undefined) {
		ctx.addIssue({ code: "custom", path: ["question"], message: "open needs a question" });
	}
	if (input.action === "close" && input.id === undefined) {
		ctx.addIssue({ code: "custom", path: ["id"], message: "close needs an id" });
	}
};

const schema = z.object({ ...baseFields, context: z.string().optional() }).strict().superRefine(refineAsk);
const legacySchema = z.object(baseFields).strict().superRefine(refineAsk);

const LEGACY_ASK_DESCRIPTION = `Ask the operator a question that waits for an answer. The app shows it as a card in this chat, with up to four buttons if you give options, and marks the chat in the chat list as needing the operator until the question is closed. A button tap sends "[ask] <question> → <label>" as the operator's message and closes the question; the operator can also close it with "No answer needed". action "open" asks; "list" shows the open questions of this chat (in the Rolling chat, of every roll); "close" closes one by id — close a question once the operator has answered it in their own words. Only the app shows questions.`;
const ASK_DESCRIPTION = `Ask the operator a question that waits for an answer. The app shows it as a card in this chat: context as a quiet line, then the question, then up to four buttons if you give options, and a box for a typed answer. The operator may open the card days later and read nothing else, so the card must make sense alone, with no shorthand from your notes. context, at most 400 characters, says in one or two plain sentences what this is about and why the question comes now, such as what the operator said and when. question is one short question that names its subject without repeating the context. Each option is a button label of a few words, at most 80 characters, that says what happens if it is tapped; put any detail in context. The chat list marks the chat as needing the operator until the question is closed. A button tap or a typed answer sends "[ask] <question> → <answer>" as the operator's message and closes the question. The operator can also close it with "No answer needed"; you are told on your next turn in this chat. action "open" asks; "list" shows the open questions of this chat (in the Rolling chat, of every roll); "close" closes one by id — close a question once the operator has answered it in their own words. Only the app shows questions.`;

export interface AskToolDeps {
	asks: Pick<Asks, "open" | "listOpen" | "close">;
	conversationId: string;
	legacyDeclaration?: boolean;
}

export function askTool(deps: AskToolDeps) {
	const activeSchema: z.ZodType<z.infer<typeof schema>> = deps.legacyDeclaration ? legacySchema : schema;
	return defineTool({
		description: deps.legacyDeclaration ? LEGACY_ASK_DESCRIPTION : ASK_DESCRIPTION,
		input: activeSchema,
		execute: (input) => {
			const parsed = activeSchema.parse(input);
			if (parsed.action === "list") {
				return { questions: deps.asks.listOpen(deps.conversationId) };
			}
			if (parsed.action === "close") {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine rejects a close without an id at parse time above
				const result = deps.asks.close(parsed.id!, "goblin", deps.conversationId);
				if (result === "closed") return { closed: true };
				if (result === "already") return { closed: false, note: "already closed" };
				if (result === "operator-only") return { error: "only the operator can close this question, from its card" };
				return { error: result === "missing" ? "question not found" : "question is outside this chat" };
			}
			const result = deps.asks.open({
				conversationId: deps.conversationId,
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine rejects an open without a question at parse time above
				question: parsed.question!,
				...(parsed.options !== undefined ? { options: parsed.options } : {}),
				...(parsed.context !== undefined ? { context: parsed.context } : {}),
			});
			return "error" in result ? result : { id: result.id };
		},
	});
}
