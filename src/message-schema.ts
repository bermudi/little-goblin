import { z } from "zod";

const text = z.string();
const textFields = z.looseObject({ text });
const mediaFields = z.looseObject({ mediaType: text, url: text });
const toolFields = z.looseObject({
	toolCallId: text,
	state: z.enum([
		"input-streaming",
		"input-available",
		"approval-requested",
		"approval-responded",
		"output-available",
		"output-error",
		"output-denied",
	]),
});
const failedToolFields = z.looseObject({ errorText: text });
const approvalToolFields = z.looseObject({ approval: z.looseObject({ id: text }) });

export const messagePartSchema: z.ZodType<{ type: string; [field: string]: unknown }> = z
	.looseObject({ type: z.string() })
	.superRefine((part, ctx) => {
		for (const fields of fieldsOf(part)) {
			const checked = fields.safeParse(part);
			if (checked.success) continue;
			for (const issue of checked.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: `${part.type} part: ${issue.message}` });
			}
		}
	});

const namedFields = new Map<string, z.ZodType>([
	["text", textFields],
	["reasoning", textFields],
	["file", mediaFields],
	["reasoning-file", mediaFields],
	["custom", z.looseObject({ kind: text })],
	["source-url", z.looseObject({ sourceId: text, url: text })],
	["source-document", z.looseObject({ sourceId: text, mediaType: text, title: text })],
	["steering-message", z.looseObject({ id: text, parts: z.array(messagePartSchema) })],
]);

function fieldsOf(part: { type: string; state?: unknown }): z.ZodType[] {
	const named = namedFields.get(part.type);
	if (named !== undefined) return [named];
	const dynamic = part.type === "dynamic-tool";
	if (!dynamic && !part.type.startsWith("tool-")) return [];
	const fields: z.ZodType[] = [toolFields];
	if (dynamic) fields.push(z.looseObject({ toolName: text }));
	if (part.state === "output-error") fields.push(failedToolFields);
	if (part.state === "approval-requested" || part.state === "approval-responded") fields.push(approvalToolFields);
	return fields;
}
