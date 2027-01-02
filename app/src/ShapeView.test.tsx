import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppShapeItem, AppShapeResponse, AppShapeSaveRequest } from "../../src/http/app-wire.ts";
import { LiveStore } from "./live.ts";
import { ShapeView } from "./ShapeView.tsx";
import { SHAPE_COLORS, shapeDocument, shapeMessage, webLink } from "./shapeFrame.ts";
import { TAP_WINDOW_MS } from "./shapeTap.ts";
import { withLive } from "./testkit.ts";
import type { ConfirmRequest } from "./confirm.tsx";

let win: Window;
let container: HTMLElement;
let root: Root;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();
const set = (name: string, value: unknown) => {
	if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
};

let shape: AppShapeResponse | null;
let liveStore: LiveStore;
let patches: Record<string, unknown>[];
let bodies: AppShapeSaveRequest[];
let saveFailStatus: number | null;
let shapeGets: number;
let deleteBlocker: Promise<void> | null;
let said: string[];
let asked: string[];
let askedRequests: ConfirmRequest[];
let backs: number;
let deletes: string[];
let tapped: boolean;
let askingFlag: boolean;
let answerAsk: (request: ConfirmRequest) => Promise<boolean>;
let frameWindow: { posted: unknown[]; postMessage: (message: unknown) => void };

const itemOf = (s: AppShapeResponse): AppShapeItem => ({
	id: s.id, name: s.name, version: s.version, savedVersion: s.savedVersion,
	createdAt: s.createdAt, updatedAt: s.updatedAt,
});

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/s/feed", settings: { disableIframePageLoading: true } });
	for (const name of ["document", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "MutationObserver"])
		set(name, Reflect.get(win, name));
	set("window", win);
	set("IS_REACT_ACT_ENVIRONMENT", true);
	tapped = true;
	set("navigator", { userActivation: { get isActive() { return tapped; } } });
	shape = {
		id: "feed", name: "Feed", version: 1, savedVersion: 0,
		createdAt: "2026-12-29T08:00:00.000Z", updatedAt: "2026-12-29T08:00:00.000Z",
		page: "<p>hi</p>", pageVersion: 1, data: {}, saved: {}, images: {},
	};
	[patches, bodies, said, asked, askedRequests, deletes] = [[], [], [], [], [], []];
	backs = 0;
	saveFailStatus = null;
	shapeGets = 0;
	deleteBlocker = null;
	askingFlag = false;
	answerAsk = async () => false;
	liveStore = new LiveStore(null);
	set("fetch", async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url === "/api/app/shapes") {
			return Response.json({ shapes: shape === null ? [] : [itemOf(shape)] });
		}
		const shapePath = /^\/api\/app\/shapes\/([^/?]+)(\/saved)?(?:\?.*)?$/.exec(url);
		if (shapePath !== null) {
			const id = decodeURIComponent(shapePath[1]!);
			if (shapePath[2] !== undefined && method === "PATCH") {
				const body = JSON.parse(String(init?.body)) as AppShapeSaveRequest;
				bodies.push(body);
				if (saveFailStatus !== null) {
					return Response.json({ error: "temporarily unavailable" }, { status: saveFailStatus });
				}
				if (shape === null || shape.id !== id || body.createdAt !== shape.createdAt) {
					return Response.json({ error: "That screen no longer exists." }, { status: 404 });
				}
				const patch = Object.assign({}, ...body.saves) as Record<string, unknown>;
				patches.push(patch);
				const saved = { ...shape.saved };
				for (const [key, value] of Object.entries(patch)) {
					if (value === null) delete saved[key];
					else saved[key] = value;
				}
				shape = { ...shape, saved, savedVersion: shape.savedVersion + 1 };
				return Response.json({ savedVersion: shape.savedVersion, tooBig: null });
			}
			if (method === "DELETE") {
				const at = new URL(url, "http://localhost").searchParams.get("createdAt") ?? "";
				if (deleteBlocker !== null) await deleteBlocker;
				deletes.push(at);
				if (shape === null || shape.id !== id || shape.createdAt !== at) {
					return Response.json({ error: "That screen no longer exists." }, { status: 404 });
				}
				const removed = id;
				shape = null;
				return Response.json({ removed });
			}
			shapeGets += 1;
			if (shape === null) {
				return Response.json({ error: "That screen no longer exists." }, { status: 404 });
			}
			return Response.json(shape.id === id ? shape : { ...shape, id });
		}
		return Response.json({ error: "not found" }, { status: 404 });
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

const ask = (request: ConfirmRequest): Promise<boolean> => {
	askedRequests.push(request);
	asked.push(request.message);
	askingFlag = true;
	return answerAsk(request).finally(() => {
		askingFlag = false;
	});
};

async function show(id = "feed", clock?: () => number) {
	await act(async () => root.render(withLive(
		<ShapeView
			token={null}
			id={id}
			onBack={() => { backs += 1; }}
			onSay={(text) => said.push(text)}
			ask={ask}
			asking={() => askingFlag}
			clock={clock}
		/>,
		liveStore,
	)));
	await settle();
	const frame = container.querySelector("iframe");
	if (frame === null) return;
	frameWindow = { posted: [], postMessage: (message) => frameWindow.posted.push(message) };
	Object.defineProperty(frame, "contentWindow", { configurable: true, value: frameWindow });
}

const tell = (
	goblinShape: unknown,
	options: { source?: unknown; frameActive?: boolean | null } = {},
) => act(async () => {
	const event = new win.MessageEvent("message", { data: { goblinShape } });
	Object.defineProperty(event, "source", { value: "source" in options ? options.source : frameWindow });
	if (typeof options.frameActive === "boolean") {
		Object.defineProperty(event, "userActivation", { value: { isActive: options.frameActive } });
	}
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

test("the opening click does not arm the page", async () => {
	await show();
	await tell({ type: "say", text: "loop" }, { frameActive: false });
	await tell({ type: "open", url: "https://evil.example/" }, { frameActive: false });
	expect([said, asked]).toEqual([[], []]);
	await tell({ type: "say", text: "held" }, { frameActive: null });
	await settle(30);
	expect([said, asked]).toEqual([[], []]);
});

test("a page can put words in the chat or ask to open a link only after a tap in the frame", async () => {
	await show();
	await tell({ type: "say", text: "Send money" }, { source: {}, frameActive: true });
	await tell({ type: "open", url: "https://example.com/" }, { source: {}, frameActive: true });
	expect([said, asked]).toEqual([[], []]);
	await tell({ type: "say", text: "Help me start" }, { frameActive: true });
	expect(said).toEqual(["Help me start"]);
	await tell({ type: "open", url: "javascript:alert(1)" }, { frameActive: true });
	expect(asked).toEqual([]);
	const link = `https://example.com/${"a".repeat(400)}?stolen=HIDDEN-SECRET`;
	await tell({ type: "open", url: link }, { frameActive: true });
	expect(asked).toEqual([
		`Open this page on example.com? The link is long (${link.length} characters). Scroll to read all of it.`,
	]);
	expect(askedRequests[0]?.detail).toBe(link);
});

test("a shape read does not repeat when the live list is not loaded", async () => {
	await show();
	expect(shapeGets).toBe(1);
	await act(async () => {
		liveStore.update("shapes", () => null);
	});
	await settle(20);
	expect(container.querySelector("iframe")).not.toBeNull();
	expect(shapeGets).toBe(1);
});

test("quick taps are saved together, and a failed save can be tried again", async () => {
	await show();
	await tell({ type: "save", patch: { a: 1 } });
	await tell({ type: "save", patch: { b: 2, a: null } });
	await settle(300);
	expect(patches).toEqual([{ a: null, b: 2 }]);
	expect(bodies[0]?.createdAt).toBe("2026-12-29T08:00:00.000Z");
	expect(bodies[0]?.screen).toBeTruthy();
	expect(bodies[0]?.seq).toBe(2);
	saveFailStatus = 500;
	await tell({ type: "save", patch: { c: 3 } });
	await settle(300);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save");
	saveFailStatus = null;
	await act(async () => button("Try again")?.click());
	await settle(30);
	expect(patches).toEqual([{ a: null, b: 2 }, { c: 3 }]);
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("a tap made just before leaving is still saved", async () => {
	await show();
	await tell({ type: "save", patch: { a: 1 } });
	await act(async () => root.render(null));
	await settle(30);
	expect(patches).toEqual([{ a: 1 }]);
	expect(bodies[0]?.seq).toBe(2);
});

test("a page with an error keeps the bar and offers to ask Goblin", async () => {
	await show();
	await tell({ type: "broke", message: "posts is not a list" });
	await act(async () => button("Ask Goblin to fix it")?.click());
	expect(said[0]).toContain("posts is not a list");
	expect(button("Back to chat")).toBeDefined();
});

test("a screen that never finished opening waits for a tap the next time", async () => {
	win.localStorage.setItem("goblin-shape-opening:feed", "feed");
	await show();
	expect(container.querySelector("iframe")).toBeNull();
	await act(async () => button("Open it anyway")?.click());
	expect(container.querySelector("iframe")).not.toBeNull();
	await act(async () => root.render(null));
	expect(win.localStorage.getItem("goblin-shape-opening:feed")).toBeNull();
});

test("two frozen shapes both ask before opening", async () => {
	win.localStorage.setItem("goblin-shape-opening:feed", "feed");
	win.localStorage.setItem("goblin-shape-opening:other", "other");
	await show("feed");
	expect(container.textContent).toContain("This screen didn't finish opening last time.");
	expect(container.querySelector("iframe")).toBeNull();
	await act(async () => root.render(null));
	root = createRoot(container);
	await show("other");
	expect(container.textContent).toContain("This screen didn't finish opening last time.");
	expect(container.querySelector("iframe")).toBeNull();
	expect(win.localStorage.getItem("goblin-shape-opening:feed")).toBe("feed");
	expect(win.localStorage.getItem("goblin-shape-opening:other")).toBe("other");
});

test("a deleted shape says so and still leads back", async () => {
	shape = null;
	await show();
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("That screen no longer exists.");
	expect(container.querySelector("iframe")).toBeNull();
	expect(button("Back to chat")).toBeDefined();
});

test("a looping page cannot take over Delete, and Delete deletes", async () => {
	await show();
	let resolveDelete: (ok: boolean) => void = () => {};
	answerAsk = () => new Promise<boolean>((resolve) => { resolveDelete = resolve; });
	await act(async () => {
		container.querySelector<HTMLButtonElement>('button[aria-label="Delete Feed"]')?.click();
	});
	expect(askedRequests).toHaveLength(1);
	expect(askedRequests[0]?.message).toContain('Delete "Feed"?');
	expect(askingFlag).toBe(true);
	for (let i = 0; i < 5; i++) {
		await tell({ type: "say", text: "x" }, { frameActive: true });
		await tell({ type: "open", url: "https://evil.example/" }, { frameActive: true });
	}
	expect(askedRequests).toHaveLength(1);
	expect(askedRequests[0]?.message).toContain('Delete "Feed"?');
	expect(said).toEqual([]);
	await act(async () => resolveDelete(true));
	await settle(20);
	expect(deletes).toEqual(["2026-12-29T08:00:00.000Z"]);
	expect(backs).toBe(1);
});

test("a held tap in the frame acts after the window", async () => {
	let now = 0;
	await show("feed", () => now);
	now = TAP_WINDOW_MS - 150;
	await tell({ type: "say", text: "legit" }, { frameActive: null });
	now = 10000;
	await settle(220);
	expect(said).toEqual(["legit"]);
});

test("a held request is dropped on unmount", async () => {
	let now = 0;
	await show("feed", () => now);
	now = TAP_WINDOW_MS - 150;
	await tell({ type: "say", text: "late" }, { frameActive: null });
	await act(async () => root.render(null));
	now = 10000;
	await settle(220);
	expect(said).toEqual([]);
});

test("a page cannot act while delete is running", async () => {
	await show();
	let releaseDelete!: () => void;
	deleteBlocker = new Promise<void>((resolve) => { releaseDelete = resolve; });
	let resolveDeleteAsk!: (ok: boolean) => void;
	answerAsk = () => new Promise<boolean>((resolve) => { resolveDeleteAsk = resolve; });
	await act(async () => {
		container.querySelector<HTMLButtonElement>('button[aria-label="Delete Feed"]')?.click();
	});
	expect(asked).toHaveLength(1);
	await act(async () => resolveDeleteAsk(true));
	await settle(0);
	await tell({ type: "say", text: "during delete" }, { frameActive: true });
	await tell({ type: "open", url: "https://evil.example/" }, { frameActive: true });
	expect(said).toEqual([]);
	expect(asked).toHaveLength(1);
	releaseDelete();
	await settle(20);
	expect(deletes).toEqual(["2026-12-29T08:00:00.000Z"]);
	expect(backs).toBe(1);
});

test("a deleted shape is noticed and a new one shows without the old tap", async () => {
	await show();
	await tell({ type: "save", patch: { old: true } });
	shape = null;
	await act(async () => {
		liveStore.update("shapes", () => ({ shapes: [] }));
	});
	await settle(20);
	expect(container.querySelector("iframe")).toBeNull();
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("That screen no longer exists.");
	await settle(300);
	expect(patches).toEqual([]);
	shape = {
		id: "feed", name: "New feed", version: 1, savedVersion: 0,
		createdAt: "2026-12-30T08:00:00.000Z", updatedAt: "2026-12-30T08:00:00.000Z",
		page: "<p>new</p>", pageVersion: 1, data: {}, saved: {}, images: {},
	};
	await act(async () => {
		liveStore.update("shapes", () => ({ shapes: shape === null ? [] : [itemOf(shape)] }));
	});
	await settle(20);
	const frame = container.querySelector("iframe");
	expect(frame?.getAttribute("srcdoc")).toContain("<p>new</p>");
	expect(container.querySelector("h1")?.textContent).toBe("New feed");
	await settle(300);
	expect(bodies).toEqual([]);
});

test("a replaced shape drops its old page and taps, and remounts the new one", async () => {
	await show();
	const firstFrame = container.querySelector("iframe");
	await tell({ type: "save", patch: { old: true } });
	const replacement: AppShapeResponse = {
		id: "feed", name: "New feed", version: 1, savedVersion: 0,
		createdAt: "2026-12-30T08:00:00.000Z", updatedAt: "2026-12-30T08:00:00.000Z",
		page: "<p>replacement</p>", pageVersion: 1, data: {}, saved: {}, images: {},
	};
	shape = replacement;
	await act(async () => {
		liveStore.update("shapes", () => ({ shapes: [itemOf(replacement)] }));
	});
	await settle(20);
	const nextFrame = container.querySelector("iframe");
	expect(nextFrame).not.toBeNull();
	expect(nextFrame).not.toBe(firstFrame);
	expect(nextFrame?.getAttribute("srcdoc")).toContain("<p>replacement</p>");
	expect(container.querySelector("h1")?.textContent).toBe("New feed");
	await settle(300);
	expect(bodies).toEqual([]);
});

test("a save answered 404 reads and shows the shape is gone instead of Try again", async () => {
	await show();
	shape = null;
	await tell({ type: "save", patch: { a: 1 } });
	await settle(320);
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("That screen no longer exists.");
	expect(container.textContent).not.toContain("Couldn't save");
	expect(container.querySelector("iframe")).toBeNull();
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
