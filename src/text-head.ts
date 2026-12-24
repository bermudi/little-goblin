export function wholeBoundary(text: string, at: number): number {
	if (at >= text.length) return text.length;
	const previous = text.charCodeAt(at - 1);
	const next = text.charCodeAt(at);
	const splitPair = previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
	return splitPair ? at - 1 : at;
}

export function headOf(text: string, units: number): string {
	if (text.length <= units) return text;
	const last = text.charCodeAt(units - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}

export function tailOf(text: string, units: number): string {
	if (text.length <= units) return text;
	const first = text.charCodeAt(text.length - units);
	return text.slice(first >= 0xdc00 && first <= 0xdfff ? text.length - units + 1 : text.length - units);
}
