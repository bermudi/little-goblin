import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolUIPart, UIMessage } from "ai";
import { LiveStore } from "../live.ts";
import { sdkDomGlobals } from "../sdkDom.ts";
import { LiveProvider } from "../useLive.tsx";
import { AskCard } from "./AskCard.tsx";
import { HandoverCard } from "./HandoverCard.tsx";
import { MessageParts } from "./MessageParts.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let oldFetch: typeof fetch;
let installed: [string, PropertyDescriptor | undefined][] = [];

function part(action: string, output: unknown = { id: 12 }, state = "output-available", input: Record<string, unknown> = {}): ToolUIPart {
	return {
		type: "tool-ask",
		toolCallId: "ask-call",
		state,
		input: { action, question: "When should the nudge fire?", options: ["9:00", "11:00"], ...input },
		output,
	} as unknown as ToolUIPart;
}

async function typeAnswer(input: HTMLInputElement, value: string) {
	await act(async () => {
		input.focus();
		const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
		setter.call(input, value);
		input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event);
	});
}

async function pressEnter(input: HTMLInputElement) {
	await act(async () => {
		input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
	});
}

async function mount(node: ReactNode) {
	win = new Window();
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [["window", win], ["document", win.document], ...sdkDomGlobals(win)] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
	await act(async () => root?.render(node));
}

function liveStore(open = true) {
	const store = new LiveStore(null);
	if (open) {
		store.update("attention", () => ({
			items: [{ id: "ask:12", kind: "ask", title: "Asks: question", detail: "", createdAt: null, conversationId: "app/chat", target: { kind: "conversation", conversationId: "app/chat" } }],
			unavailable: [],
		}));
	}
	return store;
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	if (win !== undefined) await win.happyDOM.close();
	if (oldFetch !== undefined) globalThis.fetch = oldFetch;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	installed = [];
});

test("open question shows choices; tap sends exact text and closes by tap", async () => {
	oldFetch = globalThis.fetch;
	const calls: { url: string; body: string }[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), body: String(init?.body ?? "") });
		return init?.method === "POST"
			? Response.json({ ok: true, closed: true })
			: Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy={false} token={null} /></LiveProvider>);
	const buttons = [...container.querySelectorAll<HTMLButtonElement>(".ui-choice")];
	expect(buttons.map((button) => button.textContent)).toEqual(["9:00", "11:00"]);
	await act(async () => buttons[1]!.click());
	expect(actions).toEqual(["[ask] When should the nudge fire? → 11:00"]);
	expect(calls.some((call) => call.url.endsWith("/api/app/asks/12/close") && call.body === '{"by":"tap"}')).toBe(true);
});

test("dismiss closes without a message; busy disables choices but not dismiss", async () => {
	oldFetch = globalThis.fetch;
	const calls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push(String(init?.body ?? ""));
		return init?.method === "POST"
			? Response.json({ ok: true, closed: true })
			: Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v2" } });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy token={null} /></LiveProvider>);
	expect([...container.querySelectorAll<HTMLButtonElement>(".ui-choice")].every((button) => button.disabled)).toBe(true);
	const dismiss = container.querySelector<HTMLButtonElement>(".ask-dismiss")!;
	expect(dismiss.disabled).toBe(false);
	await act(async () => dismiss.click());
	expect(actions).toEqual([]);
	expect(calls).toContain('{"by":"dismiss"}');
});

test("closed and unknown questions show the required states", async () => {
	oldFetch = globalThis.fetch;
	let failed = false;
	globalThis.fetch = (async () => failed
		? new Response("offline", { status: 503 })
		: Response.json({ items: [], unavailable: [] }, { headers: { "x-goblin-version": "v1" } })) as unknown as typeof fetch;
	const closedStore = liveStore(false);
	closedStore.update("attention", () => ({ items: [], unavailable: [] }));
	await mount(<LiveProvider store={closedStore}><AskCard part={part("open")} busy={false} token={null} /></LiveProvider>);
	expect(container.textContent).toContain("Closed");
	expect(container.querySelector("button")).toBeNull();
	expect(container.querySelector('input[aria-label="Your answer"]')).toBeNull();
	expect(container.querySelector(".ask-answer")).toBeNull();
	failed = true;
	await act(async () => root?.render(<LiveProvider store={liveStore(false)}><AskCard part={part("open")} busy={false} token={null} /></LiveProvider>));
	expect(container.querySelector(".ask-dismiss")).toBeNull();
	expect(container.querySelector('input[aria-label="Your answer"]')).toBeNull();
	expect([...container.querySelectorAll<HTMLButtonElement>(".ui-choice")].every((button) => button.disabled)).toBe(true);
});

test("context shows as a quiet line above the question, stays on a closed card, and old cards have none", async () => {
	oldFetch = globalThis.fetch;
	let closed = false;
	globalThis.fetch = (async () =>
		Response.json(
			{ items: closed ? [] : [{ id: "ask:12" }], unavailable: [] },
			{ headers: { "x-goblin-version": "v1" } },
		)) as unknown as typeof fetch;
	await mount(
		<LiveProvider store={liveStore()}>
			<AskCard part={part("open", { id: 12 }, "output-available", { context: "You said Tuesday works best." })} busy={false} token={null} />
		</LiveProvider>,
	);
	const context = container.querySelector(".ask-context");
	const question = container.querySelector(".ask-question");
	expect(context?.textContent).toBe("You said Tuesday works best.");
	expect(question?.textContent).toBe("When should the nudge fire?");
	expect(context!.compareDocumentPosition(question!) & win.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	closed = true;
	const closedStore = liveStore(false);
	closedStore.update("attention", () => ({ items: [], unavailable: [] }));
	await act(async () =>
		root?.render(
			<LiveProvider store={closedStore}>
				<AskCard part={part("open", { id: 12 }, "output-available", { context: "You said Tuesday works best." })} busy={false} token={null} />
			</LiveProvider>,
		),
	);
	expect(container.querySelector(".ask-context")?.textContent).toBe("You said Tuesday works best.");
	expect(container.textContent).toContain("Closed");
	await act(async () =>
		root?.render(
			<LiveProvider store={liveStore()}>
				<AskCard part={part("open")} busy={false} token={null} />
			</LiveProvider>,
		),
	);
	expect(container.querySelector(".ask-context")).toBeNull();
	expect(container.querySelector(".ask-question")?.textContent).toBe("When should the nudge fire?");
});

test("a typed answer sends the exact text once by Send and closes by tap", async () => {
	oldFetch = globalThis.fetch;
	const calls: { url: string; body: string }[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), body: String(init?.body ?? "") });
		return init?.method === "POST"
			? Response.json({ ok: true, closed: true })
			: Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy={false} token={null} /></LiveProvider>);
	const input = container.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!;
	expect(input).not.toBeNull();
	expect(input.getAttribute("placeholder")).toBe("Or type your answer");
	expect(input.maxLength).toBe(2000);
	await typeAnswer(input, "  11:30  ");
	const send = container.querySelector<HTMLButtonElement>(".ask-send")!;
	expect(send.disabled).toBe(false);
	await act(async () => {
		send.click();
		send.click();
	});
	expect(actions).toEqual(["[ask] When should the nudge fire? → 11:30"]);
	expect(calls.filter((call) => call.url.endsWith("/api/app/asks/12/close") && call.body === '{"by":"tap"}')).toHaveLength(1);
});

test("a typed answer sends the exact text once by Enter and closes by tap", async () => {
	oldFetch = globalThis.fetch;
	const calls: { url: string; body: string }[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), body: String(init?.body ?? "") });
		if (init?.method === "POST") return new Promise<Response>(() => {});
		return Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open", { id: 12 }, "output-available", { options: undefined })} onAction={(text) => void actions.push(text)} busy={false} token={null} /></LiveProvider>);
	const input = container.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!;
	expect(input.getAttribute("placeholder")).toBe("Type your answer");
	await typeAnswer(input, "Tomorrow");
	await act(async () => {
		input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
		input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
	});
	expect(actions).toEqual(["[ask] When should the nudge fire? → Tomorrow"]);
	expect(calls.filter((call) => call.url.endsWith("/api/app/asks/12/close") && call.body === '{"by":"tap"}')).toHaveLength(1);
});

test("a blank typed answer never submits and keeps Send disabled", async () => {
	oldFetch = globalThis.fetch;
	const calls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push(`${String(input)} ${String(init?.method ?? "GET")}`);
		return init?.method === "POST"
			? Response.json({ ok: true, closed: true })
			: Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy={false} token={null} /></LiveProvider>);
	const input = container.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!;
	const send = container.querySelector<HTMLButtonElement>(".ask-send")!;
	expect(send.disabled).toBe(true);
	await typeAnswer(input, "   ");
	expect(send.disabled).toBe(true);
	await act(async () => send.click());
	await pressEnter(input);
	expect(actions).toEqual([]);
	expect(calls.some((call) => call.endsWith(" POST"))).toBe(false);
});

test("busy blocks Enter and Send but keeps the typed text", async () => {
	oldFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } })) as unknown as typeof fetch;
	const actions: string[] = [];
	const store = liveStore();
	const render = (busy: boolean) => (
		<LiveProvider store={store}>
			<AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy={busy} token={null} />
		</LiveProvider>
	);
	await mount(render(false));
	const input = container.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!;
	await typeAnswer(input, "Tomorrow");
	await act(async () => root?.render(render(true)));
	const busyInput = container.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!;
	const send = container.querySelector<HTMLButtonElement>(".ask-send")!;
	expect(busyInput.disabled).toBe(false);
	expect(busyInput.value).toBe("Tomorrow");
	expect(send.disabled).toBe(true);
	await act(async () => send.click());
	await pressEnter(busyInput);
	expect(actions).toEqual([]);
	await typeAnswer(busyInput, "Tomorrow at noon");
	expect(busyInput.value).toBe("Tomorrow at noon");
	expect(actions).toEqual([]);
});

test("the handover card has no typed-answer box", async () => {
	oldFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } })) as unknown as typeof fetch;
	await mount(
		<LiveProvider store={liveStore()}>
			<HandoverCard parts={[{ type: "data-handover-stop", data: { askId: 12, question: "What should the bot do next?" } }] as UIMessage["parts"]} token={null} />
		</LiveProvider>,
	);
	expect(container.querySelector(".ask-card")).not.toBeNull();
	expect(container.querySelector(".ask-dismiss")).not.toBeNull();
	expect(container.querySelector('input[aria-label="Your answer"]')).toBeNull();
	expect(container.querySelector(".ask-answer")).toBeNull();
});

test("failed close shows the retry message; an open ask is outside Worked and list stays inside", async () => {
	oldFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (String(input).endsWith("/api/app/asks/12/close")) throw new Error("offline");
		return Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } });
	}) as unknown as typeof fetch;
	const store = liveStore();
	const ask = part("open") as unknown as UIMessage["parts"][number];
	const list = part("list") as unknown as UIMessage["parts"][number];
	await mount(<LiveProvider store={store}><MessageParts parts={[ask, list]} onAction={() => {}} busy={false} /></LiveProvider>);
	expect(container.querySelector(".ask-card")?.closest(".worked")).toBeNull();
	expect(container.querySelector(".worked .tool-run")).not.toBeNull();
	await act(async () => container.querySelector<HTMLButtonElement>(".ask-dismiss")!.click());
	expect(container.textContent).toContain("Couldn't close the question. Try again.");
});

test("open ask card follows later assistant text", async () => {
	oldFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		Response.json({ items: [{ id: "ask:12" }], unavailable: [] }, { headers: { "x-goblin-version": "v1" } })) as unknown as typeof fetch;
	const ask = part("open") as unknown as UIMessage["parts"][number];
	const text = { type: "text", text: "Reply text" } as UIMessage["parts"][number];
	await mount(<LiveProvider store={liveStore()}><MessageParts parts={[ask, text]} onAction={() => {}} busy={false} /></LiveProvider>);
	const reply = [...container.querySelectorAll("*")].find((node) => node.textContent === "Reply text");
	const card = container.querySelector(".ask-card");
	expect(reply).not.toBeNull();
	expect(card).not.toBeNull();
	expect(reply!.compareDocumentPosition(card!) & win.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("a double tap on a choice sends the answer once", async () => {
	oldFetch = globalThis.fetch;
	const posts: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({ items: [{ id: "ask:12" }], unavailable: [] });
		posts.push(String(input));
		return new Promise<Response>(() => {});
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={(text) => void actions.push(text)} busy={false} token={null} /></LiveProvider>);
	const choice = container.querySelector<HTMLButtonElement>(".ui-choice")!;
	await act(async () => {
		choice.click();
		choice.click();
	});
	expect(actions).toEqual(["[ask] When should the nudge fire? → 9:00"]);
	expect(posts).toHaveLength(1);
	expect(choice.disabled).toBe(true);
});

test("an answer that could not be sent leaves the question open, and one that was sent is not sent twice", async () => {
	oldFetch = globalThis.fetch;
	const closes: string[] = [];
	let closeFails = true;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({ items: [{ id: "ask:12" }], unavailable: [] });
		closes.push(String(init.body));
		return closeFails ? new Response("offline", { status: 503 }) : Response.json({ ok: true, closed: true });
	}) as unknown as typeof fetch;
	const actions: string[] = [];
	let delivered = false;
	const send = (text: string) => {
		actions.push(text);
		return Promise.resolve(delivered);
	};
	await mount(<LiveProvider store={liveStore()}><AskCard part={part("open")} onAction={send} busy={false} token={null} /></LiveProvider>);
	const tap = async () => act(async () => {
		container.querySelectorAll<HTMLButtonElement>(".ui-choice")[1]!.click();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	});
	await tap();
	expect(actions).toHaveLength(1);
	expect(closes).toEqual([]);
	delivered = true;
	await tap();
	expect(actions).toHaveLength(2);
	expect(container.querySelector(".ask-error")).not.toBeNull();
	closeFails = false;
	await tap();
	expect(actions).toHaveLength(2);
	expect(closes).toHaveLength(2);
});
