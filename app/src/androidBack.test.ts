import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { startAndroidBack } from "./androidBack.ts";

const names = ["window", "document", "KeyboardEvent"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

afterEach(() => {
	for (const [i, name] of names.entries()) {
		const descriptor = before[i];
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
});

function page(html: string) {
	const win = new Window();
	for (const [name, value] of [["window", win], ["document", win.document], ["KeyboardEvent", win.KeyboardEvent]] as const)
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	win.document.body.innerHTML = html;
	const escaped: string[] = [];
	win.document.addEventListener("keydown", (event) => {
		const key = event as unknown as KeyboardEvent;
		if (key.key === "Escape") escaped.push((key.target as HTMLElement).id);
	});
	let toChats = 0;
	const stop = startAndroidBack(() => {
		toChats += 1;
		return true;
	});
	return { win, escaped, stop, toChats: () => toChats };
}

test("Back closes the sheet from where the focus is, not the page behind it", () => {
	const { win, escaped, stop, toChats } = page('<div role="dialog" id="sheet"><input id="field"></div>');
	win.document.querySelector("input")?.focus();
	expect(window.goblinBack?.(false)).toBe(true);
	expect(escaped).toEqual(["field"]);
	expect(toChats()).toBe(0);
	stop();
	expect(window.goblinBack).toBeUndefined();
});

test("Back walks past panels that cannot be closed", () => {
	const { escaped, stop, toChats } = page('<div hidden><div role="dialog" id="kept"></div></div><div class="hook-reveals"><div role="dialog" id="hook"></div></div>');
	expect(window.goblinBack?.(true)).toBe(false);
	expect(window.goblinBack?.(false)).toBe(true);
	expect(escaped).toEqual([]);
	expect(toChats()).toBe(1);
	stop();
});
