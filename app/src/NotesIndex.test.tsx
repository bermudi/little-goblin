import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppNoteList, AppNoteSummary } from "../../src/http/app-wire.ts";
import { LiveStore } from "./live.ts";
import { NotesIndex } from "./NotesIndex.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";
import { emitLiveVersions, goblinFeedResponse, goblinLive, withLive } from "./testkit.ts";

const summary = (id: string, title: string, extra: Partial<AppNoteSummary> = {}): AppNoteSummary => ({
	id, projectId: null, title, rev: 1, stateRev: 1, pinnedAt: null, archivedAt: null,
	updatedAt: "2026-10-10T00:00:00Z", preview: "", ...extra,
});
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: string[] = [];
let lists: { active: AppNoteList; archived: AppNoteList };
let writes: { url: string; body: unknown }[];
let writeReply: () => Response;
let holdActive: Promise<void> | null;
const realFetch = globalThis.fetch;

beforeEach(() => {
	win = new Window();
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	lists = {
		active: { notes: [summary("n1", "milk")], truncated: false },
		archived: { notes: [summary("n2", "gone", { archivedAt: "2026-10-11T00:00:00Z" })], truncated: false },
	};
	writes = [];
	writeReply = () => json({ ok: true });
	holdActive = null;
	const install = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};
	for (const name of [
		"window", "document", "navigator", "localStorage", "Event", "CustomEvent", "getComputedStyle", "MutationObserver",
		"Range", "Node", "HTMLElement", "HTMLFieldSetElement", "HTMLTextAreaElement", "HTMLSelectElement",
		"HTMLInputElement", "HTMLButtonElement", "HTMLUnknownElement", "requestAnimationFrame", "cancelAnimationFrame",
	]) install(name, Reflect.get(win, name));
	for (const [name, value] of sdkDomGlobals(win)) if (!(name in globalThis)) install(name, value);
	install("dispatchEvent", win.dispatchEvent.bind(win));
	install("addEventListener", win.addEventListener.bind(win));
	install("removeEventListener", win.removeEventListener.bind(win));
	install("IS_REACT_ACT_ENVIRONMENT", true);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const feed = goblinFeedResponse(url);
		if (feed !== null) return feed;
		if (init?.method === "POST") {
			writes.push({ url, body: JSON.parse(String(init.body)) });
			return writeReply();
		}
		const archived = new URL(url, "http://localhost").searchParams.get("archived") === "1";
		if (!archived && holdActive !== null) await holdActive;
		return json(archived ? lists.archived : lists.active);
	}) as typeof fetch;
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	for (const name of installed) Reflect.deleteProperty(globalThis, name);
	installed = [];
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const waitFor = async (pred: () => boolean, label: string) => {
	for (let i = 0; i < 200; i++) {
		if (pred()) return;
		await settle();
	}
	throw new Error(`timed out waiting for ${label}`);
};
const titles = () => [...container.querySelectorAll(".note-list-title")].map((el) => el.textContent);
const mount = async (store?: LiveStore, onOpen: (id: string) => void = () => {}) => {
	root = createRoot(container);
	await act(async () => root?.render(withLive(<NotesIndex token={null} onOpen={onOpen} />, store)));
};
const press = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const select = (title: string) => press(container.querySelector(`[aria-label="Select ${title}"]`));
const choose = (el: Element | null, value: string) =>
	act(async () => {
		(el as HTMLSelectElement).value = value;
		el!.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
	});
const showArchived = async () => {
	await choose(container.querySelector('select[aria-label="Filter notes by status"]'), "archived");
	await waitFor(() => titles()[0] === "gone", "the archived list");
};
const bar = () => container.querySelector(".note-batch");
const alert = () => container.querySelector('[role="alert"]')?.textContent;

test("a selection does not follow into a different filter", async () => {
	await mount();
	await waitFor(() => titles()[0] === "milk", "the list");
	await select("milk");
	expect(bar()?.textContent).toContain("1 selected");
	await showArchived();
	expect(bar() === null).toBe(true);
});

test("a slow reply for the old filter does not replace the newer list", async () => {
	let release = () => {};
	holdActive = new Promise<void>((resolve) => { release = resolve; });
	await mount();
	await settle();
	await showArchived();
	await act(async () => release());
	await settle();
	expect(titles()).toEqual(["gone"]);
});

test("a note that changed after it was selected is sent with the version the person saw, and the refusal is shown", async () => {
	const store = new LiveStore(null);
	goblinLive.feed = null;
	await mount(store);
	const stop = store.start();
	try {
		await waitFor(() => titles()[0] === "milk" && goblinLive.feed !== null, "the list and the live feed");
		await select("milk");
		lists.active = { notes: [summary("n1", "oat milk", { stateRev: 2 }), summary("n3", "bread")], truncated: false };
		await act(async () => emitLiveVersions({ notes: "changed" }));
		await waitFor(() => titles()[0] === "oat milk", "the changed row");
		await press(container.querySelector('[aria-label="Select all shown notes"]'));
		writeReply = () => json({ error: "a note changed; select it again" }, 409);
		await press(button("Archive"));
		await waitFor(() => alert() !== undefined, "the refusal");
		expect(writes).toEqual([{ url: "/api/app/notes/batch", body: { selection: [{ id: "n1", stateRev: 1 }, { id: "n3", stateRev: 1 }], change: { action: "archive" } } }]);
		expect(alert()).toContain("a note changed; select it again");
	} finally {
		stop();
	}
});

test("a finished batch says what it did and drops the selection; only the archive can delete", async () => {
	await mount();
	await waitFor(() => titles()[0] === "milk", "the list");
	await select("milk");
	expect(button("Delete…") === undefined).toBe(true);
	await press(button("Archive"));
	await waitFor(() => container.querySelector('[role="status"]') !== null, "the result");
	expect(container.querySelector('[role="status"]')?.textContent).toBe("Archived 1 note.");
	expect(bar() === null).toBe(true);
	await showArchived();
	await select("gone");
	expect(button("Delete…") !== undefined).toBe(true);
});

test("a move waits for an owner, and a reopened move starts with none chosen", async () => {
	await mount();
	await waitFor(() => titles()[0] === "milk", "the list");
	await select("milk");
	const destination = () => container.querySelector<HTMLSelectElement>(".note-batch-dialog select")!;
	const move = () => [...container.querySelectorAll<HTMLButtonElement>(".note-batch-dialog button")].find((b) => b.textContent === "Move")!;
	await press(button("Move to…"));
	expect(move().disabled).toBe(true);
	await choose(destination(), "global");
	expect(move().disabled).toBe(false);
	await press(button("Cancel"));
	await press(button("Move to…"));
	expect(destination().value).toBe("");
	expect(move().disabled).toBe(true);
	await choose(destination(), "global");
	await press(move());
	await waitFor(() => writes.length === 1, "the move");
	expect(writes[0]?.body).toEqual({ selection: [{ id: "n1", stateRev: 1 }], change: { action: "move", owner: { botId: null } } });
});

test("a note that could not be created says why, and a created one opens", async () => {
	const opened: string[] = [];
	writeReply = () => json({ error: "disk full" }, 500);
	await mount(undefined, (id) => opened.push(id));
	await waitFor(() => titles()[0] === "milk", "the list");
	await press(button("New note"));
	await waitFor(() => alert() !== undefined, "the failure");
	expect(alert()).toStartWith("Couldn't create the note.");
	expect(alert()).toContain("disk full");
	writeReply = () => json({ ...summary("n9", "Untitled note"), body: "" });
	await press(button("New note"));
	await waitFor(() => opened.length === 1, "the new note");
	expect(opened).toEqual(["n9"]);
	expect(alert()).toBeUndefined();
});
