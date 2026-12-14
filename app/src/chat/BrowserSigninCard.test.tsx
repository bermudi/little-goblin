import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppBrowserSigninResponse } from "../../../src/http/app-wire.ts";
import { LiveStore } from "../live.ts";
import { LiveProvider } from "../useLive.tsx";
import { BrowserSigninCard } from "./BrowserSigninCard.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let oldFetch: typeof fetch | undefined;
let installed: [string, PropertyDescriptor | undefined][] = [];

interface Call {
	method: string;
	url: string;
	body: string;
}

function signinItem(detail = "Waiting for a private sign-in choice") {
	return {
		id: "browser-signin:app/agent-01",
		kind: "browser-signin",
		title: "Browser sign-in",
		detail,
		createdAt: null,
		conversationId: "app/chat-1017",
		childConversationId: "app/agent-01",
		desktop: "shop",
		target: { kind: "conversation", conversationId: "app/chat-1017" },
	};
}

function card(over: Partial<AppBrowserSigninResponse> = {}): AppBrowserSigninResponse {
	return {
		id: "request-a",
		state: "open",
		stage: "password",
		pageOrigin: "https://a.test",
		actionOrigin: "https://a.test",
		candidates: [],
		reason: null,
		saved: null,
		...over,
	};
}

function serve(handler: (call: Call) => Response, attention: unknown[] = [signinItem()]): Call[] {
	const calls: Call[] = [];
	oldFetch ??= globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const call = { method: init?.method ?? "GET", url: String(input), body: String(init?.body ?? "") };
		calls.push(call);
		if (call.url.startsWith("/api/app/attention")) return Response.json({ items: attention, unavailable: [] });
		return handler(call);
	}) as unknown as typeof fetch;
	return calls;
}

async function mount(node: ReactNode, store = new LiveStore(null)) {
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["HTMLElement", win.HTMLElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLButtonElement", win.HTMLButtonElement],
		["HTMLSelectElement", win.HTMLSelectElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLFormElement", win.HTMLFormElement],
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
	await act(async () => root?.render(<LiveProvider store={store}>{node}</LiveProvider>));
	return store;
}

async function settle(until: () => boolean) {
	for (let i = 0; i < 50 && !until(); i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
}

function renderSignin() {
	return <BrowserSigninCard token={null} parentConversationId="app/chat-1017" childConversationId="app/agent-01" />;
}

async function typeInto(selector: string, value: string) {
	await act(async () => {
		const field = container.querySelector<HTMLInputElement>(selector)!;
		field.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(field, value);
		field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	if (win !== undefined) await win.happyDOM.close();
	if (oldFetch !== undefined) globalThis.fetch = oldFetch;
	oldFetch = undefined;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	installed = [];
});

test("a saved manual login shows the submission and save result", async () => {
	serve(() => Response.json(card({ state: "submitted", saved: "saved" })));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saved to Proton Pass.");
});

test("a failed Pass save is shown on the card", async () => {
	serve(() => Response.json(card({ state: "submitted", saved: "failed" })));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saving to Proton Pass failed.");
});
