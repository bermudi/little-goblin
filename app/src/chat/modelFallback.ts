import type { UIMessage } from "ai";
import { turnMeta } from "./MetaLine.tsx";

export type ServedFallback = {
	servedBy: string;
	from: Array<{ ref: string; reason: string }>;
};

export function lastFallback(messages: UIMessage[], selected: string): ServedFallback | null {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (message === undefined) continue;
		const meta = turnMeta(message);
		if (meta === null) continue;
		if (meta.fallbackFrom === undefined || meta.fallbackFrom.length === 0) return null;
		if (meta.fallbackFrom[0]?.ref !== selected) return null;
		if (meta.model === selected) return null;
		return { servedBy: meta.model, from: meta.fallbackFrom };
	}
	return null;
}

function stripClaude(name: string): string {
	const stripped = name.replace(/^claude\s+/i, "");
	return stripped.trim() === "" ? name : stripped;
}

function shortName(name: string): string {
	return name.trim().split(/\s+/)[0] ?? "";
}

function providerOf(ref: string): string {
	return ref.split("/")[0] ?? ref;
}

export function fallbackLabel(
	selected: string,
	servedBy: string,
	friendly: (ref: string) => string,
	phone: boolean,
): { from: string; to: string } {
	const fullSelected = stripClaude(friendly(selected));
	const fullServed = stripClaude(friendly(servedBy));
	const shortSelected = shortName(fullSelected);
	const shortServed = shortName(fullServed);
	if (shortSelected === shortServed) {
		const selectedProvider = providerOf(selected);
		const servedProvider = providerOf(servedBy);
		if (selectedProvider !== servedProvider)
			return { from: selectedProvider, to: servedProvider };
		return { from: fullSelected, to: fullServed };
	}
	if (phone) return { from: shortSelected, to: shortServed };
	return { from: fullSelected, to: shortServed };
}

export function fallbackSentence(
	fallback: ServedFallback,
	friendly: (ref: string) => string,
): string {
	const misses = fallback.from.map((miss) => `${friendly(miss.ref)}: ${miss.reason}`).join("; ");
	return `${misses}. ${friendly(fallback.servedBy)} answered last.`;
}
