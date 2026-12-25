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

test("a blank name says so and cannot be saved", async () => {
	root = createRoot(container);
	await show(bot);
	await act(async () => {
		const name = container.querySelector<HTMLInputElement>("#bot-name")!;
		const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
		name.focus();
		set.call(name, "   ");
		name.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		name.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: " " }) as unknown as Event);
	});
	expect(container.textContent).toContain("A bot needs a name.");
	expect([...container.querySelectorAll("button")].find((button) => button.textContent === "Save")?.disabled).toBe(true);
});

test("a refused save's message goes away once the field is changed", async () => {
	root = createRoot(container);
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
		init?.method === "PATCH"
			? Response.json({ error: "A bot name can be at most 200 characters." }, { status: 422 })
			: Response.json({ model: "prov/model", thinking: "off", favorites: [], catalog: [], thinkingLevels: ["off"] })) as unknown as typeof fetch;
	await show(bot);
	const name = () => container.querySelector<HTMLInputElement>("#bot-name")!;
	const type = (value: string) => act(async () => {
		const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
		name().focus();
		set.call(name(), value);
		name().dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		name().dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
	await type("n".repeat(201));
	await act(async () => container.querySelector<HTMLButtonElement>("button.addbtn")!.click());
	expect(container.textContent).toContain("A bot name can be at most 200 characters.");
	expect(name().value).toBe("n".repeat(201));
	await type("Workshop");
	expect(container.textContent).not.toContain("A bot name can be at most 200 characters.");
});

test("moving back asks first and says what is kept and what is lost", async () => {
	root = createRoot(container);
	const calls: string[] = [];
	const moved: string[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		calls.push(`${init?.method ?? "GET"} ${String(input)}`);
		if (init?.method === "POST") return Response.json({ conversationId: "app/workshop" });
		return Response.json({ model: "prov/model", thinking: "off", favorites: [], catalog: [], thinkingLevels: ["off"] });
	}) as unknown as typeof fetch;
	const shown = { ...bot, canMoveBack: true };
	await act(async () => root?.render(
		<BotPage token={null} bot={shown} tab="settings" working={0} onOpenMain={() => {}} onChanged={async () => {}}
			onDirtyChange={() => {}} onBeforeMoveBack={async () => true} onMovedBack={(id) => moved.push(id)} onTab={() => {}} />,
	));
	const move = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Move back to Little Goblin")!;
	await act(async () => move().click());
	const sheet = container.querySelector('[role="alertdialog"]');
	expect(sheet).not.toBeNull();
	expect(sheet?.textContent).toContain("keeps its messages and links");
	expect(sheet?.textContent).toContain("retired");
	expect(sheet?.textContent).toContain("lost");
	expect(sheet?.textContent).toContain("stay on Goblin's computer");
	expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
	expect(moved).toEqual([]);
	await act(async () => container.querySelector<HTMLElement>(".confirm-cancel")?.click());
	expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
	expect(moved).toEqual([]);
	await act(async () => move().click());
	await act(async () => container.querySelector<HTMLElement>(".confirm-ok")?.click());
	expect(moved).toEqual(["app/workshop"]);
	expect(calls.some((call) => call.startsWith("POST ") && call.includes("/api/app/bots/bot-1/move-back"))).toBe(true);
});
