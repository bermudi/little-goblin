import { parseEvent } from "./conversation-events.ts";
import { previewText } from "./conversation-preview.ts";
import type { ConversationQueries } from "./conversation-queries.ts";
import { flatLine } from "./flat-line.ts";

type AppListRow = ReturnType<ConversationQueries["qListApp"]["all"]>[number];

function storedSettings(row: { model: string | null; thinking: string | null }): { model?: string; thinking?: string } {
	return {
		...(row.model === null ? {} : { model: row.model }),
		...(row.thinking === null ? {} : { thinking: row.thinking }),
	};
}

function summaryOf(
	row: Omit<AppListRow, "last_event_id" | "new_reply">,
	last: { createdAt: string; preview: string } | null,
	newReply: number | null,
) {
	return {
		id: row.id,
		...storedSettings(row),
		memoryExcluded: row.memory_excluded !== 0,
		title: row.title === null ? null : flatLine(row.title) || null,
		createdAt: row.created_at,
		updatedAt: last?.createdAt ?? row.created_at,
		preview: last?.preview ?? "",
		archivedAt: row.archived_at,
		pinnedAt: row.pinned_at,
		projectId: row.project_id,
		parentId: row.parent_conversation_id,
		newReply,
	};
}

export function makeConversationAppList(
	queries: Pick<ConversationQueries, "qGet" | "qListApp" | "qLastAppEvent" | "qNewReply">,
) {
	const { qGet, qListApp, qLastAppEvent, qNewReply } = queries;
	const lastAppEventCache = new Map<
		string,
		{ eventId: number; createdAt: string; preview: string }
	>();

	function lastAppEvent(id: string) {
		const last = qLastAppEvent.get(id);
		if (last === null) return null;
		const message = parseEvent(id, last.seq, last.role, last.data);
		return { createdAt: last.created_at, preview: message === null ? "" : previewText(message) };
	}

	function summarizeAppConversation(id: string) {
		const row = qGet.get(id);
		if (row === null) return null;
		return summaryOf(row, lastAppEvent(id), qNewReply.get(id)?.new_reply ?? null);
	}

	function listAppConversations() {
		const out: (ReturnType<typeof summaryOf> & { activity: number })[] = [];
		const seen = new Set<string>();
		for (const r of qListApp.all()) {
			seen.add(r.id);
			const lastId = r.last_event_id;
			let entry = lastAppEventCache.get(r.id);
			if (lastId === null) {
				lastAppEventCache.delete(r.id);
				entry = undefined;
			} else if (entry === undefined || entry.eventId !== lastId) {
				const last = lastAppEvent(r.id);
				entry = {
					eventId: lastId,
					createdAt: last?.createdAt ?? r.created_at,
					preview: last?.preview ?? "",
				};
				lastAppEventCache.set(r.id, entry);
			}
			out.push({
				...summaryOf(r, entry ?? null, r.new_reply),
				activity: lastId ?? 0,
			});
		}
		for (const cached of lastAppEventCache.keys()) {
			if (!seen.has(cached)) lastAppEventCache.delete(cached);
		}
		out.sort(
			(a, b) =>
				Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.activity - a.activity,
		);
		const pinned = out.filter((r) => r.pinnedAt !== null);
		return [...pinned, ...out.filter((r) => r.pinnedAt === null)].map(
			({ activity: _activity, ...summary }) => summary,
		);
	}

	return { summarizeAppConversation, listAppConversations };
}
