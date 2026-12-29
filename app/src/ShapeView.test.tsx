import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppShapeResponse } from "../../src/http/app-wire.ts";
import { ShapeView } from "./ShapeView.tsx";
import { SHAPE_COLORS, shapeDocument, shapeMessage, webLink } from "./shapeFrame.ts";
import { withLive } from "./testkit.ts";

let win: Window;
let container: HTMLElement;
let root: Root;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();
const set = (name: string, value: unknown) => {
	if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
};

let shape: AppShapeResponse;
let patches: unknown[];
let saveFails: boolean;
let status: number;
let said: string[];
let asked: string[];
let backs: number;
let tapped: boolean;
let frameWindow: { posted: unknown[]; postMessage: (message: unknown) => void };

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/s/feed", settings: { disableIframePageLoading: true } });
	for (const name of ["document", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "MutationObserver"])
		set(name, Reflect.get(win, name));
	set("window", win);
	set("IS_REACT_ACT_ENVIRONMENT", true);
	tapped = true;
	set("navigator", { userActivation: { get isActive() { return tapped; } } });
	shape = {
		id: "feed", name: "Feed", version: 1, savedVersion: 0, updatedAt: "2026-12-29T08:00:00.000Z",
		page: "<p>hi</p>", pageVersion: 1, data: {}, saved: {}, images: {},
	};
	[patches, said, asked, backs, saveFails, status] = [[], [], [], 0, false, 200];
	set("fetch", async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url === "/api/app/shapes") return Response.json({ shapes: [shape] });
		if (init?.method === "PATCH") {
			if (saveFails) return Response.json({ error: "no room" }, { status: 413 });
			patches.push((JSON.parse(String(init.body)) as { saved: unknown }).saved);
			shape = { ...shape, savedVersion: shape.savedVersion + 1 };
			return Response.json({ savedVersion: shape.savedVersion });
		}
		return status === 200 ? Response.json(shape) : Response.json({ error: "That screen no longer exists." }, { status });
	});
	container = win.document.createElement("div") as unknown as HTMLElement;
	win.document.body.appendChild(container as never);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	await win.happyDOM.close();
	for (const [name, descriptor] of globals) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	globals.clear();
	globalThis.fetch = realFetch;
});

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

async function show() {
	await act(async () => root.render(withLive(
		<ShapeView
			token={null}
			id="feed"
			onBack={() => { backs += 1; }}
			onSay={(text) => said.push(text)}
			ask={async (request) => { asked.push(request.message); return false; }}
		/>,
	)));
	await settle();
	const frame = container.querySelector("iframe");
	if (frame === null) return;
	frameWindow = { posted: [], postMessage: (message) => frameWindow.posted.push(message) };
	Object.defineProperty(frame, "contentWindow", { configurable: true, value: frameWindow });
}

const tell = (goblinShape: unknown, source: unknown = frameWindow) => act(async () => {
	const event = new win.MessageEvent("message", { data: { goblinShape } });
	Object.defineProperty(event, "source", { value: source });
	win.dispatchEvent(event);
});
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));

test("the page runs in a locked frame under a bar that leads back to the chat", async () => {
	await show();
	const frame = container.querySelector("iframe");
	expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
	expect(frame?.getAttribute("srcdoc")).toContain("default-src 'none'");
	expect(container.querySelector("h1")?.textContent).toBe("Feed");
	await act(async () => button("Back to chat")?.click());
	expect(backs).toBe(1);
});

test("a page can put words in the chat or ask to open a link only after a tap", async () => {
	await show();
	tapped = false;
	await tell({ type: "say", text: "Send money" });
	await tell({ type: "open", url: "https://example.com/" });
	expect([said, asked]).toEqual([[], []]);
	tapped = true;
	await tell({ type: "say", text: "Help me start" }, {});
	expect(said).toEqual([]);
	await tell({ type: "say", text: "Help me start" });
	await tell({ type: "open", url: "javascript:alert(1)" });
	await tell({ type: "open", url: "https://example.com/a" });
	expect(said).toEqual(["Help me start"]);
	expect(asked).toEqual(["Open example.com?\nhttps://example.com/a"]);
});

test("quick taps are saved together, and a failed save can be tried again", async () => {
	await show();
	await tell({ type: "save", patch: { a: 1 } });
	await tell({ type: "save", patch: { b: 2, a: null } });
	await settle(300);
	expect(patches).toEqual([{ a: null, b: 2 }]);
	saveFails = true;
	await tell({ type: "save", patch: { c: 3 } });
	await settle(300);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save");
	saveFails = false;
	await act(async () => button("Try again")?.click());
	await settle();
	expect(patches).toEqual([{ a: null, b: 2 }, { c: 3 }]);
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("a tap made just before leaving is still saved", async () => {
	await show();
	await tell({ type: "save", patch: { a: 1 } });
	await act(async () => root.render(null));
	await settle();
	expect(patches).toEqual([{ a: 1 }]);
});

test("a page with an error keeps the bar and offers to ask Goblin", async () => {
	await show();
	await tell({ type: "broke", message: "posts is not a list" });
	await act(async () => button("Ask Goblin to fix it")?.click());
	expect(said[0]).toContain("posts is not a list");
	expect(button("Back to chat")).toBeDefined();
});

test("a screen that never finished opening waits for a tap the next time", async () => {
	win.localStorage.setItem("goblin-shape-opening", "feed");
	await show();
	expect(container.querySelector("iframe")).toBeNull();
	await act(async () => button("Open it anyway")?.click());
	expect(container.querySelector("iframe")).not.toBeNull();
	await act(async () => root.render(null));
	expect(win.localStorage.getItem("goblin-shape-opening")).toBeNull();
});

test("a deleted shape says so and still leads back", async () => {
	status = 404;
	await show();
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("That screen no longer exists.");
	expect(button("Back to chat")).toBeDefined();
});

test("data in the page cannot close the bridge script or set up a refresh", () => {
	const doc = shapeDocument('<meta http-equiv="refresh" content="0;url=https://example.com"><p>x</p>', {
		data: { text: "</script><script>alert(1)</script>" }, saved: {}, images: {},
	});
	expect(doc).not.toContain("</script><script>alert(1)");
	expect(doc).not.toContain("https://example.com");
	expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<script>"));
});

test("only known messages and web links pass", () => {
	expect(shapeMessage({ goblinShape: { type: "delete" } })).toBeNull();
	expect(shapeMessage({ goblinShape: { type: "say", text: "  " } })).toBeNull();
	expect(webLink("https://example.com/")?.host).toBe("example.com");
	for (const url of ["javascript:alert(1)", "data:text/html,x", "/app/", "file:///etc/passwd"]) expect(webLink(url)).toBeNull();
});

test("a shape uses the same colors as the app", () => {
	const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
	const [dark = "", light = ""] = css.split("@media (prefers-color-scheme: light)");
	for (const [name, color] of Object.entries(SHAPE_COLORS)) {
		expect(dark).toContain(`--app-${name}: ${color.dark};`);
		expect(light).toContain(`--app-${name}: ${color.light};`);
	}
});
