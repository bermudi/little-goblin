import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppConversationList } from "../../src/http/app-wire.ts";
import { ConversationNavLink, ConversationRow } from "./ConversationList.tsx";
import { HomeList, useHomeList, type Home } from "./HomeList.tsx";
import { buildHome, type HomeInput } from "./homeList.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

type Conv = AppConversationList["conversations"][number];
const at = "2026-01-01T00:00:00Z";
const conv = (id: string, parentId: string | null = null): Conv => ({
	id: `app/${id}`,
	title: id,
	preview: `${id} preview`,
	createdAt: at,
	updatedAt: at,
	archivedAt: null,
	pinnedAt: null,
	projectId: null,
	parentId,
	newReply: null,
	busy: false,
});
const input = (conversations: Conv[], open: string | null = null): HomeInput => ({
	conversations,
	chain: [],
	attention: conversations.some((row) => row.id === "app/needs") ? [{
		id: "needs",
		kind: "program-approval",
		title: "Needs review",
		detail: "Evidence",
		createdAt: at,
		conversationId: "app/needs",
		target: { kind: "page", page: "programs" },
	}] : [],
	delegations: [],
	open,
	seen: null,
	sideChatsOpen: false,
});

const staticHome = (list: Home["list"]): Home => ({
	list,
	orderSignature: "",
	sidePage: { rows: list.side, hidden: 0, showMore: () => {} },
	botPages: new Map(list.bots.map(({ bot, side }) => [bot.id, { rows: side, hidden: 0, showMore: () => {} }])),
});

let win: Window | null = null;
let root: Root | null = null;
let container: HTMLElement | null = null;
const old = new Map<string, unknown>();

function setGlobal(name: string, value: unknown): void {
	old.set(name, Reflect.get(globalThis, name));
	Reflect.set(globalThis, name, value);
}

function setup(): void {
	win = new Window();
	container = win.document.createElement("div") as unknown as HTMLElement;
	win.document.body.appendChild(container as unknown as Parameters<typeof win.document.body.appendChild>[0]);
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
	] as const) setGlobal(name, value);
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	container = null;
	for (const [name, value] of old) {
		if (value === undefined) Reflect.deleteProperty(globalThis, name);
		else Reflect.set(globalThis, name, value);
	}
	old.clear();
	win?.close();
	win = null;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

test("HomeList never renders subagents as chat rows", async () => {
	const parent = conv("parent");
	const kid = { ...conv("kid", parent.id), busy: true };
	const secondKid = conv("second-kid", parent.id);
	const sibling = conv("sibling");
	setup();
	function Fixture() {
		const data = { ...input([parent, kid, secondKid, sibling], kid.id), sideChatsOpen: true };
		const home = useHomeList(data, null);
		return <HomeList
			home={home}
			currentConversationId={null}
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		/>;
	}
	await act(async () => root?.render(<Fixture />));
	const links = [...container!.querySelectorAll<HTMLAnchorElement>(".conv-main")];
	expect(links.map((link) => link.getAttribute("href")).filter((href) => href !== "/app/rolling")).toEqual([
		"/app/c/parent",
		"/app/c/sibling",
	]);
	expect(container!.querySelector(".home-kids")).toBeNull();
});

test("T22: each chat mark has its own shape and words; no mark, no data-mark", () => {
	const list = buildHome({ ...input([
		conv("needs"),
		{ ...conv("new"), newReply: 1 },
		{ ...conv("working"), busy: true },
		conv("finished", "app/working"),
		{ ...conv("running", "app/working"), busy: true },
		conv("plain"),
	]), sideChatsOpen: true }, null).list;
	const html = renderToStaticMarkup(<HomeList
		home={staticHome(list)}
		currentConversationId={null}
		expandedBotId={null}
		rollingCurrent={false}
		sideChatsOpen
		onToggleSideChats={() => {}}
		onNewSideChat={() => {}}
		onOpenTarget={() => {}}
		onOpenRolling={() => {}}
		onOpenConversation={() => {}}
		onToggleBotSideChats={() => {}}
		renderRow={(row, options) => (
			<ConversationRow
				conv={row}
				{...options}
				current={null}
				token={null}
				onOpen={() => {}}
				onRenamed={() => {}}
				onToggleArchived={() => {}}
				onTogglePinned={() => {}}
				onDelete={() => {}}
				onError={() => {}}
			/>
		)}
	/>);
	const page = new Window().document;
	page.body.innerHTML = html;
	const rowOf = (id: string) => {
		const row = page.querySelector(`[href="/app/c/${id}"]`)?.closest(".conv");
		return {
			mark: row?.getAttribute("data-mark") ?? null,
			shape: row?.querySelector(".mark")?.className ?? null,
			words: row?.querySelector(".sr-only")?.textContent ?? null,
			line: row?.querySelector(".conv-preview")?.textContent ?? null,
		};
	};
	expect(rowOf("needs")).toEqual({
		mark: "needs", shape: "mark mark-needs", words: "Needs you", line: "Needs review",
	});
	expect(rowOf("new")).toEqual({
		mark: "new", shape: "mark mark-new", words: "New reply", line: "new preview",
	});
	expect(rowOf("working")).toEqual({
		mark: "working", shape: "mark mark-working", words: "Working", line: "Working",
	});
	expect(rowOf("running").mark).toBeNull();
	expect(rowOf("finished").mark).toBeNull();
	expect(rowOf("plain")).toEqual({
		mark: null, shape: null, words: null, line: "plain preview",
	});
});

test("the side-chat list opens with five rows and Show more adds five", async () => {
	const rows = Array.from({ length: 12 }, (_, index) => conv(`chat-${index + 1}`));
	setup();
	function Fixture() {
		const home = useHomeList({ ...input(rows), sideChatsOpen: true }, null);
		return <HomeList
			home={home}
			currentConversationId={null}
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		/>;
	}
	await act(async () => root?.render(<Fixture />));
	const visible = () => [...container!.querySelectorAll<HTMLElement>(".side-chat[data-flip]")].map((row) => row.dataset.flip);
	const showMore = () => [...container!.querySelectorAll<HTMLButtonElement>("button")]
		.find((button) => button.textContent?.startsWith("Show more") ?? false);
	expect(visible()).toEqual(["app/chat-1", "app/chat-2", "app/chat-3", "app/chat-4", "app/chat-5"]);
	expect(showMore()?.textContent).toBe("Show more (7 left)");
	await act(async () => showMore()?.click());
	expect(visible()).toEqual(Array.from({ length: 10 }, (_, index) => `app/chat-${index + 1}`));
	expect(showMore()?.textContent).toBe("Show more (2 left)");
	showMore()?.focus();
	await act(async () => showMore()?.click());
	expect(visible()).toHaveLength(12);
	expect(showMore()).toBeUndefined();
	expect(container!.ownerDocument.activeElement?.textContent).toBe("New side chat");
});

test("marked and open side chats stay visible past the five-row opening page", async () => {
	const rows = Array.from({ length: 12 }, (_, index) => conv(`chat-${index + 1}`));
	for (const row of rows.slice(0, 6)) row.newReply = 1;
	setup();
	function Fixture() {
		const home = useHomeList({ ...input(rows, "app/chat-12"), sideChatsOpen: true }, null);
		return <HomeList
			home={home}
			currentConversationId="app/chat-12"
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		/>;
	}
	await act(async () => root?.render(<Fixture />));
	const visible = [...container!.querySelectorAll<HTMLElement>(".side-chat[data-flip]")].map((row) => row.dataset.flip);
	expect(visible).toEqual([...Array.from({ length: 6 }, (_, index) => `app/chat-${index + 1}`), "app/chat-12"]);
	expect(container!.textContent).toContain("Show more (5 left)");
});

test("Show more adds five hidden rows even when pinned rows overlap the page", async () => {
	const rows = Array.from({ length: 12 }, (_, index) => conv(`chat-${index + 1}`));
	for (const row of rows.slice(0, 6)) row.pinnedAt = at;
	setup();
	function Fixture() {
		const home = useHomeList({ ...input(rows), sideChatsOpen: true }, null);
		return <HomeList
			home={home}
			currentConversationId={null}
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		/>;
	}
	await act(async () => root?.render(<Fixture />));
	const visible = () => [...container!.querySelectorAll<HTMLElement>(".side-chat[data-flip]")].map((row) => row.dataset.flip);
	const showMore = () => [...container!.querySelectorAll<HTMLButtonElement>("button")]
		.find((button) => button.textContent?.startsWith("Show more") ?? false);
	expect(visible()).toHaveLength(6);
	expect(showMore()?.textContent).toBe("Show more (6 left)");
	await act(async () => showMore()?.click());
	expect(visible()).toHaveLength(11);
	expect(showMore()?.textContent).toBe("Show more (1 left)");
});

test("the owner row of an open subagent stays visible past the opening page", async () => {
	const rows = Array.from({ length: 12 }, (_, index) => conv(`chat-${index + 1}`));
	rows.push(conv("agent-child", "app/chat-12"));
	setup();
	function Fixture() {
		const home = useHomeList({ ...input(rows, "app/agent-child"), sideChatsOpen: true }, null);
		return <HomeList
			home={home}
			currentConversationId="app/agent-child"
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		/>;
	}
	await act(async () => root?.render(<Fixture />));
	const visible = [...container!.querySelectorAll<HTMLElement>(".side-chat[data-flip]")].map((row) => row.dataset.flip);
	expect(visible).toEqual(["app/chat-1", "app/chat-2", "app/chat-3", "app/chat-4", "app/chat-5", "app/chat-12"]);
});

test("T-C1: side-chat disclosure and nested rows are visible only when open", async () => {
	let toggles = 0;
	let creates = 0;
	const main = conv("main");
	const side = conv("side");
	const render = (open: boolean) => (
		<HomeList
			home={staticHome(buildHome({ ...input([main, side]), sideChatsOpen: open }, null).list)}
			currentConversationId={null}
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen={open}
			onToggleSideChats={() => { toggles++; }}
			onNewSideChat={() => { creates++; }}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id}`}>{row.title}</ConversationNavLink>}
		/>
	);
	setup();
	await act(async () => root?.render(render(false)));
	expect(container!.textContent).toContain("Little Goblin");
	expect(container!.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded")).toBe("false");
	expect(container!.querySelector(".side-chat[data-flip='app/side']")).toBeNull();
	expect(container!.textContent).toContain("New side chat");
	await act(async () => root?.render(render(true)));
	expect(container!.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded")).toBe("true");
	expect(container!.querySelector(".side-chat[data-flip='app/side']")).not.toBeNull();
	await act(async () => {
		container!.querySelector<HTMLButtonElement>('[aria-label="Side chats"]')?.click();
		container!.querySelector<HTMLButtonElement>(".new-side-chat button")?.click();
	});
	expect(toggles).toBe(1);
	expect(creates).toBe(1);
});

const busyBot = () => {
	const rows = [{ ...conv("main"), busy: true }, { ...conv("side", "app/main"), newReply: 1 }, conv("old-main")];
	const base = buildHome(input(rows), null).list;
	const row = (index: number, mark: "working" | "needs" | null) => ({ kind: "chat" as const, id: rows[index]!.id, conv: rows[index]!, mark, line: "" });
	return {
		...base,
		bots: [{
			bot: { id: "garden", name: "Garden", previousMainConversationIds: ["app/old-main"] },
			main: row(0, "working"),
			markedMain: row(0, "working"),
			side: [row(1, "needs")],
		}] as unknown as Home["list"]["bots"],
	};
};

function botList(over: Partial<Parameters<typeof HomeList>[0]>) {
	return <HomeList
		home={staticHome(busyBot())}
		currentConversationId={null}
		expandedBotId={null}
		rollingCurrent={false}
		sideChatsOpen={false}
		onToggleSideChats={() => {}}
		onNewSideChat={() => {}}
		onOpenTarget={() => {}}
		onOpenRolling={() => {}}
		onOpenConversation={() => {}}
		onToggleBotSideChats={() => {}}
		renderRow={(row) => <ConversationNavLink className="conv-main" id={row.id} href={`/app/c/${row.id.slice(4)}`}>{row.title}</ConversationNavLink>}
		{...over}
	/>;
}

test("a closed bot shows the more urgent mark of a side chat, and an open one leaves it on that chat", async () => {
	setup();
	const mark = () => container!.querySelector(".bot-row")?.getAttribute("data-mark");
	await act(async () => root?.render(botList({})));
	expect(mark()).toBe("needs");
	await act(async () => root?.render(botList({ expandedBotId: "garden" })));
	expect(mark()).toBe("working");
});

test("a bot stays the current row while an earlier main chat of it is open", async () => {
	setup();
	await act(async () => root?.render(botList({ currentConversationId: "app/old-main" })));
	expect(container!.querySelector(".bot-row")?.classList.contains("current")).toBe(true);
});

test("New side chat under a bot starts it for that bot", async () => {
	const started: (string | undefined)[] = [];
	setup();
	await act(async () => root?.render(botList({ expandedBotId: "garden", onNewSideChat: (id) => started.push(id) })));
	await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="New side chat for Garden"]')?.click());
	expect(started).toEqual(["garden"]);
});

test("a ctrl-click on a bot row or a waiting row is left to the browser", async () => {
	const opened: unknown[] = [];
	setup();
	const list = busyBot();
	list.active = [{
		kind: "loose",
		id: "loose",
		line: "Evidence",
		item: { id: "loose", title: "Needs review", target: { kind: "page", page: "programs" } },
	}] as unknown as Home["list"]["active"];
	await act(async () => root?.render(botList({
		home: staticHome(list),
		onOpenConversation: (id) => opened.push(id),
		onOpenTarget: (target) => opened.push(target),
	})));
	const links = [container!.querySelector(".bot-row a")!, container!.querySelector('li[data-flip="loose"] a')!];
	await act(async () => {
		for (const link of links) link.dispatchEvent(new win!.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }) as unknown as Event);
	});
	expect(opened).toEqual([]);
	await act(async () => {
		for (const link of links) link.dispatchEvent(new win!.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
	});
	expect(opened).toEqual(["app/main", { kind: "page", page: "programs" }]);
});

test("each Show more under a bot adds another five side chats", async () => {
	const main = conv("main");
	const sides = Array.from({ length: 17 }, (_, index) => conv(`side-${index + 1}`));
	setup();
	function Fixture() {
		const data = input([main, ...sides]);
		const home = useHomeList({ ...data, bots: [{ id: "garden", name: "Garden", mainConversationId: "app/main", previousMainConversationIds: [], sideConversationIds: sides.map((side) => side.id) }] as unknown as NonNullable<HomeInput["bots"]> }, "garden");
		return botList({ home, expandedBotId: "garden" });
	}
	await act(async () => root?.render(<Fixture />));
	const showMore = () => [...container!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.startsWith("Show more"));
	expect(showMore()?.textContent).toBe("Show more (12 left)");
	await act(async () => showMore()?.click());
	await act(async () => showMore()?.click());
	expect(showMore()?.textContent).toBe("Show more (2 left)");
});

test("the New bot box sends a request once, and a new try drops the old error", async () => {
	const sent: string[] = [];
	let settle: ((ok: boolean) => void) | undefined;
	let fail: ((cause: Error) => void) | undefined;
	setup();
	for (const [name, value] of sdkDomGlobals(win!)) setGlobal(name, value);
	await act(async () => root?.render(botList({
		botRequest: {
			draft: "Track the stockroom",
			setDraft: () => {},
			submit: (text) => new Promise<boolean>((resolve, reject) => {
				sent.push(text);
				settle = resolve;
				fail = reject;
			}),
		},
	})));
	await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="New bot"]')?.click());
	const form = () => win!.document.querySelector(".bot-ask-box") as unknown as HTMLElement | null;
	const send = () => act(async () => { form()!.dispatchEvent(new win!.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
	await send();
	await send();
	expect(sent).toEqual(["Track the stockroom"]);
	await act(async () => fail?.(new Error("Goblin is busy")));
	expect(form()?.querySelector('[role="alert"]')?.textContent).toBe("Goblin is busy");
	await send();
	expect(sent).toHaveLength(2);
	expect(form()?.querySelector('[role="alert"]')).toBeNull();
	await act(async () => settle?.(false));
});

test.each([
	["the desktop rail", { archived: 0, archiveOpen: false, onOpenArchive: () => {} }],
	["the phone list", undefined],
] as const)("shapes are links in %s, and the heading goes away with the last one", (_name, rail) => {
	const list = buildHome(input([]), null).list;
	const draw = (shapes: { id: string; name: string; version: number; savedVersion: number; createdAt: string; updatedAt: string }[]) => {
		const page = new Window().document;
		page.body.innerHTML = renderToStaticMarkup(<HomeList
			home={staticHome(list)}
			currentConversationId={null}
			expandedBotId={null}
			rollingCurrent={false}
			sideChatsOpen
			onToggleSideChats={() => {}}
			onNewSideChat={() => {}}
			onOpenTarget={() => {}}
			onOpenRolling={() => {}}
			onOpenConversation={() => {}}
			onToggleBotSideChats={() => {}}
			renderRow={() => null}
			shapes={shapes}
			{...(rail === undefined ? {} : { rail })}
		/>);
		return page;
	};
	const page = draw([{
		id: "feed", name: "Feed", version: 1, savedVersion: 0,
		createdAt: "2026-12-29T08:00:00.000Z", updatedAt: "2026-12-29T08:00:00.000Z",
	}]);
	expect(page.querySelector('a[href="/app/s/feed"] .conv-title')?.textContent).toBe("Feed");
	expect(page.body.textContent).toContain("Shapes");
	expect(draw([]).body.textContent).not.toContain("Shapes");
});
