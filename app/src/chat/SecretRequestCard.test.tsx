import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolUIPart } from "ai";
import { LiveStore } from "../live.ts";
import { LiveProvider } from "../useLive.tsx";
import { SecretRequestCard } from "./SecretRequestCard.tsx";

const ID = "76d21304-dcc0-41a5-a3ff-36dae1147a2c";
const part = {
	type: "tool-request_secret",
	toolCallId: "key-call",
	state: "output-available",
	input: { name: "Weather service" },
	output: { id: ID },
} as const satisfies ToolUIPart;

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let oldFetch: typeof fetch | undefined;
let installed: [string, PropertyDescriptor | undefined][] = [];
let posts: string[] = [];
let attentionReads = 0;

type Answer = () => Response | Promise<Response>;

async function mount(read: Answer, decide: Answer = () => Response.json({ state: "saved" })) {
	posts = [];
	attentionReads = 0;
	oldFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).startsWith("/api/app/attention")) {
			attentionReads += 1;
			return Response.json({ items: [], unavailable: [] });
		}
		if ((init?.method ?? "GET") === "GET") return read();
		posts.push(String(init?.body));
		return decide();
	}) as typeof fetch;
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["HTMLElement", win.HTMLElement],
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<LiveProvider store={new LiveStore(null)}>
				<SecretRequestCard part={part} token={null} conversationId="app/chat-1" />
			</LiveProvider>,
		);
	});
	await settle();
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 1))));
};

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	if (oldFetch !== undefined) globalThis.fetch = oldFetch;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	installed = [];
});

const field = () => container.querySelector<HTMLInputElement>('input[type="password"]');
const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? null;
const button = (label: string) =>
	[...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
const open = () => Response.json({ state: "open" });

async function submit(value: string) {
	const input = field();
	if (input === null) throw new Error("no key field");
	input.value = value;
	await act(async () => {
		container.querySelector("form")?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
	});
	await settle();
}

test("a blank key is not sent", async () => {
	await mount(open);
	await submit("   ");
	expect(posts).toEqual([]);
	expect(alertText()).toBe("Enter an API key.");
});

test("the key leaves the field when it is sent, and a second submit sends nothing more", async () => {
	const answer = Promise.withResolvers<Response>();
	let state = "open";
	await mount(() => Response.json({ state }), () => answer.promise);
	const input = field();
	const form = container.querySelector("form");
	if (input === null || form === null) throw new Error("no form");
	input.value = "sk-test-value";
	await act(async () => {
		for (let i = 0; i < 2; i++) form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
	});
	expect(input.value).toBe("");
	expect(posts).toEqual(['{"action":"submit","value":"sk-test-value"}']);
	state = "saved";
	await act(async () => answer.resolve(Response.json({ state })));
	await settle();
	expect(container.textContent).toContain("Saved to Proton Pass.");
	expect(attentionReads).toBeGreaterThan(1);
});

test("a key the server did not keep asks for it again", async () => {
	await mount(open, open);
	await submit("sk-test-value");
	expect(alertText()).toBe("The key wasn't saved. Enter it again when you're ready.");
	expect(field()).not.toBeNull();
});

test.each([
	[503, "Proton Pass is unavailable. Check the Goblin agent session and vault setup."],
	[409, "Another key is being saved. Try again after it finishes."],
	[500, "Couldn't confirm the result. Check the request or Proton Pass before trying again."],
])("a %i on save is explained, and the request is read again", async (status, message) => {
	let state = "open";
	await mount(
		() => Response.json({ state }),
		() => {
			state = "uncertain";
			return Response.json({ error: "nope" }, { status });
		},
	);
	await submit("sk-test-value");
	expect(container.textContent).toContain("Couldn't confirm the save.");
	expect(container.textContent).not.toContain(message);
});

test("a failed save keeps its reason beside the field", async () => {
	await mount(open, () => Response.json({ error: "nope" }, { status: 503 }));
	await submit("sk-test-value");
	expect(alertText()).toBe("Proton Pass is unavailable. Check the Goblin agent session and vault setup.");
	expect(field()).not.toBeNull();
});

test("an unconfirmed save can still be dismissed", async () => {
	let state = "uncertain";
	await mount(
		() => Response.json({ state }),
		() => {
			state = "dismissed";
			return Response.json({ state });
		},
	);
	await act(async () => button("Dismiss request")?.click());
	await settle();
	expect(posts).toEqual(['{"action":"dismiss"}']);
	expect(container.textContent).toContain("Request closed.");
});

test("a request the server no longer has reads as closed", async () => {
	await mount(() => Response.json({ error: "gone" }, { status: 404 }));
	expect(container.textContent).toContain("Request closed.");
	expect(alertText()).toBeNull();
});

test("a failed check says so and can be run again", async () => {
	let fail = true;
	await mount(() => (fail ? Response.json({ error: "down" }, { status: 500 }) : open()));
	expect(alertText()).toBe("Couldn't check whether this request is open.");
	expect(field()).toBeNull();
	fail = false;
	await act(async () => button("Check request")?.click());
	await settle();
	expect(alertText()).toBeNull();
	expect(field()).not.toBeNull();
});
