import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import { LiveStore } from "../live.ts";
import { sdkDomGlobals } from "../sdkDom.ts";
import { LiveProvider } from "../useLive.tsx";
import { copyInlineSelection, MessageParts } from "./MessageParts.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: [string, PropertyDescriptor | undefined][] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["IS_REACT_ACT_ENVIRONMENT", true],
		...sdkDomGlobals(win),
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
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

test("an ask dismissal notice draws nothing in the transcript", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "text", text: "still here" },
		{
			type: "data-ask-dismissals",
			data: {
				text: '[The operator closed your question "When?" with "No answer needed". It no longer waits for an answer.]',
				askIds: [1],
				otherChat: false,
			},
		},
	])} />);
	expect(container.textContent).toBe("still here");
	expect(container.querySelector(".ask-card")).toBeNull();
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

const call = (toolCallId: string, output: unknown = {}) =>
	({ type: "tool-bash", toolCallId, state: "output-available", input: { command: "ls" }, output });

const file = (name: string) => ({
	path: `art/${name}`,
	name,
	mediaType: "text/markdown",
	size: 3,
	source: { target: "workspace", path: name },
});

test("published files show as their own cards, from a direct call and from a script", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "tool-artifact", toolCallId: "a", state: "output-available", input: {}, output: { artifact: file("report.md") } },
		{ type: "tool-script", toolCallId: "s", state: "output-available", input: {}, output: { presentations: [{ call: "s/1", artifact: file("totals.md") }] } },
	])} />);
	expect([...container.querySelectorAll(".doccard-title")].map((card) => card.textContent)).toEqual(["report.md", "totals.md"]);
});

test("a file sent between two tool calls is not swallowed by the work fold", async () => {
	await mount(<MessageParts parts={parts([
		call("one"),
		{ type: "data-attachment", data: { path: "", mediaType: "text/plain", filename: "notes.txt", size: 3 } },
		call("two"),
	])} />);
	expect(container.querySelector(".attachment-name")?.textContent).toBe("notes.txt");
});

test("empty text between tool calls does not split the work fold", async () => {
	await mount(<MessageParts parts={parts([call("one"), { type: "text", text: "" }, call("two")])} />);
	expect(container.querySelectorAll("details.worked")).toHaveLength(1);
});

test("a browser that failed to start gets no browser card", async () => {
	await mount(<MessageParts parts={parts([{
		type: "tool-agent",
		toolCallId: "b",
		state: "output-error",
		errorText: "no free desktop",
		input: { action: "spawn", type: "computer", desktop: "shop" },
	}])} />);
	expect(container.querySelector(".desktop-card")).toBeNull();
});

test("a message with an inline note still shows its other parts", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "text", text: "see " },
		{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
		call("one"),
	])} />);
	expect(container.querySelector(".goblin-chip-name")?.textContent).toBe("Budget");
	expect(container.querySelector("details.worked")).not.toBeNull();
});

test("every kind of approval asks in the chat", async () => {
	globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
	await mount(
		<LiveProvider store={new LiveStore(null)}>
			<MessageParts parts={parts(["program", "mail", "bot", "action"].map((kind, id) => ({ type: "data-approval", data: { kind, id } })))} />
		</LiveProvider>,
	);
	expect(container.querySelectorAll(".approval-card")).toHaveLength(4);
});

test("a question's answers wait while a turn is running", async () => {
	globalThis.fetch = (async () => Response.json({
		items: [{ id: "ask:4", kind: "ask", title: "Question", detail: "", createdAt: null, conversationId: "app/c", target: { kind: "conversation", conversationId: "app/c" } }],
		unavailable: [],
	})) as unknown as typeof fetch;
	const ask = parts([{ type: "tool-ask", toolCallId: "q", state: "output-available", input: { action: "open", question: "Book it?", options: ["Yes"] }, output: { id: 4 } }]);
	const store = new LiveStore(null);
	const view = (busy: boolean) => (
		<LiveProvider store={store}>
			<MessageParts parts={ask} busy={busy} onAction={() => {}} />
		</LiveProvider>
	);
	await mount(view(true));
	const answer = () => container.querySelector<HTMLButtonElement>(".ask-card button.ui-choice");
	for (let i = 0; i < 50 && answer() === null; i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
	expect(answer()?.disabled).toBe(true);
	await act(async () => root?.render(view(false)));
	expect(answer()?.disabled).toBe(false);
});

test("a chip in a sent message opens its details with nothing to remove", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "text", text: "see " },
		{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
	])} />);
	await act(async () => container.querySelector<HTMLElement>(".goblin-chip")!.click());
	const pop = () => win.document.querySelector(".chip-pop");
	expect(pop()?.textContent).toContain("Open note");
	expect(pop()?.textContent).not.toContain("Remove");
});

test("a thought still arriving previews its newest line", async () => {
	await mount(<MessageParts parts={parts([
		{ type: "tool-bash", toolCallId: "t", state: "output-available", input: { command: "ls" }, output: {} },
		{ type: "reasoning", text: "first idea\n\nlatest idea\n", state: "streaming" },
	])} />);
	expect(container.querySelector(".reasoning-preview")?.textContent).toBe("latest idea");
});

test("a reply shows one card for each shape it worked on, and none for a refused call", async () => {
	const call = (id: string, output: unknown) => ({
		type: "tool-shape", toolCallId: id, state: "output-available", input: { action: "update" }, output,
	});
	await mount(<MessageParts parts={[
		call("1", { shown: { id: "feed", name: "Feed" } }),
		call("2", { shown: { id: "feed", name: "Feed" } }),
		call("3", { error: "there is no shape" }),
		call("4", { shown: { id: "focus", name: "Focus" } }),
	] as never} token={null} />);
	expect([...container.querySelectorAll(".shape-card")].map((card) => card.getAttribute("href"))).toEqual(["/app/s/feed", "/app/s/focus"]);
});
