import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { useConfirm, type ConfirmRequest } from "./confirm.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("useConfirm", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null;
	let confirm: ReturnType<typeof useConfirm>;
	let installed: string[];

	const Host = () => {
		confirm = useConfirm();
		return (
			<div>
				<button id="opener" type="button">
					opener
				</button>
				{confirm.view}
			</div>
		);
	};

	const mount = async () => {
		root = createRoot(container as unknown as Element);
		await act(async () => root?.render(<Host />));
	};
	const ask = async (req: ConfirmRequest) => {
		let result: Promise<boolean> | null = null;
		await act(async () => {
			result = confirm.ask(req);
		});
		if (result === null) throw new Error("ask did not run");
		return { answer: result as Promise<boolean> };
	};
	const dialog = () => container.querySelector<HTMLElement>('[role="alertdialog"]');
	const press = async (selector: string) => {
		await act(async () => container.querySelector<HTMLElement>(selector)?.click());
	};
	const active = () => win.document.activeElement as unknown as HTMLElement | null;
	const byId = (id: string) => win.document.getElementById(id) as unknown as HTMLElement | null;
	const key = async (name: string) => {
		await act(async () => {
			active()?.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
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
	});
	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		await win.happyDOM.close();
	});

	test("the answer is the button pressed; the dialog is a named, modal alert dialog", async () => {
		await mount();
		const yes = await ask({ message: "Delete the note?", confirmLabel: "Delete" });
		expect(dialog()?.getAttribute("aria-modal")).toBe("true");
		const name = dialog()?.getAttribute("aria-labelledby") ?? "";
		expect(byId(name)?.textContent).toBe("Delete the note?");
		await press(".confirm-ok");
		expect(await yes.answer).toBe(true);
		expect(dialog()).toBeNull();
		const no = await ask({ message: "Again?" });
		await press(".confirm-cancel");
		expect(await no.answer).toBe(false);
	});

	test("Escape declines, and the first control is the safe one", async () => {
		await mount();
		const pending = await ask({ message: "Discard?", danger: true });
		expect(active()?.classList.contains("confirm-cancel")).toBe(true);
		expect(container.querySelector(".confirm-ok")?.classList.contains("danger")).toBe(true);
		await key("Escape");
		expect(await pending.answer).toBe(false);
		expect(dialog()).toBeNull();
	});

	test("a newer ask declines the open one", async () => {
		await mount();
		const first = await ask({ message: "First?" });
		const second = await ask({ message: "Second?" });
		expect(await first.answer).toBe(false);
		expect(container.querySelector(".confirm-msg")?.textContent).toBe("Second?");
		await press(".confirm-ok");
		expect(await second.answer).toBe(true);
	});

	test("a full long detail is shown in its own focusable block while asking", async () => {
		await mount();
		expect(confirm.asking()).toBe(false);
		const link = `https://example.com/${"a".repeat(4000)}?stolen=secret`;
		const pending = await ask({ message: "Open this page on example.com?", detail: link, confirmLabel: "Open" });
		expect(confirm.asking()).toBe(true);
		const detail = container.querySelector<HTMLElement>(".confirm-detail");
		expect(detail?.textContent).toContain(link);
		expect(detail?.getAttribute("tabindex")).toBe("0");
		expect(detail?.getAttribute("role")).toBe("group");
		expect(detail?.getAttribute("aria-label")).toBe("Full link");
		expect(active()?.classList.contains("confirm-cancel")).toBe(true);
		await press(".confirm-cancel");
		expect(await pending.answer).toBe(false);
		expect(confirm.asking()).toBe(false);
		expect(dialog()).toBeNull();
	});

	test("unmounting the host declines the open ask", async () => {
		await mount();
		const pending = await ask({ message: "Leave?" });
		await act(async () => root?.render(null));
		expect(await pending.answer).toBe(false);
	});

	test("Tab stays inside the dialog and focus returns to the opener", async () => {
		await mount();
		const opener = byId("opener");
		opener?.focus();
		const pending = await ask({ message: "Sure?" });
		const cancel = container.querySelector<HTMLElement>(".confirm-cancel");
		const ok = container.querySelector<HTMLElement>(".confirm-ok");
		expect(active()).toBe(cancel);
		ok?.focus();
		await key("Tab");
		expect(active()).toBe(cancel);
		await key("Tab");
		await key("Tab");
		expect(dialog()?.contains(active())).toBe(true);
		await key("Escape");
		await pending.answer;
		expect(active()).toBe(opener);
	});
});
