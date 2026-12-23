// App presentation for shared approvals. The durable transcript carries
// a typed marker only; the authenticated approvals API supplies the
// complete proposal/draft when the card renders. Decisions still route
// through the shared owners — this module never decides.

import { randomUUID } from "node:crypto";
import type { Message } from "./message.ts";
import type { ConversationStore } from "./conversation.ts";
import type { MailApprovalLane } from "./mail-approval.ts";
import type { OutboxEntry } from "./mail-outbox.ts";
import type { ProgramProposal } from "./program-proposals.ts";
import { appConversationOf } from "./targets.ts";
import { APPROVAL_PART } from "./approval-part.ts";
import type { ApprovalPartKind } from "./approval-part.ts";

export { APPROVAL_PART, type ApprovalPartData, type ApprovalPartKind } from "./approval-part.ts";

function approvalMessage(kind: ApprovalPartKind, id: number): Message {
	return {
		id: randomUUID(),
		role: "system",
		parts: [{ type: APPROVAL_PART, data: { kind, id } }],
	};
}

export function noticeMessage(text: string, metadata?: Message["metadata"]): Message {
	return {
		id: randomUUID(),
		role: "system",
		parts: [{ type: "text", text }],
		...(metadata === undefined ? {} : { metadata }),
	};
}

export function presentProgramApproval(
	store: Pick<ConversationStore, "append" | "get" | "appRollDestination">,
	proposal: ProgramProposal,
): void {
	const asked = appConversationOf(proposal.target);
	const conversationId = asked === null ? null : store.appRollDestination(asked);
	if (conversationId === null || store.get(conversationId) === null) {
		throw new Error(`proposal ${proposal.id} is not addressed to an app conversation`);
	}
	store.append(conversationId, [approvalMessage("program", proposal.id)]);
}

export function presentBotApproval(
	store: Pick<ConversationStore, "append" | "get">,
	proposal: { id: number; conversationId: string },
): void {
	if (store.get(proposal.conversationId) === null) {
		throw new Error(`bot proposal ${proposal.id} is addressed to a missing conversation`);
	}
	store.append(proposal.conversationId, [approvalMessage("bot", proposal.id)]);
}

export function presentActionRequest(
	store: Pick<ConversationStore, "append" | "get">,
	request: { id: number; conversationId: string },
): void {
	if (store.get(request.conversationId) === null) {
		throw new Error(`action request ${request.id} is addressed to a missing conversation`);
	}
	store.append(request.conversationId, [approvalMessage("action", request.id)]);
}

export function makeAppMailLane(
	store: Pick<ConversationStore, "append" | "get">,
	changed?: (conversationId: string) => void,
): MailApprovalLane {
	const append = (row: OutboxEntry, message: Message): void => {
		const conversationId = appConversationOf(row.target);
		if (conversationId === null || store.get(conversationId) === null) {
			throw new Error(`mail draft ${row.id} is not addressed to an app conversation`);
		}
		store.append(conversationId, [message]);
		changed?.(conversationId);
	};
	return {
		async present(row) {
			append(row, approvalMessage("mail", row.id));
			return { kind: "posted", messageId: null, surface: "the app" };
		},
		async notice(row, text) {
			append(row, noticeMessage(text));
		},
		async settle(row, text) {
			append(row, noticeMessage(text));
		},
		async strip() {},
	};
}
