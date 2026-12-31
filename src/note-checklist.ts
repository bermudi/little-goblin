import { flatLine } from "./flat-line.ts";
import { matchGroup } from "./match-group.ts";
import { headOf } from "./text-head.ts";

export interface NoteChecklist {
	total: number;
	open: number;
	items: { offset: number; text: string }[];
}

export interface ChecklistStep {
	offset: number;
	text: string;
	done: boolean;
	start: number;
	end: number;
}

const FENCE_OPEN = /^[ \t]*(`{3,}(?!`)(?=[^`]*$)|~{3,})/;
const CHECKBOX = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+\[)([ xX])\][ \t]+(\S.*)$/;

function closesFence(raw: string, fence: string): boolean {
	const line = raw.trim();
	const char = fence.charAt(0);
	let run = 0;
	while (line.charAt(run) === char) run++;
	return run >= fence.length && run === line.length;
}

export function* checklistSteps(body: string): Generator<ChecklistStep> {
	let fence = "";
	for (const line of body.matchAll(/^[^\r\n]+/gm)) {
		const raw = line[0];
		if (fence !== "") {
			if (closesFence(raw, fence)) fence = "";
			continue;
		}
		const open = FENCE_OPEN.exec(raw);
		if (open !== null) {
			fence = matchGroup(open, 1);
			continue;
		}
		const item = CHECKBOX.exec(raw);
		if (item === null) continue;
		const start = line.index;
		yield {
			offset: start + matchGroup(item, 1).length,
			text: matchGroup(item, 3),
			done: matchGroup(item, 2) !== " ",
			start,
			end: start + raw.length,
		};
	}
}

export function noteChecklist(body: string): NoteChecklist | undefined {
	if (!/\[[ xX]\]/.test(body)) return undefined;
	const items: NoteChecklist["items"] = [];
	let total = 0;
	let open = 0;
	for (const step of checklistSteps(body)) {
		total++;
		if (step.done) continue;
		open++;
		if (items.length < 3) {
			const text = headOf(step.text, 512);
			items.push({ offset: step.offset, text: headOf(flatLine(text) || text, 160) });
		}
	}
	return total === 0 ? undefined : { total, open, items };
}
