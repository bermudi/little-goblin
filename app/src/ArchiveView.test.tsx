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
