import type { BotId } from "./bots.ts";
import type { ConversationStore } from "./conversation.ts";

export function programBotId(
	store: Pick<ConversationStore, "appRollDestination" | "bots">,
	target: string,
): BotId | null {
	return store.bots.membership(store.appRollDestination(target))?.botId ?? null;
}
