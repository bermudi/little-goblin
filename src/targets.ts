
import type { Conversation } from "./conversation-read.ts";
import { appIdOf, channelOf, formatAddress, parseAddress } from "./conversation-address.ts";

export type ConversationTarget = string;
export type DecisionActor = string;
export const APP_ACTOR: DecisionActor = "app";
export const telegramActor = (userId: number): DecisionActor => `telegram:${userId}`;

export function telegramTarget(chatId: number, threadId: number | null): ConversationTarget {
	return formatAddress(
		threadId === null ? { kind: "dm", chatId } : { kind: "topic", chatId, threadId },
	);
}

export function targetOf(conv: Conversation): ConversationTarget {
	if (channelOf(conv.id) === "app") return conv.id;
	if (conv.threadId === null) return formatAddress({ kind: "dm", chatId: conv.chatId });
	return formatAddress({ kind: "topic", chatId: conv.chatId, threadId: conv.threadId });
}

export function isOperatorChat(
	conv: Pick<Conversation, "id" | "persona" | "agentType" | "parentId">,
	operators: readonly number[],
): boolean {
	if (conv.persona !== "personal" || conv.agentType !== null || conv.parentId !== null) return false;
	const address = parseAddress(conv.id);
	if (address === null || address.kind === "guest") return false;
	return address.kind === "app" || operators.includes(address.chatId);
}

export function telegramAddressOf(target: ConversationTarget): {
	chatId: number;
	threadId: number | null;
} | null {
	const parsed = parseAddress(target);
	if (parsed?.kind === "dm") return { chatId: parsed.chatId, threadId: null };
	if (parsed?.kind === "topic") return { chatId: parsed.chatId, threadId: parsed.threadId };
	return null;
}

export function appConversationOf(target: ConversationTarget): string | null {
	return appIdOf(target) === null ? null : target;
}

export function validTarget(target: unknown): target is ConversationTarget {
	if (typeof target !== "string") return false;
	const parsed = parseAddress(target);
	return parsed?.kind === "app" || parsed?.kind === "dm" || parsed?.kind === "topic" ? true : false;
}

