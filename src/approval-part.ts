export const APPROVAL_PART = "data-approval";
export type ApprovalPartKind = "program" | "mail" | "bot" | "action";

export interface ApprovalPartData {
	kind: ApprovalPartKind;
	id: number;
}
