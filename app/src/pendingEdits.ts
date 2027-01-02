import type { UIMessage } from "ai";
import { z } from "zod";
import { isObject } from "../../src/narrow.ts";
import { liveTabs, lockManager } from "./tabPresence.ts";

export function isUiParts(value: unknown): value is UIMessage["parts"] {
	return (
		Array.isArray(value) &&
		value.every((part: unknown) => isObject(part) && typeof part.type === "string")
	);
}

const EDITS_SCHEMA = z.array(
	z
		.object({
			messageId: z.string().min(1),
			parts: z.custom<UIMessage["parts"]>(isUiParts),
			owner: z.string().min(1).optional(),
		})
		.strict(),
);
export type PendingEdit = z.infer<typeof EDITS_SCHEMA>[number];

const keyOf = (scope: string): string => `goblin.pending-edits.v1:${encodeURIComponent(scope)}`;

export function pendingEdits(scope: string): PendingEdit[] {
	try {
		const raw = localStorage.getItem(keyOf(scope));
		if (raw === null) return [];
		const parsed = EDITS_SCHEMA.safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data;
		console.warn("stored pending edits fail the record shape");
	} catch (err) {
		console.warn("stored pending edits unreadable", err instanceof Error ? err.name : "unknown");
	}
	return [];
}

function save(scope: string, edits: PendingEdit[]): void {
	if (edits.length === 0) localStorage.removeItem(keyOf(scope));
	else localStorage.setItem(keyOf(scope), JSON.stringify(edits));
}

export function keepPendingEdit(scope: string, edit: PendingEdit): void {
	save(scope, [...pendingEdits(scope).filter((kept) => kept.messageId !== edit.messageId), edit]);
}

export function forgetPendingEdits(scope: string, messageIds: string[]): void {
	const kept = pendingEdits(scope);
	const left = kept.filter((edit) => !messageIds.includes(edit.messageId));
	if (left.length === kept.length) return;
	try {
		save(scope, left);
	} catch (err) {
		console.warn("Couldn't drop a stored pending edit", err);
	}
}

function pickLostEdits(
	edits: PendingEdit[],
	isGone: (messageId: string) => boolean,
	tabId: string | null,
	live: Set<string>,
): PendingEdit[] {
	return edits.filter((edit) => {
		if (!isGone(edit.messageId)) return false;
		if (edit.owner === undefined || edit.owner === tabId) return true;
		return !live.has(edit.owner);
	});
}

export async function claimLostEdits(
	scope: string,
	isGone: (messageId: string) => boolean,
	tabId: string | null,
): Promise<PendingEdit[]> {
	const locks = lockManager();
	if (tabId === null || locks === null) {
		const live = await liveTabs();
		return pickLostEdits(pendingEdits(scope), isGone, tabId, live);
	}
	const claim = async (): Promise<PendingEdit[]> => {
		const live = await liveTabs();
		const stored = pendingEdits(scope);
		const claimed = pickLostEdits(stored, isGone, tabId, live);
		if (claimed.length === 0) return [];
		const claimedIds = new Set(claimed.map((edit) => edit.messageId));
		const owned = claimed.map((edit) => ({ ...edit, owner: tabId }));
		try {
			save(
				scope,
				stored.map((edit) => (claimedIds.has(edit.messageId) ? { ...edit, owner: tabId } : edit)),
			);
		} catch (err) {
			console.warn("Couldn't claim a stored pending edit", err instanceof Error ? err.name : "unknown");
		}
		return owned;
	};
	try {
		return await locks.request(`goblin.pending-edits:${encodeURIComponent(scope)}`, { mode: "exclusive" }, claim);
	} catch (err) {
		console.warn("pending edit claim lock failed", err instanceof Error ? err.name : "unknown");
		const live = await liveTabs();
		return pickLostEdits(pendingEdits(scope), isGone, tabId, live);
	}
}
