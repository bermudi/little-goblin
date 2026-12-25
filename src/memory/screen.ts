import { log } from "../log.ts";

const MARKER = "[REDACTED:";
const PROSE_WORD = /^(?:[A-Za-z][a-z]{0,17}(?:[-/][A-Za-z][a-z]{0,17})*|[A-Z]{1,18}(?:[-/][A-Z]{1,18})*)\.*$/;
const patterns: readonly { label: string; pattern: RegExp; prefix?: boolean; prose?: RegExp }[] = [
	{
		label: "private_key",
		pattern:
			/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g,
	},
	{
		label: "credential",
		pattern:
			/\b(?:sk-(?:ant-|proj-|admin-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
	},
	{
		label: "credential",
		pattern:
			/(?:(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])|\bxox[abeoprs]-\d[A-Za-z0-9-]{9,}|\b[rs]k_live_[A-Za-z0-9]{20,}\b)/g,
	},
	{
		label: "jwt",
		pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
	},
	{
		label: "authorization",
		pattern: /(\b(?:authorization["']?[ \t]*[:=][ \t]*["']?)?(?:Bearer|Basic)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi,
		prefix: true,
		prose: PROSE_WORD,
	},
	{
		label: "url_credentials",
		pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi,
		prefix: true,
	},
	{
		label: "secret_assignment",
		pattern:
			/((?<![\w-])["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|PASSWORD|SECRET))["']?[ \t]*(?:=[ \t]*|:[ \t]*(?=["'\d]|[^\s,;}]{8,}|[^\s,;}]*\d)))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
		prefix: true,
	},
];

export function screenMemoryText(text: string, boundary: string): string {
	const hits: Record<string, number> = {};
	let result = text;
	for (const { label, pattern, prefix, prose } of patterns) {
		result = result.replace(pattern, (match: string, head: string) => {
			const value = prefix ? match.slice(head.length) : match;
			if (prose?.test(value) === true && !/^authorization/i.test(head)) return match;
			if (value.includes(MARKER) && /^["']?\[REDACTED:[a-z_]+\]["']?@?$/.test(value)) return match;
			hits[label] = (hits[label] ?? 0) + 1;
			return `${prefix ? head : ""}[REDACTED:${label}]${label === "url_credentials" ? "@" : ""}`;
		});
	}
	if (Object.keys(hits).length > 0)
		log.info("memory credentials screened", { boundary, patterns: hits });
	return result;
}
