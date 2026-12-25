import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { UNDO_MS, useUndoToast, type UndoAction } from "./undoToast.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("useUndoToast", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null;
	let installed: string[];
	let toast: ReturnType<typeof useUndoToast>;
	let log: string[];

	const Host = () => {
		toast = useUndoToast();
		return (
			<div>
				<button id="field" type="button">
					field
				</button>
				{toast.view}
			</div>
		);
	};
	const action = (name: string): UndoAction => ({
		message: `Deleted ${name}`,
		undo: () => log.push(`undo ${name}`),
		settle: () => log.push(`settle ${name}`),
	});
	const show = async (name: string) => {
		await act(async () => toast.show(action(name)));
	};
	const press = async (selector: string) => {
		await act(async () => container.querySelector<HTMLElement>(selector)?.click());
	};
	const text = () => container.querySelector(".undo-toast")?.textContent ?? null;
	const sleep = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

	beforeEach(async () => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		log = [];
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			...sdkDomGlobals(win),
		] as const) {
			Reflect.set(globalThis, name, value);
			installed.push(name);
		}
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		root = createRoot(container as unknown as Element);
		await act(async () => root?.render(<Host />));
	});
	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		await win.happyDOM.close();
	});

	test("shows in a Notifications landmark and never takes focus", async () => {
		(win.document.getElementById("field") as unknown as HTMLElement | null)?.focus();
		await show("a");
		expect(text()).toContain("Deleted a");
		expect(container.querySelector('[aria-label="Notifications"]')).not.toBeNull();
		expect(win.document.activeElement?.id).toBe("field");
	});

	test("Undo runs undo and never settle", async () => {
		await show("a");
		await press(".undo-action");
		expect(log).toEqual(["undo a"]);
		expect(text()).toBeNull();
	});

	test("the × settles once", async () => {
		await show("a");
		await press(".undo-close");
		expect(log).toEqual(["settle a"]);
		expect(text()).toBeNull();
	});

	test("a newer toast settles the older one, and only the newer can be undone", async () => {
		await show("a");
		await show("b");
		expect(log).toEqual(["settle a"]);
		expect(container.querySelectorAll(".undo-toast").length).toBe(1);
		expect(text()).toContain("Deleted b");
		await press(".undo-action");
		expect(log).toEqual(["settle a", "undo b"]);
	});

	test("the page hiding settles the held action", async () => {
		await show("a");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		expect(log).toEqual(["settle a"]);
	});

	test("unmounting the host drops the toast without settling", async () => {
		await show("a");
		await act(async () => root?.render(null));
		expect(log).toEqual([]);
	});

	test("the toast settles itself when its time runs out", async () => {
		expect(UNDO_MS).toBe(6000);
		const realSet = globalThis.setTimeout;
		const timers: Array<{ fn: () => void; ms: number }> = [];
		globalThis.setTimeout = ((fn: () => void, ms?: number) => {
			timers.push({ fn, ms: ms ?? 0 });
			return 0;
		}) as unknown as typeof setTimeout;
		try {
			await show("a");
			const timer = timers.find((t) => t.ms === UNDO_MS);
			expect(timer).toBeDefined();
			await act(async () => timer?.fn());
		} finally {
			globalThis.setTimeout = realSet;
		}
		await sleep(0);
		expect(log).toEqual(["settle a"]);
	});
});
