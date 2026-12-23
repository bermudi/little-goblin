import { z } from "zod";
import { flatLine } from "./conversation-events.ts";
import type { Message } from "./message.ts";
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

type Unlanded = z.infer<typeof unlandedSchema>["unlanded"];

function unlandedWords({ kind, failure, reply }: Unlanded): string {
	if (kind === "failed") return failure === undefined || failure === "" ? "Failed" : `Failed: ${failure}`;
	const streamed = (reply ?? []).flatMap((part) => textPartSchema.safeParse(part).data?.text ?? []).join("\n").trim();
	if (streamed !== "") return streamed;
	return kind === "aborted" ? "Stopped" : "Interrupted";
}

export function previewText(message: Message, text: string): string {
	const unlanded = unlandedSchema.safeParse(message.metadata).data?.unlanded;
	const words = unlanded === undefined ? text : unlandedWords(unlanded);
	return headOf(flatLine(words), PREVIEW_CHARS);
}
