import { z } from "zod";
import { draftSchema, emptyDraft, isEmptyDraft, joinDrafts, sameDraft, textDraft } from './chat/draft.ts';
import type { Draft } from './chat/draft.ts';
import { moveVoiceNotes } from './chat/keptNotes.ts';

const PIN_SCHEMA = z.object({
	id: z.string().min(1).max(200),
	title: z.string().min(1).max(200),
	owner: z.string().min(1).max(200),
}).strict();
const PINS_SCHEMA = z.array(PIN_SCHEMA).refine((pins) => new Set(pins.map((pin) => pin.id)).size === pins.length);
type StagedPin = z.infer<typeof PIN_SCHEMA>;

const DRAFT_SCHEMA = z
	.object({
		version: z.literal(2),
		scope: z.string().min(1),
		draft: draftSchema,
		pins: PINS_SCHEMA.optional(),
	})
	.strict()
	.refine((record) => record.pins === undefined || record.scope === "new" || record.scope === "rolling");

const LEGACY_SCHEMA = z
	.object({
		version: z.literal(1),
		scope: z.string().min(1),
		text: z.string(),
	})
	.strict();

const PREFIX = "goblin.composer-draft.v1:";
export const composerDraftStorageKey = (scope: string): string => `${PREFIX}${encodeURIComponent(scope)}`;

// Missing is null; anything stored but unreadable fails loud and is
// left in place. Corrupt-record errors are FIXED strings — parser and
// validator messages can quote the stored payload, which is draft
// prose and never belongs in a diagnostic.
function loadRecord(scope: string): { draft: Draft; pins: StagedPin[] } | null {
	let raw: string | null;
	try {
		raw = localStorage.getItem(composerDraftStorageKey(scope));
	} catch (e) {
		throw new Error(`localStorage read failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (raw === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("stored composer draft is not valid JSON");
	}
	const res = DRAFT_SCHEMA.safeParse(parsed);
	if (res.success) {
		if (res.data.scope !== scope)
			throw new Error("stored composer draft belongs to a different composer");
		return { draft: res.data.draft, pins: res.data.pins ?? [] };
	}
	const legacy = LEGACY_SCHEMA.safeParse(parsed);
	if (legacy.success) {
		if (legacy.data.scope !== scope)
			throw new Error("stored composer draft belongs to a different composer");
		return { draft: textDraft(legacy.data.text), pins: [] };
	}
	throw new Error("stored composer draft fails the record shape");
}

export function loadComposerDraft(scope: string): Draft | null {
	return loadRecord(scope)?.draft ?? null;
}

export function loadStagedPins(scope: "new" | "rolling"): StagedPin[] {
	return loadRecord(scope)?.pins ?? [];
}

function saveRecord(scope: string, draft: Draft, pins: StagedPin[]): void {
	const k = composerDraftStorageKey(scope);
	if (isEmptyDraft(draft) && pins.length === 0) {
		try {
			localStorage.removeItem(k);
		} catch (e) {
			throw new Error(`localStorage delete failed: ${e instanceof Error ? e.message : String(e)}`);
		}
		return;
	}
	const serialized = JSON.stringify(DRAFT_SCHEMA.parse({
		version: 2, scope, draft, ...(pins.length === 0 ? {} : { pins }),
	}));
	try {
		localStorage.setItem(k, serialized);
	} catch (e) {
		throw new Error(`localStorage write failed: ${e instanceof Error ? e.message : String(e)}`);
	}
}

export function saveComposerDraft(scope: string, draft: Draft): void {
	let pins: StagedPin[] = [];
	try {
		pins = loadRecord(scope)?.pins ?? [];
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("localStorage read failed:")) throw error;
	}
	saveRecord(scope, draft, pins);
}

export function saveStagedPins(
	scope: "new" | "rolling",
	change: StagedPin[] | ((stored: StagedPin[]) => StagedPin[]),
): StagedPin[] {
	if (scope !== "new" && scope !== "rolling") throw new Error("unsupported staged pin scope");
	const record = loadRecord(scope);
	const previous = record?.pins ?? [];
	const pins = typeof change === "function" ? change(previous) : change;
	if (pins === previous) return pins;
	saveRecord(scope, record?.draft ?? emptyDraft(), pins);
	return pins;
}

export function moveComposerDraft(from: string, to: string): boolean {
	moveVoiceNotes(from, to);
	let draft: Draft | null;
	try {
		draft = loadComposerDraft(from);
	} catch {
		return false;
	}
	if (draft === null) return true;
	try {
		if (loadComposerDraft(to) !== null) return true;
	} catch {
		return false;
	}
	try {
		saveComposerDraft(to, draft);
	} catch {
		return false;
	}
	try {
		saveComposerDraft(from, emptyDraft());
	} catch {
		return false;
	}
	return true;
}

export function mergeComposerDraft(from: string, to: string): void {
	moveVoiceNotes(from, to);
	const draft = loadComposerDraft(from);
	if (draft === null) return;
	const kept = loadComposerDraft(to) ?? emptyDraft();
	if (!sameDraft(draft, kept)) saveComposerDraft(to, joinDrafts(draft, kept));
	saveComposerDraft(from, emptyDraft());
}

export function rewriteComposerDrafts(map: (draft: Draft) => Draft): void {
	let keys: string[];
	try {
		keys = [];
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i);
			if (k === null) continue;
			keys.push(k);
		}
	} catch {
		return;
	}
	for (const k of keys) {
		if (!k.startsWith(PREFIX)) continue;
		const scope = decodeURIComponent(k.slice(PREFIX.length));
		let draft: Draft | null;
		try {
			draft = loadComposerDraft(scope);
		} catch {
			continue;
		}
		if (draft === null) continue;
		const next = map(draft);
		if (sameDraft(next, draft)) continue;
		try {
			saveComposerDraft(scope, next);
		} catch {
			continue;
		}
	}
}
