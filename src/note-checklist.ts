import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { flatLine } from "./flat-line.ts";
import { openTaskMarker } from "./task-marker.ts";
import { headOf } from "./text-head.ts";

export interface NoteChecklist {
	total: number;
	open: number;
	items: { offset: number; text: string }[];
}

const parser = remark().use(remarkGfm);

export function noteChecklist(body: string): NoteChecklist | undefined {
	if (!body.includes("[")) return undefined;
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
		const paragraph = node.children[0];
		if (paragraph === undefined || paragraph.type !== "paragraph") continue;
		const itemStartRaw = node.position?.start.offset;
		const labelStartRaw = paragraph.children[0]?.position?.start.offset ?? paragraph.position?.start.offset;
		const paragraphEndRaw = paragraph.position?.end.offset;
		if (itemStartRaw === undefined || labelStartRaw === undefined || paragraphEndRaw === undefined) continue;
		const itemStart = itemStartRaw + shift;
		const labelStart = labelStartRaw + shift;
		const paragraphEnd = paragraphEndRaw + shift;
		const bracket = body.slice(itemStart, labelStart).indexOf("[");
		if (bracket === -1) continue;
		const offset = itemStart + bracket + 1;
		if (!node.checked && openTaskMarker(body, offset) === null) continue;
		total++;
		if (node.checked) continue;
		open++;
		if (items.length >= 3) continue;
		const raw = headOf(body.slice(labelStart, paragraphEnd), 512);
		items.push({
			offset,
			text: headOf(flatLine(raw) || raw, 160),
		});
	}
	return total === 0 ? undefined : { total, open, items };
}
