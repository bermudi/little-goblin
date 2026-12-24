import { headOf } from "../../src/text-head.ts";
import type { AppConversationList } from "../../src/http/app-wire.ts";
import { flatLine, flatTitle } from "./flatText.ts";
import { useLive } from "./useLive.tsx";

export function ChatName({ target }: { target: string }) {
	return <>{chatName(useLive("conversations").data, target)}</>;
}

function chatName(list: AppConversationList | null, target: string): string {
	if (!target.startsWith("app/")) return "Telegram";
	if (list === null) return "a chat";
	if (list.rolling.chain.some((chat) => chat.id === target)) return "Little Goblin";
	const bot = list.bots.find((item) =>
		item.mainConversationId === target || item.previousMainConversationIds?.includes(target) === true);
	if (bot !== undefined) return bot.name;
	const chat = list.conversations.find((item) => item.id === target);
	if (chat === undefined) return "another chat";
	return flatTitle(chat.title) ?? (headOf(flatLine(chat.preview), 60) || "an untitled chat");
}
