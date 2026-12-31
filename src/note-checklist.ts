import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { flatLine } from "./flat-line.ts";
import { headOf } from "./text-head.ts";

export interface NoteChecklist {
	total: number;
	open: number;
	items: { offset: number; text: string }[];
}

const parser = remark().use(remarkGfm);
const TASK_MARKER = /\[[ \txX]\]/;

export function noteChecklist(body: string): NoteChecklist | undefined {
	if (!TASK_MARKER.test(body)) return undefined;
	const items: NoteChecklist["items"] = [];
	let total = 0;
	let open = 0;
	const shift = body.startsWith("\uFEFF") ? 1 : 0;
	const stack = parser.parse(body).children.reverse();
	while (stack.length > 0) {
		const node = stack.pop();
		if (node === undefined) continue;
		if ("children" in node) {
			for (const child of node.children.toReversed()) stack.push(child);
		}
		if (node.type !== "listItem" || typeof node.checked !== "boolean") continue;
		const first = node.children[0];
		if (first === undefined || first.type !== "paragraph") continue;
		const start = node.position?.start.offset;
		const paragraphEnd = first.position?.end.offset;
		if (start === undefined || paragraphEnd === undefined) continue;
		const itemStart = start + shift;
		const paragraphStop = paragraphEnd + shift;
		const marker = TASK_MARKER.exec(body.slice(itemStart, paragraphStop));
		if (marker === null) continue;
		total++;
		if (node.checked) continue;
		open++;
		if (items.length >= 3) continue;
		let contentStart = itemStart + marker.index + marker[0].length;
		while (contentStart < paragraphStop && (body[contentStart] === " " || body[contentStart] === "\t")) {
			contentStart++;
		}
		const raw = headOf(body.slice(contentStart, paragraphStop), 512);
		items.push({
			offset: itemStart + marker.index + 1,
			text: headOf(flatLine(raw) || raw, 160),
		});
	}
	return total === 0 ? undefined : { total, open, items };
}
