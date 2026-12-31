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
const TASK_MARKER = /\[[ xX]\]/;

export function noteChecklist(body: string): NoteChecklist | undefined {
	if (!TASK_MARKER.test(body)) return undefined;
	const items: NoteChecklist["items"] = [];
	let total = 0;
	let open = 0;
	const stack = parser.parse(body).children.reverse();
	while (stack.length > 0) {
		const node = stack.pop();
		if (node === undefined) continue;
		if ("children" in node) {
			for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
		}
		if (node.type !== "listItem" || typeof node.checked !== "boolean") continue;
		const start = node.position?.start.offset;
		if (start === undefined) continue;
		const end = node.position?.end.offset;
		const marker = TASK_MARKER.exec(body.slice(start, end ?? body.length));
		if (marker === null) continue;
		total++;
		if (node.checked) continue;
		open++;
		if (items.length >= 3) continue;
		const contentEnd = node.children[0]?.position?.end.offset ?? end ?? body.length;
		let contentStart = start + marker.index + marker[0]!.length;
		while (contentStart < contentEnd && (body[contentStart] === " " || body[contentStart] === "\t")) {
			contentStart++;
		}
		const raw = headOf(body.slice(contentStart, contentEnd), 512);
		items.push({
			offset: start + marker.index + 1,
			text: headOf(flatLine(raw) || raw, 160),
		});
	}
	return total === 0 ? undefined : { total, open, items };
}
