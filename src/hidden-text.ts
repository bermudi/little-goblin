const FLAG_TAGS =
	/\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;

const HIDDEN =
	/[\u{E0000}-\u{E007F}\u202D\u202E]|(?<!\p{Script=Han})[\u{E0100}-\u{E01EF}]|(?:\u00AD|\u034F|\u115F|\u1160|\u180E|\u200B|\u200C|\u200D|\u2060|\u2061|\u2062|\u2063|\u2064|\u3164|\uFEFF|\uFFA0|[\uFE00-\uFE0F]){3,}/u;

export function hiddenCharacter(value: string): string | null {
	const found = HIDDEN.exec(value.replace(FLAG_TAGS, ""))?.[0].codePointAt(0);
	return found === undefined ? null : `U+${found.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function hiddenTextRefusal(...values: (string | null | undefined)[]): string | null {
	for (const value of values) {
		const name = hiddenCharacter(value ?? "");
		if (name !== null) return `the text has hidden characters (${name}) that the approval card cannot show; remove them and try again`;
	}
	return null;
}
