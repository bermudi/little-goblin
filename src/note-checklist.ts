import { parser, TaskList } from "@lezer/markdown";
import { flatLine } from "./flat-line.ts";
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

export interface ChecklistDetail {
	steps: ChecklistStep[];
	intro: string;
	updates: string;
}

const CHECKLIST_PARSER = parser.configure(TaskList);
const TAB_WIDTH = 4;

interface Task {
	offset: number;
	text: string;
	done: boolean;
	itemEnd: number;
	proseEnd: number;
}

function visitTasks(body: string, visit: (task: Task) => void): void {
	if (!/\[[ xX]\]/.test(body)) return;
	CHECKLIST_PARSER.parse(body).iterate({
		enter(ref) {
			if (ref.name === "Blockquote") return false;
			if (ref.name !== "ListItem") return;
			const bullet = ref.node.firstChild;
			const task = bullet?.nextSibling;
			const marker = task?.firstChild;
			if (
				bullet?.name !== "ListMark" ||
				task?.name !== "Task" ||
				marker?.name !== "TaskMarker" ||
				!/^[ \t]*$/.test(body.slice(bullet.to, marker.from)) ||
				!/^\[[ xX]\]$/.test(body.slice(marker.from, marker.to))
			) return;
			const newline = body.indexOf("\n", marker.to);
			let text = body.slice(marker.to, newline < 0 ? body.length : newline).replace(/\r$/, "").trimStart();
			if (!text) return;
			if (task.to > newline + 1 && newline >= 0 && trailingBackslashes(text) % 2 === 1) {
				text = text.slice(0, -1);
			}
			const offset = marker.from + 1;
			visit({ offset, text, done: body[offset] !== " ", itemEnd: ref.to, proseEnd: task.to });
		},
	});
}

function columnsUpTo(body: string, from: number, to: number): number {
	let column = 0;
	for (let i = from; i < to; i++) {
		const code = body.charCodeAt(i);
		column += code === 9 ? TAB_WIDTH - (column % TAB_WIDTH) : 1;
	}
	return column;
}

function dedentLine(text: string, columns: number): string {
	let width = 0;
	let i = 0;
	while (i < text.length && width < columns) {
		const code = text.charCodeAt(i);
		if (code === 32) {
			width++;
			i++;
		} else if (code === 9) {
			const next = width + TAB_WIDTH - (width % TAB_WIDTH);
			if (next <= columns) {
				width = next;
				i++;
			} else {
				return " ".repeat(next - columns) + text.slice(i + 1);
			}
		} else {
			break;
		}
	}
	return text.slice(i);
}

function trailingBackslashes(text: string): number {
	let count = 0;
	for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i--) count++;
	return count;
}

interface StepContext {
	step: ChecklistStep;
	indent: number;
	itemEnd: number;
	proseEnd: number;
	lines: string[];
}

export function checklistDetail(body: string): ChecklistDetail {
	const tasks: Task[] = [];
	visitTasks(body, (task) => tasks.push(task));
	if (!tasks.length) return { steps: [], intro: "", updates: body.trim() };

	const steps: ChecklistStep[] = [];
	const active: StepContext[] = [];
	const intro: string[] = [];
	const updates: string[] = [];
	let previous: string[] | undefined;
	function finishStep() {
		const owner = active.pop();
		if (owner?.lines.length) owner.step.context = owner.lines.join("\n");
	}

	for (const line of body.matchAll(/([^\n]*)(?:\n|$)/g)) {
		const start = line.index;
		const raw = (line[1] ?? "").replace(/\r$/, "");
		if (!raw.trim()) {
			previous = undefined;
			continue;
		}
		while (active.length && (active.at(-1)?.itemEnd ?? 0) <= start) finishStep();
		const task = tasks[steps.length];
		const end = start + raw.length;
		if (task && task.offset < end) {
			const { offset, text, done, itemEnd, proseEnd } = task;
			const step = { offset, text, done, start, end };
			steps.push(step);
			active.push({ step, itemEnd, proseEnd, indent: columnsUpTo(body, start, offset - 1), lines: [] });
			previous = undefined;
			continue;
		}

		const owner = active.at(-1);
		let target = steps.length ? updates : intro;
		let content = raw;
		if (owner && columnsUpTo(raw, 0, raw.search(/\S/)) >= owner.indent) {
			owner.step.end = end;
			target = owner.lines;
			content = start < owner.proseEnd ? raw.trimStart() : dedentLine(raw, owner.indent);
		}
		if (target.length && previous !== target) target.push("");
		target.push(content);
		previous = target;
	}
	while (active.length) finishStep();
	return { steps, intro: intro.join("\n").trim(), updates: updates.join("\n").trim() };
}

export function noteChecklist(body: string): NoteChecklist | undefined {
	const items: NoteChecklist["items"] = [];
	let total = 0;
	let open = 0;
	visitTasks(body, (step) => {
		total++;
		if (step.done) return;
		open++;
		if (items.length < 3) {
			const text = headOf(step.text, 512);
			items.push({ offset: step.offset, text: headOf(flatLine(text) || text, 160) });
		}
	});
	return total === 0 ? undefined : { total, open, items };
}
