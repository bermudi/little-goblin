import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppBot } from "../../src/http/app-wire.ts";
import { BotPage } from "./BotPage.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["IS_REACT_ACT_ENVIRONMENT", true],
		...sdkDomGlobals(win),
	] as const) {
		if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
	globalThis.fetch = (async () =>
		Response.json({ model: "prov/model", thinking: "off", favorites: [], catalog: [], thinkingLevels: ["off"] })) as unknown as typeof fetch;
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	for (const [name, descriptor] of globals) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	globals.clear();
});

const bot: AppBot = {
	id: "bot-1", name: "Workshop", mainConversationId: "app/workshop", instructions: "Old rules.",
	folder: null, model: null, thinking: null, sideConversationIds: [], canMoveBack: false,
};

const show = (shown: AppBot) =>
	act(async () => root?.render(
		<BotPage token={null} bot={shown} tab="settings" working={0} onOpenMain={() => {}} onChanged={async () => {}}
			onDirtyChange={() => {}} onBeforeMoveBack={async () => false} onMovedBack={() => {}} onTab={() => {}} />,
	));

test("a change made elsewhere keeps the words being typed and takes the rest", async () => {
	root = createRoot(container);
	await show(bot);
	const rules = () => container.querySelector<HTMLTextAreaElement>("#bot-instructions")!;
	await act(async () => {
		const set = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!;
		rules().focus();
		set.call(rules(), "New rules, not saved yet.");
		rules().dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		rules().dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
	await show({ ...bot, name: "Repair shop" });
	expect(rules().value).toBe("New rules, not saved yet.");
	expect(container.querySelector<HTMLInputElement>("#bot-name")!.value).toBe("Repair shop");
});

const type = (selector: string, value: string) =>
	act(async () => {
		const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
		const proto = field.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
		field.focus();
		Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
		field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
const saveButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;

test("saving a name with a space at its end leaves nothing unsaved", async () => {
	root = createRoot(container);
	const sent: unknown[] = [];
	const config = globalThis.fetch;
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "PATCH") return config(input, init);
		sent.push(JSON.parse(String(init.body)));
		return Response.json({ ok: true });
	}, config);
	const dirty: boolean[] = [];
	await act(async () => root?.render(
		<BotPage token={null} bot={bot} tab="settings" working={0} onOpenMain={() => {}} onChanged={async () => {}}
			onDirtyChange={(value) => dirty.push(value)} onBeforeMoveBack={async () => false} onMovedBack={() => {}} onTab={() => {}} />,
	));
	await type("#bot-name", "Workshop ");
	expect(dirty.at(-1)).toBe(true);
	await act(async () => saveButton().click());
	expect(dirty.at(-1)).toBe(false);
	expect(container.querySelector<HTMLInputElement>("#bot-name")!.value).toBe("Workshop");

	await type("#bot-name", "Workshop ");
	await type("#bot-instructions", "New rules.");
	await act(async () => saveButton().click());
	expect(sent).toEqual([{ instructions: "New rules." }]);
});
