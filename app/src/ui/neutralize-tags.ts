export function tagNeutralizer(
	exec: (regex: RegExp, text: string) => RegExpExecArray | null,
	cut: (text: string, start: number, end?: number) => string,
	lower: (text: string) => string,
): (html: string) => string {
	const tags = /<(?:(?:[^ \t\n\f\r<>\/]*:)?(link)|(template)|!(entity))(?=[\s\/>])/gi;
	const closePatterns = [
		/<\/script(?=[\s/>])/gi,
		/<\/style(?=[\s/>])/gi,
		/<\/textarea(?=[\s/>])/gi,
		/<\/title(?=[\s/>])/gi,
	];
	const tagKinds = [1, 2, 3, 3];
	const jsTypes = [
		"application/ecmascript",
		"application/javascript",
		"application/x-ecmascript",
		"application/x-javascript",
		"text/ecmascript",
		"text/javascript",
		"text/javascript1.0",
		"text/javascript1.1",
		"text/javascript1.2",
		"text/javascript1.3",
		"text/javascript1.4",
		"text/javascript1.5",
		"text/jscript",
		"text/livescript",
		"text/x-ecmascript",
		"text/x-javascript",
	];

	function isSpace(c: string): boolean {
		return c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
	}

	function isLetter(c: string): boolean {
		return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
	}

	function tagIndex(name: string): number {
		if (name === "script") return 0;
		if (name === "style") return 1;
		if (name === "textarea") return 2;
		if (name === "title") return 3;
		return -1;
	}

	function hex(c: string, width: number): string {
		let h = "45";
		if (c === "l") h = "6c";
		else if (c === "L") h = "4c";
		else if (c === "t") h = "74";
		else if (c === "T") h = "54";
		else if (c === "e") h = "65";
		if (width === 4) return "00" + h;
		if (width === 6) return "0000" + h;
		return h;
	}

	function isJsType(v: string): boolean {
		let i = 0;
		let j = v.length;
		let semi = -1;
		while (i < j && isSpace(v[i] ?? "")) i++;
		for (let k = i; k < j; k++) {
			if (v[k] === ";") {
				semi = k;
				break;
			}
		}
		if (semi !== -1) j = semi;
		while (j > i && isSpace(v[j - 1] ?? "")) j--;
		const t = lower(cut(v, i, j));
		if (t === "") return true;
		if (t === "module" || t === "importmap" || t === "speculationrules") return true;
		for (let k = 0; k < t.length; k++) {
			if (t[k] === "&") return true;
		}
		for (let k = 0; k < jsTypes.length; k++) {
			if (jsTypes[k] === t) return true;
		}
		return t.length >= 4 && cut(t, t.length - 4) === "json";
	}

	return (html: string): string => {
		const s = "" + html;
		const n = s.length;
		const starts: number[] = [];
		const ends: number[] = [];
		const kinds: number[] = [];
		let count = 0;
		const add = (a: number, b: number, kind: number) => {
			starts[count] = a;
			ends[count] = b;
			kinds[count] = kind;
			count++;
		};
		let i = 0;
		while (i < n) {
			if (s[i] === "<") {
				if (cut(s, i, i + 4) === "<!--") {
					let j = i + 4;
					let found = false;
					while (j + 2 < n) {
						if (s[j] === "-" && s[j + 1] === "-" && s[j + 2] === ">") {
							j += 3;
							found = true;
							break;
						}
						j++;
					}
					if (!found) break;
					i = j;
					continue;
				}
				const next = i + 1 < n ? (s[i + 1] ?? "") : "";
				if (isLetter(next)) {
					const tagStart = i;
					let j = i + 1;
					while (j < n && !isSpace(s[j] ?? "") && s[j] !== "/" && s[j] !== ">") j++;
					const tagName = cut(s, i + 1, j);
					let typeSeen = false;
					let typeValue = "";
					let closed = false;
					let tagEnd = n;
					while (j < n) {
						const ch = s[j] ?? "";
						if (isSpace(ch) || ch === "/") {
							j++;
							continue;
						}
						if (ch === ">") {
							tagEnd = j + 1;
							closed = true;
							break;
						}
						const aStart = j;
						while (
							j < n &&
							!isSpace(s[j] ?? "") &&
							s[j] !== "=" &&
							s[j] !== ">" &&
							s[j] !== "/"
						)
							j++;
						const aName = cut(s, aStart, j);
						while (j < n && isSpace(s[j] ?? "")) j++;
						let aVal = "";
						if (j < n && s[j] === "=") {
							j++;
							while (j < n && isSpace(s[j] ?? "")) j++;
							if (j < n && (s[j] === '"' || s[j] === "'")) {
								const q = s[j] ?? "";
								j++;
								const vStart = j;
								while (j < n && s[j] !== q) j++;
								if (j < n) {
									aVal = cut(s, vStart, j);
									j++;
								} else {
									aVal = cut(s, vStart, n);
									j = n;
								}
							} else {
								const vStart = j;
								while (j < n && !isSpace(s[j] ?? "") && s[j] !== ">") j++;
								aVal = cut(s, vStart, j);
							}
						}
						if (!typeSeen && lower(aName) === "type") {
							typeValue = aVal;
							typeSeen = true;
						}
					}
					if (!closed) {
						if (n > tagStart + 1) add(tagStart + 1, n, 4);
						i = n;
						break;
					}
					if (tagEnd > tagStart + 1) add(tagStart + 1, tagEnd, 4);
					const lname = lower(tagName);
					const idx = tagIndex(lname);
					if (idx !== -1) {
						const close = closePatterns[idx] ?? tags;
						close.lastIndex = tagEnd;
						const cm = exec(close, s);
						const contentEnd = cm === null ? n : cm.index;
						let kind = tagKinds[idx] ?? 0;
						if (idx === 0 && typeSeen && !isJsType(typeValue)) kind = 0;
						if (kind !== 0 && contentEnd > tagEnd) add(tagEnd, contentEnd, kind);
						i = contentEnd;
						if (i === n) break;
						continue;
					}
					i = tagEnd;
					continue;
				}
			}
			i++;
		}
		let out = "";
		let at = 0;
		let si = 0;
		tags.lastIndex = 0;
		let mm: RegExpExecArray | null;
		while ((mm = exec(tags, s)) !== null) {
			const idx = mm.index;
			while (si < count && (ends[si] ?? 0) <= idx) si++;
			const kind = si < count && (starts[si] ?? 0) <= idx ? (kinds[si] ?? 4) : 0;
			const tag = mm[0];
			const name = mm[1] || mm[2] || mm[3] || "";
			const st = tag.length - name.length;
			let rep: string;
			if (kind === 0) {
				if (mm[1]) rep = "<bgsound";
				else if (mm[2]) rep = tag + " shadowrootmode=x";
				else rep = "<!x";
			} else if (kind === 1) {
				rep = cut(tag, 0, st) + "\\u" + hex(tag[st] ?? "", 4) + cut(tag, st + 1);
			} else if (kind === 2) {
				rep = cut(tag, 0, st) + "\\" + hex(tag[st] ?? "", 6) + cut(tag, st + 1);
			} else {
				rep = "&lt;" + cut(tag, 1);
			}
			out += cut(s, at, idx) + rep;
			at = tags.lastIndex;
		}
		return out + cut(s, at);
	};
}

export const neutralizeTags = tagNeutralizer(
	(regex, text) => RegExp.prototype.exec.call(regex, text),
	(text, start, end) => String.prototype.slice.call(text, start, end),
	(text) => String.prototype.toLowerCase.call(text),
);
