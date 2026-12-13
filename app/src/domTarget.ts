export function tagNameOf(value: unknown): string | null {
	if (typeof value !== "object" || value === null || !("tagName" in value)) return null;
	return typeof value.tagName === "string" ? value.tagName : null;
}

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && "nodeType" in value;
}

export function nodeOf(value: unknown): Node | null {
	return isNode(value) ? value : null;
}

function hasClosest(value: unknown): value is { closest(selector: string): Element | null } {
	return (
		typeof value === "object" &&
		value !== null &&
		"closest" in value &&
		typeof value.closest === "function"
	);
}

export function closestOf(value: unknown, selector: string): Element | null {
	return hasClosest(value) ? value.closest(selector) : null;
}

export function isElement(value: unknown): value is Element {
	return (
		typeof value === "object" &&
		value !== null &&
		"tagName" in value &&
		typeof value.tagName === "string"
	);
}

function hasMatches(value: unknown): value is { matches(selector: string): boolean } {
	return (
		typeof value === "object" &&
		value !== null &&
		"matches" in value &&
		typeof value.matches === "function"
	);
}

export function matchesOf(value: unknown, selector: string): boolean {
	return hasMatches(value) ? value.matches(selector) : false;
}

export function isButtonElement(value: unknown): value is HTMLButtonElement {
	return isElement(value) && value.tagName === "BUTTON";
}
