import type { ConversationStore } from "../conversation.ts";
import { EMPTY_ANSWER_TEXT, isEmptyAnswerNotice } from "./empty-answer.ts";

export interface CompletedRing {
	key: string;
	body: string;
	seq: number;
}

export function completedRing(
	store: Pick<ConversationStore, "lastEntry" | "lastSeq">,
	conversationId: string,
	origin: "foreground" | "background",
): CompletedRing {
	const reply = store.lastEntry(conversationId, "assistant");
	const system = store.lastEntry(conversationId, "system");
	const unanswered =
		system !== null && isEmptyAnswerNotice(system.message) && system.seq > (reply?.seq ?? 0) ? system : null;
	const seq = (unanswered ?? reply)?.seq ?? store.lastSeq(conversationId) ?? 0;
	return {
		key: `completed:${conversationId}:${seq}`,
		body:
			unanswered !== null
				? EMPTY_ANSWER_TEXT
				: origin === "foreground"
					? "Your reply is ready"
					: "A background turn finished",
		seq,
	};
}
