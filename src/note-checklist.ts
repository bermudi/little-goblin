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
const LIST_MARKER = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const CHECKBOX_CONTENT = /^\[([ xX])\][ \t]+(\S.*)$/;
const TAB_WIDTH = 4;

interface ListMarker {
	indent: number;
	contentStart: number;
	sourceStart: number;
}

interface PendingStep extends Omit<ChecklistStep, "context"> {
	contentStart: number;
	context: string[];
	blankPending: boolean;
}

function closesFence(raw: string, fence: string): boolean {
	const line = raw.trim();
	const char = fence.charAt(0);
	let run = 0;
	while (line.charAt(run) === char) run++;
	return run >= fence.length && run === line.length;
}

function advanceColumns(text: string, start: number): number {
	let column = start;
	for (let i = 0; i < text.length; i++) {
		column += text.charCodeAt(i) === 9 ? TAB_WIDTH - (column % TAB_WIDTH) : 1;
	}
	return column;
}

function leadingColumns(raw: string): number {
	let end = 0;
	while (end < raw.length) {
		const code = raw.charCodeAt(end);
		if (code !== 32 && code !== 9) break;
		end++;
	}
	return advanceColumns(raw.slice(0, end), 0);
}

function listMarker(raw: string): ListMarker | null {
	const match = LIST_MARKER.exec(raw);
	if (match === null) return null;
	const lead = matchGroup(match, 1);
	const marker = matchGroup(match, 2);
	const gap = matchGroup(match, 3);
	const indent = advanceColumns(lead, 0);
	const column = indent + marker.length;
	const contentStart = gap === "" ? column + 1 : advanceColumns(gap, column);
	return {
		indent,
		contentStart,
		sourceStart: lead.length + marker.length + gap.length,
	};
}

function parentColumn(contentColumns: number[], indent: number): number {
	for (;;) {
		const top = contentColumns.at(-1);
		if (top === undefined) return 0;
		if (top <= indent) return top;
		contentColumns.pop();
	}
}

function stripHardBreak(text: string): string {
	let backslashes = 0;
	for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i--) {
		backslashes++;
	}
	return backslashes % 2 === 1 ? text.slice(0, -1) : text;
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

function appendContext(pending: PendingStep, text: string, end: number, prose: boolean): void {
	if (pending.context.length === 0) {
		if (prose && !pending.blankPending) pending.text = stripHardBreak(pending.text);
	} else if (pending.blankPending) {
		pending.context.push("");
	}
	pending.context.push(text);
	pending.end = end;
	pending.blankPending = false;
}

export function* checklistSteps(body: string): Generator<ChecklistStep> {
	let fence = "";
	const contentColumns: number[] = [];
	let pending: PendingStep | null = null;
	for (const line of body.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
		const raw = matchGroup(line, 1);
		const start = line.index;
		const end = start + raw.length;

		if (fence !== "") {
			if (closesFence(raw, fence)) {
				fence = "";
				parentColumn(contentColumns, leadingColumns(raw));
			}
			continue;
		}
		const open = FENCE_OPEN.exec(raw);
		if (open !== null) {
			if (pending !== null) {
				yield stepOf(pending);
				pending = null;
			}
			parentColumn(contentColumns, leadingColumns(raw));
			fence = matchGroup(open, 1);
			continue;
		}
		if (raw.trim() === "") {
			if (pending !== null) pending.blankPending = true;
			continue;
		}
		const marker = listMarker(raw);
		const columns = marker?.indent ?? leadingColumns(raw);
		const parent = parentColumn(contentColumns, columns);
		const listItem = marker !== null && columns <= parent + 3;
		if (listItem) contentColumns.push(marker.contentStart);
		const check = listItem ? CHECKBOX_CONTENT.exec(raw.slice(marker.sourceStart)) : null;
		if (pending !== null) {
			const prose = marker === null &&
				!raw.trimStart().startsWith(">") &&
				(!pending.blankPending || columns < pending.contentStart + 4);
			if (columns >= pending.contentStart && (prose || (listItem && check === null))) {
				appendContext(pending, raw.trim(), end, prose);
				continue;
			}
			yield stepOf(pending);
			pending = null;
		}
		if (marker !== null && check !== null) {
			pending = {
				offset: start + marker.sourceStart + 1,
				text: matchGroup(check, 2),
				done: matchGroup(check, 1) !== " ",
				start,
				end,
				contentStart: marker.contentStart,
				context: [],
				blankPending: false,
			};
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
