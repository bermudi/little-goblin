import { flatLine } from "./flat-line.ts";
import { matchGroup } from "./match-group.ts";
import { headOf } from "./text-head.ts";

export interface NoteChecklist {
	total: number;
	open: number;
	items: { offset: number; text: string }[];
}

export function noteChecklist(body: string): NoteChecklist | undefined {
	if (!/\[[ xX]\]/.test(body)) return undefined;
	const items: NoteChecklist["items"] = [];
	let total = 0;
	let open = 0;
	let fence = "";
	for (const line of body.matchAll(/^[^\r\n]+/gm)) {
		const raw = line[0];
		if (fence) {
			const end = raw.trim();
			if (end.startsWith(fence) && /^(?:`+|~+)$/.test(end)) fence = "";
			continue;
		}
		const start = /^[ \t]*(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(raw);
		if (start) {
			fence = matchGroup(start, 1);
			continue;
		}
		const item = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+\[)([ xX])\][ \t]+(\S.*)$/.exec(raw);
		if (!item) continue;
		total++;
		if (item[2] !== " ") continue;
		open++;
		if (items.length < 3) {
			const text = headOf(matchGroup(item, 3), 512);
			items.push({ offset: line.index + matchGroup(item, 1).length, text: headOf(flatLine(text) || text, 160) });
		}
	}
	return total === 0 ? undefined : { total, open, items };
}
