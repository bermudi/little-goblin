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
