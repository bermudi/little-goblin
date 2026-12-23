// Durability = WAL + transactions, not the tree's tmp/fsync/rename convention.

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Message } from "./message.ts";
import { openChatNotePins } from './chat-note-pins.ts';
import type { ChatNotePins } from './chat-note-pins.ts';
import { z } from "zod";
import { defaultBotFolder, makeBotStore } from './bots.ts';
import type { BotStore } from './bots.ts';
import { clampThinkingFor } from "./agent/thinking.ts";
import { loadConfig } from "./config.ts";
import { splitModelRef, thinkingLevels } from './config-schema.ts';
import type { Config, ThinkingLevel } from './config-schema.ts';
import { MemoryDestinations } from "./memory/destinations.ts";
import type { MemoryDocument } from "./memory/hindsight.ts";
import { MemoryContexts, messageText } from './memory/mod.ts';
import type { MemoryEligibility } from './memory/mod.ts';
import { MemoryQueue } from "./memory/queue.ts";
import { appAddress, channelOf, formatAddress } from './conversation-address.ts';
import type { ConversationAddress } from './conversation-address.ts';
import { ensureDir, paths } from "./home-layout.ts";
import { log } from "./log.ts";
import { parseEvent } from './conversation-events.ts';
import { flatLine } from './flat-line.ts';
import { previewText } from './conversation-preview.ts';
import type { CompactionWrite } from './conversation-events.ts';
import { makeConversationHistory } from './conversation-history.ts';
import type { HistoryContextRow, HistoryHit } from './conversation-history.ts';
import { makeConversationCompaction } from "./conversation-compaction.ts";
import { makeConversationDelete } from "./conversation-delete.ts";
import { makeConversationFork } from "./conversation-fork.ts";
import { makeConversationRolling } from "./conversation-rolling.ts";
import { makeAppRollDestination, makeConversationAppRolling } from "./conversation-app-rolling.ts";
import { makeConversationTranscript } from './conversation-transcript.ts';
import type { MessageEdit } from './conversation-transcript.ts';
import { prepareConversationQueries } from './conversation-queries.ts';
import type { Row } from './conversation-queries.ts';
import { ensureConversationSchema } from "./conversation-schema.ts";
import { makeConversationSettings } from './conversation-settings.ts';
import type { ConversationMetaPatch, ModelSettings } from './conversation-settings.ts';
import { SQLITE_BUSY_TIMEOUT_MS } from "./sqlite.ts";
import { toConversation } from './conversation-read.ts';
import type { AppConversationSummary, Conversation, ConversationReads } from './conversation-read.ts';

// Called at admission (and manual compaction), never at submit time:
// a queued turn sees the latest settings, a running turn keeps its copy.
export function captureConversationSettings(
	store: ConversationStore,
	conv: Conversation,
	cfg: Config,
): Conversation & ModelSettings {
	const settings: ModelSettings =
		channelOf(conv.id) === "app"
			? store.initializeAppSettings(conv.id, cfg)
			: { model: cfg.telegram.model ?? cfg.model, thinking: cfg.telegram.thinking ?? cfg.thinking };
	return { ...conv, ...settings };
}

function storedSettings(row: { model: string | null; thinking: string | null }): { model?: string; thinking?: string } {
	return {
		...(row.model === null ? {} : { model: row.model }),
		...(row.thinking === null ? {} : { thinking: row.thinking }),
	};
}

function configLanded(next: Config): boolean {
	try {
		return Bun.deepEquals(loadConfig(), next);
	} catch {
		return false;
	}
}

export function commitConfigWithAppSettings(
	store: ConversationStore,
	previous: Config,
	next: Config,
	renames: Record<string, string>,
	write: () => void,
): void {
	const targets = new Set(Object.values(renames));
	const removed = (provider: string): boolean =>
		!Object.hasOwn(next.providers, provider) ||
		(targets.has(provider) && Object.hasOwn(previous.providers, provider));
	let moved = 0;
	let renamed = 0;
	store.db.transaction(() => {
		for (const id of store.listAppConversationIds()) {
			// oxlint-disable-next-line typescript/no-non-null-assertion -- id was just listed from this store inside the same synchronous transaction
			const row = store.get(id)!;
			const ref = row.model ?? previous.model;
			const thinkingRaw = row.thinking ?? previous.thinking;
			const thinkingParsed = z.enum(thinkingLevels).safeParse(thinkingRaw);
			if (!thinkingParsed.success) {
				throw new Error(
					`conversations.thinking for ${id}: ${z.prettifyError(thinkingParsed.error)}`,
				);
			}
			const thinking = thinkingParsed.data;
			const { provider, modelId } = splitModelRef(ref);
			if (Object.hasOwn(renames, provider)) {
				store.setMeta(id, { model: `${renames[provider]}/${modelId}` });
				renamed++;
			} else if (removed(provider)) {
				store.setMeta(id, {
					model: next.model,
					thinking: clampThinkingFor(next.providers, next.model, thinking),
				});
				moved++;
			} else {
				store.initializeAppSettings(id, previous);
			}
		}
		for (const bot of store.bots.list()) {
			if (bot.model === null) continue;
			const { provider, modelId } = splitModelRef(bot.model);
			if (Object.hasOwn(renames, provider)) {
				store.bots.patch(bot.id, { model: `${renames[provider]}/${modelId}` });
			} else if (removed(provider)) {
				store.bots.patch(bot.id, { model: null });
			}
		}
		try {
			write();
		} catch (err) {
			if (!configLanded(next)) throw err;
			log.error("config replaced, but the write reported a failure", err);
		}
	})();
	if (moved > 0 || renamed > 0) {
		log.info("app chats followed a model service change", { moved, renamed });
	}
}

// The write side plus the shared handles. Every read lives on
// ConversationReads (conversation-read.ts), which this extends —
// consumers that only read type against the reads view.
export interface ConversationStore extends ConversationReads {
	// Shared handle — the memory/outage modules each own tables in this file.
	readonly db: Database;
	readonly bots: BotStore;
	readonly chatNotePins: ChatNotePins;
	readonly memoryQueue: MemoryQueue;
	readonly memoryContexts: MemoryContexts;
	// Boot records the live endpoint+bank so forget can reconstruct a
	// previous bank's client.
	readonly memoryDestinations: MemoryDestinations;
	setCompaction(id: string, compaction: CompactionWrite): void;
	markRead(id: string, seq: number): boolean;
	// Get-or-create. Private DMs route through rolling.ts — a legacy
	// dm:<chat> row here is history, never current. (cwd is a legacy
	// NOT NULL column: stamped, ignored.)
	resolve(addr: ConversationAddress, defaultCwd: string, defaults?: ModelSettings): Conversation;
	// One current dm:<chat>:<n> per private chat; rollDm mints n+1 linked
	// to the selected source, selected atomically. n is a creation
	// high-water, never rewound by /back.
	rollDm(chatId: number, defaultCwd: string): Conversation;
	currentAppRoll(): Conversation | null;
	rollApp(config: Config): Conversation;
	rollBotMain(botId: string, config: Config): Conversation;
	appRollChain(limit: number): AppConversationSummary[];
	isAppRoll(id: string): boolean;
	unrollApp(id: string): boolean;
	appRollDestination(id: string): string;
	// Atomically select the predecessor and reset the quiet-gap clock;
	// null = no state change. No history replays; the caller owns logs
	// and pending input.
	backDm(chatId: number): Conversation | null;
	forkToApp(
		fromId: string,
		appId: string,
		defaultCwd: string,
		title: string | null,
		defaults?: ModelSettings,
		opts?: {
			throughSeq?: number;
			projectId?: string | null;
			// A branch copies a real title; a spin-off's provisional name
			// stays implicit so the retitle path can improve it.
			titleImplicit?: boolean;
		},
	): Conversation;
	// Edit a user message: drop it and every causally later event in one
	// transaction, sweep their compaction/recall/projection/rating
	// dependents, then append the edited message at a seq no event has
	// ever used. The epoch advances with the rewind — pre-edit wake
	// claims fail closed instead of resubmitting dead seqs — and the
	// captured context window drops with the content it described. One
	// transaction, so an interrupted write cannot leave a hole where the
	// transcript was. Null when the id is not a user event of this
	// conversation; the caller fences live work and owns the log line.
	// Queued retention for the dropped tail is cancelled after the
	// commit (an already-retained memory is not recalled here).
	editUserMessage(id: string, messageId: string, message: Message): MessageEdit | null;
	// Initialize missing app settings once, no reset, no epoch fence;
		// missing/non-app ids throw.
		initializeAppSettings(
			id: string,
			defaults: ModelSettings & { providers?: Config["providers"] },
		): ModelSettings;
	// Mint a native-subagent child conversation (design/agents.md →
	// agent): a fresh app row carrying its parent link and agent-type
	// mark, memory off from birth. One transaction; a minted-id collision
	// throws. The caller owns the registry row and the log line.
	// createdAt comes from the caller (clock-reads.test.ts): the store
	// reads no wall clock on this path.
	resolveAgentChild(
		parent: Conversation,
		agentType: string,
		task: string,
		defaults: ModelSettings,
		createdAt: string,
	): Conversation;
	setMeta(id: string, patch: ConversationMetaPatch): void;
	fixedWorkdir(id: string): string | null;
	bumpEpoch(id: string, previousEpoch?: number): number;
	// Stop is a quiet no-op when the conversation row has already been deleted.
	bumpEpochIfPresent(id: string): number | null;
	savePromptSnapshot(id: string, text: string, sources: string[], toolsJson?: string | null): void;
	setPromptSnapshotTools(id: string, toolsJson: string): void;
	saveLastTurnTools(id: string, epoch: number, toolsJson: string | null): void;
	lastTurnTools(id: string): { epoch: number; tools: unknown[]; json: string } | null;
	// Compaction busts the prompt prefix anyway — the snapshot rebuilds
	// from current files on the next turn.
	clearPromptSnapshot(id: string): void;
	// One transaction; seq assigned here and returned (one per message,
	// in order) — callers that journal the event need the real seq, not
	// a lastUserSeq inference. anchorSeq ties a response to the user
	// event that triggered its turn.
	append(
		id: string,
		messages: Message[],
		opts?: {
			anchorSeq?: number | null;
			memory?: { target: string; document: MemoryDocument };
			// Force the ineligible stamp even when the live flag is on:
			// a reply that derived from an excluded-era input stays out
			// of every memory-bound projection, same as excluded-era
			// events themselves.
			exclude?: boolean;
		},
	): number[];
	// INSERT OR IGNORE in one transaction, so a re-scan can never rewrite
	// a committed row. Returns the number of rows actually inserted.
	applyEventProjections(
		id: string,
		rows: {
			seq: number;
			toolCallId: string;
			replacement: string;
			routeKey: string;
			settingsHash: string;
		}[],
	): number;
	// Bind a landed Telegram message id to the reply event it carries —
	// the 🔊 button's durable handle. Recorded at turn finalize, one row
	// per delivered chunk, all pointing at the same reply seq.
	recordDelivery(id: string, messageId: number, seq: number): void;
	deleteRefusal(id: string): string | null;
	deleteConversation(id: string): void;
	deleteConversationTree(id: string): string[];
	subagentIds(id: string): string[];
	close(): void;
}

export function openStore(dbPath: string): ConversationStore {
	const db = new Database(dbPath);
	// Telegram acks after the inbox insert: WAL/NORMAL survives a crash,
	// but host power loss could discard an acked commit — FULL syncs
	// before we return.
	db.run("PRAGMA synchronous = FULL");
	// No default busy handler: an operator's sqlite3 session or a
	// checkpoint holding the write lock would fail the next insert on the
	// spot — the inbox insert that precedes the Telegram ack included. The
	// wait is bounded short: connections in this one thread share the
	// file, so a nested cross-connection write (a bug) must still surface
	// within seconds, not wedge the event loop.
	db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
	// After busy_timeout: switching to WAL needs a lock a concurrent reader
	// can hold, and without a handler the open fails on the spot (#558).
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA foreign_keys = ON");
	ensureConversationSchema(db);
	const bots = makeBotStore(db);
	const fixedWorkdir = db.query<{ fixed_workdir: string | null }, [string]>(
		"SELECT fixed_workdir FROM conversations WHERE id = ?",
	);
	const chatNotePins = openChatNotePins(db);
	const memoryQueue = new MemoryQueue(db);
	const memoryContexts = new MemoryContexts(db);
	const memoryDestinations = new MemoryDestinations(db);
	const queries = prepareConversationQueries(db);
	const {
		qGet,
		qInsertConv,
		qInsertAgentConv,
		qDmRoll,
		qLastActivity,
		qHistory,
		qToolHistory,
		qHistoryCausal,
		qEventBySeq,
		qHistorySlim,
		qHistoryData,
		qMessageIds,
		qLastByRole,
		qLastEventSeq,
		qLastUserSeq,
		qLastReplyAnchor,
		qEligibleSeqs,
		qProjections,
		qInsertProjection,
		qEpoch,
		qSearch,
		qSearchCount,
		qMatching,
		qSearchable,
		qSaidBetween,
		qContext,
		qListApp,
		qLastAppEvent,
		qNewReply,
	} = queries;

	const rolling = makeConversationRolling(db, queries, toConversation);

	const {
		applyPatch,
		readSettings,
		initializeSettings,
		bump,
		bumpIfPresent,
	} = makeConversationSettings(db, qGet, qEpoch);

	const compaction = makeConversationCompaction(queries);

	const fork = makeConversationFork(db, queries, applyPatch, toConversation, bots);

	const historyView = makeConversationHistory(
		db,
		{
			qHistory,
			qToolHistory,
			qHistoryCausal,
			qEventBySeq,
			qHistorySlim,
			qHistoryData,
			qMessageIds,
			qLastByRole,
			qProjections,
			qInsertProjection,
			qSearch,
			qSearchCount,
			qMatching,
			qSearchable,
			qSaidBetween,
			qContext,
		},
		compaction.getCompaction,
	);

	const transcript = makeConversationTranscript(db, queries, {
		memoryQueue,
		bots,
		chatNotePins,
		bump,
		messageEvent: historyView.messageEvent,
	});

	const deletion = makeConversationDelete(db, queries, memoryQueue, bots, (conversationId, messages) => {
		transcript.append(conversationId, messages);
	});

	function resolveConversation(
		addr: ConversationAddress,
		defaultCwd: string,
		defaults?: ModelSettings,
	): Conversation {
		return db.transaction(() => {
			const id = formatAddress(addr);
			const existing = qGet.get(id);
			if (existing) {
				if (addr.kind === "app" && defaults) initializeSettings(id, defaults);
				// oxlint-disable-next-line typescript/no-non-null-assertion -- existing was just fetched by this id above and nothing deletes it in between
				return toConversation(qGet.get(id)!);
			}
			// Fillers — channelOf routes on the prefix, never these columns.
			qInsertConv.run(
				id,
				addr.chatId,
				addr.kind === "topic" ? addr.threadId : null,
				defaultCwd,
				new Date().toISOString(),
			);
			if (addr.kind === "app" && defaults) initializeSettings(id, defaults);
			const created = qGet.get(id);
			if (!created) throw new Error(`conversation ${id} insert failed`);
			return toConversation(created);
		})();
	}

	function summarizeAppConversation(id: string): AppConversationSummary | null {
		const row = qGet.get(id);
		if (row === null) return null;
		const last = qLastAppEvent.get(id);
		const message = last === null ? null : parseEvent(id, last.seq, last.role, last.data);
		return {
			id,
			...storedSettings(row),
			title: row.title === null ? null : flatLine(row.title) || null,
			createdAt: row.created_at,
			updatedAt: last?.created_at ?? row.created_at,
			preview: message === null ? "" : previewText(message),
			archivedAt: row.archived_at,
			pinnedAt: row.pinned_at,
			projectId: row.project_id,
			parentId: row.parent_conversation_id,
			newReply: qNewReply.get(id)?.new_reply ?? null,
		};
	}

	const appRolling = makeConversationAppRolling<Conversation, AppConversationSummary, Config>(
		db,
		queries,
		(id) => {
			const row = qGet.get(id);
			return row ? toConversation(row) : null;
		},
		(id, config, previousId) => {
			if (previousId === null) {
				return resolveConversation(appAddress(id), paths.workspace(), config);
			}
			const carried = readSettings(previousId, config);
			return resolveConversation(appAddress(id), paths.workspace(), {
				...config,
				model: carried.model,
				thinking: carried.thinking,
			});
		},
		summarizeAppConversation,
	);
	const appRollDestination = makeAppRollDestination(db);

	const lastAppEventCache = new Map<
		string,
		{ eventId: number; createdAt: string; preview: string }
	>();

	return {
		db,
		bots,
		chatNotePins,
		memoryQueue,
		memoryContexts,
		memoryDestinations,
		...historyView,

		...compaction,

		resolve: resolveConversation,

		get(id) {
			const row = qGet.get(id);
			return row ? toConversation(row) : null;
		},

		epochOf(id) {
			return qEpoch.get(id)?.epoch ?? null;
		},

		listGuestConversationIds(chatId) {
			return db
				.query<{ id: string }, [string]>(
					"SELECT id FROM conversations WHERE id LIKE 'guest:' || ? || ':%'",
				)
				.all(String(chatId))
				.map((r) => r.id);
		},

		...rolling,
		...appRolling,
		appRollDestination,
		rollBotMain(botId, config) {
			return db.transaction(() => {
				const bot = bots.get(botId);
				if (bot === null) throw new Error(`no main chat for bot ${botId}`);
				if (bot.folder === null) {
					const folder = defaultBotFolder(paths.workspace(), botId);
					ensureDir(folder);
					bots.patch(botId, { folder });
					log.info("bot folder initialized", { bot: botId, folder });
				}
				const seeded: ModelSettings = {
					model: bot.model ?? config.model,
					thinking: bot.thinking ?? config.thinking,
				};
				const carried = readSettings(bot.mainConversationId, seeded);
				const conv = resolveConversation(appAddress(randomUUID()), paths.workspace(), {
					...config,
					model: carried.model,
					thinking: carried.thinking,
				});
				bots.attachNextMain(conv.id, botId);
				return conv;
			}).immediate();
		},

		lastActivityAt(id) {
			const conv = qGet.get(id);
			if (!conv) throw new Error(`conversation ${id} not found`);
			const event = qLastActivity.get(id);
			const roll = qDmRoll.get(conv.chat_id);
			const selectedAt = roll?.current_id === id ? roll.selected_at : null;
			// oxlint-disable-next-line typescript/no-non-null-assertion -- the array just above has three elements, so at(-1) is present
			return [conv.created_at, event?.created_at ?? "", selectedAt ?? ""].sort().at(-1)!;
		},

		lastSeq(id) {
			// The highest extant event seq, null when none exists. The
			// spin-off discard treats null as "nothing written yet"; the
			// append high-water mark is not an event.
			return qLastEventSeq.get(id)?.seq ?? null;
		},

		initializeAppSettings(id, defaults) {
			return db.transaction(() => initializeSettings(id, defaults))();
		},

		resolveAgentChild(parent, agentType, task, defaults, createdAt) {
			return db.transaction(() => {
				const appId = `agent-${randomUUID()}`;
				const id = formatAddress({ kind: "app", appId, chatId: 0, threadId: 0 });
				const titleLine = task.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "");
				const normalizedTitle = titleLine?.replace(/\s+/g, " ");
				const title = normalizedTitle === undefined
					? null
					: [...normalizedTitle].length > 60
					? `${[...normalizedTitle].slice(0, 59).join("")}…`
					: normalizedTitle;
				qInsertAgentConv.run(id, title, paths.workspace(), createdAt, parent.id, agentType);
				initializeSettings(id, defaults);
				const created = qGet.get(id);
				if (!created) throw new Error(`agent child ${id} insert failed`);
				return toConversation(created);
			})();
		},

		readAppSettings(id, defaults) {
			return readSettings(id, defaults);
		},

		...fork,

		...transcript,

		setMeta(id, patch) {
			applyPatch(id, patch);
		},

		fixedWorkdir: (id) => fixedWorkdir.get(id)?.fixed_workdir ?? null,

		bumpEpoch(id, previousEpoch) {
			return bump(id, previousEpoch);
		},

		bumpEpochIfPresent(id) {
			return bumpIfPresent(id);
		},

		promptSnapshot(id) {
			const row = db
				.query<{ text: string; sources: string; tools_json: string | null }, [string]>(
					"SELECT text, sources, tools_json FROM prompt_snapshots WHERE conversation_id = ?",
				)
				.get(id);
			if (!row) return null;
			let sources: unknown;
			try {
				sources = JSON.parse(row.sources);
			} catch (err) {
				throw new Error(`corrupt prompt snapshot sources: ${id}: ${String(err)}`);
			}
			if (!Array.isArray(sources)) {
				throw new Error(`corrupt prompt snapshot: ${id}`);
			}
			const texts = sources.filter((s): s is string => typeof s === "string");
			if (texts.length !== sources.length) {
				throw new Error(`corrupt prompt snapshot: ${id}`);
			}
			return { text: row.text, sources: texts, toolsJson: row.tools_json ?? null };
		},

		savePromptSnapshot(id, text, sources, toolsJson) {
			db.run(
				"INSERT INTO prompt_snapshots (conversation_id, text, sources, built_at, tools_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET text = excluded.text, sources = excluded.sources, built_at = excluded.built_at, tools_json = excluded.tools_json",
				[id, text, JSON.stringify(sources), new Date().toISOString(), toolsJson ?? null],
			);
		},

		setPromptSnapshotTools(id, toolsJson) {
			db.run("UPDATE prompt_snapshots SET tools_json = ? WHERE conversation_id = ?", [
				toolsJson,
				id,
			]);
		},

		saveLastTurnTools(id, epoch, toolsJson) {
			if (toolsJson === null) {
				db.run("DELETE FROM last_turn_tools WHERE conversation_id = ?", [id]);
				return;
			}
			db.run(
				"INSERT INTO last_turn_tools (conversation_id, epoch, tools_json) VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET epoch = excluded.epoch, tools_json = excluded.tools_json",
				[id, epoch, toolsJson],
			);
		},

		lastTurnTools(id) {
			const row = db
				.query<{ epoch: number; tools_json: string }, [string]>(
					"SELECT epoch, tools_json FROM last_turn_tools WHERE conversation_id = ?",
				)
				.get(id);
			if (row === null) return null;
			const parsedRow = z.object({ epoch: z.number().int().nonnegative(), tools_json: z.string() }).parse(row);
			let toolsValue: unknown;
			try {
				toolsValue = JSON.parse(parsedRow.tools_json) as unknown;
			} catch (err) {
				throw new Error(`corrupt last-turn tools JSON for ${id}: ${String(err)}`);
			}
			return {
				epoch: parsedRow.epoch,
				tools: z.array(z.record(z.string(), z.unknown())).parse(toolsValue),
				json: parsedRow.tools_json,
			};
		},

		clearPromptSnapshot(id) {
			db.run("DELETE FROM prompt_snapshots WHERE conversation_id = ?", [id]);
		},

		lastUserSeq(id) {
			return qLastUserSeq.get(id)?.seq ?? null;
		},

		lastReplyAnchor(id) {
			return qLastReplyAnchor.get(id)?.anchor_seq ?? null;
		},

		recordDelivery(id, messageId, seq) {
			db.run(
				"INSERT OR REPLACE INTO telegram_deliveries (conversation_id, message_id, seq, created_at) VALUES (?, ?, ?, ?)",
				[id, messageId, seq, new Date().toISOString()],
			);
		},

		deliveredReplyText(chatId, messageId) {
			const row = db
				.query<
					{ conversation_id: string; seq: number; role: string; data: string },
					[number, number]
				>(
					`SELECT td.conversation_id, td.seq, e.role, e.data
					 FROM telegram_deliveries td
					 JOIN conversations c ON c.id = td.conversation_id
					 JOIN events e ON e.conversation_id = td.conversation_id AND e.seq = td.seq
					 WHERE c.chat_id = ? AND td.message_id = ?`,
				)
				.get(chatId, messageId);
			if (!row) return null;
			const message = parseEvent(row.conversation_id, row.seq, row.role, row.data);
			if (message === null) return null;
			// A textless reply is a miss too — "" would read as "nothing
			// speakable" instead of falling back to the tapped bubble.
			const text = messageText(message);
			return text === "" ? null : text;
		},

		memoryEligibility(id) {
			const compaction = this.getCompaction(id);
			return {
				eligibleSeqs: new Set(qEligibleSeqs.all(id).map((r) => r.seq)),
				// The summary is the model view's entry at the boundary seq —
				// store-assigned, so classification by seq cannot be forged
				// through a client-chosen message id (#206).
				summarySeq: compaction?.boundarySeq ?? null,
				// No compaction = no summary in any view; false keeps the
				// default fail-closed anyway.
				summaryEligible: compaction?.summaryEligible ?? false,
			};
		},

		listAppConversations() {
			const out: (AppConversationSummary & { activity: number })[] = [];
			const seen = new Set<string>();
			for (const r of qListApp.all()) {
				seen.add(r.id);
				const lastId = r.last_event_id;
				let entry = lastAppEventCache.get(r.id);
				if (lastId === null) {
					lastAppEventCache.delete(r.id);
					entry = undefined;
				} else if (entry === undefined || entry.eventId !== lastId) {
					const last = qLastAppEvent.get(r.id);
					const message =
						last === null ? null : parseEvent(r.id, last.seq, last.role, last.data);
					entry = {
						eventId: lastId,
						createdAt: last?.created_at ?? r.created_at,
						preview: message === null ? "" : previewText(message),
					};
					lastAppEventCache.set(r.id, entry);
				}
				out.push({
					id: r.id,
					...storedSettings(r),
					// Titles flatten too; reduced to nothing, they fall through
					// to the preview.
					title: r.title === null ? null : flatLine(r.title) || null,
					createdAt: r.created_at,
					updatedAt: entry?.createdAt ?? r.created_at,
					preview: entry?.preview ?? "",
					archivedAt: r.archived_at,
					pinnedAt: r.pinned_at,
					projectId: r.project_id,
					parentId: r.parent_conversation_id,
					newReply: r.new_reply,
					activity: lastId ?? 0,
				});
			}
			for (const cached of lastAppEventCache.keys()) {
				if (!seen.has(cached)) lastAppEventCache.delete(cached);
			}
			// Timestamp first: an eventless conversation (just created, no
			// message yet) has activity 0 and would sink to the bottom of the
			// rail until its first event, then jump to the top. Event id
			// breaks same-instant ties.
			out.sort(
				(a, b) =>
					Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.activity - a.activity,
			);
			// Pins float above the activity stream; within each group the
			// activity order stands. applyPatch clears the pin on archive,
			// so a pinned row is always on the active rail.
			const pinned = out.filter((r) => r.pinnedAt !== null);
			return [...pinned, ...out.filter((r) => r.pinnedAt === null)].map(
				({ activity: _activity, ...summary }) => summary,
			);
		},

		markRead(id, seq) {
			return (
				db.run(
					`UPDATE conversations SET read_seq = last.seq
						FROM (SELECT MIN(?1, MAX(seq)) AS seq FROM events WHERE conversation_id = ?2) AS last
						WHERE id = ?2 AND read_seq < last.seq`,
					[seq, id],
				).changes > 0
			);
		},

		listAppConversationIds() {
			return queries.qListAppIds.all().map((row) => row.id);
		},

		...deletion,

		close() {
			db.close();
		},
	};
}
