import { useSyncExternalStore } from "react";
import { holdReload } from "../holds.ts";

export type KeptNote = { file: File; error: string; drop: () => void };
export type NoteHome = { scope: string };

const none: readonly KeptNote[] = [];
const byScope = new Map<string, readonly KeptNote[]>();
const listeners = new Set<() => void>();

function set(scope: string, notes: readonly KeptNote[]): void {
	if (notes.length === 0) byScope.delete(scope);
	else byScope.set(scope, notes);
	for (const listener of listeners) listener();
}

const awaited = new Set<NoteHome>();

export function awaitNote(scope: string): NoteHome {
	const home = { scope };
	awaited.add(home);
	return home;
}

export function noteSettled(home: NoteHome): void {
	awaited.delete(home);
}

export function moveVoiceNotes(from: string, to: string): void {
	if (from === to) return;
	for (const home of awaited) if (home.scope === from) home.scope = to;
	const notes = byScope.get(from);
	if (notes === undefined) return;
	set(from, none);
	set(to, [...(byScope.get(to) ?? none), ...notes]);
}

export function keepNote(scope: string, file: File, error: string): void {
	const release = holdReload();
	const note: KeptNote = {
		file,
		error,
		drop: () => {
			release();
			for (const [at, notes] of byScope) {
				if (notes.includes(note)) set(at, notes.filter((other) => other !== note));
			}
		},
	};
	set(scope, [...(byScope.get(scope) ?? none), note]);
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export function useKeptNotes(scope: string): readonly KeptNote[] {
	return useSyncExternalStore(subscribe, () => byScope.get(scope) ?? none, () => none);
}
