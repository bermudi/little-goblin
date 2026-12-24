// What a proposed skill changes against the installed copy of the same
// name (issue #162: an update can't be judged in a vacuum). Pure over
// file contents — the directory reads and their containment wall live in
// stateview.ts.

import { isUtf8 } from 'node:buffer';
import { diffLines } from './line-diff.ts';
import type { DiffLine } from './line-diff.ts';

export type SkillTreeFile = Buffer | { tooLarge: number };

export interface SkillFileDiff {
	path: string;
	status: "added" | "removed" | "changed";
	/** A NUL byte: no line diff exists, only the status. */
	binary: boolean;
	tooLarge: number | null;
	/** Lines added / removed; 0 for binary files. */
	added: number;
	removed: number;
	lines: DiffLine[];
}

export interface SkillDiff {
	/** "update": an installed skill of this name exists. "new": none does. */
	kind: "new" | "update";
	/** Changed files only, SKILL.md first. */
	files: SkillFileDiff[];
	/** Paths present and identical in both copies. */
	unchanged: string[];
}

function isBinary(bytes: Buffer): boolean {
	return bytes.includes(0);
}

function isBuffer(f: SkillTreeFile | null): f is Buffer {
	return f !== null && Buffer.isBuffer(f);
}

function fileDiff(
	path: string,
	before: SkillTreeFile | null,
	after: SkillTreeFile | null,
): SkillFileDiff {
	const status = before === null ? "added" : after === null ? "removed" : "changed";
	const sizeOf = (f: SkillTreeFile | null) => (isBuffer(f) ? 0 : f?.tooLarge ?? 0);
	const beforeSize = sizeOf(before);
	const afterSize = sizeOf(after);
	if (beforeSize > 0 || afterSize > 0) {
		return {
			path,
			status,
			binary: false,
			tooLarge: Math.max(beforeSize, afterSize),
			added: 0,
			removed: 0,
			lines: [],
		};
	}
	const beforeBuf = isBuffer(before) ? before : null;
	const afterBuf = isBuffer(after) ? after : null;
	if ((beforeBuf !== null && isBinary(beforeBuf)) || (afterBuf !== null && isBinary(afterBuf))) {
		return { path, status, binary: true, tooLarge: null, added: 0, removed: 0, lines: [] };
	}
	const encoding = [beforeBuf, afterBuf].every((b) => b === null || isUtf8(b)) ? "utf8" : "latin1";
	const lines = diffLines(beforeBuf?.toString(encoding) ?? "", afterBuf?.toString(encoding) ?? "");
	return {
		path,
		status,
		binary: false,
		tooLarge: null,
		added: lines.filter((l) => l.op === "add").length,
		removed: lines.filter((l) => l.op === "del").length,
		lines,
	};
}

function skillFirst(a: string, b: string): number {
	if (a === "SKILL.md") return -1;
	if (b === "SKILL.md") return 1;
	return a.localeCompare(b);
}

/** `installed` is null when no skill of this name is installed. */
export function diffSkill(
	installed: ReadonlyMap<string, SkillTreeFile> | null,
	proposed: ReadonlyMap<string, SkillTreeFile>,
): SkillDiff {
	const old = installed ?? new Map<string, SkillTreeFile>();
	const files: SkillFileDiff[] = [];
	const unchanged: string[] = [];
	for (const path of new Set([...old.keys(), ...proposed.keys()])) {
		const before = old.get(path) ?? null;
		const after = proposed.get(path) ?? null;
		if (
			before !== null &&
			after !== null &&
			isBuffer(before) &&
			isBuffer(after) &&
			before.equals(after)
		)
			unchanged.push(path);
		else files.push(fileDiff(path, before, after));
	}
	files.sort((a, b) => skillFirst(a.path, b.path));
	unchanged.sort(skillFirst);
	return { kind: installed === null ? "new" : "update", files, unchanged };
}
