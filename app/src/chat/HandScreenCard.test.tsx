import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolUIPart } from "ai";
import type { AppAttentionResponse, AppHandScreen } from "../../../src/http/app-wire.ts";
import { LiveStore } from "../live.ts";
import { withLive } from "../testkit.ts";
import { HandScreenCard } from "./HandScreenCard.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let store: LiveStore;
let attention: AppAttentionResponse;
let posts: Array<{ path: string; body: unknown }>;
const realFetch = globalThis.fetch;

const json = (body: unknown) =>
	new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const screenState = (over: Partial<AppHandScreen> = {}): AppHandScreen => ({
	sessionId: "s1",
	handId: "h1",
	handName: "desk",
	conversationId: "app/chat",
	state: "asking",
	reason: "check mail",
	cause: null,
	createdAt: "2026-12-29T10:00:00.000Z",
	...over,
});

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	posts = [];
	attention = { items: [], unavailable: [], screens: [screenState()] };
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? "GET";
		if (url === "/api/app/attention" && method === "GET") return Promise.resolve(json(attention));
		if (url === "/api/app/hands/h1/screen" && method === "POST") {
			const body = JSON.parse(String(init?.body)) as { sessionId: string; action: string };
			posts.push({ path: url, body });
			return Promise.resolve(json({ ok: true, state: body.action === "stop" ? "ended" : "active" }));
		}
		return Promise.reject(new Error(`unexpected request: ${method} ${url}`));
	}) as typeof fetch;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
	] as const) {
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	store = new LiveStore(null);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	globalThis.fetch = realFetch;
	for (const name of ["window", "document", "navigator"]) Reflect.deleteProperty(globalThis, name);
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	await win.happyDOM.close();
});

const settle = async (ms = 20) => {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
};

const waitFor = async (pred: () => boolean, label: string, tries = 100) => {
	for (let i = 0; i < tries; i++) {
		if (pred()) return;
		await settle();
	}
	throw new Error(`timed out waiting for ${label}`);
};

const click = async (el: Element | null | undefined) => {
	expect(el).toBeTruthy();
	await act(async () => {
		el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
	});
	await settle();
};

const buttonByText = (text: string) =>
	[...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

const startPart = (over: Record<string, unknown> = {}, output?: unknown): ToolUIPart =>
	({
		type: "tool-hand_screen",
		toolCallId: "call-1",
		state: output === undefined ? "input-available" : "output-available",
		input: { action: "start", hand: "desk", reason: "check mail" },
		...(output === undefined ? {} : { output }),
		...over,
	}) as unknown as ToolUIPart;

async function mount(part: ToolUIPart) {
	store.update("attention", () => attention);
	root = createRoot(container);
	await act(async () => {
		root?.render(withLive(<HandScreenCard part={part} token={null} conversationId="app/chat" />, store));
	});
	await settle();
}

describe("HandScreenCard", () => {
	test("asking allows and denies, active stops, paused continues, ended shows the cause", async () => {
		const part = startPart();
		await mount(part);
		await waitFor(() => container.textContent?.includes("Goblin wants to use the screen of desk") === true, "ask");
		expect(container.textContent).toContain("check mail");
		expect(buttonByText("Allow")).toBeTruthy();
		expect(buttonByText("Don't allow")).toBeTruthy();
		await click(buttonByText("Allow"));
		expect(posts).toEqual([{ path: "/api/app/hands/h1/screen", body: { sessionId: "s1", action: "allow" } }]);

		attention = { ...attention, items: [], screens: [screenState({ state: "active" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => container.textContent?.includes("Goblin is using desk") === true, "active");
		await click(buttonByText("Stop"));
		expect(posts.at(-1)?.body).toEqual({ sessionId: "s1", action: "stop" });

		attention = { ...attention, screens: [screenState({ state: "paused" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => container.textContent?.includes("Paused") === true, "paused");
		expect(buttonByText("Continue")).toBeTruthy();
		await click(buttonByText("Continue"));
		expect(posts.at(-1)?.body).toEqual({ sessionId: "s1", action: "continue" });

		attention = { ...attention, screens: [screenState({ state: "ended", cause: "stopped" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => container.textContent?.includes("Screen use on desk ended: stopped.") === true, "ended");
		expect(buttonByText("Stop")).toBeUndefined();
		expect(buttonByText("Continue")).toBeUndefined();
	});

	test("a start part with an output session id finds its ended session and denies from asking", async () => {
		attention = {
			items: [],
			unavailable: [],
			screens: [screenState({ state: "ended", cause: "the request was denied" })],
		};
		await mount(startPart({}, { session_id: "s1", hand: "desk", state: "active" }));
		await waitFor(
			() => container.textContent?.includes("Screen use on desk ended: the request was denied.") === true,
			"ended by session id",
		);
		expect(container.textContent?.split("\n").filter((line) => line.trim() !== "")).toHaveLength(1);

		attention = { ...attention, screens: [screenState({ sessionId: "s2", state: "asking" })] };
		await act(async () => {
			root?.render(
				withLive(
					<HandScreenCard part={startPart({ toolCallId: "call-2" })} token={null} conversationId="app/chat" />,
					store,
				),
			);
		});
		attention = { ...attention, screens: [screenState({ sessionId: "s2", state: "asking" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => buttonByText("Don't allow") !== undefined, "ask s2");
		await click(buttonByText("Don't allow"));
		expect(posts.at(-1)?.body).toEqual({ sessionId: "s2", action: "deny" });
	});
});
