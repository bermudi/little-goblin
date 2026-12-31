import { parser, TaskList, Autolink, Strikethrough } from "@lezer/markdown";
import { flatLine } from "./flat-line.ts";
import { decodeHtmlEntities } from "./html-entities.ts";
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

export type TaskProseInlineToken = string | null | { href: string; label?: string };

export interface TaskProseInline {
	text: string;
	tokens: TaskProseInlineToken[];
}

const CHECKLIST_PARSER = parser.configure(TaskList);
const TASK_LABEL_MARK_PARSER = parser.configure(Strikethrough);
const TASK_LABEL_URL_PARSER = parser.configure([Autolink, Strikethrough]);
const TAB_WIDTH = 4;

type MarkdownNode = ReturnType<typeof CHECKLIST_PARSER.parse>["topNode"];

function autolinkHref(text: string, ref: MarkdownNode): string | null {
	const url = ref.getChild("URL");
	if (url === null || url.from !== ref.from + 1 || url.to !== ref.to - 1) return null;
	const href = text.slice(url.from, url.to);
	if (!/^https?:\/\//i.test(href) || href.includes("\\")) return null;
	if (text[ref.from] !== "<" || text[ref.to - 1] !== ">") return null;
	for (let parent = ref.parent; parent !== null; parent = parent.parent) {
		if (parent.name === "Link" || parent.name === "Image") return null;
	}
	return href;
}

function maskUrlLiterals(text: string): string {
	return text.replace(/https?:\/\/[^\s<>]*/gi, (url) =>
		url.replace(/(?<=[\p{L}\p{N}])[*~]+(?=[\p{L}\p{N}])/gu, (marks) => "x".repeat(marks.length)));
}

function stripUrlEmphasis(text: string): string {
	const parsed = maskUrlLiterals(text.replace(/\\_/g, "  "));
	const ranges: { from: number; to: number }[] = [];
	TASK_LABEL_MARK_PARSER.parse(parsed).iterate({
		enter(ref) {
			if (ref.name !== "Emphasis" && ref.name !== "StrongEmphasis" && ref.name !== "Strikethrough") return;
			const open = ref.node.firstChild;
			const close = ref.node.lastChild;
			if (open === null || close === null || open.to >= close.from) return;
			if (open.name !== "EmphasisMark" && open.name !== "StrikethroughMark") return;
			const content = parsed.slice(open.to, close.from);
			if (!/https?:\/\//i.test(content)) return;
			if (endsInBareUrl(parsed.slice(0, open.from))) return;
			ranges.push({ from: open.from, to: open.to }, { from: close.from, to: close.to });
		},
	});
	if (ranges.length === 0) return text;
	ranges.sort((a, b) => a.from - b.from || a.to - b.to);
	let out = "";
	let last = 0;
	for (const { from, to } of ranges) {
		if (from < last) continue;
		out += text.slice(last, from);
		last = to;
	}
	return out + text.slice(last);
}

function protectTaskUrls(text: string, hold: (body: string) => string): string {
	if (!/https?:\/\//i.test(text)) return text;
	const visible = stripUrlEmphasis(text);
	const searchable = visible
		.replace(/https?:\/\//gi, (scheme) => scheme.toLowerCase())
		.replace(/\\_/g, "  ");
	let out = "";
	let last = 0;
	TASK_LABEL_URL_PARSER.parse(searchable).iterate({
		enter(ref) {
			if (ref.name !== "URL" || ref.node.parent?.name === "Autolink") return;
			out += visible.slice(last, ref.from) + hold(visible.slice(ref.from, ref.to));
			last = ref.to;
		},
	});
	return (out + visible.slice(last)).replace(/\\_/g, () => hold("_"));
}

export function flatTaskLine(text: string): string {
	return flatLine(text, protectTaskUrls);
}

function stripLabelAutolinks(text: string): string {
	if (!/<https?:\/\//i.test(text)) return text;
	let out = "";
	let last = 0;
	CHECKLIST_PARSER.parse(text).iterate({
		enter(ref) {
			if (ref.name !== "Autolink") return;
			const href = autolinkHref(text, ref.node);
			if (href === null) return;
			out += text.slice(last, ref.from) + href;
			last = ref.to;
		},
	});
	return out + text.slice(last);
}

interface Task {
	labelEnd: number;
	offset: number;
	text: string;
	done: boolean;
	itemEnd: number;
	proseEnd: number;
}

function taskLabel(
	body: string,
	markerFrom: number,
	markerTo: number,
	taskEnd: number,
	ignoredLines?: Set<number>,
): { text: string; labelEnd: number } | null {
	const start = body.lastIndexOf("\n", markerFrom - 1) + 1;
	let cursor = markerTo;
	while (cursor < taskEnd) {
		const newline = body.indexOf("\n", cursor);
		const stop = newline < 0 ? body.length : newline;
		const labelEnd = body[stop - 1] === "\r" ? stop - 1 : stop;
		const raw = body.slice(cursor, labelEnd);
		if (cursor !== markerTo) {
			const indent = raw.search(/\S/);
			if (indent < 0 || columnsUpTo(raw, 0, indent) < columnsUpTo(body, start, markerFrom)) break;
			ignoredLines?.add(cursor);
		}
		let text = raw.trimStart().replace(/^(?:&#x20;[ \t]*)+/, "");
		if (text === "\\" && newline >= 0) {
			cursor = newline + 1;
			continue;
		}
		if (newline >= 0 && trailingBackslashes(text) % 2 === 1) {
			const continued = taskEnd > newline + 1 || /^[ \t]+\r?\n/.test(body.slice(newline + 1));
			if (continued) text = text.slice(0, -1);
		}
		if (text && text.trim() !== "<br />") return { text: stripLabelAutolinks(text), labelEnd };
		break;
	}
	ignoredLines?.add(start);
	return null;
}

function visitTasks(body: string, visit: (task: Task) => void, ignoredLines?: Set<number>): void {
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
			const label = taskLabel(body, marker.from, marker.to, task.to, ignoredLines);
			if (!label) return;
			const offset = marker.from + 1;
			visit({ offset, ...label, done: body[offset] !== " ", itemEnd: ref.to, proseEnd: task.to });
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
	const ignoredLines = new Set<number>();
	visitTasks(body, (task) => tasks.push(task), ignoredLines);
	if (!tasks.length && ignoredLines.size === 0) return { steps: [], intro: "", updates: body.trim() };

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
		if (ignoredLines.has(start)) continue;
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
			const step = { offset, text, done, start, end: task.labelEnd };
			steps.push(step);
			active.push({ step, itemEnd, proseEnd, indent: columnsUpTo(body, start, offset - 1), lines: [] });
			previous = undefined;
			continue;
		}

		const owner = active.at(-1);
		let target = tasks.length > 0 && steps.length === 0 ? intro : updates;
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

export function taskProseMarkdown(text: string): string {
	if (!/<br \/>|```|~{3}|&#|&nbsp;|\\\n/.test(text)) return text;
	const edits: { from: number; to: number; text: string }[] = [];
	CHECKLIST_PARSER.parse(text).iterate({
		enter(ref) {
			if (ref.name === "Entity") {
				const space = decodeHtmlEntities(text.slice(ref.from, ref.to));
				if (space === " " || space === "\t") edits.push({ from: ref.from, to: ref.to, text: space });
			} else if (ref.name === "HardBreak" && text[ref.from] === "\\") {
				edits.push({ from: ref.from, to: ref.from + 1, text: "  " });
			} else if (ref.name === "Paragraph" && text.slice(ref.from, ref.to) === "<br />") {
				const parent = ref.node.parent;
				const mark = parent?.name === "ListItem" ? parent.firstChild : null;
				const next = mark?.name === "ListMark" ? mark.nextSibling : null;
				const lineStart = text.lastIndexOf("\n", ref.from - 1) + 1;
				const newline = text.indexOf("\n", ref.to);
				const lineEnd = newline < 0 ? text.length : newline + 1;
				if (
					next?.name === "Paragraph" &&
					next.from === ref.from &&
					next.to === ref.to &&
					text.slice(lineStart, ref.from).indexOf("\n") < 0
				) {
					edits.push({ from: lineStart, to: lineEnd, text: "" });
				} else {
					const lineTail = newline < 0 ? text.length : newline;
					if (
						/^[ \t]*$/.test(text.slice(lineStart, ref.from)) &&
						/^[ \t]*$/.test(text.slice(ref.to, lineTail))
					) {
						edits.push({ from: lineStart, to: lineEnd, text: "" });
					} else {
						edits.push({ from: ref.from, to: ref.to, text: "" });
					}
				}
			} else if (ref.name === "FencedCode") {
				const parent = ref.node.parent;
				const mark = parent?.name === "ListItem" ? parent.firstChild : null;
				const next = mark?.name === "ListMark" ? mark.nextSibling : null;
				const gap = mark?.name === "ListMark" ? text.slice(mark.to, ref.from) : "";
				if (
					mark?.name === "ListMark" &&
					next?.name === "FencedCode" &&
					next.from === ref.from &&
					next.to === ref.to &&
					gap.indexOf("\n") < 0 &&
					/^[ \t]*$/.test(gap)
				) {
					edits.push({ from: mark.from, to: mark.to, text: " ".repeat(mark.to - mark.from) });
				}
			}
		},
	});
	if (edits.length === 0) return text;
	edits.sort((a, b) => a.from - b.from || a.to - b.to);
	let out = "";
	let last = 0;
	for (const edit of edits) {
		if (edit.from < last) continue;
		out += text.slice(last, edit.from) + edit.text;
		last = edit.to;
	}
	out += text.slice(last);
	return out.trim() === "" ? "" : out;
}

function endsInBareUrl(text: string): boolean {
	const lower = text.toLowerCase();
	const start = Math.max(lower.lastIndexOf("http://"), lower.lastIndexOf("https://"));
	return start >= 0 && !/\s/.test(text.slice(start));
}

export function taskProseInline(text: string): TaskProseInline {
	if (!/\\| {2}\n|\uE000|<https?:\/\//i.test(text)) return { text, tokens: [] };
	const events: { from: number; to: number; value: TaskProseInlineToken }[] = [];
	CHECKLIST_PARSER.parse(text).iterate({
		enter(ref) {
			if (ref.name === "HardBreak") {
				const newline = text.indexOf("\n", ref.from);
				events.push({
					from: ref.from,
					to: newline >= 0 && newline < ref.to ? newline : ref.to,
					value: null,
				});
			} else if (ref.name === "Escape") {
				events.push({
					from: ref.from,
					to: ref.to,
					value: text.slice(ref.from + 1, ref.to),
				});
			} else if (ref.name === "Autolink") {
				const href = autolinkHref(text, ref.node);
				if (href !== null) events.push({ from: ref.from, to: ref.to, value: { href } });
			}
		},
	});
	for (const match of text.matchAll(/\uE000\d+\uE001/g)) {
		events.push({ from: match.index, to: match.index + match[0].length, value: match[0] });
	}
	if (events.length === 0) return { text, tokens: [] };
	events.sort((a, b) => a.from - b.from || a.to - b.to);
	const tokens: TaskProseInlineToken[] = [];
	let out = "";
	let last = 0;
	let segmentStart = 0;
	for (const event of events) {
		if (event.from < last) continue;
		const separatesLinks = typeof event.value !== "string";
		const pad = separatesLinks && endsInBareUrl(text.slice(segmentStart, event.from));
		if (separatesLinks) segmentStart = event.to;
		const index = tokens.length;
		tokens.push(event.value);
		out += `${text.slice(last, event.from)}${pad ? " " : ""}\uE000${index}\uE001`;
		last = event.to;
	}
	out += text.slice(last);
	return { text: out, tokens };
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
			items.push({ offset: step.offset, text: headOf(flatTaskLine(text) || text, 160) });
		}
	});
	return total === 0 ? undefined : { total, open, items };
}
