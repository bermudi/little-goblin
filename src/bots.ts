import { z } from "zod";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appIdOf } from "./conversation-address.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "./note-owner.ts";
import { clampThinkingFor } from "./agent/thinking.ts";
import type { Config } from "./config-schema.ts";
import type { ThinkingLevel } from "./config-schema.ts";
import { paths } from "./home-layout.ts";
import { errorMessage } from "./narrow.ts";

export type BotId = string;
export const LITTLE_GOBLIN_BOT_ID: BotId = LITTLE_GOBLIN_NOTE_OWNER;
export const BOT_NAME_TAKEN = "A bot with this name already exists";

export class BotNameTakenError extends Error {
	constructor() {
		super(BOT_NAME_TAKEN);
		this.name = "BotNameTakenError";
	}
}

function foldedName(name: string): string {
	return name.trim().normalize("NFC").toUpperCase().toLowerCase();
}

export function defaultBotFolder(workspace: string, id: BotId): string {
	return join(workspace, "bots", id);
}

export interface Bot {
	id: BotId;
	name: string;
	instructions: string;
	folder: string | null;
	model: string | null;
	thinking: ThinkingLevel | null;
	mainConversationId: string;
	sideConversationIds: string[];
	canMoveBack: boolean;
}

export type BotPatch = { [K in "name" | "instructions" | "folder" | "model" | "thinking"]?: Bot[K] | undefined };

type BotRow = Omit<Bot, "canMoveBack" | "sideConversationIds"> & {
	sideConversationIds: string;
	canMoveBack: number;
};

const sideConversationIdsSchema = z.array(z.string());

function readBot(row: BotRow): Bot {
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.sideConversationIds);
	} catch (err) {
		throw new Error(`bots.sideConversationIds: invalid JSON — ${errorMessage(err)}`);
	}
	const ids = sideConversationIdsSchema.safeParse(parsed);
	if (!ids.success) {
		throw new Error(`bots.sideConversationIds: ${z.prettifyError(ids.error)}`);
	}
	return {
		...row,
		sideConversationIds: ids.data,
		canMoveBack: row.canMoveBack === 1,
	};
}

interface BotMembership {
	botId: BotId;
	mainOrdinal: number | null;
}

type Conversion =
	| { kind: "converted" | "existing"; bot: Bot }
	| { kind: "missing" | "notSideChat" | "archived" | "busy" };

type MoveBack =
	| { kind: "moved"; conversationId: string }
	| { kind: "missing" | "ineligible" | "busy" };

export function ensureBotsSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS bots (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			instructions TEXT NOT NULL DEFAULT '',
			folder TEXT
		)
	`);
	const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(bots)").all().map(({ name }) => name));
	if (!columns.has("instructions")) {
		db.run("ALTER TABLE bots ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
	}
	if (!columns.has("folder")) {
		db.run("ALTER TABLE bots ADD COLUMN folder TEXT");
	}
	if (!columns.has("model")) db.run("ALTER TABLE bots ADD COLUMN model TEXT");
	if (!columns.has("thinking")) db.run("ALTER TABLE bots ADD COLUMN thinking TEXT");
	db.run("INSERT OR IGNORE INTO bots (id, name, created_at) VALUES (?, 'Little Goblin', 0)", [
		LITTLE_GOBLIN_BOT_ID,
	]);
	db.run(`
		CREATE TABLE IF NOT EXISTS bot_chats (
			conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
			bot_id TEXT NOT NULL REFERENCES bots(id),
			main_ordinal INTEGER CHECK (main_ordinal > 0),
			UNIQUE (bot_id, main_ordinal)
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS bot_proposals (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			conversation_id TEXT NOT NULL,
			name TEXT NOT NULL,
			instructions TEXT NOT NULL,
			model TEXT,
			thinking TEXT,
			state TEXT NOT NULL CHECK (state IN ('pending','approved','declined')),
			created_at TEXT NOT NULL,
			decided_at TEXT,
			bot_id TEXT
		)
	`);
}

export function makeBotStore(db: Database) {
	const source = db.query<
		{ projectId: string | null; parentId: string | null; archivedAt: string | null; rolling: number },
		[string]
	>(`
		SELECT project_id AS projectId, parent_conversation_id AS parentId, archived_at AS archivedAt,
			EXISTS (SELECT 1 FROM app_rolls WHERE conversation_id = conversations.id) AS rolling
		FROM conversations WHERE id = ?
	`);
	const membership = db.query<BotMembership, [string]>(`
		SELECT bot_id AS botId, main_ordinal AS mainOrdinal FROM bot_chats WHERE conversation_id = ?
	`);
	const currentBots = `
		SELECT bots.id, bots.name, bots.instructions, bots.folder, bots.model, bots.thinking,
			bot_chats.conversation_id AS mainConversationId,
			(SELECT json_group_array(conversation_id ORDER BY conversation_id)
				FROM bot_chats AS side
				WHERE side.bot_id = bots.id AND side.main_ordinal IS NULL) AS sideConversationIds,
			(bot_chats.main_ordinal = 1 AND NOT EXISTS (
				SELECT 1 FROM bot_chats AS other
				WHERE other.bot_id = bots.id AND other.conversation_id <> bot_chats.conversation_id
			) AND NOT EXISTS (SELECT 1 FROM notes WHERE notes.bot_id = bots.id)
			  AND NOT EXISTS (SELECT 1 FROM bot_proposals WHERE bot_id = bots.id)
			  AND NOT EXISTS (SELECT 1 FROM project_retirements WHERE bot_id = bots.id)) AS canMoveBack
		FROM bots JOIN bot_chats ON bot_chats.bot_id = bots.id
		WHERE bot_chats.main_ordinal = (
			SELECT MAX(main_ordinal) FROM bot_chats WHERE bot_id = bots.id
		)
	`;
	const main = db.query<BotRow, [BotId]>(`${currentBots} AND bots.id = ?`);
	const mainId = db.query<{ conversationId: string }, [BotId]>(`
		SELECT conversation_id AS conversationId FROM bot_chats
		WHERE bot_id = ? AND main_ordinal IS NOT NULL ORDER BY main_ordinal DESC LIMIT 1
	`);
	const earlierMains = db.query<{ botId: BotId; conversationId: string }, []>(`
		SELECT bc.bot_id AS botId, bc.conversation_id AS conversationId FROM bot_chats bc
		WHERE bc.main_ordinal IS NOT NULL AND EXISTS (
			SELECT 1 FROM bot_chats newer WHERE newer.bot_id = bc.bot_id AND newer.main_ordinal > bc.main_ordinal
		) ORDER BY bc.bot_id, bc.main_ordinal DESC
	`);
	const list = db.query<BotRow, []>(`
		${currentBots}
		ORDER BY bots.created_at DESC, bots.id
	`);
	const names = db.query<{ name: string }, [BotId]>("SELECT name FROM bots WHERE id = ?");
	const activeNameRows = db.query<{ id: BotId; name: string }, [BotId]>(
		`SELECT id, name FROM bots WHERE id = ? OR EXISTS (
			SELECT 1 FROM bot_chats WHERE bot_chats.bot_id = bots.id
		)`,
	);
	function nameTaken(name: string, exceptId?: BotId): boolean {
		const wanted = foldedName(name);
		if (wanted === foldedName("Little Goblin") && exceptId !== LITTLE_GOBLIN_BOT_ID) return true;
		return activeNameRows
			.all(LITTLE_GOBLIN_BOT_ID)
			.some((row) => row.id !== exceptId && foldedName(row.name) === wanted);
	}
	function assertNameFree(name: string, exceptId?: BotId): void {
		if (nameTaken(name, exceptId)) throw new BotNameTakenError();
	}
	const insert = db.query("INSERT INTO bots (id, name, created_at) VALUES (?, ?, ?)");
	const create = db.query("INSERT INTO bots (id, name, created_at, instructions, folder, model, thinking) VALUES (?, ?, ?, ?, ?, ?, ?)");
	const createConversation = db.query(`
		INSERT INTO conversations (id, chat_id, thread_id, cwd, model, thinking, created_at)
		VALUES (?, 0, NULL, ?, ?, ?, ?)
	`);
	const update = db.query("UPDATE bots SET name = ?, instructions = ?, folder = ?, model = ?, thinking = ? WHERE id = ?");
	const detach = db.query("DELETE FROM bot_chats WHERE conversation_id = ? AND bot_id = ?");
	const attachMain = db.query(`
		INSERT INTO bot_chats (conversation_id, bot_id, main_ordinal) VALUES (?, ?, 1)
	`);
	const attachNextMain = db.query(`
		INSERT INTO bot_chats (conversation_id, bot_id, main_ordinal)
		SELECT ?, bot_id, MAX(main_ordinal) + 1 FROM bot_chats
		WHERE bot_id = ? AND main_ordinal IS NOT NULL GROUP BY bot_id
	`);
	const attachSide = db.query(`
		INSERT INTO bot_chats (conversation_id, bot_id) VALUES (?, ?)
	`);

	const convert = db.transaction(
		(id: string, name: string, createdAt: number, busy: (id: string) => boolean): Conversion => {
			if (appIdOf(id) === null) return { kind: "notSideChat" };
			const row = source.get(id);
			if (row === null) return { kind: "missing" };
			if (row.projectId !== null || row.parentId !== null || row.rolling) {
				return { kind: "notSideChat" };
			}
			if (row.archivedAt !== null) return { kind: "archived" };
			const member = membership.get(id);
			if (member !== null) {
				const bot = main.get(member.botId);
				return bot?.mainConversationId === id
					? { kind: "existing", bot: readBot(bot) }
					: { kind: "notSideChat" };
			}
			if (busy(id)) return { kind: "busy" };
			assertNameFree(name);
			const bot: Bot = {
				id: randomUUID(), name, instructions: "", folder: null, model: null, thinking: null, mainConversationId: id,
				sideConversationIds: [], canMoveBack: true,
			};
			insert.run(bot.id, bot.name, createdAt);
			attachMain.run(id, bot.id);
			return { kind: "converted", bot };
		},
	);
	const patchActive = db.transaction((id: BotId, patch: BotPatch): Bot | null => {
		const row = main.get(id);
		if (row === null) return null;
		if (patch.name !== undefined && foldedName(patch.name) !== foldedName(row.name)) {
			assertNameFree(patch.name, id);
		}
		const next = {
			...row,
			name: patch.name ?? row.name,
			instructions: patch.instructions ?? row.instructions,
			folder: patch.folder === undefined ? row.folder : patch.folder,
			model: patch.model === undefined ? row.model : patch.model,
			thinking: patch.thinking === undefined ? row.thinking : patch.thinking,
		};
		update.run(next.name, next.instructions, next.folder, next.model, next.thinking, id);
		return readBot(next);
	});
	const moveBack = db.transaction((id: BotId, busy: (id: string) => boolean): MoveBack => {
		const row = main.get(id);
		if (row === null) return { kind: "missing" };
		if (row.canMoveBack !== 1) return { kind: "ineligible" };
		if (busy(row.mainConversationId)) return { kind: "busy" };
		detach.run(row.mainConversationId, id);
		return { kind: "moved", conversationId: row.mainConversationId };
	});

	return {
		create: db.transaction((input: {
			id: string;
			name: string;
			instructions: string;
			folder: string;
			model: string | null;
			thinking: ThinkingLevel | null;
			createdAt: Date;
		}, defaults: { model: string; thinking: ThinkingLevel; providers?: Config["providers"] }): Bot => {
			assertNameFree(input.name);
			const mainConversationId = `app/${randomUUID()}`;
			const model = input.model ?? defaults.model;
			const thinking = clampThinkingFor(defaults.providers ?? {}, model, input.thinking ?? defaults.thinking);
			create.run(input.id, input.name, input.createdAt.getTime(), input.instructions, input.folder, input.model, input.thinking);
			createConversation.run(mainConversationId, paths.workspace(), model, thinking, input.createdAt.toISOString());
			attachMain.run(mainConversationId, input.id);
			return {
				id: input.id,
				name: input.name,
				instructions: input.instructions,
				folder: input.folder,
				model: input.model,
				thinking: input.thinking,
				mainConversationId,
				sideConversationIds: [],
				canMoveBack: false,
			};
		}).immediate,
		membership: (id: string) => membership.get(id),
		get: (id: BotId) => {
			const row = main.get(id);
			return row === null ? null : readBot(row);
		},
		name: (id: BotId) => names.get(id)?.name ?? null,
		mainId: (id: BotId) => mainId.get(id)?.conversationId ?? null,
		earlierMains: () => Map.groupBy(earlierMains.all(), ({ botId }) => botId),
		attachNextMain: (id: string, botId: BotId) => {
			if (attachNextMain.run(id, botId).changes !== 1) throw new Error(`no main chat for bot ${botId}`);
		},
		attachSideChat: (id: string, botId: BotId) => attachSide.run(id, botId),
		list: () => list.all().map(readBot),
		assertNameFree,
		convertSideChat: convert.immediate,
		patch: patchActive.immediate,
		moveBack: moveBack.immediate,
	};
}

export type BotStore = ReturnType<typeof makeBotStore>;
