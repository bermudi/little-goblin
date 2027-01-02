// Conversation deletion: the designed anchor refusal (advisory answer
// and typed throw share one text) and the cascade that drops a
// conversation and everything it owns. Pure move from conversation.ts —
// openStore spreads these.

import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { BotStore } from "./bots.ts";
import { carryRollWork, moveProgramsOffDeletedChat } from "./conversation-carry.ts";
import type { Carried, PostToChat } from "./conversation-carry.ts";
import { log } from "./log.ts";
import { withdrawChatDrafts } from "./mail-withdraw.ts";
import type { MemoryQueue } from "./memory/queue.ts";
import type { ConversationQueries } from "./conversation-queries.ts";
import { sweepConversationWakes } from "./wake-store.ts";

export class DeleteRefused extends Error {}

interface Swept {
	wakes: number;
	workEvents: number;
	watches: number;
	asks: number;
	mailDrafts: number[];
	proposals: number;
	actionRequests: number;
	runningActionRequests: { id: number; tool: string }[];
	carried: Carried | null;
	movedPrograms: number;
}

const MAX_SUBAGENT_DEPTH = 64;

const deleteRefusalText = (id: string, anchors: { responsibilityId: string; status: string }[]): string =>
	`conversation ${id} anchors retired responsibilities ${anchors
		.map((a) => `${a.responsibilityId} (${a.status})`)
		.join(", ")} — their rows stay on disk; drop them before deleting`;

function legacyAnchors(db: Database, id: string): { responsibilityId: string; status: string }[] {
	const table = db
		.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'responsibilities'")
		.get();
	if (table === null) return [];
	return db
		.query<{ responsibility_id: string; status: string }, [string]>(
			"SELECT responsibility_id, status FROM responsibilities WHERE coordination_conversation_id = ? ORDER BY created_at",
		)
		.all(id)
		.map((r) => ({ responsibilityId: r.responsibility_id, status: r.status }));
}

function clearRunNotices(db: Database, conversationId: string): void {
	const table = db
		.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_runs'")
		.get();
	if (table === null) return;
	const columns = new Set(
		db.query<{ name: string }, []>("PRAGMA table_info(program_runs)").all().map((column) => column.name),
	);
	if (!columns.has("notice_chat_id") || !columns.has("notice_message_id")) return;
	db.run(
		"UPDATE program_runs SET notice_chat_id = NULL, notice_message_id = NULL WHERE notice_chat_id = ?",
		[conversationId],
	);
}

function rejectChatProposals(db: Database, id: string): number {
	const has = db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
	let rejected = 0;
	if (has.get("program_proposals") !== null) {
		rejected += Number(db.query(
			"UPDATE program_proposals SET state = 'rejected', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE target = ? AND state = 'pending'",
		).run(id).changes);
	}
	if (has.get("bot_proposals") !== null) {
		rejected += Number(db.query(
			"UPDATE bot_proposals SET state = 'declined', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE conversation_id = ? AND state = 'pending'",
		).run(id).changes);
	}
	return rejected;
}

export function makeConversationDelete(
	db: Database,
	queries: Pick<
		ConversationQueries,
		| "qGet"
		| "qDeleteEvents"
		| "qDeleteCompactions"
		| "qDeleteContexts"
		| "qDeleteWindows"
		| "qDeleteClaudeSessions"
		| "qDeleteConv"
	>,
	memoryQueue: MemoryQueue,
	bots: Pick<BotStore, "membership">,
	post: PostToChat,
) {
	const {
		qGet,
		qDeleteEvents,
		qDeleteCompactions,
		qDeleteContexts,
		qDeleteWindows,
		qDeleteClaudeSessions,
		qDeleteConv,
	} = queries;

	function deleteRefusal(id: string): string | null {
		const membership = bots.membership(id);
		if (membership !== null && membership.mainOrdinal !== null) return "This chat is a bot's main chat.";
		const anchors = legacyAnchors(db, id);
		return anchors.length > 0 ? deleteRefusalText(id, anchors) : null;
	}

	function subagentIds(id: string): string[] {
		return db
			.query<{ id: string }, [string, number]>(
				`WITH RECURSIVE tree(id, depth) AS (
					SELECT id, 1 FROM conversations WHERE parent_conversation_id = ?1
					UNION
					SELECT c.id, tree.depth + 1 FROM conversations c
					JOIN tree ON c.parent_conversation_id = tree.id
					WHERE tree.depth < ?2
				)
				SELECT id FROM tree GROUP BY id ORDER BY MAX(depth) DESC, id`,
			)
			.all(id, MAX_SUBAGENT_DEPTH)
			.map((row) => row.id)
			.filter((each) => each !== id);
	}

	function deleteConversation(id: string): void {
		afterSweep(id, sweep(id));
	}

	function deleteConversationTree(id: string): string[] {
		const ids = [...subagentIds(id), id];
		const swept = db.transaction(() => ids.map((each) => sweep(each)))();
		ids.forEach((each, index) => {
			// oxlint-disable-next-line typescript/no-non-null-assertion -- swept is ids.map(sweep) just above, so index is in bounds
			afterSweep(each, swept[index]!);
		});
		return ids;
	}

	function sweep(id: string): Swept {
		const swept = db.transaction((): Swept => {
			const refusal = deleteRefusal(id);
			if (refusal !== null) throw new DeleteRefused(refusal);
			const rolled = db.query("SELECT 1 FROM app_rolls WHERE conversation_id = ?").get(id) !== null;
			const carried = rolled ? carryRollWork(db, id, post) : null;
			const movedPrograms = rolled ? 0 : moveProgramsOffDeletedChat(db, id, post);
			// Sever the rolling navigation chain first — successors'
			// previous_dm_id would FK-fail the row delete (a demoted
			// lane's persona reset is the one caller that deletes a
			// rolled conversation; /back must not reach it anyway).
			db.run("UPDATE conversations SET previous_dm_id = NULL WHERE previous_dm_id = ?", [id]);
			// Preserve the lane's rolling ordinal high-water before
			// dropping the FK-enforced dm_rolls row, so a demoted lane
			// re-mints a fresh id instead of colliding with (or reusing)
			// the deleted conversation.
			db.run(
				`INSERT INTO dm_roll_highwater (chat_id, n)
				SELECT chat_id, n FROM dm_rolls WHERE current_id = ?
				ON CONFLICT(chat_id) DO UPDATE SET
					n = MAX(dm_roll_highwater.n, excluded.n)`,
				[id],
			);
			// The lane pointer is NOT NULL — dropping the deleted row's
			// dm_rolls entry is the sever; the high-water survives in
			// dm_roll_highwater and rollDm re-mints the lane (the reset
			// flow calls it immediately).
			db.run("DELETE FROM dm_rolls WHERE current_id = ?", [id]);
			db.run("DELETE FROM app_rolls WHERE conversation_id = ?", [id]);
			// Record the final epoch before the row goes — a recreated id
			// must not collide with a token this generation issued.
			const gone = qGet.get(id);
			if (gone !== null) {
				db.run(
					`INSERT INTO conversation_epoch_hwm (conversation_id, epoch) VALUES (?, ?)
					 ON CONFLICT(conversation_id) DO UPDATE SET epoch = MAX(epoch, excluded.epoch)`,
					[gone.id, gone.epoch],
				);
			}
			// Wake rows are this conversation's delivery bookkeeping —
			// they ride the delete, in the same transaction.
			const counts = sweepConversationWakes(db, id);
			const watches = db.query("DELETE FROM watches WHERE conversation_id = ?").run(id).changes;
			const asks = db.query("DELETE FROM asks WHERE conversation_id = ?").run(id).changes;
			const mailDrafts = withdrawChatDrafts(db, id);
			const proposals = rejectChatProposals(db, id);
			const actionTable = db
				.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_requests'")
				.get();
			let actionRequests = 0;
			let runningActionRequests: { id: number; tool: string }[] = [];
			if (actionTable !== null) {
				runningActionRequests = z.array(z.object({ id: z.number(), tool: z.string() })).parse(
					db.query("SELECT id, tool FROM action_requests WHERE conversation_id = ? AND state = 'running'").all(id),
				);
				db.run(
					"UPDATE action_requests SET state = 'uncertain', delete_after_run = 1, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE conversation_id = ? AND state = 'running'",
					[id],
				);
				actionRequests = Number(
					db.query("DELETE FROM action_requests WHERE conversation_id = ? AND delete_after_run = 0").run(id).changes,
				);
			}
			qDeleteEvents.run(id);
			qDeleteCompactions.run(id);
			qDeleteContexts.run(id);
			// The captured window has no FK — it rides the sweep so a
			// re-minted id never inherits the last generation's prompt.
			// Same for the native session records (#418).
			qDeleteWindows.run(id);
			qDeleteClaudeSessions.run(id);
			clearRunNotices(db, id);
			qDeleteConv.run(id);
			return { ...counts, watches, asks, mailDrafts, proposals, actionRequests, runningActionRequests, carried, movedPrograms };
		})();
		return swept;
	}

	function afterSweep(id: string, swept: Swept): void {
		if (swept.carried !== null) {
			log.info("work moved to the current chat before its chat day was deleted", {
				conversation: id,
				...swept.carried,
			});
		}
		if (swept.movedPrograms > 0) {
			log.info("programs moved to the main chat with their deleted chat", {
				conversation: id,
				programs: swept.movedPrograms,
			});
		}
		if (swept.wakes > 0) {
			log.info("wake rows swept with conversation", {
				conversation: id,
				wakes: swept.wakes,
				workEvents: swept.workEvents,
			});
		}
		if (swept.watches > 0) {
			log.info("watch rows swept with conversation", { conversation: id, watches: swept.watches });
		}
		if (swept.asks > 0) {
			log.info("ask rows swept with conversation", { conversation: id, asks: swept.asks });
		}
		if (swept.mailDrafts.length > 0) {
			log.info("mail drafts cancelled with deleted conversation", { conversation: id, outbox: swept.mailDrafts });
		}
		if (swept.proposals > 0) {
			log.info("proposals rejected with deleted conversation", { conversation: id, proposals: swept.proposals });
		}
		if (swept.actionRequests > 0) {
			log.info("action requests swept with conversation", {
				conversation: id,
				actionRequests: swept.actionRequests,
			});
		}
		for (const request of swept.runningActionRequests) {
			log.warn("action request state changed", {
				request: request.id,
				conversation: id,
				tool: request.tool,
				state: "uncertain",
				reason: "chat deleted while action was running",
			});
		}
		// The purge waits for the commit: queued retention rides the
		// append transaction only, so cancelling before the delete and
		// then rolling back would strand those rows forever. A purge
		// failure is still a warn — a corrupt payload must not bar the
		// delete that already landed.
		try {
			memoryQueue.cancelConversation(id);
		} catch (err) {
			log.warn("retention purge failed during conversation delete", err, {
				conversation: id,
			});
		}
	}

	return { deleteRefusal, deleteConversation, deleteConversationTree, subagentIds };
}
