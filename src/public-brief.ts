import { z } from "zod";

export const PUBLIC_BRIEF_MAX = 600;
export const PUBLIC_BRIEF_MAX_LINES = 6;
export const PUBLIC_QUERY_MAX = 300;

export type PublicTextCheck = { ok: true; text: string } | { ok: false; reason: string };

const ALLOWED = /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u;
const MARK = /\p{M}/u;
const VARIATION_SELECTOR = /\p{Variation_Selector}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const LETTER = /\p{L}/u;
const TRACKED_SCRIPTS: readonly RegExp[] = [
	/\p{Script=Latin}/u,
	/\p{Script=Greek}/u,
	/\p{Script=Cyrillic}/u,
];

function codePointName(char: string): string {
	const cp = char.codePointAt(0) ?? 0;
	return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

function isRejectedCodePoint(cp: number): boolean {
	return (
		VARIATION_SELECTOR.test(String.fromCodePoint(cp)) ||
		cp === 0x034f ||
		cp === 0x115f ||
		cp === 0x1160 ||
		cp === 0x3164 ||
		cp === 0xffa0 ||
		cp === 0x2800 ||
		cp === 0xfffc ||
		cp === 0xfffd
	);
}

function loneSurrogatePosition(text: string): number | null {
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return i;
			i++;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) {
			return i;
		}
	}
	return null;
}

function check(
	value: unknown,
	label: "brief" | "query",
	max: number,
	allowNewline: boolean,
): PublicTextCheck {
	if (typeof value !== "string") return { ok: false, reason: `${label} must be a string` };
	if (!value.isWellFormed()) {
		const at = loneSurrogatePosition(value) ?? 0;
		return { ok: false, reason: `${label} contains an unpaired surrogate at position ${at}` };
	}
	if (value !== value.normalize("NFC")) return { ok: false, reason: `${label} is not in NFC form` };
	const chars = [...value];
	if (chars.length === 0) return { ok: false, reason: `${label} is empty` };
	if (chars.length > max) return { ok: false, reason: `${label} is longer than ${max} characters` };
	if (allowNewline && chars.length > 0 && value.split("\n").length > PUBLIC_BRIEF_MAX_LINES) {
		return { ok: false, reason: `${label} has more than ${PUBLIC_BRIEF_MAX_LINES} lines` };
	}
	const first = chars[0];
	const last = chars[chars.length - 1];
	if (first === undefined || last === undefined) return { ok: false, reason: `${label} is empty` };
	if (/\s/u.test(first)) return { ok: false, reason: `${label} has leading whitespace` };
	if (/\s/u.test(last)) return { ok: false, reason: `${label} has trailing whitespace` };
	let previous: string | null = null;
	let hasLetterOrDigit = false;
	const wordScripts = new Set<RegExp>();
	for (const [i, char] of chars.entries()) {
		const cp = char.codePointAt(0) ?? 0;
		if (LETTER_OR_DIGIT.test(char)) hasLetterOrDigit = true;
		if (isRejectedCodePoint(cp)) {
			return {
				ok: false,
				reason: `${label} contains an invisible or control character ${codePointName(char)} at position ${i}`,
			};
		}
		const allowed =
			cp === 0x20 || (allowNewline && cp === 0x0a) || ALLOWED.test(char);
		if (!allowed) {
			return {
				ok: false,
				reason: `${label} contains an invisible or control character ${codePointName(char)} at position ${i}`,
			};
		}
		if (WORD_CHAR.test(char)) {
			if (LETTER.test(char)) {
				for (const script of TRACKED_SCRIPTS) {
					if (script.test(char)) wordScripts.add(script);
				}
				if (wordScripts.size > 1) {
					return { ok: false, reason: `${label} mixes alphabets in one word at position ${i}` };
				}
			}
		} else {
			wordScripts.clear();
		}
		if (MARK.test(char) && (previous === null || previous === " " || previous === "\n")) {
			return {
				ok: false,
				reason: `${label} has a combining mark at position ${i} without a base character before it`,
			};
		}
		previous = char;
	}
	if (!hasLetterOrDigit) return { ok: false, reason: `${label} has no letter or digit` };
	return { ok: true, text: value };
}

export function checkPublicBrief(value: unknown): PublicTextCheck {
	return check(value, "brief", PUBLIC_BRIEF_MAX, true);
}

export function checkPublicQuery(value: unknown): PublicTextCheck {
	return check(value, "query", PUBLIC_QUERY_MAX, false);
}

export const publicLookupArgs = z.strictObject({ brief: z.string() }).superRefine((value, ctx) => {
	const checked = checkPublicBrief(value.brief);
	if (!checked.ok) ctx.addIssue({ code: "custom", path: ["brief"], message: checked.reason });
});

export function parsePublicLookupArgs(
	value: unknown,
): { ok: true; brief: string } | { ok: false; reason: string } {
	const parsed = publicLookupArgs.safeParse(value);
	if (!parsed.success) {
		const first = parsed.error.issues[0];
		return { ok: false, reason: first === undefined ? "brief is invalid" : first.message };
	}
	return { ok: true, brief: parsed.data.brief };
}
