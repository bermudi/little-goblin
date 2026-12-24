import { useSyncExternalStore } from "react";
import { holdReload } from "../holds.ts";

export type KeptNote = { file: File; error: string; drop: () => void };

const none: readonly KeptNote[] = [];
const byScope = new Map<string, readonly KeptNote[]>();
const listeners = new Set<() => void>();

function set(scope: string, notes: readonly KeptNote[]): void {
	if (notes.length === 0) byScope.delete(scope);
	else byScope.set(scope, notes);
	for (const listener of listeners) listener();
}

export function keepNote(scope: string, file: File, error: string): void {
	const release = holdReload();
	const note: KeptNote = {
		file,
		error,
		drop: () => {
			release();
			set(scope, (byScope.get(scope) ?? none).filter((other) => other !== note));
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
