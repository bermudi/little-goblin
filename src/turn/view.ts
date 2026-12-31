import { convertToModelMessages } from "ai";
import type { ToolSet } from "ai";
import type { PromptMessage } from "../prompt-message.ts";
import { storedResultTool, toToolSet, withStoredResults } from "./ai-sdk-tools.ts";
import { textHandScreenResult, textScreenshotResult } from "../tool-results.ts";
import type { Tools } from "../tool.ts";
import type { Message } from "../message.ts";
import { INLINE_ITEM_MAX_BYTES, materializeAttachments } from "../agent/attachments.ts";
import type { MediaPosition } from "../agent/attachments.ts";
import { log } from "../log.ts";
import { inPromptOrder, isDisplayOnly } from "./prompt-order.ts";
import { inlineMentions, skillMarkerText, tempSkillMarkerText } from "../inline-parts.ts";
import { messageText, MISSING_MEMORY_SOURCE_ID, withMemoryBlocks } from "../memory/mod.ts";
import type { RecallContext } from "../memory/mod.ts";
import { CONTEXT_PART, contextPartDataSchema, contextText } from "../message-context.ts";
import { NOTE_PART, noteFence, notePartDataSchema, noteSourceBytes } from "../notes.ts";
import { CHAT_NOTE_NOTICE_PART, chatNoteNoticeDataSchema } from "../chat-note-pins.ts";
import { ASK_DISMISSALS_PART, askDismissalsDataSchema } from "../ask-dismissals.ts";
import { SKILL_PART, isTempSkillRef, skillPartDataSchema } from "../skill-part.ts";
import type { SkillRef } from "../skill-part.ts";
import {
	ADDITIONAL_TOOLS_PREFIX,
	INCREMENTAL_TOOLS_NOTICE,
	TOOLS_PART,
	foldDeclarations,
	storedToolChanges,
	toolRemovalNotice,
} from "../agent/tool-declarations.ts";
import type { ToolChange, ToolDeclaration } from "../agent/tool-declarations.ts";
import { INSERTS_PART, storedTurnInserts } from "../agent/turn-inserts.ts";
import type { TurnInsert, TurnInsertItem } from "../agent/turn-inserts.ts";
import { compactionSummaryId, isMachineryMessage } from "../tags.ts";
import {
	HANDOVER_PART,
	HANDOVER_STOP_PART,
	HANDOVER_WORK_PART,
	isHandoverCard,
} from "../handover-message.ts";
import { isEmptyAnswerNotice } from "./empty-answer.ts";
import { isBareInterruption } from "./unlanded-progress.ts";
import { withdrawnBesideNotice } from "./withdrawn-input.ts";
import type { SourceKind } from "../sources.ts";
import { isObject } from "../narrow.ts";

export interface ViewContext {
	convId: string;
	modelRef: string;
	tools: Tools;
	sdkTools?: ToolSet;
	modalities: Set<string> | undefined;
	carries: (mediaType: string, position: MediaPosition) => boolean;
	keepProviderExecuted?: boolean;
	quoteForeign?: (text: string) => string;
	quoteUser?: boolean;
	toolsInInput?: boolean;
	pendingToolChange?: ToolChange | null;
	skillRef: (
		ref: SkillRef,
		includeBody: boolean,
	) => {
		name: string;
		body: string | null;
		source?: string;
		skillBytes?: number;
		sourceKey?: string;
		sourceBytes?: string;
	};
	onSource?: (kind: SourceKind, key: string, bytes: string) => void;
	onSourceKey?: (kind: SourceKind, key: string) => void;
	markUntrustedInput?: (origins: string[]) => void;
	historyTrusted?: (conversationId: string, seq: number) => boolean;
	summarySource?: { id: string; key: string; bytes: string };
	rawToolResults?: ReadonlyMap<string, number>;
}

function admitModelInput(ctx: ViewContext, message: Message): void {
	if (ctx.summarySource?.id === message.id) {
		ctx.onSource?.("prompt", ctx.summarySource.key, ctx.summarySource.bytes);
	}
	for (const part of message.parts) {
		if (part.type === "text" || part.type === "reasoning" || part.type === "step-start") continue;
		if (part.type.startsWith("tool-")) {
			const name = part.type.slice("tool-".length);
			if (ctx.tools[name] !== undefined || ctx.sdkTools?.[name] !== undefined) continue;
			ctx.markUntrustedInput?.([`unknown-tool-part:${name}`]);
			continue;
		}
		if (part.type === "dynamic-tool") {
			const name = "toolName" in part && typeof part.toolName === "string" ? part.toolName : "";
			if (ctx.tools[name] !== undefined || ctx.sdkTools?.[name] !== undefined) continue;
			ctx.markUntrustedInput?.([`unknown-tool-part:${name || "unknown"}`]);
			continue;
		}
		if (part.type === "data-context" || part.type === TOOLS_PART || part.type === INSERTS_PART ||
			part.type === "data-approval" || part.type === HANDOVER_STOP_PART || part.type === "data-handover-operator") continue;
		if (part.type === "data-note") {
			const parsed = notePartDataSchema.safeParse((part as { data?: unknown }).data);
			if (parsed.success) ctx.onSource?.("note", parsed.data.id, noteSourceBytes(parsed.data));
			else ctx.markUntrustedInput?.(["note:unknown"]);
			continue;
		}
		if (part.type === CHAT_NOTE_NOTICE_PART) {
			const parsed = chatNoteNoticeDataSchema.safeParse((part as { data?: unknown }).data);
			if (!parsed.success) {
				ctx.markUntrustedInput?.(["note:unknown"]);
				continue;
			}
			ctx.markUntrustedInput?.(["note-notice:unknown"]);
			continue;
		}
		if (part.type === ASK_DISMISSALS_PART) {
			const parsed = askDismissalsDataSchema.safeParse((part as { data?: unknown }).data);
			if (!parsed.success || parsed.data.otherChat) {
				ctx.markUntrustedInput?.(["ask-dismissal"]);
			}
			continue;
		}
		if (part.type === "data-skill") continue;
		if (part.type === "data-attachment") {
			ctx.markUntrustedInput?.(["attachment"]);
			continue;
		}
		if (part.type === HANDOVER_PART) {
			ctx.markUntrustedInput?.(["handover"]);
			continue;
		}
		if (part.type === HANDOVER_WORK_PART) continue;
		if (
			part.type === "file" ||
			part.type === "reasoning-file" ||
			part.type === "source-url" ||
			part.type === "source-document"
		) {
			ctx.markUntrustedInput?.([part.type]);
			continue;
		}
		ctx.markUntrustedInput?.([`unknown-part:${part.type}`]);
	}
}

function unconvertiblePlaceholder(m: Message): Message {
	return {
		id: m.id,
		role: m.role,
		parts: [
			{
				type: "text",
				text: `[this message could not be prepared for the model (${m.role} role) — it is kept in history; any attachment it carried may still be readable with bash]`,
			},
		],
	};
}

function systemEventAsUser(ctx: ViewContext, m: Message): Message {
	const text = messageText(m);
	return {
		id: m.id,
		role: "user",
		parts: [{ type: "text", text: `[system event: ${ctx.quoteForeign?.(text) ?? text}]` }],
	};
}

function quoteMachinery(ctx: ViewContext, original: Message, rendered: Message): Message {
	const quote = ctx.quoteForeign;
	if (
		quote === undefined ||
		original.role !== "user" ||
		(ctx.quoteUser !== true && !isMachineryMessage(original))
	) {
		return rendered;
	}
	return {
		...rendered,
		parts: rendered.parts.map((p) => (p.type === "text" ? { ...p, text: quote(p.text) } : p)),
	};
}

function contextPartAsText(ctx: ViewContext, m: Message): Message {
	if (!m.parts.some((p) => p.type === CONTEXT_PART)) return m;
	return {
		...m,
		parts: m.parts.flatMap((p) => {
			if (p.type !== CONTEXT_PART) return [p];
			const parsed = contextPartDataSchema.safeParse((p as { data?: unknown }).data);
			if (parsed.success) return [{ type: "text" as const, text: contextText(parsed.data) }];
			log.warn("malformed context part — dropped from the model view", {
				conversation: ctx.convId,
				message: m.id,
			});
			return [];
		}),
	};
}

function notePartsAsText(ctx: ViewContext, m: Message): Message {
	if (!m.parts.some((p) => p.type === NOTE_PART || p.type === CHAT_NOTE_NOTICE_PART)) return m;
	const quote = ctx.quoteForeign ?? ((text: string) => text);
	return {
		...m,
		parts: m.parts.map((p) => {
			if (p.type === CHAT_NOTE_NOTICE_PART) {
				const parsed = chatNoteNoticeDataSchema.safeParse(p.data);
				if (parsed.success) return { type: "text" as const, text: quote(parsed.data.text) };
				if (typeof p.data === "string") return { type: "text" as const, text: quote(p.data) };
				return { type: "text" as const, text: "[chat note update could not be rendered]" };
			}
			if (p.type !== NOTE_PART) return p;
			const parsed = notePartDataSchema.safeParse((p as { data?: unknown }).data);
			if (!parsed.success) {
				log.warn("malformed note part — degrading to placeholder", {
					conversation: ctx.convId,
					message: m.id,
				});
				return {
					type: "text" as const,
					text: "[an attached note could not be rendered — its stored data was malformed]",
				};
			}
			const d = parsed.data;
			const title = d.title.replace(/"/g, "'");
			return {
				type: "text" as const,
				text: quote(`Attached note "${title}" (id ${d.id}, rev ${d.rev} as of this message):\n${noteFence(d)}`),
			};
		}),
	};
}

function askDismissalsAsText(ctx: ViewContext, m: Message): Message {
	if (!m.parts.some((p) => p.type === ASK_DISMISSALS_PART)) return m;
	const quote = ctx.quoteForeign ?? ((text: string) => text);
	return {
		...m,
		parts: m.parts.map((p) => {
			if (p.type !== ASK_DISMISSALS_PART) return p;
			const data: unknown = "data" in p ? p.data : undefined;
			const parsed = askDismissalsDataSchema.safeParse(data);
			if (parsed.success) return { type: "text" as const, text: quote(parsed.data.text) };
			if (typeof data === "string") {
				return { type: "text" as const, text: quote(data) };
			}
			return { type: "text" as const, text: "[ask dismissal notice could not be rendered]" };
		}),
	};
}

function skillPartsAsText(
	ctx: ViewContext,
	m: Message,
	includeBody: boolean,
): { message: Message; invocations: SkillInvocation[] } {
	if (!m.parts.some((p) => p.type === SKILL_PART)) return { message: m, invocations: [] };
	const invocations: SkillInvocation[] = [];
	const message: Message = {
		...m,
		parts: m.parts.map((p) => {
			if (p.type !== SKILL_PART) return p;
			const parsed = skillPartDataSchema.safeParse((p as { data?: unknown }).data);
			if (!parsed.success) {
				log.warn("malformed skill part — degrading to placeholder", {
					conversation: ctx.convId,
					message: m.id,
				});
				return {
					type: "text" as const,
					text: "[a skill invocation could not be rendered — its stored data was malformed]",
				};
			}
			const resolved = ctx.skillRef(parsed.data, includeBody);
			invocations.push({ ...resolved, ref: parsed.data });
			return {
				type: "text" as const,
				text: isTempSkillRef(parsed.data)
					? tempSkillMarkerText(resolved.name, parsed.data.url)
					: skillMarkerText(resolved.name),
			};
		}),
	};
	return { message, invocations };
}

const REASONING_PART_TYPES: ReadonlySet<string> = new Set(["reasoning", "reasoning-file"]);

function dropForeignReasoning(
	ctx: ViewContext,
	m: Message,
	isPartial: boolean,
): { message: Message; dropped: number } {
	if (isPartial || m.role !== "assistant") return { message: m, dropped: 0 };
	const model = isObject(m.metadata) ? m.metadata.model : undefined;
	if (model === ctx.modelRef) return { message: m, dropped: 0 };
	const parts = m.parts.filter((p) => !REASONING_PART_TYPES.has(p.type));
	const dropped = m.parts.length - parts.length;
	if (dropped === 0) return { message: m, dropped: 0 };
	return { message: { ...m, parts }, dropped };
}

function resultToolsFor(
	ctx: ViewContext,
	tools: ToolSet,
	message: Message,
	seq: number | null,
	isPartial: boolean,
): ToolSet {
	const out = { ...tools };
	if (ctx.tools.screenshot === undefined || ctx.tools.hand_screen === undefined) {
		const madeByModel = isObject(message.metadata) ? message.metadata.model : undefined;
		const seesImages =
			ctx.carries("image/png", "tool-result") &&
			(isPartial || madeByModel === ctx.modelRef || ctx.modalities?.has("image") === true);
		if (!seesImages) {
			if (ctx.tools.screenshot === undefined) out.screenshot = storedResultTool(textScreenshotResult);
			if (ctx.tools.hand_screen === undefined) out.hand_screen = storedResultTool(textHandScreenResult);
		}
	}
	for (const [name, throughSeq] of ctx.rawToolResults ?? []) {
		if (seq !== null && seq <= throughSeq) delete out[name];
	}
	return out;
}

interface SkillInvocation {
	name: string;
	body: string | null;
	ref: SkillRef;
	source?: string;
	skillBytes?: number;
	sourceKey?: string;
	sourceBytes?: string;
}

export function incompleteToolCallIds(m: Message): string[] {
	const ids: string[] = [];
	for (const p of m.parts) {
		if (!p.type.startsWith("tool-")) continue;
		const tool: Record<string, unknown> = p;
		const kept =
			tool.state === "approval-responded" ||
			tool.state === "output-denied" ||
			tool.state === "output-error" ||
			(tool.state === "output-available" && tool.preliminary !== true);
		if (!kept) ids.push(typeof tool.toolCallId === "string" ? tool.toolCallId : p.type);
	}
	return ids;
}

export async function buildModelView(
	ctx: ViewContext,
	view: {
		entries: { seq: number; message: Message }[];
		toolHistory?: { seq: number; message: Message }[];
		prior: RecallContext[];
		current: RecallContext | null;
		partial: Message | null;
		partialSeq?: number;
		partialInsertLimit?: number;
		summarySeq: number | null;
		partialResumes?: boolean;
		ownedSeqs?: readonly number[] | ReadonlySet<number>;
		assertAuthority(): void;
	},
): Promise<PromptMessage[]> {
	const { entries, afterPartial } = inPromptOrder(view.entries, view.partial);
	const options = { ...view, entries };
	const resultTools = withStoredResults(ctx.sdkTools ?? toToolSet(ctx.tools), ctx.tools);
	for (const entry of view.entries) {
		if (ctx.historyTrusted?.(ctx.convId, entry.seq) === false) {
			ctx.markUntrustedInput?.(["history:unknown"]);
		}
	}
	for (const recall of [...options.prior, ...(options.current === null ? [] : [options.current])]) {
		if (recall.content.trim() === "") continue;
		if (
			recall.sourceIds.length === 0 ||
			recall.sourceIds.includes(MISSING_MEMORY_SOURCE_ID)
		) {
			ctx.markUntrustedInput?.(["memory:unknown"]);
		}
		for (const sourceId of recall.sourceIds) {
			if (sourceId !== MISSING_MEMORY_SOURCE_ID) ctx.onSourceKey?.("memory", sourceId);
		}
	}
	const baseView = withMemoryBlocks(
		withdrawnBesideNotice(options.entries),
		options.prior,
		options.current,
		options.summarySeq,
	);
	if (options.partial !== null) baseView.push(options.partial, ...afterPartial.map(({ message }) => message));
	const storedChanges = storedToolChanges(options.toolHistory ?? options.entries, ctx.convId);
	const owned = new Set(options.ownedSeqs ?? []);
	const seqByMessage = new Map(view.entries.map((e) => [e.message, e.seq]));
	const partialStepCount =
		options.partial?.parts.filter((part) => part.type === "step-start").length ?? 0;
	const partialInsertLimit = options.partialInsertLimit ?? partialStepCount;
	const allPartialInsertRecords =
		options.partial === null
			? []
			: storedTurnInserts([{ message: options.partial }], ctx.convId);
	const partialInsertRecords = allPartialInsertRecords.flatMap(({ messageId, inserts }) => {
		const eligible = inserts.filter((insert) => insert.step < partialInsertLimit);
		return eligible.length > 0 ? [{ messageId, inserts: eligible }] : [];
	});
	const suppressedSteerSeqs = new Set(
		allPartialInsertRecords.flatMap(({ inserts }) =>
			inserts
				.filter((insert) => insert.step >= partialInsertLimit)
				.flatMap((insert) =>
					insert.items.flatMap((item) => item.kind === "steer" ? [item.seq] : []),
				),
		),
	);
	const insertRecords = [
		...storedTurnInserts(options.entries, ctx.convId),
		...partialInsertRecords,
	];
	const insertsByMessage = new Map<string, TurnInsert[]>();
	for (const { messageId, inserts } of insertRecords) {
		insertsByMessage.set(messageId, [...(insertsByMessage.get(messageId) ?? []), ...inserts]);
	}
	const replayedSeqs = new Set(insertRecords.flatMap(({ inserts }) =>
		inserts.flatMap((insert) =>
			insert.items.flatMap((item) => item.kind === "steer" ? [item.seq] : []),
		),
	));
	const isSummary = (message: Message, seq: number | null): boolean =>
		seq !== null &&
		seq === options.summarySeq &&
		message.id === compactionSummaryId(seq);
	const visibleBySeq = new Map(
		baseView.flatMap((message) => {
			const seq = seqByMessage.get(message) ?? null;
			return seq === null || isSummary(message, seq) || message.role !== "user"
				? []
				: [[seq, message] as const];
		}),
	);
	const slots: {
		message: Message;
		seq: number | null;
		replayed: boolean;
		partial?: boolean;
		directText?: string;
		dataOnly?: boolean;
	}[] = [];
	let resumedAt: number | null = null;
	for (const message of baseView) {
		const seq = seqByMessage.get(message) ?? null;
		const isPartial = message === options.partial;
		if (isPartial && options.partialResumes === true) resumedAt = slots.length;
		if (isDisplayOnly(message)) {
			admitModelInput(ctx, message);
			continue;
		}
		if (
			seq !== null &&
			(replayedSeqs.has(seq) || suppressedSteerSeqs.has(seq)) &&
			!isSummary(message, seq) &&
			message.role === "user"
		)
			continue;
		const inserts = message.role === "assistant" ? insertsByMessage.get(message.id) : undefined;
		if (inserts === undefined) {
			slots.push({ message, seq, replayed: false, partial: isPartial });
			continue;
		}
		const byPosition = new Map<number, TurnInsertItem[]>();
		for (const insert of inserts) {
			byPosition.set(insert.step, [...(byPosition.get(insert.step) ?? []), ...insert.items]);
		}
		let start = 0;
		let position = 0;
		const emitAt = (at: number): void => {
			for (const item of byPosition.get(at) ?? []) {
				if (item.kind === "text") {
					slots.push({
						message: {
							id: `${message.id}:insert:${at}:${slots.length}`,
							role: "user",
							metadata: { goblinOrigin: "insert" },
							parts: [{ type: "text", text: item.text }],
						},
						seq: null,
						replayed: true,
						directText: item.text,
					});
					continue;
				}
				const steered = visibleBySeq.get(item.seq);
				if (steered === undefined) {
					log.warn("steer insert target missing from model view", {
						conversation: ctx.convId,
						message: message.id,
						seq: item.seq,
					});
					continue;
				}
				slots.push({ message: steered, seq: item.seq, replayed: true });
			}
		};
		for (let i = 0; i < message.parts.length; i++) {
			if (message.parts[i]?.type !== "step-start") continue;
			const parts = message.parts.slice(start, i);
			const modelParts = parts.filter(
				(part) => part.type !== TOOLS_PART && part.type !== INSERTS_PART,
			);
			if (modelParts.length > 0) {
				slots.push({ message: { ...message, parts }, seq, replayed: false, partial: isPartial });
			} else if (parts.length > 0) {
				slots.push({
					message: { ...message, parts: [] },
					seq,
					replayed: false,
					partial: isPartial,
					dataOnly: true,
				});
			}
			emitAt(position++);
			start = i;
		}
		const tail = message.parts.slice(start);
		if (tail.length > 0) {
			slots.push({ message: { ...message, parts: tail }, seq, replayed: false, partial: isPartial });
		}
		emitAt(position);
	}
	const visible = slots.map(({ message }) => message);
	for (const message of visible) admitModelInput(ctx, message);
	const seqByIndex = slots.map(({ seq }) => seq);
	const prepared = await materializeAttachments(
		visible.map((m) => inlineMentions(m)),
		ctx.modalities,
		INLINE_ITEM_MAX_BYTES,
		ctx.carries,
	);
	options.assertAuthority();
	const messages: PromptMessage[] = [];
	const unmergeable = new Set<PromptMessage>();
	const seenStoredChanges = new Set<string>();
	const isToolsInput = ctx.toolsInInput === true;
	const changesByMessage = new Map(storedChanges.map(({ messageId, change }) => [messageId, change]));
	const visibleStoredChanges = prepared.flatMap((message) => {
		const change = changesByMessage.get(message.id);
		return change === undefined ? [] : [change];
	});
	const firstVisibleChange = visibleStoredChanges[0];
	const firstVisibleIndex =
		firstVisibleChange === undefined
			? storedChanges.length
			: storedChanges.findIndex(({ change }) => change === firstVisibleChange);
	const hiddenChanges = storedChanges.slice(0, firstVisibleIndex).map(({ change }) => change);
	const headChange =
		hiddenChanges.length === 0 && firstVisibleChange !== undefined ? firstVisibleChange : undefined;
	let folded = new Map<string, ToolDeclaration>();
	const unavailable = new Set<string>();
	let pendingRenderedAtHead = false;
	if (isToolsInput) {
		const headChanges = headChange === undefined ? hiddenChanges : [headChange];
		folded = foldDeclarations(headChanges);
		for (const change of headChanges) foldUnavailable(change, unavailable);
		if (headChanges.length === 0 && ctx.pendingToolChange !== undefined && ctx.pendingToolChange !== null) {
			for (const name of ctx.pendingToolChange.removed) folded.delete(name);
			for (const declaration of ctx.pendingToolChange.added) folded.set(declaration.name, declaration);
			pendingRenderedAtHead = true;
		}
		if (folded.size > 0) messages.push(toolMarker([...folded.values()]));
	}
	const pendingAfterHead = isToolsInput && !pendingRenderedAtHead ? (ctx.pendingToolChange ?? null) : null;
	const partialId = options.partial?.id ?? null;
	let foreignReasoningMessages = 0;
	let foreignReasoningParts = 0;
	for (const [i, m] of prepared.entries()) {
		if (i === resumedAt && pendingAfterHead !== null) {
			messages.push(...toolChangeMessages(pendingAfterHead, folded, unavailable));
		}
		const renderedStart = messages.length;
		const directText = slots[i]?.directText;
		if (directText !== undefined) {
			const direct: PromptMessage = {
				role: "user",
				content:
					ctx.quoteUser === true && ctx.quoteForeign !== undefined
						? ctx.quoteForeign(directText)
						: directText,
			};
			messages.push(direct);
			unmergeable.add(direct);
			continue;
		}
		const storedChange =
			isToolsInput && !seenStoredChanges.has(m.id) ? changesByMessage.get(m.id) : undefined;
		if (storedChange !== undefined && storedChange !== headChange) {
			seenStoredChanges.add(m.id);
			messages.push(...toolChangeMessages(storedChange, folded, unavailable));
		}
		if (slots[i]?.dataOnly) continue;
		const handover = isHandoverCard(m.parts);
		if (m.role === "system" && (handover || isEmptyAnswerNotice(m) || isBareInterruption(m) || m.parts.some((part) => part.type === HANDOVER_STOP_PART))) continue;
		const entrySeq = seqByIndex[i] ?? null;
		const includeBody = entrySeq !== null && m.role === "user" && owned.has(entrySeq);
		const { message: skillMarked, invocations } = skillPartsAsText(
			ctx,
			m.role === "system" ? systemEventAsUser(ctx, m) : m,
			includeBody,
		);
		const rendered = quoteMachinery(
			ctx,
			m,
			contextPartAsText(ctx, notePartsAsText(ctx, askDismissalsAsText(ctx, skillMarked))),
		);
		rendered.parts = rendered.parts.filter(
			(part) => part.type !== TOOLS_PART && part.type !== INSERTS_PART,
		);
		const { message: originScoped, dropped: foreignReasoning } = dropForeignReasoning(
			ctx,
			rendered,
			slots[i]?.partial === true,
		);
		if (foreignReasoning > 0) {
			foreignReasoningMessages += 1;
			foreignReasoningParts += foreignReasoning;
		}
		const messageTools = resultToolsFor(
			ctx,
			resultTools,
			originScoped,
			entrySeq ?? (slots[i]?.partial === true ? (options.partialSeq ?? null) : null),
			slots[i]?.partial === true && options.partialSeq === undefined,
		);
		const unfinished = incompleteToolCallIds(originScoped);
		if (unfinished.length > 0 && m.id === partialId) {
			log.info("recovery partial ends on an unfinished tool call — dropped from the model view", {
				conversation: ctx.convId,
				message: m.id,
				toolCalls: unfinished,
			});
		} else if (unfinished.length > 0) {
			log.warn("unfinished tool call in durable history — dropped from the model view", {
				conversation: ctx.convId,
				message: m.id,
				toolCalls: unfinished,
			});
		}
		try {
			messages.push(
				...(await convertToModelMessages([originScoped], {
					tools: messageTools,
					ignoreIncompleteToolCalls: true,
				})),
			);
		} catch (err) {
			log.warn("message unconvertible — degrading to placeholder", err, {
				conversation: ctx.convId,
				message: m.id,
				role: m.role,
			});
			messages.push(
				...(await convertToModelMessages([unconvertiblePlaceholder(originScoped)], {
					tools: messageTools,
					ignoreIncompleteToolCalls: true,
				})),
			);
		}
		if (includeBody) {
			messages.push(...injectedBodies(ctx, invocations));
		}
		if (slots[i]?.replayed || handover) {
			for (const message of messages.slice(renderedStart)) unmergeable.add(message);
		}
	}
	if (resumedAt === null && pendingAfterHead !== null) {
		messages.push(...toolChangeMessages(pendingAfterHead, folded, unavailable));
	}
	if (foreignReasoningParts > 0) {
		log.info("foreign reasoning dropped from the model view", {
			conversation: ctx.convId,
			target: ctx.modelRef,
			messages: foreignReasoningMessages,
			parts: foreignReasoningParts,
		});
	}
	const scoped = ctx.keepProviderExecuted === true ? messages : dropProviderExecuted(ctx, messages);
	const merged = mergeConsecutiveUserModels(scoped, unmergeable);

	log.info("model request", {
		conversation: ctx.convId,
		messages: merged.length,
	});
	return merged;
}

function toolMarker(declarations: ToolDeclaration[]): PromptMessage {
	return {
		role: "system",
		content: `${ADDITIONAL_TOOLS_PREFIX}${JSON.stringify(declarations)}`,
		providerOptions: { codex: { inInput: true } },
	};
}

function toolChangeMessages(
	change: ToolChange,
	folded: Map<string, ToolDeclaration>,
	unavailable: Set<string>,
): PromptMessage[] {
	const out: PromptMessage[] = [];
	for (const declaration of change.added) unavailable.delete(declaration.name);
	const unavailableNames = [...unavailable];
	const notice =
		unavailableNames.length > 0
			? `${INCREMENTAL_TOOLS_NOTICE}\nStill unavailable: ${unavailableNames.join(", ")}.`
			: INCREMENTAL_TOOLS_NOTICE;
	out.push({
		role: "system",
		content: notice,
		providerOptions: { codex: { inInput: true } },
	});
	if (change.added.length > 0) out.push(toolMarker(change.added));
	const added = new Set(change.added.map((declaration) => declaration.name));
	const removed = change.removed.filter((name) => !added.has(name));
	if (removed.length > 0) {
		out.push({
			role: "system",
			content: toolRemovalNotice(removed),
			providerOptions: { codex: { inInput: true } },
		});
	}
	for (const name of removed) {
		unavailable.add(name);
		folded.delete(name);
	}
	for (const name of change.removed) folded.delete(name);
	for (const declaration of change.added) folded.set(declaration.name, declaration);
	return out;
}

function foldUnavailable(change: ToolChange, unavailable: Set<string>): void {
	for (const declaration of change.added) unavailable.delete(declaration.name);
	const added = new Set(change.added.map((declaration) => declaration.name));
	for (const name of change.removed) {
		if (!added.has(name)) unavailable.add(name);
	}
}

function dropProviderExecuted(ctx: ViewContext, messages: PromptMessage[]): PromptMessage[] {
	const out: PromptMessage[] = [];
	let dropped = 0;
	for (const m of messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) {
			out.push(m);
			continue;
		}
		const hostedIds = new Set<string>();
		for (const p of m.content) {
			const part = p as { type: string; toolCallId?: string; providerExecuted?: boolean };
			if (part.type === "tool-call" && part.providerExecuted === true && part.toolCallId) {
				hostedIds.add(part.toolCallId);
			}
		}
		const kept = m.content.filter((p) => {
			const part = p as { type: string; toolCallId?: string };
			const hosted =
				(part.type === "tool-call" || part.type === "tool-result") &&
				part.toolCallId !== undefined &&
				hostedIds.has(part.toolCallId);
			if (hosted) dropped++;
			return !hosted;
		});
		if (kept.length === m.content.length) out.push(m);
		else if (kept.length > 0) out.push({ ...m, content: kept });
	}
	if (dropped > 0) {
		log.info("provider-executed parts dropped from the model view", {
			conversation: ctx.convId,
			parts: dropped,
		});
	}
	return out;
}

function injectedBodies(ctx: ViewContext, invocations: SkillInvocation[]): PromptMessage[] {
	const bodies: PromptMessage[] = [];
	for (const inv of invocations) {
		if (inv.body === null) continue;
		if (inv.sourceKey !== undefined && inv.sourceBytes !== undefined) {
			ctx.onSource?.("prompt", inv.sourceKey, inv.sourceBytes);
		}
		log.info("skill invoked", {
			conversation: ctx.convId,
			skill: inv.name,
			source: inv.source ?? (isTempSkillRef(inv.ref) ? new URL(inv.ref.url).host : "local"),
			bytes: inv.skillBytes ?? Buffer.byteLength(inv.body, "utf8"),
		});
		bodies.push({ role: "user", content: ctx.quoteForeign?.(inv.body) ?? inv.body });
	}
	return bodies;
}

export async function convertSteeredMessage(
	ctx: ViewContext,
	message: Message,
	sdkTools: ToolSet = ctx.sdkTools ?? toToolSet(ctx.tools),
): Promise<PromptMessage[]> {
	admitModelInput(ctx, message);
	const materialized = await materializeAttachments(
		[inlineMentions(message)],
		ctx.modalities,
		INLINE_ITEM_MAX_BYTES,
		ctx.carries,
	);
	const out: PromptMessage[] = [];
	for (const m of materialized) {
		const { message: skillMarked, invocations } = skillPartsAsText(ctx, m, true);
		out.push(
			...(await convertToModelMessages(
				[quoteMachinery(ctx, m, contextPartAsText(ctx, notePartsAsText(ctx, skillMarked)))],
				{
					tools: sdkTools,
					ignoreIncompleteToolCalls: true,
				},
			)),
		);
		out.push(...injectedBodies(ctx, invocations));
	}
	return out;
}

function mergeConsecutiveUserModels(
	messages: PromptMessage[],
	unmergeable: ReadonlySet<PromptMessage> = new Set(),
): PromptMessage[] {
	const out: PromptMessage[] = [];
	for (const m of messages) {
		const prev = out[out.length - 1];
		if (
			m.role === "user" &&
			prev?.role === "user" &&
			!unmergeable.has(m) &&
			!unmergeable.has(prev)
		) {
			const prevContent =
				typeof prev.content === "string"
					? [{ type: "text" as const, text: prev.content }]
					: prev.content;
			const content =
				typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
			prev.content = [...prevContent, ...content];
		} else {
			out.push(m);
		}
	}
	return out;
}
