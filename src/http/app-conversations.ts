import { randomUUID } from "node:crypto";
import type { Message } from "../message.ts";
import { providerFailureMessage } from "../agent/provider-errors.ts";
import { estimatePartTokens, estimateTokens } from "../agent/compaction.ts";
import { lastInputTokensOf } from "../conversation-read.ts";
import { z } from "zod";
import { forPerson, refusalText } from "./refusal-words.ts";
import { contextLimitCached } from "../agent/models-dev.ts";
import { codexContextWindow } from "../agent/codex/models.ts";
import { agentTypeUncapped } from "../agent-types.ts";
import { openSources } from "../sources.ts";
import { readWorkspaceFile, workspaceReadStatus } from "../box-files.ts";
import { clampThinkingFor } from "../agent/thinking.ts";
import { countCalls, listCalls } from "../cache-observation.ts";
import { countToolRuns, listRuns, listToolRuns } from "../turn-journal.ts";
import { ConfigValidationError, parseConfig } from "../config.ts";
import { splitModelRef } from "../config-schema.ts";
import { paths } from "../home-layout.ts";
import { DeleteRefused } from "../conversation-delete.ts";
import type { ConversationStore } from "../conversation.ts";
import { appAddress, appIdSchema } from "../conversation-address.ts";
import { flatLine } from "../flat-line.ts";
import type { ModelSettings } from "../conversation-settings.ts";
import { NotePinsRefused } from "../chat-note-pins.ts";
import { log } from "../log.ts";
import { projectRollText } from "../rolling.ts";
import { conversationWorkdir } from "../conversation-workdir.ts";
import { openRatings } from "../reply-ratings.ts";
import { compactTriggerTokens } from "../turn/compact-trigger.ts";
import { configPatchBody, configView, conversationFromSegment, jsonBodyRefusal, modelSettingsBody, NO_STORE, parsedJson, resolveModelSettings } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type {
	AppSuggestTitleResponse,
	AppCompactionMark,
	AppConfigPatchResponse,
	AppContextSegment,
	AppContextView,
	AppQuota,
	AppQuotaWindow,
	AppConversationBranch,
	AppConversationCreate,
	AppConversationCreateRequest,
	AppConversationItem,
	AppConversationList,
	AppConversationListItem,
	AppConversationReadRequest,
	AppConversationReadResponse,
	AppConversationMemoryResponse,
	AppConversationMemoryView,
	AppConversationPatch,
	AppMessageList,
	AppRatedReply,
	AppReplyRatingList,
	AppReplyRatingResponse,
	AppWindowView,
} from "./app-wire.ts";
import { versionedJson } from "./live-version.ts";
import { metadataWithoutProviderData, withoutProviderData } from "./provider-data.ts";
import { isObject, typedFromEntries } from "../narrow.ts";
import { matchGroup } from "../match-group.ts";
import { headOf } from "../text-head.ts";
import { messageSteerRecords, projectSteerParts, recordedSteerMessageIds } from "../agent/steer-parts.ts";

const createBody = z.strictObject({
	id: appIdSchema.optional(),
	title: z.string().min(1).max(200).optional(),
	botId: z.uuidv4().optional(),
	memoryExcluded: z.boolean().optional(),
	initialModelSettings: modelSettingsBody.optional(),
	pinnedNoteIds: z
		.array(z.string().min(1).max(200))
		.max(50, forPerson("A chat can pin at most 50 notes."))
		.refine((ids) => new Set(ids).size === ids.length, "pinnedNoteIds must be unique")
		.optional(),
}) satisfies z.ZodType<AppConversationCreateRequest>;

const branchBody = z.object({ messageId: z.string().min(1).max(200) });

const convPatchBody = z
	.object({
		title: z.string().min(1).max(200).optional(),
		archived: z.boolean().optional(),
		pinned: z.boolean().optional(),
	})
	.strict()
	.refine(
		(p) => p.title !== undefined || p.archived !== undefined || p.pinned !== undefined,
		{
		message: "nothing to write",
		},
	);

function partsTokens(parts: Message["parts"]): number {
	return parts.reduce((n, p) => n + estimatePartTokens(p), 0);
}

function lastStepParts(message: Message): Message["parts"] {
	const start = message.parts.findLastIndex((p) => p.type === "step-start");
	return message.parts.slice(Math.max(0, start));
}

function endedUnmeasured(message: Message): boolean {
	if (isObject(message.metadata) && "unlanded" in message.metadata) return true;
	return (
		message.role === "assistant" &&
		message.parts[0]?.type !== "data-attachment" &&
		contextUsageOf(message) === null
	);
}

function estimatedWindow(
	store: ConversationStore,
	id: string,
	detail: ReturnType<ConversationStore["historyDetail"]>,
	meteredAt: number,
	meteredInput: number,
): number | null {
	const metered = detail[meteredAt];
	if (metered === undefined) return null;
	const later = detail.slice(meteredAt + 1);
	const marks = store.listCompactions(id);
	const isNew = (c: { boundarySeq: number; createdAt: string }) =>
		c.createdAt > metered.createdAt || c.boundarySeq >= (metered.anchorSeq ?? metered.seq);
	const firstNew = marks.findIndex(isNew);
	if (firstNew < 0 && !later.some((e) => endedUnmeasured(e.message))) return null;
	const added =
		partsTokens(lastStepParts(metered.message)) +
		later.reduce((n, e) => n + partsTokens(e.message.parts), 0);
	if (firstNew < 0) return meteredInput + added;
	const summaryTokens = (at: number) => estimateTokens(marks[at]?.summary ?? "");
	const folded = marks.slice(firstNew).reduce((n, c) => n + c.tokensBefore, 0);
	const kept = store.modelEntries(id).reduce((n, e) => n + partsTokens(e.message.parts), 0);
	return Math.max(
		kept,
		meteredInput + added + summaryTokens(marks.length - 1) - summaryTokens(firstNew - 1) - folded,
	);
}

function contextUsageOf(m: Message): {
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	lastInput: number | null;
	lastCacheRead: number | null;
	promptChars: Record<string, number> | null;
	quota: AppQuota | null;
} | null {
	const md = m.metadata;
	if (!isObject(md)) return null;
	const usage = md.usage;
	if (!isObject(usage)) return null;
	const u = usage;
	const num = (v: unknown) => (typeof v === "number" ? v : null);
	// Only legacy metadata lacks both fields. Never mix final-step
	// counts with whole-turn billing, even if one final field is missing.
	const hasFinalUsage = "lastInput" in u || "lastCacheRead" in u;
	const promptChars = md.promptChars;
	let chars: Record<string, number> | null = null;
	if (isObject(promptChars)) {
		const record = promptChars;
		const entries = Object.entries(record).filter(
			(e): e is [string, number] => typeof e[1] === "number",
		);
		if (entries.length === Object.keys(record).length) {
			chars = typedFromEntries(entries);
		}
	}
	return {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		lastInput: lastInputTokensOf(m),
		lastCacheRead: num(hasFinalUsage ? u.lastCacheRead : u.cacheRead),
		promptChars: chars,
		quota: quotaOf(md.quota),
	};
}

// The metadata's quota blob is already adapter-validated AppQuota when
// present; anything else never reaches the view.
function quotaOf(v: unknown): AppQuota | null {
	if (!isObject(v)) return null;
	const o = v;
	const win = (w: unknown): AppQuotaWindow | null => {
		if (!isObject(w)) return null;
		const wo = w;
		if (typeof wo.usedPercent !== "number") return null;
		return {
			usedPercent: wo.usedPercent,
			windowMinutes: typeof wo.windowMinutes === "number" ? wo.windowMinutes : null,
			resetsAt: typeof wo.resetsAt === "number" ? wo.resetsAt : null,
		};
	};
	const primary = win(o.primary);
	const secondary = win(o.secondary);
	if (primary === null && secondary === null) return null;
	return {
		limitName: typeof o.limitName === "string" ? o.limitName : null,
		primary,
		secondary,
	};
}

// Segment keys the itemizer can produce, minus `toolResults` — a subset
// of `history`, scaled separately so the denominator never double-counts.
const SEGMENT_KEYS = [
	"identity",
	"environment",
	"project",
	"botMemory",
	"agentsMd",
	"userMd",
	"skills",
	"toolDefs",
	"history",
] as const;

function segmentsOf(
	chars: Record<string, number> | null,
	input: number | null,
): AppContextSegment[] | null {
	if (chars === null || input === null || input <= 0) return null;
	const total = SEGMENT_KEYS.reduce((sum, key) => sum + (chars[key] ?? 0), 0);
	if (total <= 0) return null;
	const segments: AppContextSegment[] = [];
	for (const key of SEGMENT_KEYS) {
		const size = chars[key] ?? 0;
		if (size > 0) segments.push({ key, tokens: Math.round((size / total) * input) });
	}
	const toolResults = chars.toolResults ?? 0;
	if (toolResults > 0) {
		segments.push({ key: "toolResults", tokens: Math.round((toolResults / total) * input) });
	}
	return segments;
}

const memoryBody = z.object({ memoryExcluded: z.boolean() }).strict();

const readBody: z.ZodType<AppConversationReadRequest> = z
	.object({ seq: z.number().int().positive() })
	.strict();

const replyRatingBody = z.object({
	messageId: z.string().min(1).max(200),
	rating: z.enum(["up", "down"]),
});

type HistorySlimEntry = ReturnType<ConversationStore["historySlim"]>[number];

// Telegram puts the vote row on a turn's final bubble. App turns can
// commit several assistant events for one user anchor (media records,
// then the prose reply), so the rateable event is the last assistant
// event for each anchor — not every assistant row. Runs over the
// skeleton: anchor, role and seq decide winners — no payload reads.
function rateableSeqs(slim: HistorySlimEntry[]): number[] {
	const lastByAnchor = new Map<number | string, HistorySlimEntry>();
	let unanchoredRun = 0;
	let inUnanchoredRun = false;
	for (const entry of slim) {
		if (entry.role !== "assistant") {
			inUnanchoredRun = false;
			continue;
		}
		if (entry.anchorSeq !== null) {
			lastByAnchor.set(entry.anchorSeq, entry);
			inUnanchoredRun = false;
			continue;
		}
		if (!inUnanchoredRun) unanchoredRun++;
		lastByAnchor.set(`unanchored:${unanchoredRun}`, entry);
		inUnanchoredRun = true;
	}
	return [...lastByAnchor.values()].map((entry) => entry.seq);
}

// The rating seam's authority: winner seq → stored message id, for the
// whole transcript — the set survives paging because a later turn can
// demote a winner inside a page the client already holds.
function rateableIds(
	store: ConversationStore,
	conversationId: string,
	slim: HistorySlimEntry[],
): Map<number, string> {
	return store.messageIdsForSeqs(conversationId, rateableSeqs(slim));
}

function ratedReplies(
	store: ConversationStore,
	conversationId: string,
	seqToMessageId: Map<number, string>,
): AppRatedReply[] {
	return openRatings(store.db)
		.listApp(conversationId)
		.flatMap((record) => {
			if (record.eventSeq === null) return [];
			const messageId = seqToMessageId.get(record.eventSeq);
			return messageId === undefined
				? []
				: [
						{
							messageId,
							eventSeq: record.eventSeq,
							anchorSeq: record.anchorSeq,
							rating: record.rating,
							createdAt: record.createdAt,
						},
					];
		});
}

// The titler's input for a re-title: the opening message plus the last
// few user messages (where the chat ended up). Assistant text is noise
// for naming. Total stays under the titler's own input cap.
const TITLE_DIGEST_RECENT = 3;
const TITLE_DIGEST_PART_CHARS = 500;

// /messages serves the newest window plus an olderCursor instead of
// the whole transcript — history stays bounded however big it grows.
const MESSAGES_PAGE = 200;
const FOUND_LEAD = 20;
const BRANCH_MARK = " (branch)";
export function titleDigest(history: readonly Message[]): string {
	const users = history
		.filter((m) => m.role === "user")
		.map((m) => projectRollText(m.parts).trim())
		.filter((t) => t !== "");
	const [first] = users;
	if (first === undefined) return "";
	const clip = (t: string) => headOf(t, TITLE_DIGEST_PART_CHARS);
	const recent = users.slice(1).slice(-TITLE_DIGEST_RECENT);
	return [`Opening message: ${clip(first)}`, ...recent.map((t) => `Later: ${clip(t)}`)].join("\n\n");
}

export function conversationListBody(
	deps: Pick<AppChannelDeps, "store" | "runtime">,
): AppConversationList {
	const busy = new Set(deps.runtime.busyConversations());
	const earlierMains = deps.store.bots.earlierMains();
	return {
		bots: deps.store.bots.list().map((bot) => {
			const earlier = earlierMains.get(bot.id);
			return earlier === undefined ? bot : { ...bot, previousMainConversationIds: earlier.map(({ conversationId }) => conversationId) };
		}),
		conversations: deps.store.listAppConversations().map((conversation): AppConversationListItem => ({
			...conversation,
			busy: busy.has(conversation.id),
		})),
		rolling: {
			chain: deps.store.appRollChain(50).map((conversation): AppConversationListItem => ({
				...conversation,
				busy: busy.has(conversation.id),
			})),
		},
	};
}

export async function handleConversationsRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
	now: () => number = Date.now,
): Promise<Response | null> {
	const path = url.pathname;
	if (path === "/api/app/note-pin-candidates") {
		if (req.method !== "GET") return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		const input = z.string().max(500).safeParse(url.searchParams.get("q") ?? "");
		if (!input.success) {
			return Response.json({ error: z.prettifyError(input.error) }, { status: 422, headers: NO_STORE });
		}
		return Response.json(
			deps.store.chatNotePins.candidates(input.data),
			{ headers: NO_STORE },
		);
	}
	const pins = path.match(/^\/api\/app\/conversations\/([^/]+)\/note-pins$/);
	if (pins !== null && (req.method === "GET" || req.method === "PATCH")) {
		const address = conversationFromSegment(matchGroup(pins, 1));
		if (address instanceof Response) return address;
		const { id } = address;
		const query = req.method === "GET" ? url.searchParams.get("q") : null;
		if (query !== null && query.length > 500) {
			return Response.json({ error: "Search is too long" }, { status: 422, headers: NO_STORE });
		}
		const active = () => {
			const conv = deps.store.get(id);
			return conv !== null && conv.archivedAt === null &&
				deps.store.appRollDestination(id) === id;
		};
		if (req.method === "PATCH") {
			const input = await parsedJson(req, z.strictObject({ noteId: z.string().min(1).max(200), pinned: z.boolean() }));
			if (input instanceof Response) return input;
			if (!active() || !deps.store.chatNotePins.set(id, input.noteId, input.pinned)) {
				return Response.json({ error: "Chat or note is no longer available" }, { status: 404, headers: NO_STORE });
			}
		} else if (!active()) {
			return Response.json({ error: "Chat is no longer available" }, { status: 404, headers: NO_STORE });
		}
		return Response.json(deps.store.chatNotePins.view(id, query), { headers: NO_STORE });
	}
	const { store, runtime } = deps;

	const readMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/read$/);
	if (readMatch) {
		const convId = conversationFromSegment(matchGroup(readMatch, 1));
		if (convId instanceof Response) return convId;
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const parsed = await parsedJson(req, readBody);
		if (parsed instanceof Response) return parsed;
		if (store.get(convId.id) === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const moved = store.markRead(convId.id, parsed.seq);
		const body: AppConversationReadResponse = { ok: true };
		if (moved) {
			log.info("app conversation marked read", { conversation: convId.id, seq: parsed.seq });
		} else {
			log.debug("app conversation already read", { conversation: convId.id, seq: parsed.seq });
		}
		return Response.json(body, { headers: NO_STORE });
	}

	if (path === "/api/app/conversations") {
		if (req.method === "GET") {
			const body = conversationListBody(deps);
			log.debug("app conversation list served", {
				count: body.conversations.length,
				rolling: body.rolling.chain.length,
			});
			return versionedJson(body);
		}
		if (req.method === "POST") {
			const parsed = await parsedJson(req, createBody);
			if (parsed instanceof Response) return parsed;
			const cfg = deps.configRef.current;
			const bot = parsed.botId === undefined ? null : store.bots.get(parsed.botId);
			if (parsed.botId !== undefined && bot === null) {
				return Response.json({ error: "No such bot." }, { status: 404, headers: NO_STORE });
			}
			let initialSettings: ModelSettings | undefined;
			if (parsed.initialModelSettings !== undefined) {
				const resolved = resolveModelSettings(cfg, parsed.initialModelSettings);
				if (resolved instanceof Response) return resolved;
				initialSettings = resolved.settings;
			} else if (bot !== null) {
				const resolved = resolveModelSettings(cfg, {
					model: bot.model ?? cfg.model,
					thinking: clampThinkingFor(cfg.providers, bot.model ?? cfg.model, bot.thinking ?? cfg.thinking),
				});
				if (resolved instanceof Response) return resolved;
				initialSettings = resolved.settings;
			}
			const appId = parsed.id ?? randomUUID();
			const convId = `app/${appId}`;
			const pinnedNoteIds = parsed.pinnedNoteIds ?? [];
			const create = store.db.transaction(
				():
					| { kind: "ok"; conv: NonNullable<ReturnType<typeof store.get>> }
					| { kind: "memoryConflict" }
					| { kind: "settingsConflict" }
					| { kind: "botConflict" } => {
					const existing = store.get(convId);
					const existingBot = store.bots.membership(convId);
					if (existing !== null && (existingBot?.botId ?? null) !== (parsed.botId ?? null)) {
						return { kind: "botConflict" };
					}
					if (existing !== null && parsed.memoryExcluded !== undefined &&
						existing.memoryExcluded !== parsed.memoryExcluded) {
						return { kind: "memoryConflict" };
					}
					if (existing !== null && initialSettings !== undefined) {
						const stored = store.readAppSettings(existing.id, cfg);
						if (
							stored.model !== initialSettings.model ||
							clampThinkingFor(cfg.providers, stored.model, stored.thinking) !== initialSettings.thinking
						) {
							return { kind: "settingsConflict" };
						}
					}
					const row = store.resolve(
						appAddress(appId),
						paths.workspace(),
						existing !== null || initialSettings === undefined ? cfg : { ...cfg, ...initialSettings },
					);
					if (existing === null && bot !== null) store.bots.attachSideChat(row.id, bot.id);
					if (existing === null && parsed.memoryExcluded === true) {
						store.setMeta(row.id, { memoryExcluded: true });
					}
					if (parsed.title !== undefined) {
						store.setMeta(row.id, { title: parsed.title, titleImplicit: false });
					}
					if (existing === null) store.chatNotePins.pinAll(row.id, pinnedNoteIds);
					// oxlint-disable-next-line typescript/no-non-null-assertion -- row was just resolved (created or found) above in this transaction
					return { kind: "ok", conv: store.get(row.id)! };
				},
			);
			let outcome: ReturnType<typeof create>;
			try {
				outcome = create();
			} catch (err) {
				if (!(err instanceof NotePinsRefused)) throw err;
				log.warn("app conversation create refused: notes not pinnable", {
					conversation: convId,
					notes: err.noteIds,
				});
				return Response.json(
					{ error: "Some notes can't be pinned in this chat", noteIds: err.noteIds },
					{ status: 409, headers: NO_STORE },
				);
			}
			if (outcome.kind === "botConflict") {
				return Response.json({ error: "conversation belongs to a different bot" }, { status: 409, headers: NO_STORE });
			}
			if (outcome.kind === "memoryConflict") {
				return Response.json(
					{
						error: `conversation ${convId} already exists — its memory flag is unchanged; PATCH its /memory instead`,
					},
					{ status: 409, headers: NO_STORE },
				);
			}
			if (outcome.kind === "settingsConflict") {
				return Response.json(
					{ error: `conversation ${convId} already exists — its model settings are unchanged` },
					{ status: 409, headers: NO_STORE },
				);
			}
			const conv = outcome.conv;
			log.info("app conversation opened", {
				conversation: conv.id,
				...(pinnedNoteIds.length > 0 ? { pinnedNotes: pinnedNoteIds.length } : {}),
			});
			const body: AppConversationCreate = {
				id: conv.id,
				title: conv.title,
				createdAt: conv.createdAt,
			};
			return Response.json(body, { status: 201, headers: NO_STORE });
		}
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}

	const memoryMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/memory$/);
	if (memoryMatch) {
		const convId = conversationFromSegment(matchGroup(memoryMatch, 1));
		if (convId instanceof Response) return convId;
		const conv = store.get(convId.id);
		if (conv === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (req.method === "GET") {
			const body: AppConversationMemoryView = {
				memoryExcluded: conv.memoryExcluded,
			};
			return Response.json(body, { headers: NO_STORE });
		}
		if (req.method !== "PATCH") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const fresh = store.get(convId.id);
		if (fresh === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const parsed = memoryBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: z.prettifyError(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		let cancelled = 0;
		if (parsed.data.memoryExcluded !== fresh.memoryExcluded) {
			// A flag write, not a settings change: no epoch bump — a running
			// turn finishes, its retention refused at the land-time gate.
			store.setMeta(convId.id, {
				memoryExcluded: parsed.data.memoryExcluded,
			});
			if (parsed.data.memoryExcluded) {
				cancelled = store.memoryQueue.cancelConversations([convId.id, ...store.programRunChats(convId.id)]);
			}
			log.info(
				parsed.data.memoryExcluded
					? "app conversation memory excluded"
					: "app conversation memory inclusion restored",
				{ conversation: convId.id, cancelled },
			);
		}
		const body: AppConversationMemoryResponse = {
			memoryExcluded: parsed.data.memoryExcluded,
			cancelled,
		};
		return Response.json(body, { headers: NO_STORE });
	}

	const configMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/config$/);
	if (configMatch) {
		const convId = conversationFromSegment(matchGroup(configMatch, 1));
		if (convId instanceof Response) return convId;
		if (store.get(convId.id) === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (req.method !== "GET" && req.method !== "PATCH") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		// PATCH-only response fields — gathered in the PATCH branch, joined
		// onto the shared config view at the end.
		let patchExtras: Pick<AppConfigPatchResponse, "appliesFrom" | "thinkingClamped"> = {};
		if (req.method === "PATCH") {
			const parsed = await parsedJson(req, configPatchBody);
			if (parsed instanceof Response) return parsed;
			if (store.get(convId.id) === null) {
				return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
			}
			const cfg = deps.configRef.current;
			try {
				parseConfig({ ...cfg, ...parsed });
			} catch (err) {
				if (err instanceof ConfigValidationError) {
					return Response.json({ error: err.message }, { status: 422, headers: NO_STORE });
				}
				if (!(err instanceof z.ZodError)) throw err;
				return Response.json({ error: z.prettifyError(err) }, { status: 422, headers: NO_STORE });
			}
			// The raw stored pair, defaults filling gaps — no heal write:
			// clamping against the outgoing model first could erase a level
			// the destination supports.
			const stored = store.readAppSettings(convId.id, cfg);
			// A stored level the target model can't express is a lie — the
			// write persists what the wire clamp would send instead.
			const askedThinking = parsed.thinking ?? stored.thinking;
			const thinking = clampThinkingFor(
				cfg.providers,
				parsed.model ?? stored.model,
				askedThinking,
			);
			store.setMeta(convId.id, {
				...(parsed.model !== undefined ? { model: parsed.model } : {}),
				thinking,
			});
			log.info("app conversation settings changed", {
				conversation: convId.id,
				...parsed,
				...(parsed.thinking !== thinking ? { thinkingApplied: thinking } : {}),
				applies: "next turn",
			});
			patchExtras = {
				// A running turn keeps the pair it admitted on — say so in
				// the response, not only in the log.
				...(runtime.busy(convId.id) ? { appliesFrom: "next-turn" as const } : {}),
				...(askedThinking !== thinking
					? { thinkingClamped: { from: askedThinking, to: thinking } }
					: {}),
			};
		}
		const cfg = deps.configRef.current;
		const settings = store.initializeAppSettings(convId.id, cfg);
		return Response.json(
			{ ...configView(cfg, settings), ...patchExtras } satisfies AppConfigPatchResponse,
			{ headers: NO_STORE },
		);
	}

	const contextMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/context$/);
	if (contextMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(contextMatch, 1));
		if (convId instanceof Response) return convId;
		const row = store.get(convId.id);
		if (row === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const model = row.model ?? deps.configRef.current.model;
		const found: NonNullable<ReturnType<typeof contextUsageOf>>[] = [];
		const detail = store.historyDetail(convId.id);
		let lastMeteredAt = -1;
		detail.forEach((e, i) => {
			if (e.message.role !== "assistant") return;
			const u = contextUsageOf(e.message);
			if (u === null) return;
			found.push(u);
			lastMeteredAt = i;
		});
		const last = found.at(-1) ?? null;
		const rates: number[] = [];
		for (const u of found) {
			const turnInput = u.lastInput;
			const turnCacheRead = u.lastCacheRead;
			if (turnInput !== null && turnInput > 0 && turnCacheRead !== null) {
				rates.push(turnCacheRead / turnInput);
			}
		}
		let modelLimit: number | null = null;
		try {
			const { provider, modelId } = splitModelRef(model);
			const p = deps.configRef.current.providers[provider];
			modelLimit =
				(p?.kind === "codex" ? codexContextWindow(modelId, p.authFile) : null) ??
				contextLimitCached(provider, modelId);
		} catch {
			modelLimit = null;
		}
		let uncapped = false;
		try {
			uncapped = openSources(store.db).accessOf(row.id).kind !== "public" && agentTypeUncapped(row, paths.agentTypes());
		} catch (err) {
			log.warn("agent type unreadable — context view shows the capped limit", err, {
				conversation: convId.id,
			});
		}
		const limit = compactTriggerTokens(
			modelLimit !== null && modelLimit > 0 ? modelLimit : null,
			uncapped,
		);
		const metered = last?.lastInput ?? null;
		const guess = metered === null ? null : estimatedWindow(store, convId.id, detail, lastMeteredAt, metered);
		const input = guess ?? metered;
		const estimated = guess !== null;
		const cacheRead = last?.lastCacheRead ?? null;
		const body: AppContextView = {
			model,
			input,
			output: last?.output ?? null,
			cacheRead,
			cacheWrite: last?.cacheWrite ?? null,
			estimated,
			cacheHitRate: !estimated && input !== null && input > 0 && cacheRead !== null ? cacheRead / input : null,
			avgCacheHitRate: rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
			limit,
			modelLimit,
			pct: input !== null ? Math.round((input / limit) * 1000) / 10 : null,
			turns: found.length,
			segments: estimated ? null : segmentsOf(last?.promptChars ?? null, metered),
			...(last?.quota !== null && last?.quota !== undefined
				? { quota: last.quota }
				: {}),
		};
		log.debug("app context served", {
			conversation: convId.id,
			input,
			limit,
			modelLimit,
			turns: body.turns,
		});
		return Response.json(body, { headers: NO_STORE });
	}

	// The document reader: a byte route for the app's file modal, not a
	// workspace browser — one conversation's workdir, realpath-contained,
	// capped, with the auth/.git refusals inside readWorkspaceFile.
	const fileMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/file$/);
	if (fileMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(fileMatch, 1));
		if (convId instanceof Response) return convId;
		const conv = store.get(convId.id);
		if (conv === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const from = url.searchParams.get("path") ?? "";
		if (from === "") {
			return Response.json({ error: "missing path" }, { status: 422, headers: NO_STORE });
		}
		let workdir: string;
		try {
			workdir = conversationWorkdir(store, conv);
		} catch (err) {
			return Response.json(
				{ error: err instanceof Error ? err.message : String(err) },
				{ status: 500, headers: NO_STORE },
			);
		}
		const r = readWorkspaceFile(workdir, from);
		if ("error" in r) {
			log.info("app file refused", { conversation: conv.id, path: from, reason: r.error });
			return Response.json(
				{ error: r.code === "not-found" ? `File not found: ${from}` : r.error.replace(/^refused: /, "") },
				{ status: workspaceReadStatus(r), headers: NO_STORE },
			);
		}
		log.debug("app file served", { conversation: conv.id, path: r.path, bytes: r.data.byteLength });
		// Direct navigation must never render a stored document in the app
		// origin — the reader pulls it through fetch and renders it itself.
		return new Response(r.data, {
			headers: {
				"content-type": Bun.file(r.path).type || "application/octet-stream",
				"content-disposition": "attachment",
				"content-security-policy": "sandbox",
				"x-content-type-options": "nosniff",
				...NO_STORE,
			},
		});
	}

	const windowMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/window$/);
	if (windowMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(windowMatch, 1));
		if (convId instanceof Response) return convId;
		const row = store.get(convId.id);
		if (row === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (deps.windowCapture === undefined) {
			return Response.json(
				{ error: "the context window view is not wired" },
				{ status: 503, headers: NO_STORE },
			);
		}
		const trajectoryOnly = url.searchParams.get("part") === "trajectory";
		const stored = trajectoryOnly ? null : deps.windowCapture.read(convId.id);
		const trajectory = store.db.transaction(() => {
			const calls = listCalls(store.db, convId.id);
			const sinceMs = calls.length === 0 ? 0 : Math.min(...calls.map((call) => call.startedMs));
			const untilMs = calls.length === 0 ? 0 : Math.max(...calls.map((call) => call.startedMs));
			const callIds = calls.map((call) => call.callId);
			const toolRuns = listToolRuns(store.db, convId.id, sinceMs, callIds);
			return {
				calls,
				toolRuns,
				callCount: countCalls(store.db, convId.id),
				toolRunCount: countToolRuns(store.db, convId.id, sinceMs, callIds),
				runs: listRuns(
					store.db,
					convId.id,
					sinceMs,
					untilMs,
					toolRuns.map((tool) => tool.runId),
				),
				nowMs: now(),
			};
		})();
		const body: AppWindowView = {
			model: row.model ?? deps.configRef.current.model,
			capturedAt: stored === null ? null : new Date(stored.capturedMs).toISOString(),
			capturedModel: stored?.model ?? null,
			steps: stored?.step ?? null,
			segments: stored?.capture.segments ?? null,
			system: stored?.capture.system ?? null,
			tools: stored?.capture.tools ?? null,
			messages: stored?.capture.messages ?? null,
			calls: trajectory.calls.map((c) => ({
				callId: c.callId,
				purpose: c.purpose,
				model: c.model,
				startedMs: c.startedMs,
				finishedMs: c.finishedMs,
				status: c.status,
				inputTokens: c.inputTokens,
				outputTokens: c.outputTokens,
				cacheRead: c.cacheRead,
				cacheWrite: c.cacheWrite,
				prefixRelation: c.prefixRelation,
				sharedMessages: c.sharedMessages,
			})),
			toolRuns: trajectory.toolRuns,
			runs: trajectory.runs,
			callCount: trajectory.callCount,
			toolRunCount: trajectory.toolRunCount,
			nowMs: trajectory.nowMs,
		};
		log.debug("app window served", {
			conversation: convId.id,
			captured: stored !== null,
			trajectoryOnly,
			calls: body.calls.length,
			toolRuns: body.toolRuns.length,
			messages: body.messages?.length ?? 0,
		});
		return Response.json(body, { headers: NO_STORE });
	}

	const ratingsMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/ratings$/);
	if (ratingsMatch) {
		const convId = conversationFromSegment(matchGroup(ratingsMatch, 1));
		if (convId instanceof Response) return convId;
		if (store.get(convId.id) === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const slim = store.historySlim(convId.id);
		const bySeq = new Map(slim.map((entry) => [entry.seq, entry]));
		const seqToId = rateableIds(store, convId.id, slim);
		const ratings = openRatings(store.db);
		if (req.method === "GET") {
			const body: AppReplyRatingList = {
				ratings: ratedReplies(store, convId.id, seqToId),
			};
			return Response.json(body, { headers: NO_STORE });
		}
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const body = await parsedJson(req, replyRatingBody);
		if (body instanceof Response) return body;
		const seq = new Map([...seqToId].map(([s, mid]) => [mid, s])).get(body.messageId);
		const entry = seq === undefined ? undefined : bySeq.get(seq);
		if (entry === undefined) {
			return Response.json(
				{ error: "no such assistant reply" },
				{ status: 404, headers: NO_STORE },
			);
		}
		ratings.recordApp({
			conversationId: convId.id,
			anchorSeq: entry.anchorSeq,
			eventSeq: entry.seq,
			rating: body.rating,
		});
		const record = ratings.latestEvent(convId.id, entry.seq);
		if (record === null) {
			log.warn("app reply rating vanished after write", {
				conversation: convId.id,
				eventSeq: entry.seq,
			});
			return Response.json({ error: "no such assistant reply" }, { status: 404, headers: NO_STORE });
		}
		const rating: AppRatedReply = {
			messageId: body.messageId,
			eventSeq: entry.seq,
			anchorSeq: record.anchorSeq,
			rating: record.rating,
			createdAt: record.createdAt,
		};
		log.info("app reply rated", {
			conversation: convId.id,
			eventSeq: entry.seq,
			rating: record.rating,
		});
		const response: AppReplyRatingResponse = { rating };
		return Response.json(response, { headers: NO_STORE });
	}

	const convMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/messages$/);
	if (convMatch) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(convMatch, 1));
		if (convId instanceof Response) return convId;
		if (store.get(convId.id) === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const slim = store.historySlim(convId.id);
		// The window cut rides the skeleton's causal order: ?before=k:s
		// serves the page that ENDS right before the entry the cursor
		// names, so a mid-order anchored arrival can never skip or
		// double-serve a row.
		let end = slim.length;
		const { searchParams } = new URL(req.url);
		const before = searchParams.get("before");
		if (before !== null) {
			const m = /^(\d+):(\d+)$/.exec(before);
			if (m === null) {
				return Response.json({ error: "bad cursor" }, { status: 400, headers: NO_STORE });
			}
			const ck = Number(m[1]);
			const cs = Number(m[2]);
			// First entry at or after the cursor — the cursor's own index
			// while it stands, its insertion point after a rewind.
			const i = slim.findIndex((e) => {
				const k = e.anchorSeq ?? e.seq;
				return k > ck || (k === ck && e.seq >= cs);
			});
			end = i === -1 ? slim.length : i;
		}
		let start = Math.max(0, end - MESSAGES_PAGE);
		const through = searchParams.get("through");
		if (through !== null) {
			const found = store.messageEvent(convId.id, through);
			const at = found === null ? -1 : slim.findIndex((e) => e.seq === found.seq);
			if (at === -1 || at >= end) {
				return Response.json({ error: "no such message" }, { status: 404, headers: NO_STORE });
			}
			start = Math.max(0, Math.min(start, at - FOUND_LEAD));
		}
		const indexBySeq = new Map(slim.map((entry, index) => [entry.seq, index]));
		for (;;) {
			if (start === 0) break;
			let earliest = start;
			for (const entry of store.historyData(
				convId.id,
				slim.slice(start, end).map((row) => row.seq),
			)) {
				const steerSeqs = [
					...messageSteerRecords(entry.message).map((record) => record.seq),
					...recordedSteerMessageIds(entry.message).flatMap(
						(id) => store.messageEvent(convId.id, id)?.seq ?? [],
					),
				];
				for (const seq of steerSeqs) {
					const at = indexBySeq.get(seq);
					if (at !== undefined && at < earliest) earliest = at;
				}
			}
			if (earliest === start) break;
			start = earliest;
		}
		const entries = store.historyData(
			convId.id,
			slim.slice(start, end).map((e) => e.seq),
		);
		// Fold marks render where the fold RAN (design/compaction.md →
		// "Fold marks in the app"): afterIndex is the last message whose
		// created_at is at or before the compaction row's — not the cut.
		// eventsCompacted still counts the folded span: consecutive
		// boundaries over the causal order, matching runCompaction's
		// slice. firstKeptIndex is the cut's far side — the first message
		// the model still sees verbatim. All indexes are
		// transcript-absolute — the client subtracts its loaded base.
		const causal = slim.map((entry) => entry.anchorSeq ?? entry.seq);
		const createdMs = slim.map((entry) => Date.parse(entry.createdAt));
		const compactions: AppCompactionMark[] = [];
		let prevUpto = 0;
		for (const mark of store.listCompactions(convId.id)) {
			let upto = prevUpto;
			// oxlint-disable-next-line typescript/no-non-null-assertion -- upto < causal.length bounds the index
			while (upto < causal.length && causal[upto]! <= mark.boundarySeq) upto++;
			// #403 split turns: the split event is both folded and kept —
			// its prefix folded, its suffix the model's first kept message.
			// Point firstKeptIndex at it and stop counting it as compacted;
			// it is the last causal ≤ boundary, so this only ever steps back
			// onto it.
			const markSplit = mark.split;
			if (markSplit !== null) {
				const splitIdx = slim.findIndex((s) => s.seq === markSplit.seq);
				if (splitIdx >= 0 && splitIdx < upto) upto = splitIdx;
			}
			const foldMs = Date.parse(mark.createdAt);
			let afterIndex = -1;
			for (let i = 0; i < createdMs.length; i++) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- i < createdMs.length bounds the index
				if (createdMs[i]! <= foldMs) afterIndex = i;
			}
			compactions.push({
				boundarySeq: mark.boundarySeq,
				afterIndex,
				firstKeptIndex: upto,
				eventsCompacted: upto - prevUpto,
				tailEvents: mark.tailEvents,
				tokensBefore: mark.tokensBefore,
				summary: mark.summary,
				model: mark.model,
				createdAt: mark.createdAt,
			});
			prevUpto = upto;
		}
		const seqToId = rateableIds(store, convId.id, slim);
		const steerSeqs = new Set<number>();
		for (const entry of entries) {
			for (const record of messageSteerRecords(entry.message)) steerSeqs.add(record.seq);
		}
		const steerIds = store.messageIdsForSeqs(convId.id, [...steerSeqs]);
		const slimBySeq = new Map(slim.map((entry) => [entry.seq, entry]));
		const resolveSteer = (seq: number) => {
			const row = slimBySeq.get(seq);
			const messageId = steerIds.get(seq);
			return row === undefined || messageId === undefined
				? null
				: { messageId, createdAt: row.createdAt };
		};
		const missingSteer = (info: { messageId: string; seq: number }): void =>
			log.warn("steer landing target missing from served history — marker skipped", {
				conversation: convId.id,
				messageId: info.messageId,
				seq: info.seq,
			});
		// Every served message carries its append stamp as
		// `metadata.createdAt` — the row's own clock, so pre-stamp turns
		// and non-reply events (user, system) answer "how old" too. The
		// store's blob is never rewritten; the key lands at serve time.
		const body: AppMessageList = {
			messages: entries.map((entry) => ({
				...entry.message,
				parts: projectSteerParts(entry.message, resolveSteer, missingSteer).map((part) =>
					withoutProviderData(part),
				),
				metadata: {
					...(typeof entry.message.metadata === "object" && entry.message.metadata !== null
						? metadataWithoutProviderData(entry.message.metadata)
						: {}),
					createdAt: entry.createdAt,
				},
			})),
			start,
			// The next page ends right before this window's first entry.
			olderCursor:
				// oxlint-disable-next-line typescript/no-non-null-assertion -- start > 0 means start = end - MESSAGES_PAGE with end <= slim.length, so slim[start] exists
				start > 0 ? `${causal[start]}:${slim[start]!.seq}` : null,
			...(before === null ? { throughSeq: slim.reduce((max, entry) => Math.max(max, entry.seq), 0) } : {}),
			ratings: ratedReplies(store, convId.id, seqToId),
			rateableMessageIds: [...seqToId.values()],
			compactions,
		};
		log.debug("app history served", { conversation: convId.id, messages: body.messages.length });
		return Response.json(body, { headers: NO_STORE });
	}

	// Branch: a new app conversation holding this one's causal prefix
	// through one durable message. The source is never touched — the
	// operator's escape hatch from a destructive edit, and the way to
	// explore a different answer without losing the first.
	const branchMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/branch$/);
	if (branchMatch) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(branchMatch, 1));
		if (convId instanceof Response) return convId;
		const conv = store.get(convId.id);
		if (conv === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		const parsed = await parsedJson(req, branchBody);
		if (parsed instanceof Response) return parsed;
		// A live turn would copy a half-written tail; an interrupted one
		// would copy an exchange whose reply is still owed.
		if (runtime.busy(convId.id)) {
			return Response.json(
				{ error: "a turn is running — wait for it to finish, then branch" },
				{ status: 409, headers: NO_STORE },
			);
		}
		const target = store.messageEvent(convId.id, parsed.messageId);
		if (target === null) {
			return Response.json({ error: "no such message" }, { status: 404, headers: NO_STORE });
		}
		const title = conv.title === null ? null : `${headOf(conv.title, 200 - BRANCH_MARK.length)}${BRANCH_MARK}`;
		const cfg = deps.configRef.current;
		const stored = store.readAppSettings(convId.id, cfg);
		const subagentOnly = cfg.providers[splitModelRef(stored.model).provider]?.kind === "acp";
		const forked = store.forkToApp(
			convId.id,
			randomUUID(),
			paths.workspace(),
			title,
			subagentOnly ? { model: cfg.model, thinking: cfg.thinking } : stored,
			{
				throughSeq: target.seq,
				titleImplicit: false,
			},
		);
		log.info("app conversation branched", {
			conversation: forked.id,
			from: convId.id,
			message: parsed.messageId,
			throughSeq: target.seq,
		});
		const body: AppConversationBranch = {
			id: forked.id,
			title: forked.title,
			createdAt: forked.createdAt,
		};
		return Response.json(body, { status: 201, headers: NO_STORE });
	}

	const suggestTitleMatch = path.match(/^\/api\/app\/conversations\/([^/]+)\/suggest-title$/);
	if (suggestTitleMatch) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const convId = conversationFromSegment(matchGroup(suggestTitleMatch, 1));
		if (convId instanceof Response) return convId;
		const conv = store.get(convId.id);
		if (conv === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (deps.titleFor === undefined) {
			return Response.json({ error: "titling unavailable" }, { status: 503, headers: NO_STORE });
		}
		const input = titleDigest(store.history(convId.id));
		if (input === "") {
			return Response.json(
				{ error: "nothing to title yet — the conversation has no user text" },
				{ status: 422, headers: NO_STORE },
			);
		}
		try {
			const current = flatLine(conv.title ?? "");
			const settings = store.readAppSettings(convId.id, {
				model: deps.configRef.current.model,
				thinking: deps.configRef.current.thinking,
			});
			const title = await deps.titleFor(input, {
				...(current === "" ? {} : { avoid: current }),
				model: settings.model,
			});
			if (title === null || title === "") {
				log.warn("app suggest-title empty", { conversation: convId.id, inputChars: input.length });
				return Response.json(
					{ error: "No title came back. Try again." },
					{ status: 502, headers: NO_STORE },
				);
			}
			log.info("app suggest-title", { conversation: convId.id, inputChars: input.length, title });
			const body: AppSuggestTitleResponse = { title };
			return Response.json(body, { headers: NO_STORE });
		} catch (err) {
			log.error("app suggest-title failed", err, { conversation: convId.id });
			return Response.json(
				{ error: providerFailureMessage(err, "try") ?? "The model could not write a title. Check the model and try again." },
				{ status: 502, headers: NO_STORE },
			);
		}
	}

	const convItemMatch = path.match(/^\/api\/app\/conversations\/([^/]+)$/);
	if (convItemMatch) {
		const convId = conversationFromSegment(matchGroup(convItemMatch, 1));
		if (convId instanceof Response) return convId;
		const item = store.get(convId.id);
		if (item === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (req.method === "GET") {
			const body: AppConversationItem = { id: item.id, title: item.title };
			return Response.json(body, { headers: NO_STORE });
		}
		if (req.method === "PATCH") {
			const refusedJson = jsonBodyRefusal(req);
			if (refusedJson !== null) return refusedJson;
			let json: unknown;
			try {
				json = await req.json();
			} catch {
				return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
			}
			if (store.get(convId.id) === null) {
				return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
			}
			const parsed = convPatchBody.safeParse(json);
			if (!parsed.success) {
				return Response.json(
					{ error: z.prettifyError(parsed.error) },
					{ status: 422, headers: NO_STORE },
				);
			}
			if (parsed.data.archived === true) {
				const membership = store.bots.membership(convId.id);
				if (membership !== null && membership.mainOrdinal !== null) {
					log.info("app conversation archive refused", { conversation: convId.id, bot: membership.botId });
					return Response.json(
						{ error: "This chat is a bot's main chat." },
						{ status: 409, headers: NO_STORE },
					);
				}
			}
			if (parsed.data.pinned === true) {
				const row = store.get(convId.id);
				const stays =
					parsed.data.archived === false ||
					(parsed.data.archived === undefined && row?.archivedAt === null);
				if (!stays) {
					return Response.json(
						{ error: "cannot pin an archived conversation — unarchive it first" },
						{ status: 409, headers: NO_STORE },
					);
				}
			}
			store.setMeta(convId.id, {
				...(parsed.data.title !== undefined
					? { title: parsed.data.title, titleImplicit: false }
					: {}),
				...(parsed.data.archived !== undefined ? { archived: parsed.data.archived } : {}),
				...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
			});
			if (parsed.data.archived === true) {
				deps.hands?.screenConversationArchived(convId.id);
			}
			if (parsed.data.title !== undefined) {
				log.info("app conversation renamed", { conversation: convId.id });
			}
			if (parsed.data.archived !== undefined) {
				log.info(
					parsed.data.archived ? "app conversation archived" : "app conversation unarchived",
					{ conversation: convId.id },
				);
			}
			if (parsed.data.pinned !== undefined) {
				log.info(parsed.data.pinned ? "app conversation pinned" : "app conversation unpinned", {
					conversation: convId.id,
				});
			}
			const body: AppConversationPatch = {
				...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
				...(parsed.data.archived !== undefined ? { archived: parsed.data.archived } : {}),
				...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
			};
			return Response.json(body, { headers: NO_STORE });
		}
		if (req.method === "DELETE") {
			const subagents = store.subagentIds(convId.id);
			const refusal = [convId.id, ...subagents]
				.map((id) => store.deleteRefusal(id))
				.find((text) => text !== null) ?? null;
			if (refusal !== null) {
				log.warn("app conversation delete refused", { conversation: convId.id, refusal });
				return Response.json({ error: refusal }, { status: 409, headers: NO_STORE });
			}
			for (const subagent of subagents) {
				deps.agents?.stop(subagent);
				runtime.stop(subagent);
			}
			deps.agents?.stop(convId.id);
			const { stopped } = runtime.stop(convId.id);
			let deleted: string[];
			try {
				deleted = store.deleteConversationTree(convId.id);
			} catch (err) {
				if (!(err instanceof DeleteRefused)) throw err;
				log.warn("app conversation delete refused after fence", {
					conversation: convId.id,
					turnFenced: stopped,
					refusal: err.message,
				});
				return Response.json({ error: err.message }, { status: 409, headers: NO_STORE });
			}
			log.info("app conversation deleted", {
				conversation: convId.id,
				turnFenced: stopped,
				subagents: deleted.length - 1,
			});
			return Response.json({ ok: true }, { headers: NO_STORE });
		}
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}

	return null;
}
