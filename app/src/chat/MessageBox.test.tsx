import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { startUpload } from "./uploads.ts";
import { boxView, MessageBox, type MessageBoxHandle } from "./MessageBox.tsx";
import type { Draft } from "./draft.ts";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: string[] = [];
let saved: [string, unknown][] = [];
const realFetch = globalThis.fetch;

const installGlobal = (name: string, value: unknown) => {
	const prior = Reflect.get(globalThis, name);
	if (prior === undefined) installed.push(name);
	else saved.push([name, prior]);
	Reflect.set(globalThis, name, value);
};

beforeEach(() => {
	win = new Window();
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	installed = [];
	saved = [];
	for (const name of [
		"window",
		"document",
		"navigator",
		"localStorage",
		"Event",
		"ErrorEvent",
		"CustomEvent",
		"MutationObserver",
		"ResizeObserver",
		"Range",
		"Node",
		"NodeFilter",
		"HTMLElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLButtonElement",
		"HTMLAnchorElement",
		"HTMLSlotElement",
		"ShadowRoot",
		"HTMLUnknownElement",
		"KeyboardEvent",
		"ClipboardEvent",
		"DataTransfer",
		"DOMParser",
		"getComputedStyle",
		"requestAnimationFrame",
		"cancelAnimationFrame",
	] as const) {
		const value = Reflect.get(win as unknown as Record<string, unknown>, name);
		if (value !== undefined) installGlobal(name, value);
	}
	installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
	installGlobal("addEventListener", win.addEventListener.bind(win));
	installGlobal("removeEventListener", win.removeEventListener.bind(win));
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	globalThis.fetch = (() =>
		Promise.resolve(
			new Response(new Blob([new Uint8Array([1])], { type: "image/png" }), {
				status: 200,
				headers: { "content-type": "image/png" },
			}),
		)) as unknown as typeof fetch;
});

afterEach(async () => {
	if (root !== null) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const name of installed) Reflect.deleteProperty(globalThis, name);
	for (const [name, value] of saved) Reflect.set(globalThis, name, value);
	saved = [];
});

const noteChip = { kind: "note", id: "n-1", title: "Budget" } as const;
const imageChip = {
	kind: "file",
	state: "ready",
	ref: { path: "attachments/a.png", mediaType: "image/png", filename: "a.png", size: 3 },
} as const;
const lostChip = {
	kind: "file",
	state: "uploading",
	uploadId: "gone",
	filename: "b.png",
	mediaType: "image/png",
	size: 4,
} as const;

const view = (el: Element | null = container.querySelector(".message-box")): EditorView | undefined =>
	el === null ? undefined : boxView(el);
const key = (k: string, opts: Record<string, unknown> = {}) => {
	const KE = (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
	view()?.dom.dispatchEvent(
		new KE("keydown", { key: k, bubbles: true, cancelable: true, ...opts }) as unknown as Event,
	);
};
const clipboard = (type: string, plain: string, html?: string) => {
	const CE = (win as unknown as { ClipboardEvent: typeof ClipboardEvent }).ClipboardEvent;
	const DT = (win as unknown as { DataTransfer: typeof DataTransfer }).DataTransfer;
	const dt = new DT();
	dt.setData("text/plain", plain);
	if (html !== undefined) dt.setData("text/html", html);
	view()?.dom.dispatchEvent(new CE(type, { bubbles: true, cancelable: true, clipboardData: dt }) as unknown as Event);
	return { plain: dt.getData("text/plain"), html: dt.getData("text/html") };
};
const paste = (plain: string, html?: string) => {
	clipboard("paste", plain, html);
};

interface MountOpts {
	initial?: Draft;
	onEnter?: (mode: "steer" | "followUp") => void;
	enterAction?: "send" | "newline";
	onChange?: (draft: Draft) => void;
	onFiles?: (files: File[]) => void;
	onUploadFailed?: (message: string) => void;
	onGoToQuote?: (messageId: string) => boolean;
}
const mount = async (opts: MountOpts = {}): Promise<MessageBoxHandle> => {
	if (root !== null) {
		await act(async () => {
			root?.unmount();
		});
	}
	const handle = createRef<MessageBoxHandle>();
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<MessageBox
				ref={handle}
				initial={opts.initial ?? null}
				onEnter={opts.onEnter}
				enterAction={opts.enterAction}
				onChange={opts.onChange}
				onFiles={opts.onFiles}
				onUploadFailed={opts.onUploadFailed}
				onGoToQuote={opts.onGoToQuote}
				token="token"
			/>,
		);
	});
	await act(async () => {});
	expect(handle.current).not.toBeNull();
	return handle.current as MessageBoxHandle;
};

const click = (sel: string) => {
	(container.querySelector(sel) as HTMLButtonElement | null)?.click();
};

const edit = async (fn: (v: EditorView) => void) => {
	await act(async () => {
		const v = view();
		if (v !== undefined) fn(v);
	});
};

const docText = (): string => {
	const v = view();
	if (v === undefined) return "";
	let out = "";
	v.state.doc.forEach((para, i) => {
		if (i > 0) out += "\n";
		para.forEach((node) => {
			out += node.isText ? (node.text ?? "") : "☒";
		});
	});
	return out;
};
const chipCount = (): number => {
	const v = view();
	if (v === undefined) return 0;
	let n = 0;
	v.state.doc.descendants((node) => {
		if (node.type.name === "goblinChip") n++;
	});
	return n;
};
const findChip = (v: EditorView): number | null => {
	let found: number | null = null;
	v.state.doc.descendants((node, pos) => {
		if (found !== null) return false;
		if (node.type.name === "goblinChip") {
			found = pos;
			return false;
		}
		return true;
	});
	return found;
};
const selectChip = (v: EditorView): boolean => {
	const pos = findChip(v);
	if (pos === null) return false;
	v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, pos)));
	return true;
};

describe("MessageBox", () => {
	test("quote chip preview, note editing, source jump, and Backspace", async () => {
		let goTo = "";
		const quote = {
			kind: "quote" as const,
			id: "quote-1",
			text: "line one\nline two",
			speaker: "assistant" as const,
			messageId: "message-1",
		};
		const box = await mount({
			initial: { items: [{ type: "chip", chip: quote }], shelf: [] },
			onGoToQuote: (messageId) => { goTo = messageId; return false; },
		});
		const chip = container.querySelector(".goblin-chip");
		expect(chip?.getAttribute("aria-label")).toBe("Quote from Goblin: line one line two");
		const pencil = chip?.querySelector<HTMLButtonElement>('button[aria-label="Add quote comment"]') ?? null;
		expect(pencil).not.toBeNull();
		expect(container.querySelector("textarea")).toBeNull();
		await act(async () => { chip?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event); });
		expect(container.querySelector('[role="dialog"]')?.textContent).toContain("line one\nline two");
		expect(container.querySelector("textarea")).toBeNull();
		const go = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Go to message");
		await act(async () => { go?.click(); });
		expect(goTo).toBe("message-1");
		expect(container.textContent).toContain("That message is not on screen.");
		await act(async () => { pencil?.click(); });
		const textarea = container.querySelector<HTMLTextAreaElement>('[aria-label="Quote comment"]');
		expect(textarea).not.toBeNull();
		if (textarea === null) throw new Error("No quote comment box");
		expect(document.activeElement).toBe(textarea);
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
			setter?.call(textarea, "note");
			textarea.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: "note" }) as unknown as Event);
		});
		const save = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Save");
		await act(async () => { save?.click(); });
		expect(box.getDraft().items).toEqual([{ type: "chip", chip: { ...quote, comment: "note" } }]);
		expect(container.querySelector("textarea")).toBeNull();
		expect(container.querySelector(".goblin-chip")?.getAttribute("aria-label")).toBe("Quote from Goblin: note");
		const editComment = container.querySelector<HTMLButtonElement>('button[aria-label="Edit quote comment"]');
		expect(editComment).not.toBeNull();
		expect(document.activeElement === editComment).toBe(true);
		await act(async () => {
			editComment?.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }) as unknown as Event);
		});
		expect(container.querySelector("textarea")?.value).toBe("note");
		const cancel = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Cancel");
		await act(async () => { cancel?.click(); });
		expect(container.querySelector("textarea")).toBeNull();
		expect(box.getDraft().items).toEqual([{ type: "chip", chip: { ...quote, comment: "note" } }]);
		await edit((view) => {
			view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
		});
		await act(async () => { key("Backspace"); });
		expect(chipCount()).toBe(0);
	});
	test("insert at a mid-word caret spaces both sides; at the end of an unfocused box, only after", async () => {
		const box = await mount();
		const v = view();
		expect(v).not.toBeUndefined();
		if (v === undefined) return;
		box.focus();
		await edit((v) => v.dispatch(v.state.tr.insertText("hello")));
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 4))));
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("hel ☒ lo");
		const box2 = await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("hello")));
		await act(async () => {
			box2.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("hello ☒ ");
	});

	test("no doubled spaces when the caret already sits beside whitespace or the box is empty", async () => {
		const box = await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("hello ")));
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 6))));
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("hello ☒ ");
		const box2 = await mount();
		await act(async () => {
			box2.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("☒ ");
	});

	test("Backspace removes a node-selected chip; undo brings it back", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		expect(chipCount()).toBe(1);
		await new Promise((res) => setTimeout(res, 550));
		await edit((v) => {
			expect(selectChip(v)).toBe(true);
		});
		await act(async () => {
			key("Backspace");
		});
		expect(chipCount()).toBe(0);
		await act(async () => {
			key("z", { ctrlKey: true });
		});
		expect(chipCount()).toBe(1);
	});

	test("cut then paste moves the chip within the box", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		await edit((v) => v.dispatch(v.state.tr.insertText("done")));
		await edit((v) =>
			v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1, v.state.doc.content.size - 1))),
		);
		const data = await act(async () => clipboard("cut", ""));
		expect(data?.plain).toContain("[Budget]");
		expect(data?.html).toContain("data-goblin-chip");
		expect(chipCount()).toBe(0);
		expect(docText()).toBe("");
		await act(async () => {
			paste(data.plain, data.html);
		});
		expect(chipCount()).toBe(1);
		expect(docText()).toBe("☒ done");
	});

	test("copy from one box, paste into a second box keeps the reference", async () => {
		if (root !== null) {
			await act(async () => {
				root?.unmount();
			});
		}
		const first = createRef<MessageBoxHandle>();
		const second = createRef<MessageBoxHandle>();
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<>
					<MessageBox ref={first} token="token" />
					<MessageBox ref={second} token="token" />
				</>,
			);
		});
		await act(async () => {});
		const boxes = [...container.querySelectorAll(".message-box")];
		expect(boxes.length).toBe(2);
		const v1 = view(boxes[0] ?? null);
		if (v1 === undefined) return;
		await edit((v) => v.dispatch(v.state.tr.insertText("see ")));
		await act(async () => {
			(first.current as MessageBoxHandle).insertChips([{ ...noteChip }]);
		});
		await edit((v) =>
			v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1, v.state.doc.content.size - 1))),
		);
		const data = await act(async () => clipboard("copy", ""));
		expect(data?.plain).toContain("[Budget]");
		expect(data?.html).toContain("data-goblin-chip");
		const v2 = view(boxes[1] ?? null);
		if (v2 === undefined) return;
		await act(async () => {
			const CE = (win as unknown as { ClipboardEvent: typeof ClipboardEvent }).ClipboardEvent;
			const DT = (win as unknown as { DataTransfer: typeof DataTransfer }).DataTransfer;
			const dt = new DT();
			dt.setData("text/plain", data.plain);
			dt.setData("text/html", data.html);
			v2.dom.dispatchEvent(
				new CE("paste", { bubbles: true, cancelable: true, clipboardData: dt }) as unknown as Event,
			);
		});
		expect(chipCount()).toBe(1);
		const draft = (second.current as MessageBoxHandle).getDraft();
		expect(draft.items).toEqual([
			{ type: "text", text: "see " },
			{ type: "chip", chip: { ...noteChip } },
			{ type: "text", text: " " },
		]);
		expect(draft.shelf).toEqual([]);
	});

	test("pasting words that hold an image from a sent message attaches it; one undo takes both back", async () => {
		const box = await mount();
		const file = JSON.stringify(imageChip).replaceAll('"', "&quot;");
		await act(async () => {
			paste("plain", `<p>compare <span data-goblin-chip="${file}">a.png</span> now</p>`);
		});
		expect(box.getDraft()).toEqual({
			items: [{ type: "text", text: "compare " }, { type: "chip", chip: { ...imageChip } }, { type: "text", text: " now" }],
			shelf: [{ ...imageChip }],
		});
		await act(async () => key("z", { ctrlKey: true }));
		expect(box.getDraft()).toEqual({ items: [], shelf: [] });
	});

	test("a hostile data-goblin-chip pastes as text", async () => {
		await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("x")));
		const cases = [
			'<span data-goblin-chip="{not json">label</span>',
			'<span data-goblin-chip=' +
				JSON.stringify(JSON.stringify({ kind: "note", id: "n", title: "t", extra: 1 })) +
				">label</span>",
			'<span data-goblin-chip=' + JSON.stringify(JSON.stringify({ kind: "robot", id: "r" })) + ">label</span>",
		];
		for (const html of cases) {
			await act(async () => {
				paste("label", html);
			});
			expect(chipCount()).toBe(0);
			expect(docText()).toContain("label");
		}
	});

	test("foreign HTML pastes as plain text; a multi-line paste splits lines", async () => {
		await mount();
		await act(async () => {
			paste("line one", "<div>line <b>one</b> more</div>");
		});
		expect(docText()).toBe("line one");
		const box2 = await mount();
		void box2;
		await act(async () => {
			paste("a\nb");
		});
		expect(docText()).toBe("a\nb");
	});

	test("Enter steers, Alt-Enter queues, Shift-Enter breaks a line, IME never sends", async () => {
		const modes: string[] = [];
		const box = await mount({ onEnter: (mode) => modes.push(mode) });
		await edit((v) => v.dispatch(v.state.tr.insertText("hi")));
		await act(async () => {
			key("Enter");
		});
		expect(modes).toEqual(["steer"]);
		expect(docText()).toBe("hi");
		await act(async () => {
			key("Enter", { altKey: true });
		});
		expect(modes).toEqual(["steer", "followUp"]);
		await act(async () => {
			key("Enter", { shiftKey: true });
		});
		expect(modes).toEqual(["steer", "followUp"]);
		expect(docText()).toBe("hi\n");
		await act(async () => {
			key("Enter", { isComposing: true });
		});
		expect(modes).toEqual(["steer", "followUp"]);
		expect(docText()).toBe("hi\n");
	});

	test("newline Enter breaks a line and keeps hardware-keyboard send shortcuts", async () => {
		const modes: string[] = [];
		await mount({ enterAction: "newline", onEnter: (mode) => modes.push(mode) });
		await edit((v) => v.dispatch(v.state.tr.insertText("hi")));
		await act(async () => {
			key("Enter");
		});
		expect(modes).toEqual([]);
		expect(docText()).toBe("hi\n");
		await act(async () => {
			key("Enter", { ctrlKey: true });
		});
		expect(modes).toEqual(["steer"]);
		expect(docText()).toBe("hi\n");
		await act(async () => {
			key("Enter", { altKey: true });
		});
		expect(modes).toEqual(["steer", "followUp"]);
	});

	test("without an Enter handler, Enter and Alt-Enter add lines", async () => {
		await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("hi")));
		await act(async () => {
			key("Enter");
		});
		expect(docText()).toBe("hi\n");
		await act(async () => {
			key("Enter", { altKey: true });
		});
		expect(docText()).toBe("hi\n\n");
	});

	test("the popover opens on Enter over a selected chip, and Remove deletes the chip", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		await edit((v) => {
			expect(selectChip(v)).toBe(true);
		});
		await act(async () => {
			key("Enter");
		});
		const content = container.querySelector('[role="dialog"]');
		expect(content).not.toBeNull();
		expect(content?.textContent).toContain("Budget");
		expect(content?.textContent).toContain("Open note");
		await act(async () => {
			const remove = [...container.querySelectorAll("button")].find((b) => b.textContent === "Remove");
			remove?.click();
		});
		expect(chipCount()).toBe(0);
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});

	test("Escape on the open popover closes it without deleting the chip", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		await edit((v) => {
			expect(selectChip(v)).toBe(true);
		});
		await act(async () => {
			key("Enter");
		});
		const content = container.querySelector('[role="dialog"]');
		expect(content).not.toBeNull();
		await act(async () => {
			const KE = (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
			content?.dispatchEvent(
				new KE("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await act(async () => {});
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(chipCount()).toBe(1);
	});

	test("beforeinput deleteContentBackward with the caret after a chip deletes the chip, and undo restores it", async () => {
		const draft: Draft = {
			items: [
				{ type: "text", text: "hi " },
				{ type: "chip", chip: { ...noteChip } },
				{ type: "text", text: " bye" },
			],
			shelf: [],
		};
		await mount({ initial: draft });
		await new Promise((r) => setTimeout(r, 550));
		await edit((v) => {
			v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 5)));
		});
		const IE = (win as unknown as { InputEvent: typeof InputEvent }).InputEvent;
		await act(async () => {
			view()?.dom.dispatchEvent(
				new IE("beforeinput", {
					inputType: "deleteContentBackward",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(chipCount()).toBe(0);
		expect(docText()).toBe("hi  bye");
		await act(async () => {
			key("z", { ctrlKey: true });
		});
		expect(chipCount()).toBe(1);
	});

	test("beforeinput deleteContentForward with the caret before a chip deletes the chip", async () => {
		const draft: Draft = {
			items: [
				{ type: "text", text: "hi " },
				{ type: "chip", chip: { ...noteChip } },
				{ type: "text", text: " bye" },
			],
			shelf: [],
		};
		await mount({ initial: draft });
		await edit((v) => {
			v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 4)));
		});
		const IE = (win as unknown as { InputEvent: typeof InputEvent }).InputEvent;
		await act(async () => {
			view()?.dom.dispatchEvent(
				new IE("beforeinput", {
					inputType: "deleteContentForward",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(chipCount()).toBe(0);
		expect(docText()).toBe("hi  bye");
	});

	test("beforeinput delete with the DOM selection inside the chip's name deletes the chip", async () => {
		const draft: Draft = {
			items: [
				{ type: "text", text: "look " },
				{ type: "chip", chip: { ...noteChip } },
				{ type: "text", text: " here" },
			],
			shelf: [],
		};
		await mount({ initial: draft });
		await edit((v) => {
			v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 12)));
		});
		const nameEl = container.querySelector(".goblin-chip-name") as HTMLElement | null;
		const textNode = nameEl?.firstChild ?? null;
		expect(textNode).not.toBeNull();
		const range = win.document.createRange();
		const node = textNode as unknown as Parameters<typeof range.setStart>[0];
		range.setStart(node, 0);
		range.setEnd(node, 1);
		const sel = win.document.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);
		const IE = (win as unknown as { InputEvent: typeof InputEvent }).InputEvent;
		await act(async () => {
			view()?.dom.dispatchEvent(
				new IE("beforeinput", {
					inputType: "deleteContentBackward",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(chipCount()).toBe(0);
	});

	test("a plain click event on a chip opens the popover", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		const ME = (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
		await act(async () => {
			container.querySelector(".goblin-chip")?.dispatchEvent(
				new ME("click", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		const content = container.querySelector('[role="dialog"]');
		expect(content).not.toBeNull();
		expect(content?.textContent).toContain("Budget");
	});

	test("an upload that fails removes its attachment and reports the file and reason once", async () => {
		let fail: (err: Error) => void = () => {};
		globalThis.fetch = (() =>
			new Promise<Response>((_res, rej) => {
				fail = rej;
			})) as unknown as typeof fetch;
		const file = new File([new Uint8Array([1])], "b.png", { type: "image/png" });
		const chip = startUpload("token", file);
		const failures: string[] = [];
		let last = null as Draft | null;
		const box = await mount({
			onUploadFailed: (message) => failures.push(message),
			onChange: (draft) => {
				last = draft;
			},
		});
		await edit((v) => v.dispatch(v.state.tr.insertText("see ")));
		await act(async () => {
			box.insertChips([chip]);
		});
		expect(container.querySelectorAll('[aria-label="Images"] li').length).toBe(1);
		await act(async () => {
			fail(new Error("net down"));
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(container.querySelectorAll('[aria-label="Images"] li').length).toBe(0);
		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatch(/^b\.png failed to upload: Can.t reach goblin — offline or connection dropped$/);
		expect(last).toEqual({ items: [{ type: "text", text: "see  " }], shelf: [] });
	});

	test("a file that is not a picture is only a pill, and opens its details with Download", async () => {
		const svg: Draft["shelf"][number] = {
			kind: "file",
			state: "ready",
			ref: { path: "attachments/logo.svg", mediaType: "image/svg+xml", filename: "logo.svg", size: 6 },
		};
		const box = await mount({ initial: { items: [], shelf: [svg] } });
		expect(shelfNames()).toEqual([]);
		await edit((v) => {
			selectChip(v);
		});
		await act(async () => key("Enter"));
		const buttons = [...container.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent);
		expect(buttons).toContain("Download");
		expect(buttons).not.toContain("Open");
		await act(async () => click('[role="dialog"] button:last-of-type'));
		expect(box.getDraft()).toEqual({ items: [], shelf: [] });
	});

	test("a restored file whose upload is gone is removed on mount and reported", async () => {
		const failures: string[] = [];
		await mount({
			initial: { items: [{ type: "text", text: "see " }, { type: "chip", chip: { ...lostChip } }], shelf: [] },
			onUploadFailed: (message) => failures.push(message),
		});
		expect(container.querySelectorAll(".goblin-chip").length).toBe(0);
		expect(failures).toEqual(["b.png did not finish uploading. Attach it again."]);
	});

	const pdfChip = {
		kind: "file",
		state: "ready",
		ref: { path: "attachments/r.pdf", mediaType: "application/pdf", filename: "r.pdf", size: 9 },
	} as const;
	const shelfNames = () => [...container.querySelectorAll('[aria-label="Images"] li')].map((li) =>
		li.querySelector("button")?.getAttribute("title"));

	test("an image added beside words is a thumbnail and a pill; in an empty box only a thumbnail", async () => {
		const box = await mount();
		await act(async () => box.insertChips([{ ...imageChip }]));
		expect(shelfNames()).toEqual(["a.png"]);
		expect(docText()).toBe("");
		await edit((v) => v.dispatch(v.state.tr.insertText("like")));
		const second = { ...imageChip, ref: { ...imageChip.ref, path: "attachments/b.png", filename: "b.png" } };
		await act(async () => box.insertChips([second, second]));
		expect(shelfNames()).toEqual(["a.png", "b.png"]);
		expect(docText()).toBe("like ☒ ");
	});

	test("a file that is not an image is a pill, also in an empty box, and goes with its pill", async () => {
		const box = await mount();
		await act(async () => box.insertChips([{ ...pdfChip }]));
		expect(shelfNames()).toEqual([]);
		expect(docText()).toBe("☒ ");
		await edit((v) => {
			selectChip(v);
		});
		await act(async () => key("Backspace"));
		expect(box.getDraft().shelf).toEqual([]);
		expect(chipCount()).toBe(0);
	});

	const mentioned: Draft = {
		items: [{ type: "text", text: "see " }, { type: "chip", chip: { ...imageChip } }],
		shelf: [{ ...imageChip }],
	};
	const answer = async (label: string) => {
		const button = [...container.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) => b.textContent === label);
		expect(button).toBeDefined();
		await act(async () => button?.click());
	};

	test("deleting an image's pill keeps the image", async () => {
		const box = await mount({ initial: mentioned });
		await edit((v) => {
			selectChip(v);
		});
		await act(async () => key("Backspace"));
		expect(box.getDraft()).toEqual({ items: [{ type: "text", text: "see " }], shelf: [{ ...imageChip }] });
	});

	test("× on a mentioned image asks, then takes the image and its pills; one undo brings both back", async () => {
		const box = await mount({ initial: mentioned });
		await act(async () => click('button[aria-label="Remove a.png"]'));
		await answer("Cancel");
		expect(box.getDraft()).toEqual(mentioned);
		await act(async () => click('button[aria-label="Remove a.png"]'));
		await answer("Remove");
		expect(box.getDraft()).toEqual({ items: [{ type: "text", text: "see " }], shelf: [] });
		await act(async () => key("z", { ctrlKey: true }));
		expect(box.getDraft()).toEqual(mentioned);
	});

	test("× still removes an image that finished uploading while the question was open", async () => {
		const finish = Promise.withResolvers<Response>();
		globalThis.fetch = (() => finish.promise) as unknown as typeof fetch;
		const box = await mount({ initial: { items: [{ type: "text", text: "see" }], shelf: [] } });
		await act(async () => box.insertChips([startUpload("token", new File([new Uint8Array([1])], "n.png", { type: "image/png" }))]));
		expect(container.querySelectorAll(".goblin-chip.uploading")).toHaveLength(1);
		await act(async () => click('button[aria-label="Remove n.png"]'));
		await act(async () => {
			finish.resolve(Response.json({ ref: { path: "attachments/n.png", mediaType: "image/png", filename: "n.png", size: 1 } }));
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(box.getDraft().shelf).toMatchObject([{ state: "ready" }]);
		expect(container.querySelectorAll(".goblin-chip.uploading")).toHaveLength(0);
		await answer("Remove");
		expect(box.getDraft().shelf).toEqual([]);
		expect(chipCount()).toBe(0);
	});

	const secondImage = { ...imageChip, ref: { ...imageChip.ref, path: "attachments/b.png", filename: "b.png" } };
	test("Backspace at the start removes the last image; a held key and a caret past the start do not", async () => {
		const seen: Draft[] = [];
		const box = await mount({ initial: { items: [{ type: "text", text: "hi" }], shelf: [{ ...imageChip }, secondImage] }, onChange: (d) => seen.push(d) });
		box.focus("end");
		await act(async () => key("Backspace"));
		expect(shelfNames()).toEqual(["a.png", "b.png"]);
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1))));
		await act(async () => key("Backspace"));
		expect(shelfNames()).toEqual(["a.png", "b.png"]);
		await new Promise((resolve) => setTimeout(resolve, 120));
		await act(async () => key("Backspace", { repeat: true }));
		expect(shelfNames()).toEqual(["a.png", "b.png"]);
		await new Promise((resolve) => setTimeout(resolve, 120));
		await act(async () => key("Backspace"));
		expect(shelfNames()).toEqual(["a.png"]);
		expect(seen.at(-1)).toEqual({ items: [{ type: "text", text: "hi" }], shelf: [{ ...imageChip }] });
	});

	test("undo and redo take files and words in the order they were added", async () => {
		const finish = Promise.withResolvers<Response>();
		globalThis.fetch = (() => finish.promise) as unknown as typeof fetch;
		const box = await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("hi")));
		await act(async () => box.insertChips([startUpload("token", new File([new Uint8Array([1])], "c.png", { type: "image/png" }))]));
		await act(async () => {
			finish.resolve(Response.json({ ref: { path: "attachments/c.png", mediaType: "image/png", filename: "c.png", size: 1 } }));
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(box.getDraft().shelf).toMatchObject([{ state: "ready" }]);
		await act(async () => key("z", { ctrlKey: true }));
		expect(shelfNames()).toEqual([]);
		expect(docText()).toBe("hi");
		await act(async () => key("y", { ctrlKey: true }));
		expect(shelfNames()).toEqual(["c.png"]);
		expect(box.getDraft().shelf).toMatchObject([{ state: "ready" }]);
		expect(docText()).toBe("hi ☒ ");
		await act(async () => click('button[aria-label="Remove c.png"]'));
		await answer("Remove");
		expect(shelfNames()).toEqual([]);
		await act(async () => key("z", { ctrlKey: true }));
		expect(shelfNames()).toEqual(["c.png"]);
		await act(async () => key("z", { ctrlKey: true }));
		await act(async () => key("z", { ctrlKey: true }));
		expect(docText()).toBe("");
	});

	test("an Android keyboard, which sends only beforeinput, also removes the last file", async () => {
		await mount({ initial: { items: [], shelf: [{ ...imageChip }] } });
		await act(async () => {
			view()?.dom.dispatchEvent(
				new win.InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		expect(shelfNames()).toEqual([]);
	});

	test("× removes a file at once and leaves the text", async () => {
		const box = await mount({ initial: { items: [{ type: "text", text: "see" }], shelf: [{ ...imageChip }] } });
		await act(async () => click('button[aria-label="Remove a.png"]'));
		expect(box.getDraft()).toEqual({ items: [{ type: "text", text: "see" }], shelf: [] });
	});

	test("a failed upload takes no space the operator typed", async () => {
		globalThis.fetch = (() => Promise.reject(new Error("net down"))) as unknown as typeof fetch;
		const box = await mount({ initial: { items: [{ type: "text", text: "  code" }], shelf: [] } });
		await act(async () => box.focus());
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1))));
		await act(async () => {
			box.insertChips([startUpload("token", new File([new Uint8Array([1])], "x.txt", { type: "text/plain" }))]);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(chipCount()).toBe(0);
		expect(docText()).toBe("  code");
	});

	test("a voice note that arrives late goes after the selected words and keeps them selected", async () => {
		const box = await mount({ initial: { items: [{ type: "text", text: "keep these words" }], shelf: [] } });
		await act(async () => box.focus());
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 6, 11))));
		await act(async () => box.insertChips([{ ...pdfChip, ref: { ...pdfChip.ref, speech: true } }]));
		expect(docText()).toBe("keep these ☒ words");
		const selection = view()?.state.selection;
		expect([selection?.from, selection?.to]).toEqual([6, 11]);
	});

	test("pasted files go to onFiles", async () => {
		const files: File[][] = [];
		await mount({ onFiles: (fs) => files.push(fs) });
		const CE = (win as unknown as { ClipboardEvent: typeof ClipboardEvent }).ClipboardEvent;
		const DT = (win as unknown as { DataTransfer: typeof DataTransfer }).DataTransfer;
		const HF = (win as unknown as { File: typeof File }).File;
		const dt = new DT();
		dt.items.add(new HF([new Uint8Array([1])], "p.png", { type: "image/png" }));
		await act(async () => {
			view()?.dom.dispatchEvent(
				new CE("paste", { bubbles: true, cancelable: true, clipboardData: dt }) as unknown as Event,
			);
		});
		expect(files.length).toBe(1);
		expect(files[0]?.[0]?.name).toBe("p.png");
		expect(docText()).toBe("");
	});

	test("setDraft replaces content and shelf; getDraft round-trips; prepend and appendText compose", async () => {
		const box = await mount();
		await act(async () => {
			box.setDraft({
				items: [{ type: "text", text: "one " }, { type: "chip", chip: { ...noteChip } }],
				shelf: [],
			});
		});
		expect(docText()).toBe("one ☒");
		expect(box.getDraft().shelf).toEqual([]);
		await act(async () => {
			box.appendText("quote");
		});
		expect(docText()).toBe("one ☒\nquote");
		await act(async () => {
			box.prepend({ items: [{ type: "text", text: "ahead" }], shelf: [] });
		});
		expect(docText()).toBe("ahead\n\none ☒\nquote");
		const draft = box.getDraft();
		expect(draft.items).toEqual([
			{ type: "text", text: "ahead\n\none " },
			{ type: "chip", chip: { ...noteChip } },
			{ type: "text", text: "\nquote" },
		]);
	});

	test("putting back a message that was only pictures adds no blank lines above the typed words", async () => {
		const box = await mount();
		await edit((v) => v.dispatch(v.state.tr.insertText("hello")));
		await act(async () => {
			box.prepend({ items: [], shelf: [{ ...imageChip }] });
		});
		expect(box.getDraft()).toEqual({ items: [{ type: "text", text: "hello" }], shelf: [{ ...imageChip }] });
		expect(docText()).toBe("hello");
	});

	test("a long quote is shortened on its chip and an uploading file says so", async () => {
		const upload = Promise.withResolvers<Response>();
		globalThis.fetch = (() => upload.promise) as unknown as typeof fetch;
		const box = await mount();
		const long = "one two three four five six seven eight nine ten eleven";
		await act(async () => {
			box.insertChips([
				{ kind: "quote", id: "q-long", text: long, speaker: "assistant" },
				startUpload("token", new File([new Uint8Array([1])], "slow.txt", { type: "text/plain" })),
			]);
		});
		const chips = [...container.querySelectorAll(".goblin-chip")];
		expect(chips[0]?.querySelector(".goblin-chip-name")?.textContent).toBe(`${long.slice(0, 40)}…`);
		expect(container.querySelector('.goblin-chip.uploading[aria-label="File slow.txt, uploading"]')).not.toBeNull();
		await act(async () => upload.reject(new Error("the test is over")));
	});

	test("pasted rich text with a chip keeps its lines, drops trailing ones and keeps a damaged chip's words", async () => {
		await mount();
		const good = JSON.stringify(noteChip).replaceAll('"', "&quot;");
		await act(async () => {
			paste(
				"plain",
				`<p>first<br>second <span data-goblin-chip="{broken">kept words</span></p><p><span data-goblin-chip="${good}">Budget</span></p><p><br></p><p></p>`,
			);
		});
		expect(docText()).toBe("first\nsecond kept words\n☒");
	});

	test("a picture whose upload is gone is reported even when only the shelf holds it", async () => {
		const failures: string[] = [];
		await mount({ initial: { items: [], shelf: [{ ...lostChip }] }, onUploadFailed: (message) => failures.push(message) });
		expect(failures).toHaveLength(1);
		expect(failures[0]).toContain("b.png");
	});

	test("the placeholder leaves as soon as there is something in the box", async () => {
		await mount();
		expect(container.querySelector(".box-placeholder")).not.toBeNull();
		await edit((v) => v.dispatch(v.state.tr.insertText("h")));
		expect(container.querySelector(".box-placeholder")).toBeNull();
	});

	test("a chip's popover closes when the chip is taken out of the box", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		await edit((v) => {
			selectChip(v);
		});
		await act(async () => {
			key("Enter");
		});
		expect(container.querySelector('[role="dialog"]')).not.toBeNull();
		await act(async () => {
			box.setDraft({ items: [], shelf: [] });
		});
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});

	test("holding Enter on a quote's pencil does not press it again and again", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ kind: "quote", id: "q-1", text: "words", speaker: "user" }]);
		});
		const pencil = container.querySelector<HTMLButtonElement>(".quote-comment-pencil")!;
		let presses = 0;
		pencil.addEventListener("click", () => presses++);
		const KE = (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
		await act(async () => {
			for (const repeat of [false, true, true]) {
				pencil.dispatchEvent(new KE("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat }) as unknown as Event);
			}
		});
		expect(presses).toBe(1);
	});

	const typeComment = async (value: string) => {
		const textarea = container.querySelector<HTMLTextAreaElement>('[aria-label="Quote comment"]')!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
			textarea.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: value }) as unknown as Event);
		});
		return textarea;
	};
	const press = async (label: string) => {
		await act(async () => {
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent === label)?.click();
		});
	};

	test("Escape that only drops an input method word keeps the quote comment open", async () => {
		const box = await mount();
		await act(async () => {
			box.insertChips([{ kind: "quote", id: "q-ime", text: "words", speaker: "user" }]);
		});
		await act(async () => container.querySelector<HTMLButtonElement>(".quote-comment-pencil")!.click());
		const textarea = await typeComment("half typ");
		const KE = (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent;
		await act(async () => {
			textarea.dispatchEvent(new KE("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }) as unknown as Event);
		});
		expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Quote comment"]')?.value).toBe("half typ");
	});

	test("a quote comment is trimmed, emptying it removes it, and Enter in it never sends", async () => {
		const quote = { kind: "quote", id: "quote-2", text: "words", speaker: "user" } as const;
		const sends: string[] = [];
		const box = await mount({
			initial: { items: [{ type: "chip", chip: { ...quote, comment: "old" } }], shelf: [] },
			onEnter: (mode) => sends.push(mode),
		});
		const pencil = () => container.querySelector<HTMLButtonElement>(".quote-comment-pencil")!;
		await act(async () => pencil().click());
		const textarea = await typeComment("  new  ");
		await act(async () => {
			textarea.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
		});
		expect(sends).toEqual([]);
		await press("Save");
		expect(box.getDraft().items).toEqual([{ type: "chip", chip: { ...quote, comment: "new" } }]);
		await act(async () => pencil().click());
		await typeComment("   ");
		await press("Save");
		expect(box.getDraft().items).toEqual([{ type: "chip", chip: { ...quote } }]);
	});

	test("going to a quoted message that is on screen closes the popover", async () => {
		await mount({
			initial: { items: [{ type: "chip", chip: { kind: "quote", id: "q-3", text: "words", speaker: "user", messageId: "m-1" } }], shelf: [] },
			onGoToQuote: () => true,
		});
		await act(async () => {
			container.querySelector(".goblin-chip")?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
		});
		await press("Go to message");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});

	test("a chip added to a box that was never focused goes after what is written there", async () => {
		const box = await mount({ initial: { items: [{ type: "text", text: "hello" }], shelf: [] } });
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("hello ☒ ");
	});

	test("a chip replaces the selected words, and focusing at the end types after everything", async () => {
		const box = await mount();
		await act(async () => {
			box.setDraft({ items: [{ type: "text", text: "see this now" }], shelf: [] });
		});
		await edit((v) => v.dispatch(v.state.tr.insertText("!")));
		expect(docText()).toBe("see this now!");
		await act(async () => box.focus());
		await edit((v) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 5, 9))));
		await act(async () => {
			box.insertChips([{ ...noteChip }]);
		});
		expect(docText()).toBe("see ☒ now!");
		await act(async () => box.focus("end"));
		await edit((v) => v.dispatch(v.state.tr.insertText("?")));
		expect(docText()).toBe("see ☒ now!?");
	});

	test("putting a message back keeps its pictures once each, ahead of the newer ones", async () => {
		const second = { ...imageChip, ref: { ...imageChip.ref, path: "attachments/b.png", filename: "b.png" } };
		const box = await mount({ initial: { items: [], shelf: [{ ...imageChip }] } });
		await act(async () => {
			box.prepend({ items: [{ type: "text", text: "back" }], shelf: [second, { ...imageChip }] });
		});
		expect(box.getDraft().shelf).toEqual([second, { ...imageChip }]);
		expect(container.querySelectorAll('[aria-label="Images"] li')).toHaveLength(2);
	});

	test("onChange fires with the normalized draft on every edit", async () => {
		const seen: Draft[] = [];
		const box = await mount({ onChange: (draft) => seen.push(draft) });
		await edit((v) => v.dispatch(v.state.tr.insertText("hi")));
		await act(async () => {
			box.insertChips([{ ...imageChip }]);
		});
		const last = seen[seen.length - 1];
		expect(last?.items).toEqual([
			{ type: "text", text: "hi " },
			{ type: "chip", chip: { ...imageChip } },
			{ type: "text", text: " " },
		]);
		expect(last?.shelf).toEqual([{ ...imageChip }]);
	});
});
