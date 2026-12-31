import type { Api } from "grammy";
import type { Conversation } from "../conversation-read.ts";
import type { TurnDone } from "../turn/sink.ts";
import { log } from "../log.ts";
import { tailOf } from "../text-head.ts";
import { TelegramTimeoutError, withTimeout } from "./deadline.ts";
import {
	isAmbiguousDeliveryError,
	isNotModifiedError,
	isPremiumGateError,
} from "./delivery-errors.ts";
import { embedsRemoteMedia } from "./rich-text.ts";
import {
	disableMessageEffects,
	isPrivateDmAddress,
	messageEffectsUsable,
	REASONING_BLOCK_OVERHEAD,
	RICH_LIMIT,
	SALUTE_EFFECT_ID,
} from "./delivery-text.ts";

export type RichOutcome = "landed" | "empty" | "uncertain" | "fenced" | "plain";

export interface RichDeliveryCtx {
	api: Api;
	conv: Conversation;
	enqueue(fn: () => Promise<void>): void;
	settled(): Promise<void>;
	mayDeliver(): boolean;
	richMode(): boolean;
	setRichMode(value: boolean): void;
	rendered(): string;
	replyTo(): number | undefined;
	notifyUncertain(): Promise<void>;
	markUncertain(error: unknown, kind: string): void;
	buildKeyboard(): Array<Array<{ text: string; callback_data: string }>> | null;
	recordRichDelivery(messageId: number): void;
}

const REASONING_LIVE_CHARS = 3500;

export function makeRichDelivery(
	ctx: RichDeliveryCtx,
	opts: { reasoning?: boolean },
): {
	flushReasoning(): void;
	closeReasoning(): void;
	hasReasoning(): boolean;
	onReasoningDelta(delta: string): boolean;
	retractReasoning(length: number): void;
	finalize(done: TurnDone): Promise<RichOutcome>;
} {
	const { api, conv } = ctx;
	const reasoningOn = opts.reasoning === true && conv.persona !== "guest";
	let reasoningText = "";
	let reasoningId: number | null = null;
	let reasoningShown = "";
	let reasoningQueued: string | null = null;
	let reasoningLost = false;
	let reasoningClosed = false;

	function hasReasoning(): boolean {
		return reasoningText !== "";
	}

	function onReasoningDelta(delta: string): boolean {
		if (!ctx.richMode() || !reasoningOn) return false;
		reasoningText += delta;
		return true;
	}

	function retractReasoning(length: number): void {
		reasoningText = reasoningText.slice(0, Math.max(0, reasoningText.length - length));
	}

	function reasoningDisplay(): string {
		if (reasoningText === "") return "";
		const tail =
			reasoningText.length > REASONING_LIVE_CHARS
				? `…${tailOf(reasoningText, REASONING_LIVE_CHARS)}`
				: reasoningText;
		return `💭 ${tail}`;
	}

	function deleteReasoningPreview(messageId: number): void {
		ctx.enqueue(async () => {
			try {
				await withTimeout(api.deleteMessage(conv.chatId, messageId), "deleteMessage");
				log.info("live preview removed", { conversation: conv.id, count: 1 });
			} catch (err) {
				log.warn("live preview delete failed", err, {
					conversation: conv.id,
					message: messageId,
				});
			}
		});
	}

	function flushReasoning(): void {
		if (!reasoningOn || !ctx.richMode()) return;
		if (reasoningClosed || reasoningLost) return;
		const out = reasoningDisplay();
		if (out === "") return;
		if (reasoningId === null) {
			reasoningId = -2;
			reasoningQueued = out;
			ctx.enqueue(async () => {
				if (reasoningClosed || reasoningLost || !ctx.mayDeliver()) {
					reasoningId = null;
					reasoningQueued = null;
					return;
				}
				const raw = api.sendMessage(conv.chatId, out, {
					...(conv.threadId !== null ? { message_thread_id: conv.threadId } : {}),
					disable_notification: true,
					link_preview_options: { is_disabled: true },
				});
				try {
					const sent = await withTimeout(raw, "sendMessage");
					reasoningId = sent.message_id;
					reasoningShown = out;
					reasoningQueued = null;
					log.debug("reasoning preview sent", {
						conversation: conv.id,
						message: sent.message_id,
					});
				} catch (err) {
					reasoningId = null;
					reasoningQueued = null;
					if (isAmbiguousDeliveryError(err)) {
						reasoningLost = true;
						log.warn("reasoning preview send ambiguous — previews stopped", err, {
							conversation: conv.id,
							chat: conv.chatId,
						});
						if (err instanceof TelegramTimeoutError) {
							void raw.then(
								(sent) => {
									deleteReasoningPreview(sent.message_id);
								},
								() => {},
							);
						}
					} else {
						log.warn("reasoning preview send failed", err, { conversation: conv.id });
					}
				}
			});
			return;
		}
		if (reasoningId <= 0) return;
		if (reasoningShown === out || reasoningQueued === out) return;
		const mid = reasoningId;
		reasoningQueued = out;
		ctx.enqueue(async () => {
			if (reasoningQueued !== out) return;
			if (reasoningClosed || reasoningLost || !ctx.mayDeliver()) {
				if (reasoningQueued === out) reasoningQueued = null;
				return;
			}
			try {
				await withTimeout(
					api.editMessageText(conv.chatId, mid, out, {
						link_preview_options: { is_disabled: true },
					}),
					"editMessageText",
				);
				reasoningShown = out;
				if (reasoningQueued === out) reasoningQueued = null;
			} catch (err) {
				if (reasoningQueued === out) reasoningQueued = null;
				if (isNotModifiedError(err)) {
					reasoningShown = out;
					return;
				}
				log.warn("reasoning preview edit failed — will retry", err, {
					conversation: conv.id,
					message: mid,
				});
			}
		});
	}

	function closeReasoning(): void {
		if (!reasoningOn) return;
		reasoningClosed = true;
		if (reasoningId === null) return;
		ctx.enqueue(async () => {
			const id = reasoningId;
			reasoningId = null;
			if (id === null || id <= 0) return;
			try {
				await withTimeout(api.deleteMessage(conv.chatId, id), "deleteMessage");
				log.info("live preview removed", { conversation: conv.id, count: 1 });
			} catch (err) {
				log.warn("live preview delete failed", err, {
					conversation: conv.id,
					message: id,
				});
			}
		});
	}

	function reasoningBlock(budget: number): string {
		if (!reasoningOn) return "";
		const trimmed = reasoningText.trim();
		if (trimmed === "") return "";
		const escaped = trimmed.replace(/&/g, "&amp;").replace(/</g, "&lt;");
		const room = Math.min(8_000, budget - REASONING_BLOCK_OVERHEAD);
		if (room <= 0) return "";
		if (escaped.length <= room) {
			return `<details><summary>Thinking</summary>\n<pre>${escaped}</pre>\n</details>\n\n`;
		}
		let tail = tailOf(escaped, room);
		const semi = tail.indexOf(";");
		const amp = tail.indexOf("&");
		if (semi !== -1 && (amp === -1 || semi < amp)) tail = tail.slice(semi + 1);
		return `<details><summary>Thinking</summary>\n<pre>…${tail}</pre>\n</details>\n\n`;
	}

	async function finalize(done: TurnDone): Promise<RichOutcome> {
		const body = ctx.rendered();
		if (body === "") {
			log.warn("completed turn rendered empty", {
				conversation: conv.id,
				chat: conv.chatId,
				...(conv.threadId !== null ? { thread: conv.threadId } : {}),
			});
			return "empty";
		}
		const md = reasoningBlock(RICH_LIMIT - body.length) + body;
		if (embedsRemoteMedia(md)) {
			log.info("rich reply embeds remote media — sent as plain text", { conversation: conv.id });
			ctx.setRichMode(false);
			return "plain";
		}
		if (md.length > RICH_LIMIT) {
			log.warn("rich reply over cap — plain chunks from here", {
				conversation: conv.id,
				chars: md.length,
			});
			ctx.setRichMode(false);
			return "plain";
		}
		const replyTo = ctx.replyTo();
		const base = {
			...(conv.threadId !== null ? { message_thread_id: conv.threadId } : {}),
			...(replyTo !== undefined
				? { reply_parameters: { message_id: replyTo } }
				: {}),
		};
		const effect =
			done.kind === "completed" && isPrivateDmAddress(conv.id) && messageEffectsUsable()
				? { message_effect_id: SALUTE_EFFECT_ID }
				: {};
		const keyboard = done.kind === "completed" ? ctx.buildKeyboard() : null;
		const markup = keyboard === null ? {} : { reply_markup: { inline_keyboard: keyboard } };
		try {
			let sent;
			try {
				sent = await withTimeout(
					api.sendRichMessage(
						conv.chatId,
						{ markdown: md },
						{ ...base, ...effect, ...markup },
					),
					"sendRichMessage",
				);
			} catch (err) {
				if (effect.message_effect_id === undefined || !isPremiumGateError(err)) throw err;
				disableMessageEffects();
				log.info("message effect rejected — premium gate; dropped for this process", {
					conversation: conv.id,
					chat: conv.chatId,
				});
				if (!ctx.mayDeliver()) return "fenced";
				sent = await withTimeout(
					api.sendRichMessage(conv.chatId, { markdown: md }, { ...base, ...markup }),
					"sendRichMessage",
				);
			}
			log.info("delivered rich", {
				conversation: conv.id,
				message: sent.message_id,
				...(conv.threadId !== null ? { thread: conv.threadId } : {}),
				chars: md.length,
				reasoning: md !== body,
			});
			if (done.kind === "completed") {
				ctx.recordRichDelivery(sent.message_id);
				if (ctx.mayDeliver()) {
					await withTimeout(
						api.setMessageReaction(conv.chatId, sent.message_id, [
							{ type: "emoji", emoji: "🫡" },
						]),
						"setMessageReaction",
					).catch((err: unknown) => {
						log.debug("rich reaction failed", { error: String(err) });
					});
				}
			}
			return "landed";
		} catch (err) {
			if (err instanceof TelegramTimeoutError) {
				ctx.markUncertain(err, "sendRichMessage");
				await ctx.notifyUncertain();
				return "uncertain";
			}
			log.warn("rich finalize failed — falling back to plain", err, {
				conversation: conv.id,
			});
			ctx.setRichMode(false);
			return "plain";
		}
	}

	return {
		flushReasoning,
		closeReasoning,
		hasReasoning,
		onReasoningDelta,
		retractReasoning,
		finalize,
	};
}
