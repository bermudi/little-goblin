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
	context?: string;
}

const FENCE_OPEN = /^[ \t]*(`{3,}(?!`)(?=[^`]*$)|~{3,})/;
const LIST_MARKER = /^( *)([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const CHECKBOX_CONTENT = /^\[([ xX])\][ \t]+(\S.*)$/;

interface ListAnchor {
	indent: number;
	contentStart: number;
}

interface PendingStep extends Omit<ChecklistStep, "context"> {
	contentStart: number;
	context: string[];
}

function closesFence(raw: string, fence: string): boolean {
	const line = raw.trim();
	const char = fence.charAt(0);
	let run = 0;
	while (line.charAt(run) === char) run++;
	return run >= fence.length && run === line.length;
}

function listMarker(raw: string): ListAnchor | null {
	const match = LIST_MARKER.exec(raw);
	if (match === null) return null;
	const indent = matchGroup(match, 1).length;
	const marker = matchGroup(match, 2);
	const gap = matchGroup(match, 3);
	return {
		indent,
		contentStart: indent + marker.length + Math.max(gap.length, 1),
	};
}

function leadingSpaces(raw: string): number {
	let count = 0;
	while (raw.charCodeAt(count) === 32) count++;
	return count;
}

function stepOf(pending: PendingStep): ChecklistStep {
	return {
		offset: pending.offset,
		text: pending.text,
		done: pending.done,
		start: pending.start,
		end: pending.end,
		...(pending.context.length === 0 ? {} : { context: pending.context.join("\n") }),
	};
}

export function* checklistSteps(body: string): Generator<ChecklistStep> {
	let fence = "";
	const anchors: ListAnchor[] = [];
	let pending: PendingStep | null = null;
	for (const line of body.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
		const raw = matchGroup(line, 1);
		const start = line.index;
		const end = start + raw.length;

		if (fence !== "") {
			if (closesFence(raw, fence)) fence = "";
			continue;
		}
		const open = FENCE_OPEN.exec(raw);
		if (open !== null) {
			if (pending !== null) {
				yield stepOf(pending);
				pending = null;
			}
			anchors.length = 0;
			fence = matchGroup(open, 1);
			continue;
		}
		if (raw.trim() === "") {
			if (pending !== null) {
				yield stepOf(pending);
				pending = null;
			}
			continue;
		}
		const indent = leadingSpaces(raw);
		const marker = listMarker(raw);
		if (pending !== null) {
			const context = marker === null &&
				!/^ *\t/.test(raw) &&
				!raw.trimStart().startsWith(">") &&
				indent >= pending.contentStart &&
				indent <= pending.contentStart + 3;
			if (context) {
				pending.context.push(raw.trim());
				pending.end = end;
				continue;
			}
			yield stepOf(pending);
			pending = null;
		}
		if (marker !== null) {
			for (;;) {
				const top = anchors[anchors.length - 1];
				if (top === undefined || top.indent < marker.indent) break;
				anchors.pop();
			}
			const parent = anchors[anchors.length - 1];
			const code = parent === undefined
				? marker.indent > 3
				: marker.indent > parent.contentStart + 3;
			if (code) continue;
			anchors.push(marker);
			const check = CHECKBOX_CONTENT.exec(raw.slice(marker.contentStart));
			if (check === null) continue;
			pending = {
				offset: start + marker.contentStart + 1,
				text: matchGroup(check, 2),
				done: matchGroup(check, 1) !== " ",
				start,
				end,
				contentStart: marker.contentStart,
				context: [],
			};
			continue;
		}
		for (;;) {
			const top = anchors[anchors.length - 1];
			if (top === undefined || top.contentStart <= indent) break;
			anchors.pop();
		}
	}
	if (pending !== null) yield stepOf(pending);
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
