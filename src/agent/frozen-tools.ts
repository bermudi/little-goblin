import type { Config } from "../config-schema.ts";
import { splitModelRef } from "../config-schema.ts";
import type { Conversation } from "../conversation-read.ts";
import type { ConversationStore } from "../conversation.ts";
import { restoreToolSet } from "../turn/ai-sdk-tools.ts";
import { BASH_FILE_WORK_DESCRIPTION } from "./tools/bash.ts";
import { FETCH_BASH_PAGING } from "./tools/fetch.ts";
import { NOTE_HISTORY_DESCRIPTION } from "./tools/note.ts";
import { VISION_BASH_IMAGES } from "./tools/vision.ts";

export const BOT_TOOL_SOURCE = "bot-tool";
export const REQUEST_SECRET_TOOL_SOURCE = "request-secret-tool";
export const MAILBOX_TOOL_SOURCE = "mailbox-tool";
export const NOTE_HISTORY_SOURCE = "note-edit-history";
export const NOTE_PROJECT_RETIREMENT_SOURCE = "note-project-retirement";
export const HANDOVER_TOOL_SOURCE = "handover-tool";
export const SHAPE_TOOL_SOURCE = "shape-tool";
export const BASH_ONLY_SOURCE = "bash-only-file-tools";
export const PUBLIC_LOOKUP_TOOL_SOURCE = "public-lookup-tool";
export const HAND_TOOL_SOURCE = "hand-tool";
export const HAND_SCREEN_TOOL_SOURCE = "hand-screen-tool";
export const ASK_CARD_SOURCE = "ask-card-context";

export type ToolPromise = "open" | "kept" | "withheld";

export interface FrozenTools {
	readonly publicLookup: ToolPromise;
	readonly bot: ToolPromise;
	readonly requestSecret: ToolPromise;
	readonly mailbox: ToolPromise;
	readonly hand: ToolPromise;
	readonly handScreen: ToolPromise;
	readonly handover: boolean;
	readonly shape: boolean;
	readonly noteHistory: boolean;
	readonly noteLegacy: boolean;
	readonly askLegacy: boolean;
	readonly fileToolsLegacy: boolean;
}

export interface FrozenToolsInput {
	saved: readonly string[] | null;
	engine: string | undefined;
	lastTurn: () => Readonly<Record<string, { description?: unknown } | undefined>> | null;
}

export function frozenTools(input: FrozenToolsInput): FrozenTools {
	const { saved, engine, lastTurn } = input;
	const has = (source: string): boolean => saved !== null && saved.includes(source);
	const appendsTools = engine === "codex" || engine === "claude-code";
	const appendablePromise = (source: string): ToolPromise =>
		has(source) ? "kept" : saved === null || appendsTools ? "open" : "withheld";
	let legacyFileTools: boolean | undefined;
	return {
		publicLookup: saved === null ? "open" : has(PUBLIC_LOOKUP_TOOL_SOURCE) ? "kept" : "withheld",
		bot: saved === null ? "open" : has(BOT_TOOL_SOURCE) ? "kept" : "withheld",
		requestSecret: appendablePromise(REQUEST_SECRET_TOOL_SOURCE),
		mailbox: appendablePromise(MAILBOX_TOOL_SOURCE),
		hand: appendablePromise(HAND_TOOL_SOURCE),
		handScreen: appendablePromise(HAND_SCREEN_TOOL_SOURCE),
		handover: saved === null || has(HANDOVER_TOOL_SOURCE) || appendsTools,
		shape: saved === null || has(SHAPE_TOOL_SOURCE) || appendsTools,
		noteHistory: saved === null || has(NOTE_HISTORY_SOURCE) || appendsTools,
		noteLegacy: saved !== null && !has(NOTE_PROJECT_RETIREMENT_SOURCE) && !appendsTools,
		askLegacy: saved !== null && !has(ASK_CARD_SOURCE) && !appendsTools,
		get fileToolsLegacy() {
			if (legacyFileTools !== undefined) return legacyFileTools;
			if (saved === null || has(BASH_ONLY_SOURCE) || engine === undefined || appendsTools) {
				legacyFileTools = false;
				return legacyFileTools;
			}
			const tools = lastTurn();
			legacyFileTools = tools === null || !([
				["bash", BASH_FILE_WORK_DESCRIPTION],
				["fetch", FETCH_BASH_PAGING],
				["vision", VISION_BASH_IMAGES],
			] as const).some(([name, wording]) => {
				const description = tools[name]?.description;
				return typeof description === "string" && description.includes(wording);
			});
			return legacyFileTools;
		},
	};
}

export function frozenToolsFor(
	store: Pick<ConversationStore, "promptSnapshot" | "lastTurnTools">,
	conv: Pick<Conversation, "id" | "model">,
	config: Pick<Config, "providers">,
): FrozenTools {
	const engine = conv.model === null
		? undefined
		: config.providers?.[splitModelRef(conv.model).provider]?.kind;
	return frozenTools({
		saved: store.promptSnapshot(conv.id)?.sources ?? null,
		engine,
		lastTurn: () => {
			const stored = store.lastTurnTools(conv.id);
			return stored === null ? null : restoreToolSet(stored.tools);
		},
	});
}

export function stampFrozenTools(declared: readonly string[]): string[] {
	return [
		...(declared.includes("bot") ? [BOT_TOOL_SOURCE] : []),
		...(declared.includes("request_secret") ? [REQUEST_SECRET_TOOL_SOURCE] : []),
		...(declared.includes("mailbox") ? [MAILBOX_TOOL_SOURCE] : []),
		...(declared.includes("public_lookup") ? [PUBLIC_LOOKUP_TOOL_SOURCE] : []),
		...(declared.includes("hand") ? [HAND_TOOL_SOURCE] : []),
		...(declared.includes("hand_screen") ? [HAND_SCREEN_TOOL_SOURCE] : []),
		NOTE_HISTORY_SOURCE,
		NOTE_PROJECT_RETIREMENT_SOURCE,
		HANDOVER_TOOL_SOURCE,
		SHAPE_TOOL_SOURCE,
		BASH_ONLY_SOURCE,
		ASK_CARD_SOURCE,
	];
}

export function declaresNoteHistory(description: unknown): boolean {
	return typeof description === "string" && description.endsWith(NOTE_HISTORY_DESCRIPTION);
}
