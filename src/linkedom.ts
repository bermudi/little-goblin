import { parseHTML } from "linkedom";
import { isObject } from "./narrow.ts";

export interface LinkedomElement {
	readonly localName: string;
	getAttribute(name: string): string | null;
	remove(): void;
}

export interface LinkedomDocument {
	querySelectorAll(selector: string): LinkedomElement[];
	readonly body: { readonly textContent: string | null };
}

function checkDocument(document: unknown): asserts document is LinkedomDocument {
	if (
		!isObject(document) ||
		typeof document.querySelectorAll !== "function" ||
		!isObject(document.body)
	) {
		throw new Error("linkedom document has an unexpected shape");
	}
}

export function parseHtmlDocument(html: string): LinkedomDocument {
	// oxlint-disable-next-line typescript/no-unsafe-assignment -- linkedom's types need a DOM lib the server program does not load; the runtime shape is checked in checkDocument
	const parsed: unknown = parseHTML(html);
	if (!isObject(parsed)) throw new Error("linkedom parse result has an unexpected shape");
	const document: unknown = parsed.document;
	checkDocument(document);
	return document;
}

export function breakBlocks(html: string): string {
	return html
		.replace(/<br\b[^>]*>|<\/(?:p|div|tr|li|h[1-6]|table|blockquote|ul|ol|pre|section|article|dt|dd|figcaption|caption)\s*>/gi, "$&\n")
		.replace(/<\/t[dh]\s*>/gi, "$& ");
}
