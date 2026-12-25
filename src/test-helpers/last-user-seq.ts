import type { ConversationStore } from "../conversation.ts";

export function lastUserSeq(store: ConversationStore, id: string): number | null {
	return store.lastEntry(id, "user")?.seq ?? null;
}
