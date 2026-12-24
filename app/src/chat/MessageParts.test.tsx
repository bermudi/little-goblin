import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import { copyInlineSelection, MessageParts } from "./MessageParts.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: [string, PropertyDescriptor | undefined][] = [];

beforeEach(() => {
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["HTMLElement", win.HTMLElement],
		["Node", win.Node],
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
});

async function mount(node: ReactNode) {
	root = createRoot(container);
	await act(async () => root?.render(node));
}

const parts = (list: unknown[]) => list as UIMessage["parts"];

test("an attachment with no usable data draws no chip and keeps the rest of the message", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "data-attachment", data: null },
		{ type: "data-attachment", data: { path: "a" } },
		{ type: "text", text: "still here" },
	])} />);
	expect(container.querySelector(".attachment")).toBeNull();
	expect(container.textContent).toContain("still here");
});

test("a tool cut off by a dead turn is not drawn as running", async () => {
	const stuck = parts([{ type: "tool-bash", toolCallId: "t", state: "input-available", input: { command: "sleep 9" } }]);
	await mount(<MessageParts parts={stuck} />);
	expect(container.querySelector(".worked-sum")?.classList.contains("shimmer")).toBe(true);
	await act(async () => root?.render(<MessageParts parts={stuck} ended />));
	expect(container.querySelector(".worked-sum")?.classList.contains("shimmer")).toBe(false);
});

test("a skill fetched for one turn is named after its folder and site", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "data-skill", data: { url: "https://skills.example.com/x/SKILL.md", path: "temp/abc123/invoice-filer/SKILL.md" } },
	])} />);
	expect(container.querySelector(".attachment-name")?.textContent).toBe("Temp skill · invoice-filer (skills.example.com)");
});

test("a sent note that carries only its id is still a chip", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "text", text: "see " },
		{ type: "data-note", data: { id: "n-7", inline: true } },
	])} />);
	expect(container.querySelector(".goblin-chip-name")?.textContent).toBe("n-7");
});

function copy(select: (body: HTMLElement) => void) {
	const body = container.querySelector<HTMLElement>(".bubble")!;
	select(body);
	const data = new Map<string, string>();
	let prevented = false;
	copyInlineSelection({
		currentTarget: body,
		clipboardData: { setData: (type: string, value: string) => data.set(type, value) },
		preventDefault: () => {
			prevented = true;
		},
	} as unknown as Parameters<typeof copyInlineSelection>[0]);
	return { text: data.get("text/plain"), prevented };
}

function selectAll(node: Node) {
	const doc = node.ownerDocument!;
	const range = doc.createRange();
	range.selectNodeContents(node);
	const selection = doc.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
}

async function mountBubble(list: unknown[]) {
	await mount(<div className="bubble"><MessageParts parts={parts(list)} /></div>);
}

test("copying a sent message with a chip keeps its line breaks", async () => {
	await mountBubble([
		{ type: "text", text: "first line\nsecond " },
		{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
		{ type: "text", text: "\n\nnext paragraph" },
	]);
	const copied = copy(selectAll);
	expect(copied.prevented).toBe(true);
	expect(copied.text?.split("\n").filter((line) => line.trim() !== "")).toEqual([
		"first line",
		"second [Budget]",
		"next paragraph",
	]);
});

test("copying words that hold no chip is left to the browser", async () => {
	await mountBubble([
		{ type: "text", text: "plain words " },
		{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
	]);
	const copied = copy((body) => {
		const text = body.querySelector("p")!.firstChild!;
		selectAll(text);
	});
	expect(copied).toEqual({ text: undefined, prevented: false });
});
