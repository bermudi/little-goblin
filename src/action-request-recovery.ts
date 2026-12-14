import type { openActionRequests } from "./action-requests.ts";
import type { ConversationStore } from "./conversation.ts";
import { log } from "./log.ts";
import { noticeMessage } from "./app-approvals.ts";

export function deliverActionRequestRecoveryNotices(
	requests: ReturnType<typeof openActionRequests>,
	store: Pick<ConversationStore, "get" | "history" | "append">,
): void {
	for (const request of requests.recoveryNotices()) {
		const message = `Approved action ${request.id} (${request.tool}) may or may not have run. Check before trying again.`;
		if (store.get(request.conversationId) === null) {
			requests.ackRecoveryNotice(request.id);
			continue;
		}
		const alreadyNotified = JSON.stringify(store.history(request.conversationId)).includes(message);
		try {
			if (!alreadyNotified) store.append(request.conversationId, [noticeMessage(message)]);
			requests.ackRecoveryNotice(request.id);
		} catch (err) {
			log.warn("action request recovery notice failed", err, {
				request: request.id,
				conversation: request.conversationId,
				tool: request.tool,
			});
		}
	}
}
