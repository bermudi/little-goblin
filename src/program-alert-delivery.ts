import { noticeMessage } from "./app-approvals.ts";
import type { AppPush } from "./app-push.ts";
import type { Config } from "./config-schema.ts";
import type { ConversationStore } from "./conversation.ts";
import { log } from "./log.ts";
import { flushProgramAlerts } from "./program-alerts.ts";
import type { AlertBell } from "./program-alerts.ts";
import type { SourceStore } from "./sources.ts";

export interface AlertDelivery {
	store: Pick<ConversationStore, "db" | "append" | "currentAppRoll" | "rollApp">;
	sources: Pick<SourceStore, "markConversation">;
	config: () => Config;
	emitHistory: (conversationId: string) => void;
	push: Pick<AppPush, "notifyNotice">;
}

export function mainChatId(store: Pick<ConversationStore, "currentAppRoll" | "rollApp">, config: Config): string {
	return (store.currentAppRoll() ?? store.rollApp(config)).id;
}

export function deliverProgramAlerts(deps: AlertDelivery): void {
	const changed = new Set<string>();
	const bells: { conversationId: string; bell: AlertBell }[] = [];
	let last: string | undefined;
	const config = deps.config();
	flushProgramAlerts(
		deps.store.db,
		(text, outside, report, home) => {
			const conversation = home ?? mainChatId(deps.store, config);
			deps.store.append(conversation, [noticeMessage(text, report ? { botReport: true } : undefined)]);
			if (outside !== null) deps.sources.markConversation(conversation, outside);
			changed.add(conversation);
			last = conversation;
			log.info("scheduled notice written", { conversation, ownChat: home !== null });
		},
		config.publicUrl || undefined,
		(bell) => {
			if (last !== undefined) bells.push({ conversationId: last, bell });
		},
	);
	for (const conversationId of changed) deps.emitHistory(conversationId);
	for (const { conversationId, bell } of bells) {
		deps.push.notifyNotice(conversationId, { key: `program-run:${bell.runId}`, body: bell.body }).catch((err: unknown) => {
			log.warn("scheduled alert push failed", err, { runId: bell.runId });
		});
	}
}
