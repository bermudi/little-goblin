import { noticeMessage } from "./app-approvals.ts";
import type { Config } from "./config-schema.ts";
import type { ConversationStore } from "./conversation.ts";
import { mainChatId } from "./program-alert-delivery.ts";
import { programRunHomeChat } from "./program-alerts.ts";
import type { ReminderDelivery } from "./reminders.ts";
import type { SourceStore } from "./sources.ts";

export interface ReminderChatDeps {
	store: Pick<ConversationStore, "db" | "get" | "appRollDestination" | "isAppRoll" | "currentAppRoll" | "rollApp">;
	config: () => Config;
}

export function programRunChat(deps: ReminderChatDeps, runId: number): string {
	return programRunHomeChat(deps.store.db, runId) ?? mainChatId(deps.store, deps.config());
}

export function reminderChat(deps: ReminderChatDeps, conversationId: string): string | null {
	const target = deps.store.appRollDestination(conversationId);
	const conversation = deps.store.get(target);
	if (conversation === null) return null;
	if (conversation.programRunId !== null) return programRunChat(deps, conversation.programRunId);
	if (conversation.archivedAt !== null && !deps.store.isAppRoll(target)) {
		return mainChatId(deps.store, deps.config());
	}
	return target;
}

export function reminderDelivery(
	deps: ReminderChatDeps & { store: Pick<ConversationStore, "append">; sources: Pick<SourceStore, "markConversation"> },
): ReminderDelivery {
	return {
		chatFor: (id) => reminderChat(deps, id),
		append: (id, text, outsideOrigins) => {
			deps.store.append(id, [noticeMessage(text)]);
			if (outsideOrigins !== null) deps.sources.markConversation(id, ["reminder", ...outsideOrigins]);
		},
	};
}
