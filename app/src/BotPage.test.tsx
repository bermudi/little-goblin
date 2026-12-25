import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppBot } from "../../src/http/app-wire.ts";
import { BotPage, LittleGoblinSettings } from "./BotPage.tsx";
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

const base = { model: "prov/model", thinking: "off", favorites: [], catalog: [], thinkingLevels: ["off", "high"], pickerModels: ["prov/model", "prov/small", "prov/other"] };

function serve(answer: (path: string, method: string, body: unknown) => Response | Promise<Response> | undefined) {
	const sent: { path: string; body: unknown }[] = [];
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const path = String(input);
		const method = init?.method ?? "GET";
		const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		if (method !== "GET") sent.push({ path, body });
		return (await answer(path, method, body)) ?? Response.json(base);
	}, realFetch);
	return sent;
}

const page = (props: Partial<Parameters<typeof BotPage>[0]> = {}) =>
	act(async () => root?.render(
		<BotPage token={null} bot={bot} tab="settings" working={0} onOpenMain={() => {}} onChanged={async () => {}}
			onDirtyChange={() => {}} onBeforeMoveBack={async () => false} onMovedBack={() => {}} onTab={() => {}} {...props} />,
	));

const choose = (selector: string, value: string) =>
	act(async () => {
		const select = container.querySelector<HTMLSelectElement>(selector)!;
		Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value")!.set!.call(select, value);
		select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
	});
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);

test("a new model cannot be saved until its thinking levels are known, and an old answer is not used", async () => {
	root = createRoot(container);
	const answers = new Map<string, (value: Response) => void>();
	const sent = serve((path, _method, body) => {
		if (!path.endsWith("/config/preview")) return undefined;
		return new Promise<Response>((resolve) => answers.set((body as { model: string }).model, resolve));
	});
	await page({ bot: { ...bot, thinking: "high" } });
	await choose("#bot-model", "prov/small");
	expect(saveButton().disabled).toBe(true);
	await act(async () => answers.get("prov/small")!(Response.json({ ...base, model: "prov/small", thinkingLevels: ["off"] })));
	expect(saveButton().disabled).toBe(false);
	await choose("#bot-model", "prov/other");
	expect(saveButton().disabled).toBe(true);
	await act(async () => saveButton().click());
	expect(sent.filter((call) => !call.path.endsWith("/preview"))).toEqual([]);
});

test("a thinking level the new model lacks is saved as the one shown", async () => {
	root = createRoot(container);
	const sent = serve((path, method) => {
		if (path.endsWith("/config/preview")) return Response.json({ ...base, model: "prov/small", thinking: "off", thinkingLevels: ["off"] });
		return method === "PATCH" ? Response.json(bot) : undefined;
	});
	await page({ bot: { ...bot, thinking: "high" } });
	await choose("#bot-model", "prov/small");
	expect(container.querySelector<HTMLSelectElement>("#bot-thinking")!.value).toBe("off");
	await act(async () => saveButton().click());
	expect(sent.at(-1)?.body).toEqual({ model: "prov/small", thinking: "off" });
});

test("a refused save is read out and the typed words stay", async () => {
	root = createRoot(container);
	serve((_path, method) => method === "PATCH" ? Response.json({ error: "Name is taken." }, { status: 409 }) : undefined);
	await page();
	await type("#bot-name", "Garage");
	await act(async () => saveButton().click());
	expect(alerts()).toEqual(["Name is taken."]);
	expect(container.querySelector<HTMLInputElement>("#bot-name")!.value).toBe("Garage");
	expect(saveButton().disabled).toBe(false);
});

test("leaving the page forgets that it was unsaved", async () => {
	root = createRoot(container);
	const dirty: boolean[] = [];
	await page({ onDirtyChange: (value) => dirty.push(value) });
	await type("#bot-instructions", "Half a thought");
	expect(dirty.at(-1)).toBe(true);
	await act(async () => root?.render(null));
	expect(dirty.at(-1)).toBe(false);
});

test("moving a bot back waits for the answer about unsaved work", async () => {
	root = createRoot(container);
	const sent = serve((path) => path.endsWith("/move-back") ? Response.json({ conversationId: "app/workshop" }) : undefined);
	let allow = false;
	const moved: string[] = [];
	await page({ bot: { ...bot, canMoveBack: true }, onBeforeMoveBack: async () => allow, onMovedBack: (id) => moved.push(id) });
	const move = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Move back to Little Goblin")!;
	await act(async () => move().click());
	expect(sent).toEqual([]);
	allow = true;
	await act(async () => move().click());
	expect(sent.map((call) => call.path)).toEqual(["/api/app/bots/bot-1/move-back"]);
	expect(moved).toEqual(["app/workshop"]);
});

test("the memory tab never shows the file read last time, and says when it is cut short", async () => {
	root = createRoot(container);
	let held: Promise<Response> | null = null;
	serve((path) => {
		if (!path.endsWith("/memory")) return undefined;
		return held ?? Response.json({ path: "/w/MEMORY.md", text: "first read", truncated: true });
	});
	await page({ tab: "memory" });
	expect(container.textContent).toContain("first read");
	expect(container.textContent).toContain("Preview shortened.");
	await page({ tab: "settings" });
	held = new Promise<Response>(() => {});
	await page({ tab: "memory" });
	expect(container.textContent).toContain("Loading memory…");
	expect(container.textContent).not.toContain("first read");
});

test("opening the main chat in a new tab is left to the browser", async () => {
	root = createRoot(container);
	let opened = 0;
	await page({ onOpenMain: () => opened++ });
	const link = container.querySelector("a.addbtn")!;
	const click = async (init: { button?: number; metaKey?: boolean; ctrlKey?: boolean }) => {
		const event = new win.MouseEvent("click", { bubbles: true, cancelable: true, ...init });
		await act(async () => {
			link.dispatchEvent(event as unknown as Event);
		});
		return event.defaultPrevented;
	};
	expect(await click({ ctrlKey: true })).toBe(false);
	expect(await click({ metaKey: true })).toBe(false);
	expect(await click({ button: 1 })).toBe(false);
	expect(opened).toBe(0);
	expect(await click({})).toBe(true);
	expect(opened).toBe(1);
});

test("Little Goblin's settings say when the model cannot be read", async () => {
	root = createRoot(container);
	serve(() => Response.json({ error: "no config" }, { status: 500 }));
	await act(async () => root?.render(<LittleGoblinSettings token={null} openSettings={() => {}} openFiles={() => {}} />));
	expect(container.textContent).toContain("Unavailable");
	expect(container.textContent).not.toContain("Loading…");
});
