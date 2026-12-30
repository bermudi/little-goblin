import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolUIPart } from "ai";
import type { AppAttentionResponse, AppHandScreen } from "../../../src/http/app-wire.ts";
import { LiveStore } from "../live.ts";
import { withLive } from "../testkit.ts";
import { HandScreenCard, screenEndText } from "./HandScreenCard.tsx";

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
	toolCallId: "call-1",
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
	test("asking allows and denies, active stops, paused continues, ended shows the sentence", async () => {
		const part = startPart();
		await mount(part);
		await waitFor(() => container.textContent?.includes("Goblin wants to use the screen of desk") === true, "ask");
		expect(container.textContent).toContain("check mail");
		const allow = buttonByText("Allow");
		const deny = buttonByText("Don't allow");
		expect(allow?.className).toBe("ui-choice");
		expect(deny?.className).toBe("ui-choice");
		await click(allow);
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
		await waitFor(() => container.textContent?.includes("Paused. Someone is using desk.") === true, "paused");
		expect(container.textContent).not.toContain("Goblin is using desk");
		expect(container.textContent).not.toContain("this computer");
		expect(buttonByText("Continue")).toBeTruthy();
		expect(buttonByText("Stop")).toBeTruthy();
		await click(buttonByText("Continue"));
		expect(posts.at(-1)?.body).toEqual({ sessionId: "s1", action: "continue" });

		attention = { ...attention, screens: [screenState({ state: "ended", cause: "stopped" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => container.textContent?.trim() === "Stopped.", "ended");
		expect(buttonByText("Stop")).toBeUndefined();
		expect(buttonByText("Continue")).toBeUndefined();
	});

	test("maps end causes to plain sentences and shows technical detail on a second line", async () => {
		expect(screenEndText("desk", "ended")).toEqual({ main: "Goblin finished with desk.", detail: null });
		expect(screenEndText("desk", "__proto__")).toEqual({ main: "Screen use on desk ended.", detail: "__proto__" });
		expect(screenEndText("desk", "denied")).toEqual({ main: "You didn't allow it.", detail: null });
		expect(screenEndText("desk", "nobody answered")).toEqual({
			main: "Nobody answered, so Goblin didn't use desk.",
			detail: null,
		});
		expect(screenEndText("desk", "stopped")).toEqual({ main: "Stopped.", detail: null });
		expect(screenEndText("desk", "connection lost")).toEqual({
			main: "The connection to desk was lost.",
			detail: null,
		});
		expect(screenEndText("desk", "idle timeout")).toEqual({
			main: "Ended after 5 minutes without use.",
			detail: null,
		});
		await mount(startPart({}, { session_id: "s1", hand: "desk", state: "active" }));
		const causes: Array<[string, string]> = [
			["ended", "Goblin finished with desk."],
			["denied", "You didn't allow it."],
			["nobody answered", "Nobody answered, so Goblin didn't use desk."],
			["stopped", "Stopped."],
			["connection lost", "The connection to desk was lost."],
			["idle timeout", "Ended after 5 minutes without use."],
		];
		for (const [cause, sentence] of causes) {
			attention = { ...attention, screens: [screenState({ state: "ended", cause })] };
			await act(async () => {
				store.update("attention", () => attention);
			});
			await waitFor(() => container.querySelector(".ask-closed")?.textContent === sentence, cause);
			expect(container.querySelector(".hand-screen-detail")).toBeNull();
		}
		attention = {
			...attention,
			screens: [screenState({ state: "ended", cause: "screen helper compile failed: CS0169" })],
		};
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(
			() => container.querySelector(".ask-closed")?.textContent === "Screen use on desk ended.",
			"technical main line",
		);
		expect(container.querySelector(".hand-screen-detail")?.textContent).toBe(
			"screen helper compile failed: CS0169",
		);
	});

	test("a start part with an output session id finds its ended session and denies from asking", async () => {
		attention = {
			items: [],
			unavailable: [],
			screens: [screenState({ state: "ended", cause: "denied" })],
		};
		await mount(startPart({}, { session_id: "s1", hand: "desk", state: "active" }));
		await waitFor(() => container.textContent?.trim() === "You didn't allow it.", "ended by session id");
		expect(container.querySelector(".hand-screen-detail")).toBeNull();

		attention = { ...attention, screens: [screenState({ sessionId: "s2", toolCallId: "call-2", state: "asking" })] };
		await act(async () => {
			root?.render(
				withLive(
					<HandScreenCard part={startPart({ toolCallId: "call-2" })} token={null} conversationId="app/chat" />,
					store,
				),
			);
		});
		attention = { ...attention, screens: [screenState({ sessionId: "s2", toolCallId: "call-2", state: "asking" })] };
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => buttonByText("Don't allow") !== undefined, "ask s2");
		await click(buttonByText("Don't allow"));
		expect(posts.at(-1)?.body).toEqual({ sessionId: "s2", action: "deny" });
	});

	test("a denied card does not take over the next session in the same chat", async () => {
		await mount(startPart());
		await waitFor(() => buttonByText("Allow") !== undefined, "ask");
		const next = screenState({ sessionId: "s2", toolCallId: "call-2", state: "active", createdAt: "2026-12-29T10:01:00.000Z" });
		attention = {
			...attention,
			screens: [screenState({ state: "ended", cause: "denied" }), next],
		};
		await act(async () => {
			store.update("attention", () => attention);
		});
		await waitFor(() => container.textContent?.trim() === "You didn't allow it.", "own ended session");

		for (const output of [
			{ error: "the request was denied", session_id: "s1" },
			{ error: "screen session is already in use" },
		]) {
			await act(async () => root?.unmount());
			await mount(startPart({}, output));
			expect(container.textContent).not.toContain("Goblin is using desk");
			expect(buttonByText("Stop")).toBeUndefined();
		}
	});

	test("a refused second start never shows the running session, before or after its error arrives", async () => {
		attention = { ...attention, screens: [screenState({ state: "active" })] };
		await mount(startPart({ toolCallId: "call-2" }));
		expect(container.textContent).not.toContain("Goblin is using desk");
		await act(async () => {
			root?.render(
				withLive(
					<HandScreenCard
						part={startPart({ toolCallId: "call-2" }, { error: "screen session is already in use" })}
						token={null}
						conversationId="app/chat"
					/>,
					store,
				),
			);
		});
		await settle();
		expect(container.textContent).toContain("screen session is already in use");
		expect(container.textContent).not.toContain("Goblin is using desk");
		expect(buttonByText("Stop")).toBeUndefined();
	});

	test("after a restart a stored start result shows a quiet used or asked line", async () => {
		attention = { items: [], unavailable: [], screens: [] };
		await mount(
			startPart({}, { session_id: "s1", hand: "office-pc", state: "active", next: "call look next" }),
		);
		expect(container.querySelector(".hand-screen-note")?.textContent).toBe(
			"Goblin used the screen of office-pc.",
		);
		expect(container.querySelector(".ask-card")).toBeNull();
		expect(buttonByText("Allow")).toBeUndefined();

		await act(async () => root?.unmount());
		root = createRoot(container);
		await act(async () => {
			root?.render(
				withLive(
					<HandScreenCard
						part={startPart({ toolCallId: "call-2" }, { error: "screen helper could not compile: boom" })}
						token={null}
						conversationId="app/chat"
					/>,
					store,
				),
			);
		});
		await settle();
		expect(container.querySelector(".hand-screen-note > div:first-child")?.textContent).toBe(
			"Goblin asked to use the screen of desk.",
		);
		expect(container.querySelector(".hand-screen-detail")?.textContent).toBe(
			"screen helper could not compile: boom",
		);

		await act(async () => root?.unmount());
		root = createRoot(container);
		await act(async () => {
			root?.render(
				withLive(
					<HandScreenCard
						part={startPart({ toolCallId: "call-3", state: "output-error", errorText: "tool failed" })}
						token={null}
						conversationId="app/chat"
					/>,
					store,
				),
			);
		});
		await settle();
		expect(container.textContent).toContain("Goblin asked to use the screen of desk.");
		expect(container.querySelector(".hand-screen-detail")?.textContent).toBe("tool failed");
	});
});
