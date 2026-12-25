import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { checkServer, mount } from "@ui-sdk/core/testing";
import type { AppConversationList } from "../../src/http/app-wire.ts";
import {
	ConversationNav,
	ConversationRow,
	RollingRow,
} from "./ConversationList.tsx";
import { conversationNavigationPrimitive } from "./conversationNavigation.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

declare global {
	var __UI_SDK_STRICT__: boolean | undefined;
}

const conv: AppConversationList["conversations"][number] & { parentId: string | null } = {
	id: "app/example",
	title: "Example conversation",
	preview: "A preview",
	createdAt: "2026-10-08T00:00:00.000Z",
	updatedAt: "2026-10-09T00:00:00.000Z",
	archivedAt: null,
	pinnedAt: null,
	projectId: null,
	parentId: null,
	newReply: null,
	busy: false,
};

let win: Window | null = null;
let root: Root | null = null;
let container: HTMLElement | null = null;
const oldGlobals = new Map<string, unknown>();

function setGlobal(name: string, value: unknown): void {
	oldGlobals.set(name, Reflect.get(globalThis, name));
	Reflect.set(globalThis, name, value);
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	container = null;
	for (const [name, value] of oldGlobals) {
		if (value === undefined) Reflect.deleteProperty(globalThis, name);
		else Reflect.set(globalThis, name, value);
	}
	oldGlobals.clear();
	win?.close();
	win = null;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function renderRow() {
	win = new Window();
	container = win.document.createElement("div") as unknown as HTMLElement;
	win.document.body.appendChild(
		container as unknown as Parameters<typeof win.document.body.appendChild>[0],
	);
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["Event", win.Event],
		["KeyboardEvent", win.KeyboardEvent],
		["NodeFilter", win.NodeFilter],
		["HTMLElement", win.HTMLElement],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["MutationObserver", win.MutationObserver],
		["Element", win.Element],
		["getComputedStyle", win.getComputedStyle],
		["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
		["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
	] as const) {
		setGlobal(name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
}

const secondConv = { ...conv, id: "app/second", title: "Second conversation" };

function rowElement(conversation = conv) {
	return (
		<ConversationRow
			conv={conversation}
			current={null}
			onOpen={() => {}}
			onRenamed={() => {}}
			onToggleArchived={() => {}}
			onTogglePinned={() => {}}
			onDelete={() => {}}
			onError={() => {}}
			token={null}
		/>
	);
}

test("conversation row keeps link navigation and exposes the row actions in a toolbar", () => {
	const html = renderToStaticMarkup(
		<ConversationNav loop={false}>
			<li>{rowElement()}</li>
		</ConversationNav>,
	);

	expect(html).toContain('href="/app/c/example"');
	expect(html).toContain('role="toolbar"');
	expect(html).toContain('aria-label="Actions for Example conversation"');
	expect(html).toContain('aria-label="Pin"');
	expect(html).toContain('aria-label="Rename"');
	expect(html).toContain('aria-label="Archive"');
	expect(html).not.toContain("⋯");
	const pinned = renderToStaticMarkup(
		<ConversationNav loop={false}>
			<li>{rowElement({ ...conv, pinnedAt: "2026-10-09T00:00:00.000Z" })}</li>
		</ConversationNav>,
	);
	expect(pinned).toContain('aria-label="Unpin"');
	const archived = renderToStaticMarkup(
		<ConversationNav loop={false}>
			<li>{rowElement({ ...conv, archivedAt: "2026-10-09T00:00:00.000Z" })}</li>
		</ConversationNav>,
	);
	expect(archived).toContain('aria-label="Rename"');
	expect(archived).toContain('aria-label="Unarchive"');
	expect(archived).toContain('aria-label="Delete"');
	expect(archived).not.toContain('aria-label="Pin"');
	expect(html).not.toContain('role="listbox"');
	expect(html).toContain("<ul");
	expect(html).toContain("<li>");
});

test("rolling row is a plain PWA link with no conversation actions", () => {
	const html = renderToStaticMarkup(
		<ConversationNav loop={false}>
			<RollingRow
				current
				line="**latest** message"
				updatedAt={conv.updatedAt}
				mark={null}
				sideChatsOpen={false}
				onToggleSideChats={() => {}}
				onOpen={() => {}}
			/>
		</ConversationNav>,
	);
	expect(html).toContain('href="/app/rolling"');
	expect(html).toContain('aria-current="page"');
	expect(html).toContain("Little Goblin");
	expect(html).toContain("<svg");
	expect(html).toContain("goblin-avatar-sm");
	expect(html).toContain('aria-label="Side chats"');
	expect(html).toContain('aria-expanded="false"');
	expect(html).toContain(">latest message<");
	expect(html).not.toContain("toolbar");
	expect(html).toContain("<button");
	expect(renderToStaticMarkup(
		<ConversationNav loop={false}>
			<RollingRow current={false} line="" updatedAt={null} mark={null} sideChatsOpen={false} onToggleSideChats={() => {}} onOpen={() => {}} />
		</ConversationNav>,
	)).toContain(">Always here<");
});

test("rolling row keeps its avatar and places a mark after the title", () => {
	const html = renderToStaticMarkup(
		<ConversationNav loop={false}>
			<RollingRow current={false} line="" updatedAt={conv.updatedAt} mark="new" sideChatsOpen={false} onToggleSideChats={() => {}} onOpen={() => {}} />
		</ConversationNav>,
	);
	expect(html).toContain("rolling-avatar");
	expect(html).toContain("goblin-avatar-sm");
	expect(html).toContain('data-mark="new"');
	expect(html.indexOf('class="conv-title"')).toBeLessThan(html.indexOf('class="conv-mark"'));
	expect(html.indexOf('class="conv-mark"')).toBeLessThan(html.indexOf('class="conv-time"'));
});

test("conversation marks and pins sit between title and time without a gutter", () => {
	const marked = renderToStaticMarkup(<ConversationNav loop={false}><li>{<ConversationRow {...{
		conv, current: null, onOpen: () => {}, onRenamed: () => {}, onToggleArchived: () => {}, onTogglePinned: () => {}, onDelete: () => {}, onError: () => {}, token: null, mark: "new",
	}} />}</li></ConversationNav>);
	expect(marked).not.toContain("conv-gutter");
	expect(marked.indexOf('class="conv-title"')).toBeLessThan(marked.indexOf('class="conv-mark"'));
	expect(marked.indexOf('class="conv-mark"')).toBeLessThan(marked.indexOf('class="conv-time"'));
	const pinned = renderToStaticMarkup(<ConversationNav loop={false}><li>{<ConversationRow {...{
		conv: { ...conv, pinnedAt: "2026-10-09T00:00:00.000Z" }, current: null, onOpen: () => {}, onRenamed: () => {}, onToggleArchived: () => {}, onTogglePinned: () => {}, onDelete: () => {}, onError: () => {}, token: null,
	}} />}</li></ConversationNav>);
	expect(pinned).toContain("conv-mark");
	expect(pinned).toContain("conv-pin");
});

test("the row toolbar has one tab stop and arrow keys move between its buttons", async () => {
	renderRow();
	await act(async () => root?.render(<ConversationNav loop={false}><li>{rowElement()}</li></ConversationNav>));
	const buttons = [...container!.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')];
	expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);
	buttons[0]!.focus();
	await act(async () => {
		buttons[0]!.dispatchEvent(
			new win!.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as unknown as Event,
		);
	});
	expect(win!.document.activeElement?.getAttribute("aria-label")).toBe("Rename");
});

test("arrow keys move between conversation links without replacing list or link semantics", async () => {
	renderRow();
	await act(async () =>
		root?.render(
			<ConversationNav loop={false}>
				<li>{rowElement()}</li>
				<li>{rowElement(secondConv)}</li>
			</ConversationNav>,
		),
	);
	const links = [...container!.querySelectorAll<HTMLAnchorElement>(".conv-main")];
	expect(links.map((link) => link.tabIndex)).toEqual([0, -1]);
	links[0]!.focus();
	await act(async () => {
		links[0]!.dispatchEvent(
			new win!.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as Event,
		);
	});
	expect(win!.document.activeElement?.getAttribute("href")).toBe("/app/c/second");
	expect(links.map((link) => link.tabIndex)).toEqual([-1, 0]);
	await act(async () => {
		links[1]!.dispatchEvent(
			new win!.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as unknown as Event,
		);
	});
	expect(win!.document.activeElement?.getAttribute("href")).toBe("/app/c/example");
	expect(links.map((link) => link.tabIndex)).toEqual([0, -1]);
});

test("the roving-focus primitive keeps one link tabbable and server-renders", async () => {
	const markup =
		'<root><link id="app/one" href="/one">One</link><link id="app/two" href="/two">Two</link></root>';
	setGlobal("__UI_SDK_STRICT__", true);
	expect(checkServer(conversationNavigationPrimitive, { loop: false }, markup)).toContain(
		'tabIndex="0"',
	);
	renderRow();
	const view = mount(conversationNavigationPrimitive, { loop: false }, markup);
	try {
		const first = view.part("link", "app/one")!;
		const second = view.part("link", "app/two")!;
		expect([first.tabIndex, second.tabIndex]).toEqual([0, -1]);
		await view.keys("Tab", "ArrowDown");
		expect(win!.document.activeElement?.getAttribute("href")).toBe("/two");
		expect([first.tabIndex, second.tabIndex]).toEqual([-1, 0]);
		await view.keys("ArrowUp");
		expect(win!.document.activeElement?.getAttribute("href")).toBe("/one");
		expect([first.tabIndex, second.tabIndex]).toEqual([0, -1]);
	} finally {
		view.unmount();
	}
});

for (const key of ["Escape", "Enter"]) test(`leaving a rename with ${key} puts focus back on the chat row`, async () => {
	renderRow();
	await act(async () => root?.render(<ConversationNav loop={false}><li>{rowElement()}</li></ConversationNav>));
	await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!.click());
	const input = container!.querySelector<HTMLInputElement>('input[aria-label="Chat title"]')!;
	await act(async () => {
		input.dispatchEvent(new win!.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event);
	});
	expect(container!.querySelector('input[aria-label="Chat title"]')).toBeNull();
	expect(win!.document.activeElement?.getAttribute("href")).toBe("/app/c/example");
});

for (const key of ["Escape", "Enter"]) test(`${key} that only finishes an input method word leaves the rename open`, async () => {
	renderRow();
	await act(async () => root?.render(<ConversationNav loop={false}><li>{rowElement()}</li></ConversationNav>));
	await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!.click());
	const input = container!.querySelector<HTMLInputElement>('input[aria-label="Chat title"]')!;
	await act(async () => {
		input.dispatchEvent(new win!.KeyboardEvent("keydown", { key, bubbles: true, isComposing: true }) as unknown as Event);
	});
	expect(container!.querySelector('input[aria-label="Chat title"]')).not.toBeNull();
});

test("archiving from the keyboard leaves focus on the neighbouring chat, not on nothing", async () => {
	renderRow();
	await act(async () => root?.render(<nav><ConversationNav loop={false}><li>{rowElement()}</li><li>{rowElement(secondConv)}</li></ConversationNav></nav>));
	const archive = container!.querySelector<HTMLButtonElement>('button[aria-label="Archive"]')!;
	await act(async () => {
		archive.focus();
		archive.click();
	});
	expect(win!.document.activeElement?.getAttribute("href")).toBe("/app/c/second");
});

const listRow = (conversation: typeof conv, over: Partial<Parameters<typeof ConversationRow>[0]> = {}) => (
	<li key={conversation.id}>
		<ConversationRow
			conv={conversation}
			current={null}
			token={null}
			onOpen={() => {}}
			onRenamed={() => {}}
			onToggleArchived={() => {}}
			onTogglePinned={() => {}}
			onDelete={() => {}}
			onError={() => {}}
			{...over}
		/>
	</li>
);

const inNav = (rows: React.ReactNode) => <nav><ConversationNav loop={false}>{rows}</ConversationNav></nav>;

test("Delete on an archived chat deletes that chat", async () => {
	const deleted: string[] = [];
	renderRow();
	const archived = { ...conv, archivedAt: "2026-10-09T00:00:00.000Z" };
	await act(async () => root?.render(inNav(listRow(archived, { onDelete: (row) => deleted.push(row.id) }))));
	await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!.click());
	expect(deleted).toEqual(["app/example"]);
});

test("archiving the last chat by keyboard moves focus back to the one above", async () => {
	renderRow();
	await act(async () => root?.render(inNav([listRow(conv), listRow(secondConv)])));
	const archive = container!.querySelectorAll<HTMLButtonElement>('button[aria-label="Archive"]')[1]!;
	await act(async () => {
		archive.focus();
		archive.click();
	});
	expect(win!.document.activeElement?.getAttribute("href")).toBe("/app/c/example");
});

test("archiving with the mouse does not move focus to another chat", async () => {
	renderRow();
	await act(async () => root?.render(inNav([listRow(conv), listRow(secondConv)])));
	const archive = container!.querySelector<HTMLButtonElement>('button[aria-label="Archive"]')!;
	await act(async () => {
		archive.focus();
		archive.dispatchEvent(new win!.MouseEvent("click", { bubbles: true, detail: 1 }) as unknown as Event);
	});
	expect(win!.document.activeElement?.getAttribute("aria-label")).toBe("Archive");
});

test("the hold sheet starts on its first action and closes once an action runs", async () => {
	const pinned: boolean[] = [];
	const realFetch = globalThis.fetch;
	renderRow();
	setGlobal("fetch", Object.assign(async () => Response.json({ ok: true }), { preconnect: realFetch.preconnect }));
	for (const [name, value] of sdkDomGlobals(win!)) setGlobal(name, value);
	await act(async () => root?.render(inNav(listRow(conv, { onTogglePinned: (_id, value) => pinned.push(value) }))));
	const link = container!.querySelector(".conv-main")!;
	const pointer = (target: unknown, type: string) => {
		const event = new win!.Event(type, { bubbles: true, cancelable: true });
		for (const [key, value] of Object.entries({ pointerId: 1, pointerType: "touch", button: 0, isPrimary: true, clientX: 10, clientY: 10 }))
			Object.defineProperty(event, key, { value });
		(target as EventTarget).dispatchEvent(event as unknown as Event);
	};
	await act(async () => { pointer(link, "pointerdown"); });
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
	await act(async () => { pointer(win!.document, "pointerup"); });
	const sheet = () => win!.document.querySelector(".row-sheet");
	expect(sheet()).not.toBeNull();
	expect(win!.document.activeElement?.textContent).toBe("Pin");
	const action = win!.document.querySelector(".row-sheet-action") as unknown as HTMLButtonElement;
	await act(async () => {
		pointer(action, "pointerdown");
		pointer(action, "pointerup");
		action.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(pinned).toEqual([true]);
	expect(sheet()).toBeNull();
});

test("a modified click on a chat or on Little Goblin is left to the browser", async () => {
	const opened: string[] = [];
	renderRow();
	await act(async () => root?.render(inNav([
		<RollingRow key="rolling" current={false} line="" updatedAt={null} mark={null} sideChatsOpen={false} onToggleSideChats={() => {}} onOpen={() => opened.push("rolling")} />,
		listRow(conv, { onOpen: (id) => opened.push(id) }),
	])));
	const links = [...container!.querySelectorAll(".conv-main")];
	const click = (init: { ctrlKey?: boolean; metaKey?: boolean }) => act(async () => {
		for (const link of links) link.dispatchEvent(new win!.MouseEvent("click", { bubbles: true, cancelable: true, ...init }) as unknown as Event);
	});
	await click({ ctrlKey: true });
	await click({ metaKey: true });
	expect(opened).toEqual([]);
	await click({});
	expect(opened).toEqual(["rolling", "app/example"]);
});

test("an untitled chat is named by its preview, shown once, and the open chat is marked", async () => {
	renderRow();
	const untitled = { ...conv, title: "" };
	await act(async () => root?.render(inNav(listRow(untitled, { current: untitled.id }))));
	expect(container!.querySelector(".conv-title")?.textContent).toBe("A preview");
	expect(container!.querySelector(".conv-preview")).toBeNull();
	expect(container!.querySelector('[role="toolbar"]')?.getAttribute("aria-label")).toBe("Actions for A preview");
	expect(container!.querySelector(".conv")?.classList.contains("current")).toBe(true);
});

test("a chat title cannot be typed past the length the server takes", async () => {
	renderRow();
	await act(async () => root?.render(<ConversationNav loop={false}><li>{rowElement()}</li></ConversationNav>));
	await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!.click());
	expect(container!.querySelector<HTMLInputElement>('input[aria-label="Chat title"]')!.maxLength).toBe(200);
});
