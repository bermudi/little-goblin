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
