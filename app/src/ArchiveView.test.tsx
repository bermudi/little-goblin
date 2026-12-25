import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { ArchiveView } from "./ArchiveView.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;

beforeEach(() => {
	win = new Window();
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	Reflect.set(globalThis, "window", win);
	Reflect.set(globalThis, "document", win.document);
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, name);
});

test("an empty archive says how a chat gets there, on a phone too", async () => {
	root = createRoot(container);
	await act(async () =>
		root?.render(<ArchiveView rows={[]} error={null} loaded loadFailed={false} onRetry={() => {}} onOpen={() => {}} onUnarchive={() => {}} onDelete={() => {}} />),
	);
	expect(container.textContent).toContain("Nothing archived yet. Archive a chat from the chat list and it shows here.");
});

test("focus moves to the next row when the focused row leaves the archive, and stays on the page after the last", async () => {
	root = createRoot(container);
	const row = (id: string) => ({ id: `app/${id}`, label: id, preview: null, archivedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" });
	const render = (rows: ReturnType<typeof row>[]) =>
		act(async () =>
			root?.render(<ArchiveView rows={rows} error={null} loaded loadFailed={false} onRetry={() => {}} onOpen={() => {}} onUnarchive={() => {}} onDelete={() => {}} />),
		);
	await render([row("one"), row("two")]);
	const button = container.querySelector<HTMLButtonElement>(".dt-actions button");
	button?.focus();
	expect(document.activeElement === button).toBe(true);
	await render([row("two")]);
	expect(document.activeElement === container.querySelector(".dt-row a")).toBe(true);
	await render([]);
	expect(document.activeElement === container.querySelector(".ops")).toBe(true);
});

test("each row's buttons name their chat for a screen reader", async () => {
	root = createRoot(container);
	const rows = ["Taxes", "Garden"].map((label) => ({ id: `app/${label}`, label, preview: null, archivedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" }));
	await act(async () =>
		root?.render(<ArchiveView rows={rows} error={null} loaded loadFailed={false} onRetry={() => {}} onOpen={() => {}} onUnarchive={() => {}} onDelete={() => {}} />),
	);
	expect([...container.querySelectorAll(".dt-actions button")].map((button) => button.getAttribute("aria-label"))).toEqual([
		"Unarchive Taxes", "Delete Taxes", "Unarchive Garden", "Delete Garden",
	]);
});

const chat = (id: string, label = id, preview: string | null = null) => ({
	id: `app/${id}`, label, preview, archivedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
});
const view = (rows: ReturnType<typeof chat>[], extra: Partial<Parameters<typeof ArchiveView>[0]> = {}) =>
	act(async () =>
		root?.render(<ArchiveView rows={rows} error={null} loaded loadFailed={false} onRetry={() => {}} onOpen={() => {}} onUnarchive={() => {}} onDelete={() => {}} {...extra} />),
	);
const titles = () => [...container.querySelectorAll(".dt-row a")].map((a) => a.firstChild?.textContent);
const press = (el: Element | null | undefined) =>
	act(async () => {
		el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
	});
const filterFor = (value: string) =>
	act(async () => {
		const input = container.querySelector<HTMLInputElement>("input")!;
		input.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
	});

test("a long archive shows a hundred rows at a time, and a new filter starts from the top", async () => {
	root = createRoot(container);
	await view(Array.from({ length: 250 }, (_, i) => chat(`c${i}`, `chat ${i}`)));
	const more = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Show more"));
	expect(titles()).toHaveLength(100);
	expect(more()?.textContent).toBe("Show more (150 left)");
	await press(more());
	expect(titles()).toHaveLength(200);
	await filterFor("chat");
	expect(titles()).toHaveLength(100);
});

test("the filter searches the preview as well as the title", async () => {
	root = createRoot(container);
	await view([chat("a", "Taxes", "the accountant wrote"), chat("b", "Garden", "tomatoes")]);
	await filterFor("ACCOUNTANT");
	expect(titles()).toEqual(["Taxes"]);
});

test("a plain click opens the chat in place; a modified click is left to the browser", async () => {
	root = createRoot(container);
	const opened: string[] = [];
	await view([chat("a")], { onOpen: (id) => opened.push(id) });
	const link = container.querySelector(".dt-row a")!;
	const click = async (init: { button?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean }) => {
		const event = new win.MouseEvent("click", { bubbles: true, cancelable: true, ...init });
		await act(async () => {
			link.dispatchEvent(event as unknown as Event);
		});
		return event.defaultPrevented;
	};
	for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])
		expect(await click(init)).toBe(false);
	expect(opened).toEqual([]);
	expect(await click({})).toBe(true);
	expect(opened).toEqual(["app/a"]);
});

test("an archive still loading does not claim to be empty, and an error is read out", async () => {
	root = createRoot(container);
	await view([], { loaded: false });
	expect(container.textContent).not.toContain("Nothing archived yet");
	await view([], { error: "Couldn't delete it" });
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't delete it");
});

test("focus stays at the same place in the list when a middle row leaves", async () => {
	root = createRoot(container);
	await view([chat("one"), chat("two"), chat("three")]);
	container.querySelectorAll<HTMLButtonElement>(".dt-actions button")[2]?.focus();
	await view([chat("one"), chat("three")]);
	expect(document.activeElement === container.querySelectorAll(".dt-row a")[1]).toBe(true);
});
