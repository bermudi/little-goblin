import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { useConfirm } from "./confirm.tsx";
import { Sheet, SheetTitle } from "./Sheet.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("Sheet", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null;
	let installed: string[];
	let closes: number;

	const Host = () => {
		const [open, setOpen] = useState(false);
		const confirm = useConfirm();
		return (
			<div>
				<button id="opener" type="button" onClick={() => setOpen(true)}>
					open
				</button>
				{open && (
					<Sheet
						onClose={() => {
							closes += 1;
							setOpen(false);
						}}
					>
						<SheetTitle>Pick one</SheetTitle>
						<button id="first" type="button">
							first
						</button>
						<button id="last" type="button" onClick={() => void confirm.ask({ message: "Sure?" })}>
							last
						</button>
					</Sheet>
				)}
				{confirm.view}
			</div>
		);
	};

	const sheet = () => container.querySelector<HTMLElement>('[role="dialog"]');
	const active = () => win.document.activeElement as unknown as HTMLElement | null;
	const byId = (id: string) => win.document.getElementById(id) as unknown as HTMLElement | null;
	const key = async (name: string, shift = false) => {
		await act(async () => {
			active()?.dispatchEvent(
				new win.KeyboardEvent("keydown", {
					key: name,
					shiftKey: shift,
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
	};
	const openSheet = async () => {
		const opener = byId("opener");
		opener?.focus();
		await act(async () => opener?.click());
		return opener;
	};

	beforeEach(async () => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		closes = 0;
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

	test("opens as a modal dialog named by its title", async () => {
		await openSheet();
		const dialog = sheet();
		expect(dialog?.getAttribute("aria-modal")).toBe("true");
		const titleId = dialog?.getAttribute("aria-labelledby") ?? "";
		expect(byId(titleId)?.textContent).toBe("Pick one");
	});

	test("Tab wraps inside the sheet in both directions", async () => {
		await openSheet();
		byId("last")?.focus();
		await key("Tab");
		expect(sheet()?.contains(active())).toBe(true);
		expect(active()?.id).not.toBe("last");
		byId("first")?.focus();
		await key("Tab", true);
		expect(sheet()?.contains(active())).toBe(true);
	});

	test("Escape closes the sheet once and focus returns to the opener", async () => {
		const opener = await openSheet();
		await key("Escape");
		expect(sheet()).toBeNull();
		expect(closes).toBe(1);
		expect(active()).toBe(opener);
	});

	test("Escape closes only the top layer: a question over the sheet first", async () => {
		await openSheet();
		await act(async () => byId("last")?.click());
		expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
		await key("Escape");
		expect(container.querySelector('[role="alertdialog"]')).toBeNull();
		expect(sheet()).not.toBeNull();
		expect(closes).toBe(0);
		expect(sheet()?.contains(active())).toBe(true);
		await key("Escape");
		expect(sheet()).toBeNull();
		expect(closes).toBe(1);
	});
});
