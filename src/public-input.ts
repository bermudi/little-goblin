import type { ConversationAccess } from "./sources.ts";
import { sha256 } from "./sources.ts";
import type { Message } from "./message.ts";
import { CONTEXT_PART } from "./message-context.ts";

export class PublicInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PublicInputError";
	}
}

export function publicBriefText(message: Message): string | null {
	if (message.role !== "user") return null;
	let text: string | null = null;
	for (const part of message.parts) {
		if (part.type === "text") {
			if (text !== null) return null;
			if (typeof part.text !== "string") return null;
			text = part.text;
		} else if (part.type !== CONTEXT_PART) {
			return null;
		}
	}
	return text;
}

type PublicAccess = Extract<ConversationAccess, { kind: "public" }>;

function briefHashMatches(message: Message, access: PublicAccess): boolean {
	const text = publicBriefText(message);
	return text !== null && sha256(text) === access.briefSha256;
}

export function checkPublicAdmission(
	entries: readonly { seq: number; message: Message }[],
	access: ConversationAccess,
	seq: number,
	messageId: string,
): void {
	if (access.kind !== "public" || !access.active || access.briefSeq !== seq) {
		throw new PublicInputError("public input is not the approved brief");
	}
	if (entries.length !== 1) {
		throw new PublicInputError("public input is not the approved brief");
	}
	const entry = entries[0]!;
	if (entry.seq !== seq || entry.message.id !== messageId) {
		throw new PublicInputError("public input is not the approved brief");
	}
	if (!briefHashMatches(entry.message, access)) {
		throw new PublicInputError("public input is not the approved brief");
	}
}

export function publicModelEntries(
	entries: readonly { seq: number; message: Message }[],
	access: ConversationAccess,
): { seq: number; message: Message }[] {
	if (access.kind !== "public" || !access.active || access.briefSeq === null) {
		throw new PublicInputError("public model input is not the approved brief alone");
	}
	if (entries.length === 0) {
		throw new PublicInputError("public model input is not the approved brief alone");
	}
	const brief = entries[0]!;
	if (brief.seq !== access.briefSeq || !briefHashMatches(brief.message, access)) {
		throw new PublicInputError("public model input is not the approved brief alone");
	}
	for (const entry of entries.slice(1)) {
		if (entry.message.role !== "assistant") {
			throw new PublicInputError("public model input is not the approved brief alone");
		}
	}
	const textPart = brief.message.parts.find((part) => part.type === "text")!;
	return [
		{ seq: brief.seq, message: { ...brief.message, parts: [textPart] } },
		...entries.slice(1),
	];
}
