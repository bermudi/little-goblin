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

function approvedText(message: Message, access: PublicAccess): string | null {
	const text = publicBriefText(message);
	return text !== null && sha256(text) === access.briefSha256 ? text : null;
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
	const entry = entries[0];
	if (entries.length !== 1 || entry === undefined) {
		throw new PublicInputError("public input is not the approved brief");
	}
	if (entry.seq !== seq || entry.message.id !== messageId) {
		throw new PublicInputError("public input is not the approved brief");
	}
	if (approvedText(entry.message, access) === null) {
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
	const brief = entries[0];
	if (brief === undefined || brief.seq !== access.briefSeq) {
		throw new PublicInputError("public model input is not the approved brief alone");
	}
	const text = approvedText(brief.message, access);
	if (text === null) {
		throw new PublicInputError("public model input is not the approved brief alone");
	}
	for (const entry of entries.slice(1)) {
		if (entry.message.role !== "assistant") {
			throw new PublicInputError("public model input is not the approved brief alone");
		}
	}
	return [
		{ seq: brief.seq, message: { id: brief.message.id, role: "user", parts: [{ type: "text", text }] } },
		...entries.slice(1),
	];
}
