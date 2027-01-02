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
	z.object({ messageId: z.string().min(1), parts: z.custom<UIMessage["parts"]>(isUiParts) }).strict(),
);
type StoredEdit = z.infer<typeof EDITS_SCHEMA>[number];
export type PendingEdit = StoredEdit & { owner?: string };

const OWNERS_SCHEMA = z.record(z.string().min(1), z.string().min(1));
type EditOwners = z.infer<typeof OWNERS_SCHEMA>;

const keyOf = (scope: string): string => `goblin.pending-edits.v1:${encodeURIComponent(scope)}`;
const ownersKeyOf = (scope: string): string => `goblin.pending-edit-owners.v1:${encodeURIComponent(scope)}`;

function storedEdits(scope: string): StoredEdit[] {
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

function readOwners(scope: string): EditOwners {
	try {
		const raw = localStorage.getItem(ownersKeyOf(scope));
		if (raw === null) return {};
		const parsed = OWNERS_SCHEMA.safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data;
		console.warn("stored pending edit owners fail the record shape");
	} catch (err) {
		console.warn("stored pending edit owners unreadable", err instanceof Error ? err.name : "unknown");
	}
	return {};
}

export function pendingEdits(scope: string): PendingEdit[] {
	const stored = storedEdits(scope);
	if (stored.length === 0) return [];
	const owners = readOwners(scope);
	return stored.map((edit) => {
		const owner = owners[edit.messageId];
		return owner === undefined ? edit : { ...edit, owner };
	});
}

function save(scope: string, edits: StoredEdit[]): void {
	if (edits.length === 0) localStorage.removeItem(keyOf(scope));
	else
		localStorage.setItem(
			keyOf(scope),
			JSON.stringify(edits.map((edit) => ({ messageId: edit.messageId, parts: edit.parts }))),
		);
}

function saveOwners(scope: string, owners: EditOwners): void {
	if (Object.keys(owners).length === 0) localStorage.removeItem(ownersKeyOf(scope));
	else localStorage.setItem(ownersKeyOf(scope), JSON.stringify(owners));
}

function pruneOwners(owners: EditOwners, edits: StoredEdit[], keepId?: string): EditOwners {
	const ids = new Set(edits.map((edit) => edit.messageId));
	const kept: EditOwners = {};
	for (const [messageId, owner] of Object.entries(owners)) {
		if (messageId === keepId || ids.has(messageId)) kept[messageId] = owner;
	}
	return kept;
}

function sameOwners(first: EditOwners, second: EditOwners): boolean {
	const keys = Object.keys(first);
	return (
		keys.length === Object.keys(second).length &&
		keys.every((key) => first[key] === second[key])
	);
}

export function keepPendingEdit(scope: string, edit: PendingEdit): void {
	const stored = storedEdits(scope);
	const owners = readOwners(scope);
	const nextOwners = pruneOwners(owners, stored, edit.messageId);
	if (edit.owner === undefined) delete nextOwners[edit.messageId];
	else nextOwners[edit.messageId] = edit.owner;
	let ownerWritten = false;
	try {
		saveOwners(scope, nextOwners);
		ownerWritten = true;
	} catch (err) {
		console.warn("Couldn't store a pending edit owner", err instanceof Error ? err.name : "unknown");
	}
	try {
		save(scope, [
			...stored.filter((kept) => kept.messageId !== edit.messageId),
			{ messageId: edit.messageId, parts: edit.parts },
		]);
	} catch (err) {
		if (ownerWritten) {
			const without = { ...nextOwners };
			delete without[edit.messageId];
			try {
				saveOwners(scope, pruneOwners(without, stored));
			} catch (dropErr) {
				console.warn("Couldn't drop a pending edit owner", dropErr instanceof Error ? dropErr.name : "unknown");
			}
		}
		throw err;
	}
}

export function forgetPendingEdits(scope: string, messageIds: string[]): void {
	const stored = storedEdits(scope);
	const left = stored.filter((edit) => !messageIds.includes(edit.messageId));
	if (left.length !== stored.length) {
		try {
			save(scope, left);
		} catch (err) {
			console.warn("Couldn't drop a stored pending edit", err);
			return;
		}
	}
	const owners = readOwners(scope);
	const nextOwners = pruneOwners(owners, left);
	let ownersStored = false;
	try {
		ownersStored = localStorage.getItem(ownersKeyOf(scope)) !== null;
	} catch {
		ownersStored = false;
	}
	if (sameOwners(owners, nextOwners) && (Object.keys(nextOwners).length > 0 || !ownersStored)) return;
	try {
		saveOwners(scope, nextOwners);
	} catch (err) {
		console.warn("Couldn't drop a stored pending edit owner", err instanceof Error ? err.name : "unknown");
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
		const stored = storedEdits(scope);
		const owners = readOwners(scope);
		const current = stored.map((edit) => {
			const owner = owners[edit.messageId];
			return owner === undefined ? edit : { ...edit, owner };
		});
		const claimed = pickLostEdits(current, isGone, tabId, live);
		if (claimed.length === 0) return [];
		const claimedIds = new Set(claimed.map((edit) => edit.messageId));
		const nextOwners = pruneOwners(owners, stored);
		for (const messageId of claimedIds) nextOwners[messageId] = tabId;
		try {
			saveOwners(scope, nextOwners);
		} catch (err) {
			console.warn("Couldn't claim a stored pending edit", err instanceof Error ? err.name : "unknown");
		}
		return claimed.map((edit) => ({ ...edit, owner: tabId }));
	};
	try {
		return await locks.request(`goblin.pending-edits:${encodeURIComponent(scope)}`, { mode: "exclusive" }, claim);
	} catch (err) {
		console.warn("pending edit claim lock failed", err instanceof Error ? err.name : "unknown");
		const live = await liveTabs();
		return pickLostEdits(pendingEdits(scope), isGone, tabId, live);
	}
}
