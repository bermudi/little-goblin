const FENCED_CODE = /^[ \t]*(```+|~~~+)(?![`~]|note\s)[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm;

function flattenLine(text: string, holdUrls: boolean): string {
	const code: string[] = [];
	const restore = (held: string) => held.replace(/\uE000(\d+)\uE000/g, (mark, index: string) => code[Number(index)] ?? mark);
	const hold = (body: string) => `\uE000${code.push(restore(body)) - 1}\uE000`;
	let marked = flattenTables(text.replace(FENCED_CODE, (_block, _fence, body: string) => hold(body)))
		.replace(/^[ \t]*(?:```+|~~~+)[ \t]*([^\n`]*)$/gm, (_line, info: string) => /^note\s+title="([^"]*)"\s*$/.exec(info)?.[1] ?? "")
		.replace(/```+[ \t]*[^\s`\n]*/g, " ")
		.replace(/`([^`]*)`/g, (_span, body: string) => hold(body))
		.replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1");
	if (holdUrls) {
		marked = marked.replace(/https?:\/\/\S+/gi, (url) => {
			const target = url.replace(/[*_~]+$/, "");
			return hold(target) + url.slice(target.length);
		});
	}
	marked = marked
		.replace(/(\*\*|~~)(.+?)\1/g, "$2")
		.replace(/(?<![\p{L}\p{N}_])__(?=[^\s_])(.+?)(?<=[^\s_])__(?![\p{L}\p{N}_])/gu, "$1")
		.replace(/\*([^\s*_][^*_]*?[^\s*]|[^\s*_])\*/g, "$1")
		.replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, "$1")
		.replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "");
	return restore(marked).replace(/\s+/g, " ").trim();
}

export function flatLine(text: string): string {
	return flattenLine(text, false);
}

export function flatTaskLine(text: string): string {
	return flattenLine(text, true);
}

const TABLE_RULE = /^[ \t]*(?:\|[ \t]*)?(?::?-+:?[ \t]*\|[ \t]*)+(?::?-+:?[ \t]*)?$/;
const PIPED_ROW = /^[ \t]*\|.*\|[ \t]*$/;

function tableCells(line: string): string {
	return line
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim())
		.filter((cell) => cell !== "")
		.join(" · ")
		.replaceAll("\\|", "|");
}

function flattenTables(text: string): string {
	const out: string[] = [];
	let inTable = false;
	for (const line of text.split("\n")) {
		if (TABLE_RULE.test(line)) {
			const header = inTable ? undefined : out.pop();
			if (header !== undefined) out.push(header.includes("|") ? tableCells(header) : header);
			inTable = true;
			continue;
		}
		if (inTable && !line.includes("|")) inTable = false;
		out.push(inTable || PIPED_ROW.test(line) ? tableCells(line) : line);
	}
	return out.join("\n");
}
