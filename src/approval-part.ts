import type { Message } from "./message.ts";

export const APPROVAL_PART = "data-approval";
export type ApprovalPartKind = "program" | "mail" | "bot" | "action";

export interface ApprovalPartData {
	kind: ApprovalPartKind;
	id: number;
}

export function approvalMessage(kind: ApprovalPartKind, id: number): Message {
	return {
		id: crypto.randomUUID(),
		role: "system",
		parts: [{ type: APPROVAL_PART, data: { kind, id } satisfies ApprovalPartData }],
	};
}
