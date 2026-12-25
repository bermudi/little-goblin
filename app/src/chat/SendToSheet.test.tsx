import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppConversationList } from "../../../src/http/app-wire.ts";
import type { PendingShare } from "../share.ts";
import { SendToSheet, type ShareTarget } from "./SendToSheet.tsx";

describe("SendToSheet", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	const globals = new Map<string, PropertyDescriptor | undefined>();
	const conversations: AppConversationList["conversations"] = [
		{
			id: "app/older", title: "Older chat", createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z", preview: "", archivedAt: null,
			pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false,
		},
		{
			id: "app/newer", title: "Newest chat", createdAt: "2026-02-01T00:00:00Z",
			updatedAt: "2026-02-01T00:00:00Z", preview: "", archivedAt: null,
			pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false,
		},
	];

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			["Event", win.Event],
			["MouseEvent", win.MouseEvent],
			["HTMLElement", win.HTMLElement],
			["Element", win.Element],
			["Node", win.Node],
			["ShadowRoot", win.ShadowRoot],
			["ResizeObserver", win.ResizeObserver],
			["MutationObserver", win.MutationObserver],
			["getComputedStyle", win.getComputedStyle],
			["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
			["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
			["IS_REACT_ACT_ENVIRONMENT", true],
		] as const) {
			globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Reflect.set(globalThis, name, value);
		}
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => root?.unmount());
			root = null;
		}
		await win.happyDOM.close();
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	const mount = async (
		picked: ShareTarget[],
		alwaysChanged: boolean[],
		share: PendingShare = { text: "shared note", subject: null, files: [] },
		listed: AppConversationList["conversations"] = conversations,
		onClose: () => void = () => {},
	) => {
		root = createRoot(container);
		await act(async () => root?.render(
			<SendToSheet
				share={share}
				conversations={listed}
				alwaysRolling={false}
				onAlwaysRollingChange={(value) => alwaysChanged.push(value)}
				onPick={(target) => picked.push(target)}
				onClose={onClose}
			/>,
		));
	};

	test("Escape closes the sheet", async () => {
		let closed = 0;
		await mount([], [], undefined, conversations, () => closed++);
		await act(async () => {
			(win.document.activeElement ?? win.document.body).dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
			);
		});
		expect(closed).toBe(1);
	});

	test("an archived chat is not offered", async () => {
		const [older, newer] = conversations;
		await mount([], [], undefined, [older!, { ...newer!, archivedAt: "2026-03-01T00:00:00Z" }]);
		expect([...container.querySelectorAll(".send-to-recent button")].map((button) => button.textContent))
			.toEqual(["Older chat"]);
	});

	test("shared photo previews are freed when the sheet goes away", async () => {
		const realCreate = URL.createObjectURL;
		const realRevoke = URL.revokeObjectURL;
		const freed: string[] = [];
		URL.createObjectURL = () => "blob:preview";
		URL.revokeObjectURL = (url: string) => {
			freed.push(url);
		};
		try {
			await mount([], [], { text: null, subject: null, files: [new File(["a"], "a.png", { type: "image/png" })] });
			expect(container.querySelector(".send-to-photos img")?.getAttribute("src")).toBe("blob:preview");
			expect(freed).toEqual([]);
			await act(async () => root?.unmount());
			root = null;
			expect(freed).toEqual(["blob:preview"]);
		} finally {
			URL.createObjectURL = realCreate;
			URL.revokeObjectURL = realRevoke;
		}
	});

	test("shows the shared item, rolling and new chat, switch, then newest side chats", async () => {
		await mount([], []);
		expect(container.querySelector(".send-to-preview")?.textContent).toContain("shared note");
		const actions = [...container.querySelectorAll(".send-to-actions button")].map((button) => button.textContent);
		expect(actions).toEqual(["Little Goblin", "New side chat"]);
		expect(container.querySelector('[aria-label="Always share to Little Goblin"]')).not.toBeNull();
		expect([...container.querySelectorAll(".send-to-recent button")].map((button) => button.textContent))
			.toEqual(["Newest chat", "Older chat"]);
	});

	test("a shared text file is shown by its name, not called a photo", async () => {
		const notes = new File(["a"], "notes.txt", { type: "text/plain" });
		await mount([], [], { text: null, subject: null, files: [notes] });
		const preview = container.querySelector(".send-to-preview");
		expect(preview?.querySelector("p")?.textContent).toBe("notes.txt");
		expect(preview?.querySelector("span")?.textContent).toBe("1 file");
	});

	test("with no side chats and no search it says there are none, not that nothing matched", async () => {
		await mount([], [], undefined, []);
		expect(container.querySelector(".send-to-recent .empty")?.textContent).toBe("No side chats yet.");
	});

	test("search filters side chats by title and picks the matching target", async () => {
		const picked: ShareTarget[] = [];
		await mount(picked, []);
		const search = container.querySelector<HTMLInputElement>('input[aria-label="Search chats"]');
		expect(search).not.toBeNull();
		await act(async () => {
			search!.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(search, "older");
			search!.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			search!.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "r" }) as unknown as Event);
		});
		expect([...container.querySelectorAll(".send-to-recent button")].map((button) => button.textContent))
			.toEqual(["Older chat"]);
		await act(async () => {
			container.querySelector(".send-to-recent button")?.dispatchEvent(
				new win.MouseEvent("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(picked).toEqual([{ kind: "conversation", id: "app/older" }]);
	});

	test("switch requests changes to the always-share preference", async () => {
		const changed: boolean[] = [];
		await mount([], changed);
		const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Always share to Little Goblin"]');
		expect(toggle).not.toBeNull();
		await act(async () => toggle!.click());
		expect(changed).toEqual([true]);
	});
});
