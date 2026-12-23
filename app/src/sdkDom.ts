import type { Window } from "happy-dom";

export function sdkDomGlobals(win: Window): [string, unknown][] {
	const names = [
		"HTMLElement",
		"HTMLButtonElement",
		"HTMLFieldSetElement",
		"HTMLInputElement",
		"HTMLSelectElement",
		"HTMLTextAreaElement",
		"Element",
		"Node",
		"ShadowRoot",
		"MutationObserver",
		"ResizeObserver",
		"NodeFilter",
		"Event",
		"MouseEvent",
		"PointerEvent",
		"KeyboardEvent",
		"CustomEvent",
		"getComputedStyle",
	];
	return [
		...names.map((name): [string, unknown] => [name, Reflect.get(win, name)]),
		["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
		["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
	];
}
