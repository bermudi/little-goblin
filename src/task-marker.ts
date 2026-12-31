export function openTaskMarker(body: string, offset: number): number | null {
	if (body[offset - 1] !== "[") return null;
	const first = body[offset];
	if (first === " " || first === "\t") {
		return body[offset + 1] === "]" ? offset + 1 : null;
	}
	let at = offset;
	if (body.startsWith("\r\n", at)) at += 2;
	else if (body[at] === "\r" || body[at] === "\n") at += 1;
	else return null;
	while (at < body.length) {
		const ch = body[at];
		if (ch === "]") return at;
		if (ch === " " || ch === "\t" || ch === ">") {
			at++;
			continue;
		}
		return null;
	}
	return null;
}
