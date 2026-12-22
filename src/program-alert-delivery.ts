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

export function deliverProgramAlerts(deps: AlertDelivery): void {
	let changed: string | undefined;
	const bells: { conversationId: string; bell: AlertBell }[] = [];
	const config = deps.config();
	flushProgramAlerts(
		deps.store.db,
		(text, outside, report) => {
			const conversation = deps.store.currentAppRoll() ?? deps.store.rollApp(config);
			deps.store.append(conversation.id, [noticeMessage(text, report ? { botReport: true } : undefined)]);
			if (outside !== null) deps.sources.markConversation(conversation.id, outside);
			changed = conversation.id;
		},
		config.publicUrl || undefined,
		(bell) => {
			if (changed !== undefined) bells.push({ conversationId: changed, bell });
		},
	);
	if (changed !== undefined) deps.emitHistory(changed);
	for (const { conversationId, bell } of bells) {
		deps.push.notifyNotice(conversationId, { key: `program-run:${bell.runId}`, body: bell.body }).catch((err: unknown) => {
			log.warn("scheduled alert push failed", err, { runId: bell.runId });
		});
	}
}
