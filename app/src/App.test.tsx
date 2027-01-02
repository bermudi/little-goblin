import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseConfig } from "../../src/config.ts";
import {
	authDefaults,
	transcriptionDefaults,
	transcriptionKinds,
} from "../../src/config-schema.ts";
import type {
	AppAttentionItem,
	AppBot,
	AppConversationList,
	AppNote,
	AppNoteSummary,
	AppNoteVersion,
	AppNoteVersionMeta,
	AppSearchHit,
} from "../../src/http/app-wire.ts";
import type { ConfigPostBody, OperatorProgramsResponse } from "../../src/http/operator-wire.ts";
import { App } from "./App.tsx";
import { noteChecklist } from "../../src/note-checklist.ts";
import { keepNote } from "./chat/keptNotes.ts";
import { textDraft } from "./chat/draft.ts";
import { loadComposerDraft, loadStagedPins, saveComposerDraft, saveStagedPins } from "./composerDraft.ts";
import { boxView } from "./chat/MessageBox.tsx";
import { flatLine } from "./flatText.ts";
import { whenNothingHeld } from "./holds.ts";
import { ALWAYS_ROLLING_SHARE_KEY } from "./share.ts";
import {
	clickConfirm,
	confirmSheet,
	confirmText,
	type DesktopPage,
	LIST_ENTRY,
	emitLiveVersions,
	goblinFeedResponse,
	openDesktopPage,
} from "./testkit.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

// Stored titles predate store-side flattening — the sidebar row must
// render them clean regardless of the server's vintage.

describe("flatLine", () => {
	test("a fenced title loses the fence and language tag", () => {
		expect(flatLine("```typescript const slug = (s: string): string => s.trim(); ```")).toBe(
			"const slug = (s: string): string => s.trim();",
		);
	});

	test("inline backticks, links, and emphasis flatten", () => {
		expect(flatLine("run `bun test` then see [docs](https://a.dev) — **bold**")).toBe(
			"run bun test then see docs — bold",
		);
	});

	test("line-lead markers and whitespace collapse", () => {
		expect(flatLine("## multi\n   line   title")).toBe("multi line title");
	});

	test("a title reduced to markdown furniture empties out", () => {
		expect(flatLine("``` ```")).toBe("");
	});
});

// The empty-state send creates the conversation and unmounts that
// composer: an upload still in flight resolves after the unmount, and
// its chip must still be there in the new conversation's composer —
// staged uploads belong to the operator's composer, not whichever
// instance is mounted. The upload POSTs are held back so the test
// owns when each one finishes.
interface Deferred {
	promise: Promise<Response>;
	settle: {
		ok: (ref: { path: string; mediaType: string; filename: string; size: number }) => void;
	};
}

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const composerText = (): string => {
	const editor = boxView(document.querySelector(".message-box-wrap"));
	if (editor === undefined) return "";
	let text = "";
	editor.state.doc.forEach((paragraph, index) => {
		if (index > 0) text += "\n";
		paragraph.forEach((node) => {
			if (node.isText) text += node.text ?? "";
		});
	});
	return text;
};

function deferredUpload(): Deferred {
	let ok!: (res: Response) => void;
	const promise = new Promise<Response>((res) => {
		ok = res;
	});
	return {
		promise,
		settle: {
			ok: (ref) => ok(jsonResponse({ ref }, 201)),
		},
	};
}

describe("App empty-state send keeps unfinished uploads (issue #118)", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let uploads: Deferred[] = [];
	let created = false;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};
	beforeEach(() => {
		win = new Window();
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		uploads = [];
		created = false;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/attachments") {
				const d = deferredUpload();
				uploads.push(d);
				return d.promise;
			}
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			if (url === "/api/app/conversations") {
				if (method === "POST") {
					created = true;
					return Promise.resolve(jsonResponse({ id: "app/fixture", title: null }));
				}
				return Promise.resolve(
					jsonResponse({
						conversations: created
							? [
									{
										id: "app/fixture",
										title: null,
										preview: "fixture",
										updatedAt: new Date().toISOString(),
										archivedAt: null,
									},
								]
							: [],
						rolling: { chain: [] },
					}),
				);
			}
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			if (url.endsWith("/events"))
				return Promise.resolve(
					new Response('data: {"type":"state","live":false}\n\n', {
						headers: { "content-type": "text/event-stream" },
					}),
				);
			if (url.endsWith("/chat"))
				return Promise.resolve(jsonResponse({ submitted: true }, 202));
			// The composers' config loads and anything else.
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	test("an upload still in flight blocks send until it finishes", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		// Gate probe + first list load land before there is a DOM to poke.
		await act(async () => {
			await new Promise((r) => setTimeout(r, 20));
		});

		const input = container.querySelector('input[type="file"]');
		expect(input).not.toBeNull();
		const composer = input?.closest("form");
		if (composer == null) throw new Error("file input is not in the chat composer");
		Object.defineProperty(input, "files", {
			value: [
				new File(["a"], "ready.jpg", { type: "image/jpeg" }),
				new File(["b"], "pending.jpg", { type: "image/jpeg" }),
			],
		});
		await act(async () => {
			input?.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		expect(uploads.length).toBe(2);
		await act(async () => {
			uploads[0]?.settle.ok({
				path: "attachments/ready",
				mediaType: "image/jpeg",
				filename: "ready.jpg",
				size: 1,
			});
		});
		// The uploading chip is part of the composer before the send.
		expect(container.querySelector('button[aria-label="Image pending.jpg, uploading"]')).not.toBeNull();

		await act(async () => {
			composer.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		expect(created).toBe(false);

		await act(async () => {
			uploads[1]?.settle.ok({
				path: "attachments/pending",
				mediaType: "image/jpeg",
				filename: "pending.jpg",
				size: 1,
			});
		});
		await act(async () => {
			composer.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
			await new Promise((r) => setTimeout(r, 30));
		});
		expect(created).toBe(true);
		expect(container.textContent).toContain("pending.jpg");
	});
});

// Three icon actions per row (aria-labeled glyphs) — pin · rename ·
// archive on active rows, rename · unarchive · delete on archived —
// and a pinned row floating above activity order. The fetch fake
// keeps mutable pin/archive stamps; the payload arrives in activity
// order (fresh first) so the client's own pinned-first partition is
// what puts the pinned row on top.
describe("rail row actions and the pinned pool", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let pinnedStamp: string | null;
	let freshStamp: string | null;
	let freshTitle: string;
	let archived: Record<"pinned" | "fresh", string | null>;
	let patches: { id: string; body: unknown }[];
	let failPatch: boolean;
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const row = (title: string, id = title.split(" ")[0]!) => ({
		id: `app/${id}`,
		title,
		preview: `${title} preview`,
		createdAt: "2026-10-08T00:00:00.000Z",
		updatedAt: "2026-10-09T00:00:00.000Z",
		archivedAt: null,
		pinnedAt: null,
	});

	beforeEach(() => {
		win = new Window();
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		pinnedStamp = "2026-10-08T12:00:00.000Z";
		freshStamp = null;
		freshTitle = "fresh chat";
		archived = { pinned: null, fresh: null };
		patches = [];
		failPatch = false;
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("Element", win.Element);
		installGlobal("MutationObserver", win.MutationObserver);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			if (url === "/api/app/conversations" && method === "GET") {
				return Promise.resolve(
					jsonResponse({
						conversations: [
							{ ...row(freshTitle, "fresh"), pinnedAt: freshStamp, archivedAt: archived.fresh },
							{ ...row("pinned chat"), pinnedAt: pinnedStamp, archivedAt: archived.pinned },
						],
						rolling: { chain: [] },
					}),
				);
			}
			const patchMatch = /^\/api\/app\/conversations\/(pinned|fresh)$/.exec(url);
			if (patchMatch !== null && method === "PATCH") {
				if (failPatch) return Promise.resolve(jsonResponse({ error: "db is locked" }, 500));
				const id = patchMatch[1] as "pinned" | "fresh";
				const body = JSON.parse(String(init?.body)) as {
					pinned?: boolean;
					archived?: boolean;
					title?: string;
				};
				patches.push({ id, body });
				if (body.pinned !== undefined) {
					if (id === "pinned") pinnedStamp = body.pinned ? "2026-10-09T12:00:00.000Z" : null;
					else freshStamp = body.pinned ? "2026-10-09T12:00:00.000Z" : null;
				}
				if (body.archived !== undefined) {
					archived[id] = body.archived ? "2026-10-09T13:00:00.000Z" : null;
				}
				if (body.title !== undefined && id === "fresh") freshTitle = body.title;
				return Promise.resolve(jsonResponse(body));
			}
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};
	const waitFor = async (predicate: () => boolean, label: string) => {
		for (let i = 0; i < 40; i++) {
			if (predicate()) return;
			await settle();
		}
		throw new Error(`timed out waiting for ${label}`);
	};

	const click = async (el: Element | null | undefined) => {
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};
	const typeInto = async (el: Element, value: string, proto: object) => {
		await act(async () => {
			(el as HTMLElement).focus();
			Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
			el.dispatchEvent(
				new win.Event("input", { bubbles: true }) as unknown as globalThis.Event,
			);
			el.dispatchEvent(
				new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as globalThis.Event,
			);
		});
		await settle();
	};

	const domOrder = (): (string | null)[] =>
		[...container.querySelectorAll(".conv-title")]
			.filter((t) => t.textContent !== "Main chat")
			.map((t) => t.textContent);

	const rowActions = async (title: string): Promise<string[]> => {
		const found = [...container.querySelectorAll(".conv")].find(
			(r) => r.querySelector(".conv-title")?.textContent === title,
		);
		if (found === undefined) return [];
		return [...found.querySelectorAll('[role="toolbar"] button')].map(
			(item) => item.getAttribute("aria-label") ?? "",
		);
	};
	const clickRowAction = async (title: string, action: string) => {
		const found = [...container.querySelectorAll(".conv")].find(
			(r) => r.querySelector(".conv-title")?.textContent === title,
		);
		await click(found?.querySelector(`[role="toolbar"] button[aria-label="${action}"]`));
	};

	test("a pinned row floats above the activity order, marked and unpin-able", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();

		expect(domOrder()).toEqual(["pinned chat", "fresh chat"]);
		expect(container.querySelector(".conv-pin")).not.toBeNull();

		// The menu action reflects each row's current state.
		expect(await rowActions("pinned chat")).toEqual(["Unpin", "Rename", "Archive"]);
		expect(await rowActions("fresh chat")).toEqual(["Pin", "Rename", "Archive"]);

		// The pin PATCH pulls it into the pinned group, keeping its
		// activity lead inside the group.
		await clickRowAction("fresh chat", "Pin");
		expect(patches).toEqual([{ id: "fresh", body: { pinned: true } }]);
		expect(domOrder()).toEqual(["fresh chat", "pinned chat"]);
		expect(await rowActions("fresh chat")).toEqual(["Unpin", "Rename", "Archive"]);

		// Unpin drops it below the remaining pin.
		await clickRowAction("fresh chat", "Unpin");
		expect(patches).toEqual([
			{ id: "fresh", body: { pinned: true } },
			{ id: "fresh", body: { pinned: false } },
		]);
		expect(domOrder()).toEqual(["pinned chat", "fresh chat"]);
		expect(await rowActions("fresh chat")).toEqual(["Pin", "Rename", "Archive"]);
	});

	test("the open chat title menu archives and renames through the shared editor", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		await click(
			[...container.querySelectorAll(".conv-main")].find((link) =>
				link.textContent?.includes("fresh chat"),
			),
		);
		await settle();

		const trigger = container.querySelector<HTMLButtonElement>("button.title-trigger");
		expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
		expect(trigger?.textContent).toContain("fresh chat");
		await click(trigger);
		expect([...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
			"Pin",
			"Rename",
			"Archive",
		]);
		await click([...container.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Rename"));
		const input = container.querySelector<HTMLInputElement>(".header-title-editor input");
		expect(input?.value).toBe("fresh chat");
		await typeInto(input!, "renamed from title", win.HTMLInputElement.prototype);
		await act(async () => {
			input?.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as globalThis.Event,
			);
		});
		await settle();
		expect(patches).toContainEqual({ id: "fresh", body: { title: "renamed from title" } });
		expect(container.querySelector(".header-title-editor")).toBeNull();

		await click(container.querySelector("button.title-trigger"));
		await click([...container.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Archive"));
		expect(patches).toContainEqual({ id: "fresh", body: { archived: true } });
	});

	test("archive shelves the row; the rail links to the Archive page, which offers unarchive and delete", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();

		// Delete is unreachable from the rail — the archive page only.
		expect(await rowActions("fresh chat")).not.toContain("Delete");

		await clickRowAction("fresh chat", "Archive");
		expect(patches).toEqual([{ id: "fresh", body: { archived: true } }]);
		// Only the fresh row shelves — the pinned row stays.
		expect(await rowActions("fresh chat")).toEqual([]);
		expect(await rowActions("pinned chat")).toEqual(["Unpin", "Rename", "Archive"]);
		const link = container.querySelector(".rail-archived");
		expect(link?.getAttribute("aria-label")).toBe("Archived chats, 1");

		// The rail holds no archived rows; the link opens the page.
		await click(link);
		expect(container.querySelector("main > header .header-title")?.textContent).toBe("Archive");
		const archiveRows = [...container.querySelectorAll(".archive-table .dt-row")];
		expect(archiveRows.map((r) => r.querySelector(".dt-main")?.childNodes[0]?.textContent)).toEqual(
			["fresh chat"],
		);
		expect([...archiveRows[0]!.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
			"Unarchive",
			"Delete",
		]);

		await click(archiveRows[0]!.querySelector("button"));
		expect(patches).toEqual([
			{ id: "fresh", body: { archived: true } },
			{ id: "fresh", body: { archived: false } },
		]);
		expect(container.querySelector(".archive-table")).toBeNull();
		expect(container.querySelector(".ops .empty")?.textContent).toContain("Nothing archived");
	});

	test("the Archive page filters by title and preview", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		for (const title of ["fresh chat", "pinned chat"]) {
			await clickRowAction(title, "Archive");
		}
		await click(container.querySelector(".rail-archived"));
		const names = () =>
			[...container.querySelectorAll(".archive-table .dt-main")].map(
				(n) => n.childNodes[0]?.textContent,
			);
		expect(names()).toHaveLength(2);
		const input = container.querySelector('input[aria-label="Filter archived chats"]')!;
		await act(async () => {
			(input as HTMLElement).focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
				input,
				"pinned",
			);
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			input.dispatchEvent(
				new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
			);
		});
		expect(names()).toEqual(["pinned chat"]);
	});

	test("archive raises an Undo toast that unshelves the row", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		await clickRowAction("fresh chat", "Archive");
		expect(container.querySelector(".undo-toast")?.textContent).toContain('Archived "fresh chat"');
		expect(await rowActions("fresh chat")).toEqual([]);

		await click(container.querySelector(".undo-action"));
		expect(container.querySelector(".undo-toast")).toBeNull();
		expect(patches).toEqual([
			{ id: "fresh", body: { archived: true } },
			{ id: "fresh", body: { archived: false } },
		]);
		expect(await rowActions("fresh chat")).toEqual(["Pin", "Rename", "Archive"]);
	});

	test("a failed row mutation surfaces an alert naming the action and the row", async () => {
		failPatch = true;
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();

		await clickRowAction("fresh chat", "Pin");
		const alert = container.querySelector('p.error[role="alert"]');
		expect(alert?.textContent).toContain('Couldn\'t pin "fresh chat"');
		expect(alert?.textContent).toContain("db is locked");
		// The list reflects the unchanged server.
		expect(domOrder()).toEqual(["pinned chat", "fresh chat"]);
	});
});

// The rename editor is one field: the input plus the AI-suggest button.
// Focus moving between them keeps it open; leaving the field commits;
// Escape cancels from either. A suggestion belongs to the editing session
// and draft that requested it.
describe("rename editor with the AI button", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let patches: unknown[];
	let suggests: { resolve: (title: string) => void; reject: (msg: string) => void }[];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	beforeEach(() => {
		win = new Window();
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		patches = [];
		suggests = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("Element", win.Element);
		installGlobal("MutationObserver", win.MutationObserver);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			if (url === "/api/app/conversations" && method === "GET") {
				return Promise.resolve(
					jsonResponse({
						conversations: [
							{
								id: "app/solo",
								title: "solo chat",
								preview: "solo preview",
								createdAt: "2026-10-08T00:00:00.000Z",
								updatedAt: "2026-10-09T00:00:00.000Z",
								archivedAt: null,
								pinnedAt: null,
							},
						],
						rolling: { chain: [] },
					}),
				);
			}
			if (url === "/api/app/conversations/solo/suggest-title" && method === "POST") {
				return new Promise<Response>((resolve) => {
					suggests.push({
						resolve: (title) => resolve(jsonResponse({ title })),
						reject: (msg) => resolve(jsonResponse({ error: msg }, 500)),
					});
				});
			}
			if (url.startsWith("/api/app/conversations/") && method === "PATCH") {
				patches.push(JSON.parse(String(init?.body)));
				return Promise.resolve(jsonResponse({}));
			}
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	const input = () => container.querySelector<HTMLInputElement>(".rename-field input");
	const aiButton = () => container.querySelector<HTMLButtonElement>(".rename-ai");

	const openEditor = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		await clickEl(container.querySelector('[role="toolbar"] button[aria-label="Rename"]'));
		await settle();
		expect(input()).not.toBeNull();
	};

	const focusEl = async (el: HTMLElement | null) => {
		await act(async () => {
			el?.focus();
		});
	};

	const type = async (value: string) => {
		const el = input()!;
		await act(async () => {
			// Focus + keyup too — React's text-input fallback needs it in
			// this environment.
			el.focus();
			const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
			setter.call(el, value);
			el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			el.dispatchEvent(
				new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
			);
		});
	};

	const keydown = async (el: Element | null, key: string) => {
		await act(async () => {
			el?.dispatchEvent(
				new win.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event,
			);
		});
		await settle();
	};

	const clickEl = async (el: Element | null) => {
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};

	test("T3: focus moving input→button keeps the editor open; the button activates; leaving commits", async () => {
		await openEditor();
		await type("renamed by hand");
		await focusEl(aiButton());
		await settle();
		expect(input()).not.toBeNull();
		expect(patches).toEqual([]);

		await clickEl(aiButton());
		expect(suggests).toHaveLength(1);

		// Leaving the whole field commits.
		await focusEl(
			win.document.body.appendChild(win.document.createElement("button")) as unknown as HTMLElement,
		);
		await settle();
		expect(input()).toBeNull();
		expect(patches).toEqual([{ title: "renamed by hand" }]);
	});

	test("T3: Escape from the button cancels with no PATCH", async () => {
		await openEditor();
		await type("half typed");
		await focusEl(aiButton());
		await keydown(aiButton(), "Escape");
		expect(input()).toBeNull();
		expect(patches).toEqual([]);
	});

	test("T3: a busy button keeps focus (aria-disabled, not disabled)", async () => {
		await openEditor();
		await focusEl(aiButton());
		await clickEl(aiButton());
		expect(aiButton()!.disabled).toBe(false);
		expect(aiButton()!.getAttribute("aria-disabled")).toBe("true");
		expect((win.document.activeElement as unknown) === (aiButton() as unknown)).toBe(true);
		// A second activation while busy is ignored.
		await clickEl(aiButton());
		expect(suggests).toHaveLength(1);
	});

	test("T4: Escape then reopen — the stale suggestion neither fills the new draft nor steals focus; the new button works", async () => {
		await openEditor();
		await clickEl(aiButton());
		expect(suggests).toHaveLength(1);
		await keydown(input(), "Escape");
		expect(input()).toBeNull();

		await clickEl(container.querySelector('[role="toolbar"] button[aria-label="Rename"]'));
		expect(input()!.value).toBe("solo chat");
		await focusEl(aiButton());
		// Reopened editor is not stuck busy while the stale request is pending.
		expect(aiButton()!.getAttribute("aria-disabled")).toBeNull();
		await clickEl(aiButton());
		expect(suggests).toHaveLength(2);

		await act(async () => {
			suggests[0]!.resolve("stale title");
		});
		await settle();
		expect(input()!.value).toBe("solo chat");
		expect((win.document.activeElement as unknown) === (aiButton() as unknown)).toBe(true);
		// The stale request settling must not clear the live request's busy state.
		expect(aiButton()!.getAttribute("aria-disabled")).toBe("true");

		await act(async () => {
			suggests[1]!.resolve("fresh title");
		});
		await settle();
		expect(input()!.value).toBe("fresh title");
	});

	test("T4: typing while a suggestion is pending keeps the typed text", async () => {
		await openEditor();
		await clickEl(aiButton());
		await type("my own title");
		await act(async () => {
			suggests[0]!.resolve("suggested title");
		});
		await settle();
		expect(input()!.value).toBe("my own title");
	});

	test("T4: the happy path fills the draft and refocuses the input", async () => {
		await openEditor();
		await clickEl(aiButton());
		await act(async () => {
			suggests[0]!.resolve("suggested title");
		});
		await settle();
		expect(input()!.value).toBe("suggested title");
		expect((win.document.activeElement as unknown) === (input() as unknown)).toBe(true);
		await keydown(input(), "Enter");
		expect(patches).toEqual([{ title: "suggested title" }]);
	});

	test("T4: a stale rejection after cancel shows no error", async () => {
		await openEditor();
		await clickEl(aiButton());
		await keydown(input(), "Escape");
		await act(async () => {
			suggests[0]!.reject("model down");
		});
		await settle();
		expect(container.querySelector('p.error[role="alert"]')).toBeNull();
	});
});

// Back/forward is a navigation like any other. An unsaved settings editor
// gets the same question the in-app links ask. Indexed history can undo a
// declined traversal. Without native keys, legacy entries expose no direction:
// retain the draft and warn, rather than overwrite the destination entry.
describe("browser back/forward and the unsaved settings editor", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let conversations: AppConversationList["conversations"] = [];
	let bots: AppConversationList["bots"] = [];
	let rollingChain: AppConversationList["rolling"]["chain"] = [];
	let settings: typeof SETTINGS;
	let savedBodies: ConfigPostBody[] = [];
	// When set, POST /api/app/conversations waits on it — the create is
	// held in flight while the operator navigates.
	let createGate: Promise<void> | null = null;
	let settingsGate: Promise<void> | null = null;
	let conversationListGate: Promise<void> | null = null;
	let releaseConversationList: (() => void) | null = null;
	let settingsReleases: (() => void)[];
	let saveStatus = 200;
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};
	const installDrawerGlobals = () => {
		for (const [name, value] of [
			["HTMLElement", win.HTMLElement],
			["Element", win.Element],
			["Node", win.Node],
			["ShadowRoot", win.ShadowRoot],
			["ResizeObserver", win.ResizeObserver],
			["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
			["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
		] as const) installGlobal(name, value);
	};

	const SETTINGS = parseConfig({
		providers: {
			main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
		},
		model: "main/test",
		operators: [111],
		allowedUsers: [111],
		telegram: { model: "main/test", thinking: "medium" },
	});

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/settings" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		conversations = [];
		bots = [];
		rollingChain = [];
		settings = SETTINGS;
		savedBodies = [];
		createGate = null;
		settingsGate = null;
		conversationListGate = null;
		releaseConversationList = null;
		settingsReleases = [];
		saveStatus = 200;
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		// The restore effect parks the cursor via rAF — must ride the
		// happy-dom realm like the rest of the DOM globals here.
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("Element", win.Element);
		installGlobal("MutationObserver", win.MutationObserver);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
			if (url === "/api/app/conversations" && init?.method === "POST")
				return (createGate ?? Promise.resolve()).then(() =>
					jsonResponse({ id: "app/created", title: null, createdAt: "2026-10-10T00:00:00Z" }),
				);
			if (url === "/api/app/conversations") {
				const snapshot = conversations;
				const gate = conversationListGate;
				if (gate !== null) {
					conversationListGate = null;
					return gate.then(() => jsonResponse({ conversations: snapshot, rolling: { chain: rollingChain }, bots }));
				}
				return Promise.resolve(jsonResponse({ conversations: snapshot, rolling: { chain: rollingChain }, bots }));
			}
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			const conversationMatch = /^\/api\/app\/conversations\/([^/]+)$/.exec(url);
			if (conversationMatch !== null) {
				const id = `app/${decodeURIComponent(conversationMatch[1]!)}`;
				if (init?.method === "DELETE")
					conversations = conversations.filter((conversation) => conversation.id !== id);
				if (init?.method === "PATCH") {
					const patch = body as { archived?: boolean };
					conversations = conversations.map((conversation) =>
						conversation.id !== id
							? conversation
							: {
									...conversation,
									archivedAt: patch.archived ? "2026-10-10T00:00:00Z" : null,
								},
					);
				}
				return Promise.resolve(jsonResponse({ ok: true }));
			}
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			if (url.endsWith("/context"))
				return Promise.resolve(
					jsonResponse({
						model: "main/test",
						input: null,
						output: null,
						cacheRead: null,
						cacheWrite: null,
						cacheHitRate: null,
						avgCacheHitRate: null,
						limit: null,
						pct: null,
						modelLimit: null,
						turns: 0,
						segments: null,
					}),
				);
			if (url.endsWith("/window"))
				return Promise.resolve(
					jsonResponse({
						model: "main/test",
						capturedAt: "2026-10-22T10:00:00.000Z",
						capturedModel: "main/test",
						steps: 1,
						segments: {
							identity: 10,
							environment: 0,
							project: 0,
							agentsMd: 0,
							userMd: 0,
							skills: 0,
							toolDefs: 0,
							history: 20,
							toolResults: 0,
						},
						system: "You are goblin.",
						tools: [],
						messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
						calls: [],
						toolRuns: [],
						runs: [],
						nowMs: Date.parse("2026-10-22T10:00:00.000Z"),
					}),
				);
			if (url === "/api/app/settings" && init?.method === "POST") {
				savedBodies.push(JSON.parse(String(init.body)) as ConfigPostBody);
				if (saveStatus !== 200)
					return Promise.resolve(jsonResponse({ error: `http ${saveStatus}` }, saveStatus));
				return (settingsGate ?? Promise.resolve()).then(() => jsonResponse({ ok: true }));
			}
			if (url === "/api/app/settings")
				return Promise.resolve(
					new Response(
						JSON.stringify({
							config: settings,
							providerKinds: ["openai-compatible", "responses", "openrouter", "codex"],
							searchKinds: ["ddg", "brave", "jina"],
							fetchKinds: ["local", "firecrawl", "jina"],
							transcriptionKinds,
							transcriptionDefaults,
							authDefaults,
							authNames: ["main", "groq"],
							modelCatalog: [],
						}),
						{ headers: { "content-type": "application/json", etag: '"v1"' } },
					),
				);
			if (url.includes("thinking-levels"))
				return Promise.resolve(jsonResponse({ levels: ["off", "low", "medium", "high"] }));
			if (url === "/api/app/memory/status")
				return Promise.resolve(
					jsonResponse({
						state: "healthy",
						detail: "",
						deleting: 0,
						completed: 0,
						blocked: 0,
						dismissed: 0,
						queued: 0,
						lastRecallAt: null,
						lastRecallOk: null,
						topicNote: null,
						blockedDetail: [],
					}),
				);
			if (url.startsWith("/api/app/memory/documents"))
				return Promise.resolve(jsonResponse({ items: [], total: 0, limit: 20, offset: 0 }));
			if (url.startsWith("/api/app/skills/from"))
				return Promise.resolve(
					jsonResponse({
						items: [
							{
								skill: "ci-helper",
								state: "installed",
								pending: false,
								kind: "reviewer",
								firstAt: "2026-10-10T00:00:00Z",
								lastAt: "2026-10-10T00:00:00Z",
							},
						],
					}),
				);
			if (url === "/api/app/programs") return Promise.resolve(jsonResponse({ programs: [] }));
			if (url === "/api/app/approvals")
				return Promise.resolve(jsonResponse({ programs: [], mail: [] }));
			if (url === "/api/app/delegations") return Promise.resolve(jsonResponse({ delegations: [] }));
			if (url === "/api/app/status")
				return Promise.resolve(
					jsonResponse({
						version: "test",
						startedAt: "2026-10-10T00:00:00Z",
						uptimeSec: 1,
						restartHints: [],
						memory: { state: "disabled", detail: "" },
						programs: null,
						delegations: null,
					}),
				);
			return Promise.resolve(
				jsonResponse({
					model: "main/test",
					thinking: "medium",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
	});

	afterEach(async () => {
		releaseConversationList?.();
		for (const r of settingsReleases) r();
		settingsReleases = [];
		settingsGate = null;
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
		installed = [];
	});

	const holdSettingsPost = () => {
		const g = Promise.withResolvers<void>();
		settingsGate = g.promise;
		settingsReleases.push(() => g.resolve());
		return () => {
			g.resolve();
			settingsGate = null;
		};
	};

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (pred()) return;
			await settle();
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const mount = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await waitFor(() => container.querySelector(".settings") !== null, "settings page");
	};
	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			el?.dispatchEvent(
				new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await settle();
	};
	// The invalid edit removes the operator chip — scope chip counts to
	// that editor (the allowed-users editor keeps its fixture chip).
	const operatorChips = (): number =>
		container
			.querySelector('[aria-label="add operator"]')
			?.closest(".frow")
			?.querySelectorAll(".chip").length ?? -1;

	const dirtyTheForm = async () => {
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("Access")),
		);
		// An invalid edit: dropping the last allowed user can never
		// validate, so the autosave can't write it and the editor stays
		// dirty — that's the state the nav guard must still question.
		await click(container.querySelector(".chip button"));
		expect(container.textContent).toContain("unsaved");
	};
	const typeInto = async (el: Element, value: string, proto: object) => {
		await act(async () => {
			const editor = boxView(el);
			if (editor !== undefined) {
				editor.focus();
				let hasChip = false;
				editor.state.doc.descendants((node) => {
					if (node.type.name === "goblinChip") hasChip = true;
				});
				editor.dispatch(
					hasChip
						? editor.state.tr.insertText(value)
						: editor.state.tr.replaceWith(
								1,
								editor.state.doc.content.size - 1,
								value === "" ? [] : editor.state.schema.text(value),
							),
				);
			} else {
				(el as HTMLElement).focus();
				Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
				el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				el.dispatchEvent(
					new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
				);
			}
		});
		await settle();
	};
	// The browser has already moved to `path`; popstate is what it delivers.
	const browserGoesTo = async (path: string) => {
		await act(async () => {
			win.history.replaceState(null, "", path);
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
	};
	// The leave/delete asks are sheets in the app chrome now — answering
	// one is a click on its buttons, the way the operator does it. A
	// decline replays the traversal restore before settling.
	const answerConfirm = async (ok: boolean) => {
		await act(async () => {
			clickConfirm(container, ok);
		});
		await settle();
	};

	const openPage = async (page: DesktopPage) => openDesktopPage(container, click, page);
	const traverse = async (direction: "back" | "forward") => {
		await act(async () => {
			win.history[direction]();
			await new Promise((r) => setTimeout(r, 30));
		});
		await settle();
	};

	const seedConversation = (archived = false) => {
		conversations = [
			{
				id: "app/fixture",
				title: "fixture chat",
				preview: "fixture",
				createdAt: "2026-10-10T00:00:00Z",
				updatedAt: "2026-10-10T00:00:00Z",
				archivedAt: archived ? "2026-10-10T00:00:00Z" : null,
				pinnedAt: null,
				projectId: null,
				parentId: null,
				newReply: null,
				busy: false,
			},
		];
	};
	const selectFixture = async (archived = false) => {
		if (archived) {
			await click(container.querySelector(".rail-archived"));
			await click(container.querySelector(".archive-table a.dt-main"));
		} else await click(container.querySelector('.conv-main[href="/app/c/fixture"]'));
		expect(win.location.pathname).toBe("/app/c/fixture");
	};
	// Archive is a rail row action; Delete lives on the Archive page.
	const chatTool = async (label: string) => {
		await click(container.querySelector('main > header button[aria-label="Chat tools"]'));
		await click([...container.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === label));
	};
	const clickRowAction = async (action: "Archive" | "Delete") => {
		if (action === "Archive") {
			await click(container.querySelector('[role="toolbar"] button[aria-label="Archive"]'));
		} else {
			await click(
				[...container.querySelectorAll(".archive-table button")].find((b) => b.textContent === "Delete"),
			);
		}
	};
	// Delete is held back for the undo window; closing the toast makes it
	// final, so the helper does that to reach the settled state.
	const removeFixture = async (action: "Archive" | "Delete") => {
		await clickRowAction(action);
		if (action === "Delete") {
			await answerConfirm(true);
			await click(container.querySelector(".undo-close"));
		}
	};

	test("the chat header opens the thread-sources sheet for the open conversation", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		await chatTool("From this thread");
		await settle();
		const dialog = container.querySelector('[role="dialog"]');
		const titleId = dialog?.getAttribute("aria-labelledby") ?? "";
		expect(container.ownerDocument.getElementById(titleId)?.textContent).toStartWith("From this thread");
		expect(dialog?.textContent).toContain("ci-helper");
		expect(dialog?.textContent).toContain("Retained exchanges");
		await click(dialog?.querySelector(".msheet-head button"));
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});

	test("Review on a parked draft in the thread-sources sheet opens that draft", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		const base = globalThis.fetch;
		const posted: string[] = [];
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if ((init?.method ?? "GET") !== "GET") posted.push(url);
			if (url.startsWith("/api/app/skills/from"))
				return Promise.resolve(
					jsonResponse({
						items: [
							{
								skill: "triage",
								state: "proposed",
								pending: true,
								fingerprint: "shown-draft",
								kind: "reviewer",
								firstAt: "2026-10-10T00:00:00Z",
								lastAt: "2026-10-10T00:00:00Z",
							},
						],
					}),
				);
			if (url === "/api/app/skills")
				return Promise.resolve(
					jsonResponse({
						skills: [],
						usage: [],
						proposed: [{ name: "triage", files: [], diff: { kind: "new", files: [], unchanged: [] } }],
					}),
				);
			return base(input, init);
		}) as typeof fetch;
		await chatTool("From this thread");
		await settle();
		await click(
			[...container.querySelectorAll('[role="dialog"] a')].find((a) => a.textContent === "Review"),
		);
		await waitFor(() => container.querySelector(".skill-proposal") !== null, "the draft card");
		await settle();
		expect(win.location.pathname).toBe("/app/skills");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(
			(win.document.activeElement as unknown) === (container.querySelector(".skill-proposal") as unknown),
		).toBe(true);
		expect(posted.filter((url) => url.includes("skills"))).toEqual([]);
	});

	test("Escape on the thread-sources sheet puts focus back on Chat tools", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		const tools = container.querySelector<HTMLElement>('main > header button[aria-label="Chat tools"]');
		await chatTool("From this thread");
		await settle();
		expect(container.querySelector('[role="dialog"]')).not.toBeNull();
		const focused = win.document.activeElement;
		expect(
			focused !== null &&
				container.querySelector('[role="dialog"]')?.contains(focused as unknown as Node) === true,
		).toBe(true);
		await act(async () => {
			(focused as unknown as EventTarget | null)?.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect((win.document.activeElement as unknown) === (tools as unknown)).toBe(true);
	});

	test("subagents stay out of the chat list and their header links back to the parent", async () => {
		seedConversation();
		conversations.push({
			...conversations[0]!,
			id: "app/child",
			title: "child chat",
			parentId: "app/fixture",
		});
		await mount();
		const parent = container.querySelector(".conv-main[href='/app/c/fixture']");
		expect(parent).not.toBeNull();
		expect(container.querySelector(".home-kids")).toBeNull();
		expect(container.querySelector(".conv-main[href='/app/c/child']")).toBeNull();
		await click(parent);
		await settle();
		await browserGoesTo("/app/c/child");
		const parentLink = container.querySelector("main > header .header-parent");
		expect(parentLink?.textContent).toContain("fixture chat");
		const modified = new win.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
		await act(async () => void parentLink?.dispatchEvent(modified as unknown as Event));
		expect(modified.defaultPrevented).toBe(false);
		await settle();
		expect(container.querySelector("main > header .header-parent")).not.toBeNull();
		await click(parentLink);
		expect(win.location.pathname).toBe("/app/c/fixture");
	});

	test("an archived subagent stays off the Archive page and its count", async () => {
		seedConversation();
		conversations[0]!.archivedAt = "2026-11-25T00:00:00Z";
		conversations.push({
			...conversations[0]!,
			id: "app/child",
			title: "child chat",
			parentId: "app/fixture",
		});
		await mount();
		expect(container.querySelector(".rail-archived")?.getAttribute("aria-label")).toBe("Archived chats, 1");
		await click(container.querySelector(".rail-archived"));
		expect(container.querySelector(".archive-table a[href='/app/c/fixture']")).not.toBeNull();
		expect(container.querySelector(".archive-table a[href='/app/c/child']")).toBeNull();
	});

	test("Back to Settings closes thread sources and Forward does not reopen them", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		await chatTool("From this thread");
		expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Retained exchanges");

		await traverse("back");
		expect(win.location.pathname).toBe("/app/settings");
		expect(container.querySelector(".settings")).not.toBeNull();
		expect(container.querySelector('[role="dialog"]')).toBeNull();

		await traverse("forward");
		expect(win.location.pathname).toBe("/app/c/fixture");
		expect(container.querySelector(".chat")).not.toBeNull();
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});

	test("the context-window tool opens /app/c/<id>/window and Back returns to the chat", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		await chatTool("Context window");
		await settle();
		expect(win.location.pathname).toBe("/app/c/fixture/window");
		expect(container.querySelector(".ops")?.textContent).toContain("You are goblin.");
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Trajectory"),
		);
		expect(container.querySelector('[data-slot="tabs-panel"]')?.textContent).toContain("Model calls");

		await traverse("back");
		await settle();
		expect(win.location.pathname).toBe("/app/c/fixture");
		expect(container.querySelector(".chat")).not.toBeNull();
	});

	test("repeated conversation and empty-chat selection do not add history entries", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		const selectedState = win.history.state;
		const selectedLength = win.history.length;
		await selectFixture();
		expect(win.history.state).toEqual(selectedState);
		expect(win.history.length).toBe(selectedLength);

		// The remembered id is not a reason to skip leaving an operator page.
		await openPage("Archive");
		await selectFixture();
		expect(container.querySelector(".chat")).not.toBeNull();
		const newChat = () =>
			click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="New side chat"]'));
		await newChat();
		const emptyState = win.history.state;
		const emptyLength = win.history.length;
		await newChat();
		expect(win.location.pathname).toBe("/app/");
		expect(win.history.state).toEqual(emptyState);
		expect(win.history.length).toBe(emptyLength);
	});

	test("the conversation row is a real link: plain clicks stay in-app, modified clicks fall through", async () => {
		seedConversation();
		await mount();
		const main = container.querySelector('.conv-main[href="/app/c/fixture"]');
		// A declared href is what gives the browser its new-tab, middle-click,
		// context-menu, and URL-preview affordances; no target, or a plain
		// click would open a new tab too.
		expect(main?.tagName).toBe("A");
		expect(main?.getAttribute("href")).toBe("/app/c/fixture");
		expect(main?.getAttribute("target")).toBeNull();

		const plain = new win.MouseEvent("click", { bubbles: true, cancelable: true });
		await act(async () => {
			main?.dispatchEvent(plain as unknown as Event);
		});
		await settle();
		expect(plain.defaultPrevented).toBe(true);
		expect(win.location.pathname).toBe("/app/c/fixture");

		// A modifier click must not be intercepted — the browser owns it.
		const ctrl = new win.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
		await act(async () => {
			container.querySelector('.conv-main[href="/app/c/fixture"]')?.dispatchEvent(ctrl as unknown as Event);
		});
		await settle();
		expect(ctrl.defaultPrevented).toBe(false);
	});

	for (const label of [
		"Settings",
		"Memory",
		"Delegations",
		"Programs",
		"Status",
		"dirty Settings",
	] as const) {
		test(`Archive of the remembered conversation preserves ${label} without a discard prompt`, async () => {
			seedConversation();
			await mount();
			await selectFixture();
			await openPage(label === "dirty Settings" ? "Settings" : label);
			if (label === "dirty Settings") await dirtyTheForm();
			const page = container.querySelector("main > header .header-title")?.textContent;
			const path = win.location.pathname;
			const state = win.history.state;
			const length = win.history.length;
			const editor = container.querySelector(".settings");

			await removeFixture("Archive");

			expect(win.location.pathname).toBe(path);
			expect(win.history.state).toEqual(state);
			expect(win.history.length).toBe(length);
			expect(container.querySelector("main > header .header-title")?.textContent).toBe(page);
			expect(container.querySelector(".settings")).toBe(editor);
			expect(confirmSheet(container)).toBeNull();
			if (label === "dirty Settings") {
				expect(container.textContent).toContain("unsaved");
				expect(operatorChips()).toBe(0);
			}
			expect(conversations[0]?.archivedAt).not.toBeNull();
			expect(container.querySelector(".rail-archived")?.getAttribute("aria-label")).toBe("Archived chats, 1");
			expect(container.querySelector(".conv:not(.rolling-row)")).toBeNull();
		});
	}
	test("Archive of the open conversation still goes to empty chat", async () => {
		seedConversation();
		await mount();
		await selectFixture();
		await removeFixture("Archive");
		expect(win.location.pathname).toBe("/app/");
		expect(container.querySelector(".chat")?.textContent).toContain("Pick a conversation");
		expect(container.querySelector("header .header-title")).toBeNull();
	});

	test("Delete of the remembered conversation from the Archive page keeps the page and forgets the chat", async () => {
		seedConversation(true);
		await mount();
		await selectFixture(true);
		await openPage("Settings");
		await click(container.querySelector(".rail-archived"));
		expect(win.location.pathname).toBe("/app/archive");
		await removeFixture("Delete");
		expect(win.location.pathname).toBe("/app/archive");
		expect(conversations).toEqual([]);
		expect(container.querySelector(".ops .empty")?.textContent).toContain("Nothing archived");
	});

	test("Delete hides the row at once but only sends DELETE when the toast settles", async () => {
		seedConversation(true);
		await mount();
		await click(container.querySelector(".rail-archived"));
		await clickRowAction("Delete");
		expect(confirmText(container)).toBe('Delete "fixture chat"?');
		await answerConfirm(true);
		expect(container.querySelector(".undo-toast")?.textContent).toContain('Deleted "fixture chat"');
		expect(container.querySelector(".archive-table .dt-row")).toBeNull();
		// Still on the server until the toast settles.
		expect(conversations).not.toEqual([]);

		await click(container.querySelector(".undo-close"));
		expect(conversations).toEqual([]);
	});

	test("a reopened chat is closed when its held delete lands", async () => {
		seedConversation(true);
		await mount();
		await click(container.querySelector(".rail-archived"));
		await clickRowAction("Delete");
		await answerConfirm(true);
		// Reopen it inside the undo window, the way history or search can.
		await act(async () => {
			win.history.pushState(null, "", "/app/c/fixture");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await click(container.querySelector(".undo-close"));
		expect(conversations).toEqual([]);
		expect(container.querySelector(".chat")?.textContent).toContain("Pick a conversation");
	});

	test("a stale list refresh cannot restore a deleted row or reopen its chat", async () => {
		seedConversation(true);
		conversations.push({
			id: "app/other",
			title: "other archived chat",
			preview: "other",
			createdAt: "2026-10-10T00:00:00Z",
			updatedAt: "2026-10-10T00:00:00Z",
			archivedAt: "2026-10-10T00:00:00Z",
			pinnedAt: null,
			projectId: null,
			parentId: null,
			newReply: null,
			busy: false,
		});
		await mount();
		await click(container.querySelector(".rail-archived"));
		await clickRowAction("Delete");
		await answerConfirm(true);
		let release!: () => void;
		conversationListGate = new Promise<void>((resolve) => {
			release = resolve;
			releaseConversationList = resolve;
		});
		const otherRow = [...container.querySelectorAll(".archive-table .dt-row")].find((row) =>
			row.textContent?.includes("other archived chat"),
		);
		expect(otherRow).not.toBeNull();
		expect(otherRow?.querySelector("button")?.textContent).toBe("Unarchive");
		await click(otherRow?.querySelector("button"));
		// Unarchive starts a list refresh with the still-live server snapshot.
		expect(conversations.find((conversation) => conversation.id === "app/other")?.archivedAt).toBeNull();
		await waitFor(() => conversationListGate === null, "stale list GET");
		await act(async () => {
			win.history.pushState(null, "", "/app/c/fixture");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await click(container.querySelector(".undo-close"));
		expect(conversations.map((conversation) => conversation.id)).toEqual(["app/other"]);
		expect(container.querySelector(".chat")?.textContent).toContain("Pick a conversation");
		// The old GET resolves last with a snapshot that still contains the
		// deleted chat. Its request sequence must not restore that row.
		release();
		releaseConversationList = null;
		await settle();
		expect(container.querySelector(".archive-table .dt-row")).toBeNull();
		expect(container.textContent).not.toContain("fixture chat");
		expect(container.querySelector(".chat")?.textContent).toContain("Pick a conversation");
		// The rail renders the client's list state. The other chat is active
		// in both snapshots; the stale one also still holds the deleted chat,
		// which would come back as the rail's one archived row.
		expect(container.textContent).toContain("other archived chat");
		expect(container.querySelector(".rail-archived")?.getAttribute("aria-label")).toBe("Archived chats");
	});

	test("a declined confirm neither hides the row nor raises a toast", async () => {
		seedConversation(true);
		await mount();
		await click(container.querySelector(".rail-archived"));
		await clickRowAction("Delete");
		await answerConfirm(false);
		expect(container.querySelector(".undo-toast")).toBeNull();
		expect(container.querySelector(".archive-table .dt-row")).not.toBeNull();
	});

	test("Undo after Delete restores the row and never sends DELETE", async () => {
		seedConversation(true);
		await mount();
		await click(container.querySelector(".rail-archived"));
		await clickRowAction("Delete");
		await answerConfirm(true);
		await click(container.querySelector(".undo-action"));
		expect(container.querySelector(".undo-toast")).toBeNull();
		expect(container.querySelector(".archive-table .dt-row")).not.toBeNull();
		expect(conversations).not.toEqual([]);
	});

	test("removing a chain entry drops its key record from the saved body", async () => {
		settings = parseConfig({
			...SETTINGS,
			search: [
				{ kind: "brave", auth: "search-key" },
				{ kind: "jina", auth: "search-fallback" },
			],
			fetch: [
				{ kind: "firecrawl", auth: "fetch-key" },
				{ kind: "jina", auth: "fetch-fallback" },
			],
		});
		await mount();
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("Web")),
		);
		const cards = () => [...container.querySelectorAll(".chain-card")];
		// No per-row record-name inputs — a service swap is remove + add.
		expect(container.querySelector('input[aria-label*="secret name"]')).toBeNull();
		// brave · jina | firecrawl · jina — the first removal shifts the
		// rest up, so firecrawl is then index 1.
		await click(cards()[0]!.querySelector('[aria-label="remove"]'));
		await click(cards()[1]!.querySelector('[aria-label="remove"]'));
		await waitFor(() => savedBodies.length > 0, "the removals to write");
		expect(savedBodies.at(-1)?.search).toEqual([{ kind: "jina", auth: "search-fallback" }]);
		expect(savedBodies.at(-1)?.fetch).toEqual([{ kind: "jina", auth: "fetch-fallback" }]);
	});

	test("a valid edit writes itself — no Save click needed", async () => {
		await mount();
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("System")),
		);
		await click(
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			),
		);
		await waitFor(() => savedBodies.length > 0, "settings to write themselves");
		expect(savedBodies.at(-1)?.logLevel).toBe("debug");
		expect(container.textContent).not.toContain("unsaved");
	});

	const openProviders = async () => {
		await click(
			[...container.querySelectorAll("button.idx")].find((b) =>
				b.textContent?.includes("Accounts & keys"),
			),
		);
		expect(container.querySelector(".chain-card")).not.toBeNull();
		// The service fields live behind the row's Edit disclosure.
		await click(container.querySelector('[aria-label="edit main"]'));
	};
	const nameInput = () =>
		container.querySelector('.chain-card input[aria-label="service name"]') as HTMLInputElement;
	const renameProviderCard = async (name: string) => {
		await typeInto(nameInput(), name, win.HTMLInputElement.prototype);
		await act(async () => {
			nameInput().dispatchEvent(
				new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event,
			);
		});
		await settle();
	};

	test("a provider added with no key materializes its record name — a rename can't re-point it", async () => {
		await mount();
		await openProviders();
		// Rename the existing service — its stored record name is kept
		// verbatim in the body, not re-derived from the new name.
		await renameProviderCard("primary");
		await waitFor(() => savedBodies.length > 0, "the rename save");
		expect(savedBodies.at(-1)?.providers["primary"]).toEqual({
			kind: "openai-compatible",
			baseUrl: "https://api.example.test",
			auth: "fixture",
		});
		expect(savedBodies.at(-1)?.providers["main"]).toBeUndefined();
		expect(savedBodies.at(-1)?.model).toBe("primary/test");
		expect(savedBodies.at(-1)?.telegram.model).toBe("primary/test");
		// A custom endpoint added without a key materializes its own name.
		await click(
			[...container.querySelectorAll("button")].find(
				(b) => b.textContent === "+ Add model service",
			),
		);
		await act(async () => {
			const sel = container.querySelector(
				'select[aria-label="add a service"]',
			) as HTMLSelectElement;
			sel.value = "__custom";
			sel.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await typeInto(
			container.querySelector('input[aria-label="custom base url"]')!,
			"https://custom.test/v1",
			win.HTMLInputElement.prototype,
		);
		await typeInto(
			container.querySelector('input[aria-label="service name"]:not([value="primary"])') ??
				[...container.querySelectorAll('input[aria-label="service name"]')].at(-1)!,
			"custom-svc",
			win.HTMLInputElement.prototype,
		);
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Add service"),
		);
		await waitFor(() => savedBodies.length > 1, "the add save");
		expect(savedBodies.at(-1)?.providers["custom-svc"]).toEqual({
			kind: "openai-compatible",
			baseUrl: "https://custom.test/v1",
			auth: "custom-svc",
		});
	});

	test("edits that land under a held settings ack survive it — rename keeps the record, later edits win", async () => {
		await mount();
		await openProviders();
		let release = holdSettingsPost();
		await typeInto(nameInput(), "primary", win.HTMLInputElement.prototype);
		await act(async () => {
			nameInput().dispatchEvent(
				new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event,
			);
		});
		await waitFor(() => savedBodies.length > 0, "the held rename save");
		// While the ack is held, a protocol change edits the same provider.
		await act(async () => {
			const select = container.querySelector(
				'.chain-card select[aria-label="protocol"]',
			) as HTMLSelectElement;
			select.value = "responses";
			select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await settle();
		release();
		await waitFor(() => savedBodies.length > 1, "the kind-change save");
		expect(
			(container.querySelector('.chain-card select[aria-label="protocol"]') as HTMLSelectElement)
				.value,
		).toBe("responses");
		// The protocol switch dropped the explicit record — a blank auth
		// materializes to the provider's own name.
		expect(savedBodies.at(-1)?.providers["primary"]).toEqual({
			kind: "responses",
			baseUrl: "https://api.example.test",
			auth: "primary",
		});
	}, 30_000);

	test("a conflicted save offers no retry — only a transient failure does", async () => {
		saveStatus = 409;
		await mount();
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("System")),
		);
		const level = (name: string) =>
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === name,
			);
		const retry = () =>
			[...container.querySelectorAll(".savebar button")].find((b) => b.textContent === "Retry");
		await click(level("debug"));
		await waitFor(() => savedBodies.length > 0, "the edit to post");
		await waitFor(
			() => container.textContent?.includes("reload the page") === true,
			"the conflict notice",
		);
		// The notice itself says only a reload fixes it — a retry button
		// here would re-run the same stale-etag write and fail again.
		expect(retry()).toBeUndefined();
		// A transient failure keeps the affordance.
		saveStatus = 500;
		await click(level("warn"));
		await waitFor(() => savedBodies.length > 1, "the second edit to post");
		await waitFor(() => retry() !== undefined, "the retry button");
		saveStatus = 200;
		await click(retry());
		await waitFor(() => savedBodies.length > 2, "the retry to post");
		expect(savedBodies.at(-1)?.logLevel).toBe("warn");
		await waitFor(() => container.textContent?.includes("Saved") === true, "the saved notice");
		expect(container.textContent).not.toContain("unsaved");
	});

	test("an invalid edit cannot write itself — it stays unsaved with the reason", async () => {
		await mount();
		await dirtyTheForm();
		for (let i = 0; i < 40; i++) await settle();
		expect(savedBodies).toHaveLength(0);
		expect(container.textContent).toContain("unsaved");
		expect(container.textContent).toContain(
			"Operators must keep at least one Telegram id while Telegram is enabled.",
		);
	});

	test("publicUrl is read-only and round-trips unchanged — there is no Save button", async () => {
		settings = parseConfig({ ...SETTINGS, publicUrl: "https://g.example.ts.net" });
		await mount();
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("System")),
		);
		// Displayed, not editable — no input carries the value.
		expect(container.textContent).toContain("https://g.example.ts.net");
		expect(container.querySelector(".savebar-save")).toBeNull();
		expect(
			[...container.querySelectorAll("input")].find((i) => i.value === "https://g.example.ts.net"),
		).toBeUndefined();
		// An ordinary edit saves the draft with publicUrl untouched.
		await click(
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			),
		);
		await waitFor(() => savedBodies.length > 0, "the autosave");
		expect(savedBodies.at(-1)?.publicUrl).toBe("https://g.example.ts.net");
	});

	test("a create resolving after navigation to dirty Settings is dropped — no silent close", async () => {
		win.history.replaceState(LIST_ENTRY, "", "/app/");
		let releaseCreate!: () => void;
		createGate = new Promise<void>((r) => (releaseCreate = r));
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await waitFor(() => container.querySelector("form.composer") !== null, "the composer");
		const composer = container.querySelector("form.composer")!;
		await typeInto(composer.querySelector(".message-box")!, "hello", win.HTMLTextAreaElement.prototype);
		await act(async () => {
			composer.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		// The create is still in flight — the operator opens Settings
		// (that navigation is what fences the pending send) and dirties
		// the editor.
		await openPage("Settings");
		await dirtyTheForm();
		await act(async () => releaseCreate());
		await settle();
		// The stale success never reached select(): Settings stays open,
		// the guard was never asked, the draft survives.
		expect(win.location.pathname).toBe("/app/settings");
		expect(container.querySelector(".settings")).not.toBeNull();
		expect(confirmSheet(container)).toBeNull();
		expect(container.textContent).toContain("unsaved");
		expect(operatorChips()).toBe(0);
	});

	test("a start fenced by navigation hands the composer its input back", async () => {
		win.history.replaceState(LIST_ENTRY, "", "/app/");
		let releaseCreate!: () => void;
		createGate = new Promise<void>((r) => (releaseCreate = r));
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await waitFor(() => container.querySelector("form.composer") !== null, "the composer");
		await typeInto(
			container.querySelector("form.composer .message-box")!,
			"hello",
			win.HTMLTextAreaElement.prototype,
		);
		await act(async () => {
			container
				.querySelector("form.composer")!
				.dispatchEvent(
					new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
				);
		});
		await settle();
		// The create is still in flight — the operator opens Settings,
		// and that navigation is what fences the pending send.
		await openPage("Settings");
		await act(async () => releaseCreate());
		await settle();
		// No alert — deliberately: the fenced path sets no failure. The
		// input must not be gone with it: back on the empty state the
		// composer holds the cleared text, exactly once.
		expect(container.textContent).not.toContain("Couldn't start a conversation");
		const newChat = () =>
			click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="New side chat"]'));
		await newChat();
		await waitFor(() => container.querySelector("form.composer") !== null, "the composer again");
		const restored = container.querySelector("form.composer .message-box")! as HTMLElement;
		expect(composerText()).toBe("hello");
		// Away and back — the one-shot restore must not replay (its
		// delivery above was consumed), but the durable draft is a
		// different mechanism: the fenced text survives navigation and
		// remount until sent or typed over. It can only come from
		// storage — the restore record is gone.
		await openPage("Settings");
		await newChat();
		await waitFor(() => container.querySelector("form.composer") !== null, "the composer third");
		expect(composerText()).toBe(
			"hello",
		);
	});

	for (const direction of ["back", "forward"] as const) {
		test(`declining real browser ${direction} preserves the history stack and draft`, async () => {
			await mount();
			await openPage("Archive");
			if (direction === "back") {
				await openPage("Settings");
			} else {
				await traverse("back");
			}
			await dirtyTheForm();
			const entries = win.history.length;

			await traverse(direction);
			expect(confirmSheet(container)).not.toBeNull();
			await answerConfirm(false);
			expect(win.location.pathname).toBe("/app/settings");
			expect(win.history.length).toBe(entries);
			expect(container.textContent).toContain("unsaved");
			expect(operatorChips()).toBe(0);

			await traverse(direction);
			await answerConfirm(true);
			expect(win.location.pathname).toBe("/app/archive");
			expect(container.querySelector(".settings")).toBeNull();
			await traverse(direction === "back" ? "forward" : "back");
			expect(win.location.pathname).toBe("/app/settings");
			expect(container.querySelector(".settings")).not.toBeNull();
		});
	}

	for (const direction of ["back", "forward"] as const) {
		test(`without native navigation, legacy ${direction} preserves the draft and destination and warns`, async () => {
			if (direction === "back") {
				win.history.replaceState({ legacy: "memory" }, "", "/app/memory");
				win.history.pushState({ legacy: "settings" }, "", "/app/settings");
				await mount();
			} else {
				// happy-dom's replaceState truncates forward history. Seed
				// the unmarked destination after the initial mount instead.
				await mount();
				win.history.pushState({ legacy: "memory" }, "", "/app/memory");
				await traverse("back");
			}
			await dirtyTheForm();

			await traverse(direction);
			expect(confirmSheet(container)).not.toBeNull();
			await answerConfirm(false);
			expect(container.querySelector(".settings")).not.toBeNull();
			expect(container.textContent).toContain("unsaved");
			expect(container.querySelector('[role="alert"]')?.textContent).toContain(
				"cannot restore an older history entry",
			);
			expect(win.location.pathname).toBe("/app/memory");
			expect(win.history.state).toEqual({ legacy: "memory" });

			await traverse(direction === "back" ? "forward" : "back");
			await traverse(direction);
			await answerConfirm(true);
			expect(container.querySelector(".settings")).toBeNull();
			expect(win.location.pathname).toBe("/app/memory");
		});
	}

	test("leaving the document warns only when the settings editor is dirty", async () => {
		await mount();
		const clean = new win.Event("beforeunload", { cancelable: true });
		win.dispatchEvent(clean);
		expect(clean.defaultPrevented).toBe(false);
		await dirtyTheForm();
		const dirty = new win.Event("beforeunload", { cancelable: true });
		win.dispatchEvent(dirty);
		expect(dirty.defaultPrevented).toBe(true);
		await openPage("Archive");
		await answerConfirm(true);
		const afterLeaving = new win.Event("beforeunload", { cancelable: true });
		win.dispatchEvent(afterLeaving);
		expect(afterLeaving.defaultPrevented).toBe(false);
	});

	test("an accepted legacy gap breaks index continuity instead of guessing a restoration distance", async () => {
		await mount();
		await openPage("Archive");
		const archiveState = win.history.state;
		win.history.pushState({ legacy: true }, "", "/app/memory");
		await traverse("back");
		await traverse("forward");
		await openPage("Settings");
		await dirtyTheForm();
		await act(async () => {
			win.history.go(-2);
			await new Promise((r) => setTimeout(r, 30));
		});
		await settle();
		expect(confirmSheet(container)).not.toBeNull();
		await answerConfirm(false);
		expect(container.textContent).toContain("unsaved");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"cannot restore an older history entry",
		);
		expect(win.history.state).toEqual(archiveState);
		await act(async () => {
			win.history.go(2);
			await new Promise((r) => setTimeout(r, 30));
		});
		expect(win.location.pathname).toBe("/app/settings");
		expect(operatorChips()).toBe(0);
	});

	test("Back into the conversation list also asks while the editor is dirty", async () => {
		await mount();
		await dirtyTheForm();
		await browserGoesTo("/app/");
		expect(confirmSheet(container)).not.toBeNull();
		await answerConfirm(false);
		expect(container.querySelector(".settings")).not.toBeNull();
	});

	test("pushing after a declined legacy traversal starts a new segment at the browser's actual position", async () => {
		await mount();
		win.history.pushState({ legacy: "memory" }, "", "/app/memory");
		await traverse("back");
		await dirtyTheForm();
		await traverse("forward");
		await answerConfirm(false);
		await openPage("Archive");
		await answerConfirm(true);
		const archiveState = win.history.state;
		await openPage("Settings");
		await dirtyTheForm();
		await act(async () => {
			win.history.go(-3);
			await new Promise((r) => setTimeout(r, 30));
		});
		await settle();
		expect(win.location.pathname).toBe("/app/settings");
		await act(async () => {
			win.history.go(2);
			await new Promise((r) => setTimeout(r, 30));
		});
		await settle();
		expect(confirmSheet(container)).not.toBeNull();
		await answerConfirm(false);
		expect(win.history.state).toEqual(archiveState);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"cannot restore an older history entry",
		);
		expect(operatorChips()).toBe(0);
	});

	test("Back twice under the leave sheet, then Discard, lands on the last target", async () => {
		await mount();
		await dirtyTheForm();
		await browserGoesTo("/app/memory");
		await browserGoesTo("/app/archive");
		await answerConfirm(true);
		expect(confirmSheet(container)).toBeNull();
		expect(container.querySelector("main > header .header-title")?.textContent).toBe("Archive");
		expect(container.querySelector(".settings")).toBeNull();
	});

	for (const always of [false, true]) {
		test(`a share keeps waiting when unsaved settings are kept (always to Little Goblin: ${always})`, async () => {
			installDrawerGlobals();
			if (always) win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "true");
			let onShare: (() => void) | null = null;
			let takes = 0;
			Reflect.set(win, "Capacitor", {
				Plugins: {
					GoblinShare: {
						addListener(_event: string, callback: () => void) {
							onShare = callback;
							return { remove: async () => {} };
						},
						async take() {
							takes++;
							return takes === 1
								? { share: null }
								: { share: { text: "held share", subject: null, files: [] } };
						},
					},
				},
			});
			await mount();
			await dirtyTheForm();
			await act(async () => onShare!());
			await settle();
			const toGoblin = () => click([...container.querySelectorAll(".send-to-actions button")].find(
				(button) => button.textContent === "Little Goblin",
			));
			if (!always) await toGoblin();
			expect(confirmSheet(container)).not.toBeNull();
			await answerConfirm(false);
			expect(win.location.pathname).toBe("/app/settings");
			expect(container.querySelector(".send-to-sheet")?.textContent).toContain("held share");
			await toGoblin();
			await answerConfirm(true);
			await waitFor(() => composerText() === "held share", "the share in the composer");
			expect(container.querySelector(".send-to-sheet")).toBeNull();
		});
	}

	test("Back from a clean editor needs no question", async () => {
		await mount();
		await browserGoesTo("/app/memory");
		expect(confirmSheet(container)).toBeNull();
		expect(container.querySelector(".settings")).toBeNull();
	});

	test("a shared item opens Little Goblin with a draft after the operator picks it", async () => {
		installDrawerGlobals();
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					async addListener() {
						return { async remove() {} };
					},
					async take() {
						return { share: { text: "shared text", subject: null, files: [] } };
					},
				},
			},
		});
		await mount();
		await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
		expect(container.querySelector(".send-to-sheet")?.textContent).toContain("shared text");
		await click([...container.querySelectorAll(".send-to-actions button")].find((button) =>
			button.textContent === "Little Goblin",
		));
		await waitFor(() => composerText() === "shared text", "shared composer draft");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".send-to-sheet")).toBeNull();
	});

	for (const choice of ["a pick", "Escape"]) {
		test(`the automatic reload waits while a share is pending, then runs after ${choice}`, async () => {
			installDrawerGlobals();
			Reflect.set(win, "Capacitor", {
				Plugins: {
					GoblinShare: {
						addListener: () => ({ remove: async () => {} }),
						take: async () => ({ share: { text: "shared text", subject: null, files: [] } }),
					},
				},
			});
			await mount();
			await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
			let reloads = 0;
			whenNothingHeld(() => {
				reloads++;
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 700));
			});
			expect(reloads).toBe(0);
			if (choice === "Escape")
				await act(async () => {
					win.document.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				});
			else await click([...container.querySelectorAll(".send-to-actions button")].find((button) =>
				button.textContent === "Little Goblin",
			));
			await waitFor(() => reloads === 1, "the reload after the share");
			expect(composerText()).toBe(choice === "Escape" ? "" : "shared text");
		});
	}

	test("an empty native take result shows no unreadable alert or share sheet", async () => {
		installDrawerGlobals();
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener() {
						return { remove: async () => {} };
					},
					async take() {
						return {};
					},
				},
			},
		});
		await mount();
		expect(container.querySelector(".share-error")).toBeNull();
		expect(container.querySelector(".send-to-sheet")).toBeNull();
	});

	test("the share preview uses the subject when the share has no text", async () => {
		installDrawerGlobals();
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener() {
						return { remove: async () => {} };
					},
					async take() {
						return { share: { text: null, subject: "Subject preview", files: [] } };
					},
				},
			},
		});
		await mount();
		await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
		expect(container.querySelector(".send-to-preview")?.textContent).toContain("Subject preview");
	});

	test("the share sheet refreshes the always-share setting changed in Settings", async () => {
		installDrawerGlobals();
		win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "true");
		let onShare: (() => void) | null = null;
		let takeCount = 0;
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener(_event: string, callback: () => void) {
						onShare = callback;
						return { remove: async () => {} };
					},
					async take() {
						takeCount++;
						return takeCount === 1
							? { share: null }
							: { share: { text: "new share", subject: null, files: [] } };
					},
				},
			},
		});
		await mount();
		win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "false");
		await act(async () => (onShare as (() => void) | null)?.());
		await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
		expect(container.querySelector('[aria-label="Always share to Little Goblin"]')?.getAttribute("aria-pressed"))
			.toBe("false");
	});

	test("a Little Goblin share from an older rolling chat opens the latest chat", async () => {
		installDrawerGlobals();
		const chat = (id: string, title: string, updatedAt: string) => ({
			id,
			title,
			preview: title,
			createdAt: updatedAt,
			updatedAt,
			archivedAt: null,
			pinnedAt: null,
			projectId: null,
			parentId: null,
			newReply: null,
			busy: false,
		});
		rollingChain = [
			chat("app/roll-latest", "Latest", "2026-10-11T00:00:00Z"),
			chat("app/roll-old", "Older", "2026-10-10T00:00:00Z"),
		];
		win.history.replaceState(null, "", "/app/rolling");
		let onShare: (() => void) | null = null;
		let takeCount = 0;
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener(_event: string, callback: () => void) {
						onShare = callback;
						return { remove: async () => {} };
					},
					async take() {
						takeCount++;
						return takeCount === 1
							? { share: null }
							: { share: { text: "latest-bound share", subject: null, files: [] } };
					},
				},
			},
		});
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => container.querySelector(".rolling-history-bar") !== null, "rolling page");
		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Previous conversation"),
		));
		expect(container.querySelector(".rolling-history-bar")?.textContent).toContain("Back to latest");
		await act(async () => (onShare as (() => void) | null)?.());
		await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
		await click([...container.querySelectorAll(".send-to-actions button")].find((button) =>
			button.textContent === "Little Goblin",
		));
		await waitFor(() => composerText() === "latest-bound share", "share in latest rolling chat");
		expect(container.querySelector(".rolling-history-bar")?.textContent).not.toContain("Back to latest");
	});

	for (const [name, take] of [
		["a malformed share", async () => ({ share: { text: 4, files: [] } })],
		["a share with bad file data", async () => ({
			share: { files: [{ name: "x.png", mediaType: "image/png", base64: "???" }] },
		})],
		["a failed take", async () => {
			throw new Error("bridge down");
		}],
	] as const) {
		test(`${name} shows an error the operator can dismiss`, async () => {
			installDrawerGlobals();
			Reflect.set(win, "Capacitor", {
				Plugins: {
					GoblinShare: {
						async addListener() {
							return { async remove() {} };
						},
						take,
					},
				},
			});
			await mount();
			await waitFor(() => container.querySelector(".share-error") !== null, "share error");
			const alert = container.querySelector(".share-error");
			expect(alert?.getAttribute("role")).toBe("alert");
			expect(alert?.textContent).toContain("Couldn't read the shared item. Share it again.");
			expect(container.querySelector(".send-to-sheet")).toBeNull();
			await click(alert?.querySelector("button[aria-label='Dismiss']") ?? null);
			expect(container.querySelector(".share-error")).toBeNull();
		});
	}

	test("a readable share after an unreadable one clears the error", async () => {
		installDrawerGlobals();
		let takes = 0;
		let onShare: (() => void) | null = null;
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener(_event: string, callback: () => void) {
						onShare = callback;
						return { async remove() {} };
					},
					async take() {
						takes++;
						return takes === 1
							? { share: { text: 4, files: [] } }
							: { share: { text: "second try", files: [] } };
					},
				},
			},
		});
		await mount();
		await waitFor(() => container.querySelector(".share-error") !== null, "share error");
		await act(async () => (onShare as (() => void) | null)?.());
		await waitFor(() => container.querySelector(".send-to-sheet") !== null, "share sheet");
		expect(container.querySelector(".share-error")).toBeNull();
	});

	test("the share sheet lists side chats, not bot chats", async () => {
		installDrawerGlobals();
		const chat = (id: string, title: string) => ({
			id,
			title,
			preview: title,
			createdAt: "2026-10-10T00:00:00Z",
			updatedAt: "2026-10-10T00:00:00Z",
			archivedAt: null,
			pinnedAt: null,
			projectId: null,
			parentId: null,
			newReply: null,
			busy: false,
		});
		conversations = [chat("app/side", "Groceries"), chat("app/bot-main", "Helper main")];
		bots = [{
			id: "helper",
			name: "Helper",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/bot-main",
			sideConversationIds: [],
			canMoveBack: false,
		}];
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					async addListener() {
						return { async remove() {} };
					},
					async take() {
						return { share: { text: "shared text", subject: null, files: [] } };
					},
				},
			},
		});
		await mount();
		await waitFor(() => container.querySelector(".send-to-recent button") !== null, "recent side chats");
		const listed = [...container.querySelectorAll(".send-to-recent button")].map((button) => button.textContent);
		expect(listed).toEqual(["Groceries"]);
	});

	test("the always-rolling setting skips the sheet and opens Little Goblin with the draft", async () => {
		installDrawerGlobals();
		win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "true");
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					async addListener() {
						return { async remove() {} };
					},
					async take() {
						return { share: { text: "automatic share", subject: null, files: [] } };
					},
				},
			},
		});
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => composerText() === "automatic share", "automatic share draft");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".send-to-sheet")).toBeNull();
	});

	for (const start of ["/app/settings", "/app/c/side"]) {
		test(`the always-rolling setting puts the share in an existing Little Goblin chat (from ${start})`, async () => {
			installDrawerGlobals();
			const chat = (id: string, title: string) => ({
				id,
				title,
				preview: title,
				createdAt: "2026-10-10T00:00:00Z",
				updatedAt: "2026-10-10T00:00:00Z",
				archivedAt: null,
				pinnedAt: null,
				projectId: null,
				parentId: null,
				newReply: null,
				busy: false,
			});
			conversations = [chat("app/side", "Groceries")];
			rollingChain = [chat("app/roll", "Little Goblin")];
			win.history.replaceState(null, "", start);
			win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "true");
			Reflect.set(win, "Capacitor", {
				Plugins: {
					GoblinShare: {
						addListener() {
							return { async remove() {} };
						},
						async take() {
							return { share: { text: "automatic share", files: [] } };
						},
					},
				},
			});
			root = createRoot(container);
			await act(async () => root?.render(<App />));
			await waitFor(() => win.location.pathname === "/app/rolling", "rolling route");
			await waitFor(() => composerText() === "automatic share", "automatic share draft");
			expect(container.querySelector(".send-to-sheet")).toBeNull();
		});
	}

	test("a share taken before the chat list loads lands in the existing Little Goblin chat", async () => {
		installDrawerGlobals();
		const chat = (id: string, title: string) => ({
			id,
			title,
			preview: title,
			createdAt: "2026-10-10T00:00:00Z",
			updatedAt: "2026-10-10T00:00:00Z",
			archivedAt: null,
			pinnedAt: null,
			projectId: null,
			parentId: null,
			newReply: null,
			busy: false,
		});
		conversations = [chat("app/side", "Groceries")];
		rollingChain = [chat("app/roll", "Little Goblin")];
		win.history.replaceState(null, "", "/app/");
		win.localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, "true");
		let releaseList: () => void = () => {};
		const listHeld = new Promise<void>((resolve) => {
			releaseList = resolve;
		});
		const baseFetch = globalThis.fetch;
		let listCalls = 0;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url === "/api/app/conversations" && init?.method !== "POST" && ++listCalls >= 2)
					return listHeld.then(() => baseFetch(input, init));
				return baseFetch(input, init);
			},
			{ preconnect: baseFetch.preconnect },
		);
		let takes = 0;
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener() {
						return { async remove() {} };
					},
					async take() {
						takes++;
						return takes === 1
							? { share: { text: "cold share", subject: "cold subject", files: [] } }
							: { share: null };
					},
				},
			},
		});
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => takes >= 1 && win.location.pathname === "/app/rolling", "share taken before the list");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		await act(async () => releaseList());
		await waitFor(() => composerText() === "cold subject\ncold share", "share in the Little Goblin chat");
		expect(win.localStorage.getItem("goblin.composer-draft.v1:rolling")).toBeNull();
	});

	test("the settings page shows the local always-share switch only with the native plugin", async () => {
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					async addListener() {
						return { async remove() {} };
					},
					async take() {
						return { share: null };
					},
				},
			},
		});
		await mount();
		await click([...container.querySelectorAll("button.idx")].find((button) =>
			button.textContent?.includes("System"),
		));
		const toggle = container.querySelector<HTMLButtonElement>(
			'[aria-label="Always share to Little Goblin"]',
		);
		expect(toggle).not.toBeNull();
		await click(toggle);
		expect(win.localStorage.getItem(ALWAYS_ROLLING_SHARE_KEY)).toBe("true");
	});
});

// The Telegram mini app door: /t/ renders the operator surface only,
// over initData, and never touches the app channel — no token gate,
// no rail, no conversations.
describe("App telegram door", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let appDoorHits: string[] = [];
	let savedBodies: ConfigPostBody[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const SETTINGS = parseConfig({
		providers: {
			main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
		},
		model: "main/test",
		operators: [111],
		allowedUsers: [111],
		telegram: { model: "main/test", thinking: "medium" },
	});

	beforeEach(() => {
		win = new Window({ url: "http://localhost/t/settings" });
		Reflect.set(win, "Telegram", {
			WebApp: { initData: "user=%7B%22id%22%3A111%7D&hash=abc" },
		});
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		appDoorHits = [];
		savedBodies = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			if (url.startsWith("/api/app/")) {
				appDoorHits.push(url);
				return Promise.resolve(new Response(null, { status: 404 }));
			}
			if (url === "/api/settings" && init?.method === "POST") {
				savedBodies.push(JSON.parse(String(init.body)) as ConfigPostBody);
				return Promise.resolve(jsonResponse({ ok: true }));
			}
			if (url === "/api/settings")
				return Promise.resolve(
					new Response(
						JSON.stringify({
							config: SETTINGS,
							providerKinds: ["openai-compatible"],
							searchKinds: ["ddg"],
							fetchKinds: ["local"],
							transcriptionKinds,
							transcriptionDefaults,
							authDefaults,
							authNames: ["main"],
							modelCatalog: [],
						}),
						{ headers: { "content-type": "application/json", etag: '"v1"' } },
					),
				);
			if (url === "/api/memory/status")
				return Promise.resolve(
					jsonResponse({
						state: "healthy",
						detail: "",
						deleting: 0,
						completed: 0,
						blocked: 0,
						dismissed: 0,
						queued: 0,
						lastRecallAt: null,
						lastRecallOk: null,
						topicNote: null,
						blockedDetail: [],
					}),
				);
			if (url.startsWith("/api/memory/documents"))
				return Promise.resolve(jsonResponse({ items: [], total: 0, limit: 20, offset: 0 }));
			if (url.includes("thinking-levels"))
				return Promise.resolve(jsonResponse({ levels: ["off", "low", "medium", "high"] }));
			return Promise.resolve(jsonResponse({}));
		}) as typeof fetch;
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
		installed = [];
	});

	const renderDoor = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 20));
		});
	};

	test("settings render over initData; the app door is never touched", async () => {
		await renderDoor();
		expect(container.querySelector('input[type="password"]')).toBeNull();
		expect(container.textContent).not.toContain("New conversation");
		expect(container.textContent).not.toContain("Pick a conversation");
		expect(appDoorHits).toEqual([]);
	});

	test("initData rides every request as x-init-data", async () => {
		const seen: string[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			seen.push(String(init?.headers ? new Headers(init.headers).get("x-init-data") : null));
			return real(input, init);
		}) as typeof fetch;
		await renderDoor();
		expect(seen.filter((v) => v === "user=%7B%22id%22%3A111%7D&hash=abc").length).toBeGreaterThan(
			0,
		);
		expect(seen.includes("null")).toBe(false);
	});

	test("a plain browser has no initData — a notice, not a form that cannot save", async () => {
		Reflect.deleteProperty(win, "Telegram");
		await renderDoor();
		expect(container.textContent).toContain("Open this page from Telegram");
		expect(appDoorHits).toEqual([]);
	});

	test("the door's page scope is settings and memories — /t/memory renders memories", async () => {
		win.history.replaceState({}, "", "/t/memory");
		await renderDoor();
		expect(container.textContent).toContain("Memories");
		expect(appDoorHits).toEqual([]);
	});

	// The close guard is the draft's webview-level twin of the in-door
	// confirm: armed while a draft exists, disarmed on save, discard,
	// or unmount.
	const sdkCalls: string[] = [];
	const stubClosingConfirmation = () => {
		sdkCalls.length = 0;
		Reflect.set(win, "Telegram", {
			WebApp: {
				initData: "user=%7B%22id%22%3A111%7D&hash=abc",
				enableClosingConfirmation: () => sdkCalls.push("enable"),
				disableClosingConfirmation: () => sdkCalls.push("disable"),
			},
		});
	};
	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (pred()) return;
			await settle();
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};
	// The door's leave ask is a sheet in the app chrome — answering is a
	// click on its buttons, like the operator.
	const answerConfirm = async (ok: boolean) => {
		await act(async () => {
			clickConfirm(container, ok);
		});
		await settle();
	};
	const dirtyTheForm = async () => {
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("Access")),
		);
		// Dropping the only operator can never validate — the draft
		// stays dirty pending a save that cannot happen.
		await click(
			container
				.querySelector('[aria-label="add operator"]')
				?.closest(".frow")
				?.querySelector(".chip button"),
		);
		expect(container.textContent).toContain("unsaved");
	};
	const memoriesButton = () =>
		[...container.querySelectorAll(".rail-ops button")].find((b) => b.textContent === "Memories");

	test("a pristine door disarms the closing confirmation at mount", async () => {
		stubClosingConfirmation();
		await renderDoor();
		expect(sdkCalls).toEqual(["disable"]);
	});

	test("a dirty draft arms the guard; discarding or saving disarms it", async () => {
		stubClosingConfirmation();
		await renderDoor();
		await dirtyTheForm();
		expect(sdkCalls.at(-1)).toBe("enable");
		// A declined navigation keeps the draft and the armed guard.
		await click(memoriesButton());
		await answerConfirm(false);
		expect(container.textContent).toContain("unsaved");
		expect(sdkCalls.at(-1)).toBe("enable");
		// An accepted navigation throws the draft away — guard disarmed.
		await click(memoriesButton());
		await answerConfirm(true);
		expect(sdkCalls.at(-1)).toBe("disable");
		expect(container.textContent).toContain("Memories");
		expect(container.textContent).not.toContain("unsaved");
	});

	test("a completed autosave disarms the closing confirmation", async () => {
		stubClosingConfirmation();
		await renderDoor();
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes("System")),
		);
		await click(
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			),
		);
		expect(sdkCalls.at(-1)).toBe("enable");
		await waitFor(() => savedBodies.length > 0, "the settings write");
		expect(savedBodies.at(-1)?.logLevel).toBe("debug");
		await waitFor(() => sdkCalls.at(-1) === "disable", "the guard to disarm");
	});

	test("unmounting the door disarms the closing confirmation", async () => {
		stubClosingConfirmation();
		await renderDoor();
		await dirtyTheForm();
		expect(sdkCalls.at(-1)).toBe("enable");
		await act(async () => {
			root?.unmount();
		});
		root = null;
		expect(sdkCalls.at(-1)).toBe("disable");
	});

	test("a WebApp without the optional methods still renders and edits", async () => {
		// The fixture's WebApp carries only initData — no guard methods.
		await renderDoor();
		expect(container.textContent).not.toContain("Open this page from Telegram");
		await dirtyTheForm();
		expect(container.textContent).toContain("unsaved");
	});
});

describe("app notes and chat navigation", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let convs: AppConversationList["conversations"];
	let rollingRows: AppConversationList["rolling"]["chain"];
	let notes: AppNoteSummary[];
	let notesTruncated: boolean;
	let additionalChecklists: AppNoteSummary[];
	let attentionItems: AppAttentionItem[];
	let programRows: OperatorProgramsResponse["programs"];
	let stored: UIMessage[];
	let conflictPatch: boolean;
	// Conversation creation control: POST /api/app/conversations 500s.
	let failCreate: boolean;
	let createRefusedNotes: string[] | null;
	let listBots: AppBot[];
	let movePatchFail: boolean;
	let liveN = 0;
	// Focus-refresh controls: the note GET fails, or answers with a
	// remote version newer than the fixture row.
	let noteGetFail: boolean;
	let noteGetOverride: AppNote | null;
	let noteGetHold: Promise<void> | null;
	// PATCH attempts — a blur during conflict must not even try.
	let patchCalls: number;
	let notePatches: { id: string; ifMatch: string | null; body: unknown }[];
	// Per-note bodies for the GET — the summary rows carry none.
	let noteBodies: Record<string, string>;
	let noteLastChat: Record<string, string>;
	let noteLastChatRolling: Record<string, boolean>;
	let messagesHoldFor: string | null;
	let messagesHold: Promise<void> | null;
	let conversationsListHold: Promise<void> | null;
	let rollingRollReply: { conversationId: string; rolled: boolean } | null;
	let versionRows: AppNoteVersionMeta[];
	let versionPreview: AppNoteVersion | null;
	// Restore endpoint: the reply a held-or-failed POST eventually
	// returns — tests hold it to land edits mid-flight.
	let restoreReply: AppNote | null;
	let restoreHold: Promise<void> | null;
	let restoreFail: boolean;
	let posts: { url: string; body: unknown }[];
	// Scripted /api/app/search replies keyed by decoded q — a hold gate
	// keeps the reply pending until the test releases it.
	let searchCalls: string[];
	let searchScript: Map<string, { fail?: boolean; hold?: Promise<void>; hits?: AppSearchHit[] }>;
	let rollingReply: { conversationId: string; rolled: boolean } | null;
	let rollingHistorySnapshots: UIMessage[][];
	let rollingHistoryTiming: "complete" | "late" | "live";
	let rollingScrollHeight: number;
	let rollingEventControl: boolean;
	let rollingEventsControllers: ReadableStreamDefaultController<Uint8Array>[];
	let restoreChatLayout: () => void;
	// A held conversation create answers only once this gate resolves.
	let createHold: Promise<void> | null;
	let failChat: boolean;
	let rollingHold: Promise<void> | null;
	// Same for a note PATCH — the stored row still mutates at request
	// time (the restore ruling); only the reply is held.
	let notePatchHold: Promise<void> | null;
	let noteCreateHold: Promise<void> | null;
	// Test-owned gates, resolved in afterEach so a failed assertion can
	// never strand a pending mocked fetch.
	let pendingGates: PromiseWithResolvers<void>[];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const convRow = (
		title: string,
		over: Partial<AppConversationList["conversations"][number]> = {},
	) => ({
		id: `app/${title.split(" ")[0]}`,
		title,
		preview: `${title} preview`,
		createdAt: "2026-10-08T00:00:00.000Z",
		updatedAt: "2026-10-09T00:00:00.000Z",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		newReply: null,
		busy: false,
		...over,
	});


	const noteRow = (title: string, over: Partial<AppNoteSummary> = {}): AppNoteSummary => ({
		id: `n-${title.split(" ")[0]!.toLowerCase()}`,
		projectId: null,
		title,
		rev: 1,
		stateRev: 1,
		pinnedAt: null,
		archivedAt: null,
		updatedAt: "2026-10-10T00:00:00.000Z",
		preview: "",
		...over,
	});
	const noteFull = (s: AppNoteSummary, body = "") => ({
		...s,
		body,
		lastSource: "app" as const,
		createdAt: "2026-10-08T00:00:00.000Z",
		...(noteLastChat[s.id] === undefined ? {} : { lastChat: noteLastChat[s.id] }),
		...(noteLastChatRolling[s.id] === true ? { lastChatRolling: true as const } : {}),
	});
	const noteReply = (s: AppNoteSummary, body = "") => {
		const full = noteFull(s, body);
		delete full.lastChat;
		delete full.lastChatRolling;
		return full;
	};
	const findNote = (id: string) => notes.find((n) => n.id === id) ?? additionalChecklists.find((n) => n.id === id);

	beforeEach(() => {
		// A real URL — history.pushState can't leave about:blank.
		win = new Window({ url: "http://localhost/app/" });
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		convs = [];
		rollingRows = [];
		notes = [];
		notesTruncated = false;
		additionalChecklists = [];
		attentionItems = [];
		programRows = [];
		stored = [];
		conflictPatch = false;
		failCreate = false;
		createRefusedNotes = null;
		listBots = [];
		movePatchFail = false;
		noteGetFail = false;
		noteGetOverride = null;
		noteGetHold = null;
		patchCalls = 0;
		notePatches = [];
		noteBodies = {};
		noteLastChat = {};
		noteLastChatRolling = {};
		messagesHoldFor = null;
		messagesHold = null;
		conversationsListHold = null;
		rollingRollReply = null;
		versionRows = [];
		versionPreview = null;
		restoreReply = null;
		restoreHold = null;
		restoreFail = false;
		posts = [];
		searchCalls = [];
		searchScript = new Map();
		rollingReply = null;
		rollingHistorySnapshots = [];
		rollingHistoryTiming = "complete";
		rollingScrollHeight = 3000;
		rollingEventControl = false;
		rollingEventsControllers = [];
		restoreChatLayout = () => {};
		createHold = null;
		failChat = false;
		rollingHold = null;
		notePatchHold = null;
		noteCreateHold = null;
		pendingGates = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		// The note page lazy-mounts Milkdown — its ctx signals readiness
		// with bare dispatchEvent/addEventListener, which must ride the
		// happy-dom realm, not Bun's.
		installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
		installGlobal("addEventListener", win.addEventListener.bind(win));
		installGlobal("removeEventListener", win.removeEventListener.bind(win));
		for (const name of [
			"MutationObserver",
			"Range",
			"Node",
			"HTMLElement",
			"HTMLButtonElement",
			"HTMLFieldSetElement",
			"HTMLInputElement",
			"HTMLTextAreaElement",
			"HTMLUnknownElement",
			"requestAnimationFrame",
			"cancelAnimationFrame",
		] as const) {
			const value = Reflect.get(win as unknown as Record<string, unknown>, name);
			if (value !== undefined) installGlobal(name, value);
		}
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "/api/app/programs")
				return Promise.resolve(jsonResponse({ programs: programRows, serverTimeZone: "UTC" }));
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
			if (url === "/api/app/conversations") {
				if (method === "POST") {
					posts.push({ url, body });
					const reply = () =>
						failCreate
							? Promise.resolve(jsonResponse({ error: "mint down" }, 500))
							: createRefusedNotes !== null
								? Promise.resolve(jsonResponse({ error: "Some notes can't be pinned in this chat", noteIds: createRefusedNotes }, 409))
								: Promise.resolve(
									jsonResponse(
										{ id: "app/minted", title: null, createdAt: "2026-10-10T00:00:00Z" },
										201,
									),
								);
					return createHold === null ? reply() : createHold.then(reply);
				}
				const reply = () =>
					jsonResponse({ conversations: convs, rolling: { chain: rollingRows }, bots: listBots });
				if (conversationsListHold !== null) {
					const gate = conversationsListHold;
					conversationsListHold = null;
					return gate.then(reply);
				}
				return Promise.resolve(reply());
			}
			if (url === "/api/app/rolling/roll" && method === "POST") {
				posts.push({ url, body });
				return Promise.resolve(jsonResponse(rollingRollReply ?? { conversationId: "app/roll-manual", rolled: true }));
			}
			if (url.endsWith("/context")) {
				return Promise.resolve(jsonResponse({
					model: "fixture/model",
					input: null,
					output: null,
					cacheRead: null,
					cacheWrite: null,
					cacheHitRate: null,
					avgCacheHitRate: null,
					limit: null,
					pct: null,
					modelLimit: null,
					turns: 1,
					segments: null,
				}));
			}
			if (url.endsWith("/note-pins") && method === "PATCH") {
				posts.push({ url, body });
				return Promise.resolve(jsonResponse({ pins: [], matches: [], truncated: false }));
			}
			if (url.startsWith("/api/app/note-pin-candidates")) {
				const u = new URL(url, "http://localhost");
				const scope = u.searchParams.get("projectId");
				const q = (u.searchParams.get("q") ?? "").toLowerCase();
				return Promise.resolve(jsonResponse({
					matches: notes
						.filter((n) => n.archivedAt === null && n.projectId === scope && n.title.toLowerCase().includes(q))
						.map((n) => ({ id: n.id, title: n.title, rev: n.rev, owner: "Global" })),
					truncated: false,
				}));
			}
			if (url.startsWith("/api/app/search")) {
				const q = new URL(url, "http://localhost").searchParams.get("q") ?? "";
				searchCalls.push(q);
				const script = searchScript.get(q);
				const reply = () =>
					script?.fail === true
						? Promise.resolve(jsonResponse({ error: "search down" }, 500))
						: Promise.resolve(jsonResponse({ hits: script?.hits ?? [] }));
				return script?.hold !== undefined ? script.hold.then(reply) : reply();
			}
			const conversationItem = /^\/api\/app\/conversations\/([^/]+)$/.exec(url);
			if (conversationItem !== null && method === "GET") {
				const id = `app/${decodeURIComponent(conversationItem[1]!)}`;
				const listed =
					convs.find((item) => item.id === id) ?? rollingRows.find((item) => item.id === id);
				if (listed !== undefined)
					return Promise.resolve(jsonResponse({ id: listed.id, title: listed.title }));
				return Promise.resolve(jsonResponse({ error: "no such conversation" }, 404));
			}
			const conversationPatch = /^\/api\/app\/conversations\/([^/]+)$/.exec(url);
			if (conversationPatch !== null && method === "PATCH") {
				posts.push({ url, body });
				const id = `app/${decodeURIComponent(conversationPatch[1]!)}`;
				let conversation = convs.find((item) => item.id === id);
				if (conversation === undefined && rollingRows[0]?.id === id) {
					conversation = rollingRows[0]!;
					rollingRows = rollingRows.slice(1);
					convs = [...convs, conversation];
				}
				if (conversation === undefined)
					return Promise.resolve(jsonResponse({ error: "no such conversation" }, 404));
				const request = body as { pinned?: boolean };
				if (request.pinned !== undefined)
					conversation.pinnedAt = request.pinned ? "2026-10-10T00:00:00.000Z" : null;
				return Promise.resolve(jsonResponse({}));
			}
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: attentionItems, unavailable: [] }));
			if (url === "/api/app/push")
				return Promise.resolve(jsonResponse({ configured: false, subscriptions: [] }));
			if (url.startsWith("/api/app/notes/")) {
				const id = decodeURIComponent(url.slice("/api/app/notes/".length).split("/")[0]!);
				if (url.endsWith("/rewrite") && method === "POST") {
					posts.push({ url, body });
					return Promise.resolve(jsonResponse({ replacement: "a tighter take" }));
				}
				if (url.endsWith("/append")) {
					posts.push({ url, body });
					const n = findNote(id);
					return Promise.resolve(
						n === undefined ? jsonResponse({ error: "not found" }, 404) : jsonResponse(noteReply(n)),
					);
				}
				if (url.endsWith("/edits") && method === "GET")
					return Promise.resolve(jsonResponse({ edits: [], before: null }));
				if (url.endsWith("/versions"))
					return Promise.resolve(jsonResponse({ versions: versionRows }));
				if (/\/versions\/\d+\/restore$/.test(url) && method === "POST") {
					posts.push({ url, body });
					// Restore is a guarded content write — app-channel
					// refuses it without If-Match, and a stale guard 409s
					// with the live note instead of mutating anything.
					const target = findNote(id);
					if (!restoreFail && target !== undefined) {
						const im = ((init?.headers ?? {}) as Record<string, string>)["if-match"];
						if (im === undefined)
							return Promise.resolve(jsonResponse({ error: "If-Match required for restore" }, 428));
						if (Number(im.replaceAll('"', "")) !== target.rev)
							return Promise.resolve(
								jsonResponse(
									{ error: "conflict", note: noteFull(target, noteBodies[target.id] ?? "") },
									409,
								),
							);
					}
					// The restore write lands when the POST does — a held
					// gate can only delay the reply, not the stored state.
					if (!restoreFail && restoreReply !== null) {
						const restored = findNote(restoreReply!.id);
						if (restored !== undefined) {
							restored.rev = restoreReply.rev;
							restored.stateRev = restoreReply.stateRev;
							restored.title = restoreReply.title;
							restored.updatedAt = restoreReply.updatedAt;
							noteBodies[restored.id] = restoreReply.body;
						}
					}
					const reply = () =>
						restoreFail
							? Promise.resolve(jsonResponse({ error: "restore down" }, 500))
							: Promise.resolve(
									restoreReply === null
										? jsonResponse({ error: "not found" }, 404)
										: jsonResponse(restoreReply),
								);
					return restoreHold === null ? reply() : restoreHold.then(reply);
				}
				if (/\/versions\/\d+$/.test(url))
					return Promise.resolve(
						versionPreview === null
							? jsonResponse({ error: "not found" }, 404)
							: jsonResponse(versionPreview),
					);
				if (method === "PATCH") {
					patchCalls++;
					const headers = (init?.headers ?? {}) as Record<string, string>;
					notePatches.push({ id, ifMatch: headers["if-match"] ?? null, body });
				}
				if (method === "PATCH" && conflictPatch) {
					conflictPatch = false;
					const n = findNote(id);
					// The write that won already landed server-side — the
					// stored row moves to the state the 409 reports.
					const remote = {
						...noteReply(n!, noteBodies[n!.id] ?? ""),
						rev: 5,
						stateRev: n!.stateRev + 4,
					};
					n!.rev = remote.rev;
					n!.stateRev = remote.stateRev;
					n!.updatedAt = remote.updatedAt;
					return Promise.resolve(jsonResponse({ error: "conflict", note: remote }, 409));
				}
				if (method === "GET") {
					if (noteGetFail) return Promise.resolve(jsonResponse({ error: "list down" }, 500));
					if (noteGetOverride !== null) {
						const reply = jsonResponse(noteGetOverride);
						if (noteGetHold !== null) {
							const gate = noteGetHold;
							noteGetHold = null;
							return gate.then(() => reply);
						}
						return Promise.resolve(reply);
					}
				}
				const n = findNote(id);
				if (n === undefined) return Promise.resolve(jsonResponse({ error: "not found" }, 404));
				if (method === "PATCH") {
					// app-channel.ts semantics: a content write rides the
					// If-Match etag (refused before any field mutates), flag
					// writes apply guard-free, and only an actual title/body
					// change bumps rev and updatedAt — while every accepted
					// mutation moves stateRev (notes.ts).
					const req = body as {
						title?: string;
						body?: string;
						pinned?: boolean;
						archived?: boolean;
						projectId?: string | null;
						expectedStateRev?: number;
					};
					const wantsContent = req.title !== undefined || req.body !== undefined;
					if (wantsContent) {
						const headers = (init?.headers ?? {}) as Record<string, string>;
						const im = headers["if-match"];
						if (im === undefined)
							return Promise.resolve(
								jsonResponse({ error: "If-Match required for content writes" }, 428),
							);
						if (Number(im.replaceAll('"', "")) !== n.rev)
							return Promise.resolve(
								jsonResponse(
									{
										error: "conflict",
										note: noteFull(n, noteBodies[n.id] ?? ""),
									},
									409,
								),
							);
						if (req.expectedStateRev !== undefined && req.expectedStateRev !== n.stateRev)
							return Promise.resolve(
								jsonResponse(
									{
										error: "conflict",
										note: noteFull(n, noteBodies[n.id] ?? ""),
									},
									409,
								),
							);
					}
					if (req.pinned !== undefined) n.pinnedAt = req.pinned ? "2026-10-12T00:00:00.000Z" : null;
					if (req.archived !== undefined)
						n.archivedAt = req.archived ? "2026-10-12T00:00:00.000Z" : null;
					if (req.projectId !== undefined) n.projectId = req.projectId;
					const storedBody = noteBodies[n.id] ?? "";
					const nextTitle = req.title ?? n.title;
					const nextBody = req.body ?? storedBody;
					const contentMoved = nextTitle !== n.title || nextBody !== storedBody;
					if (contentMoved) {
						n.title = nextTitle;
						noteBodies[n.id] = nextBody;
						const checklist = noteChecklist(nextBody);
						if (checklist) n.checklist = checklist;
						else delete n.checklist;
						n.rev += 1;
						n.updatedAt = "2026-10-12T00:00:00.000Z";
					}
					if (
						contentMoved ||
						req.pinned !== undefined ||
						req.archived !== undefined ||
						req.projectId !== undefined
					) {
						n.stateRev += 1;
					}
				}
				// The reply carries the state the request landed on — a
				// held answer must stay stale if the row moved again while
				// it was parked.
				const reply = jsonResponse(
					method === "PATCH" ? noteReply(n, noteBodies[n.id] ?? "") : noteFull(n, noteBodies[n.id] ?? ""),
				);
				if (method === "GET") {
					if (noteGetHold !== null) {
						const gate = noteGetHold;
						noteGetHold = null;
						return gate.then(() => reply);
					}
					return Promise.resolve(reply);
				}
				return Promise.resolve(
					method === "PATCH" && notePatchHold !== null ? notePatchHold.then(() => reply) : reply,
				);
			}
			if (url === "/api/app/notes" || url.startsWith("/api/app/notes?")) {
				if (method === "POST") {
					posts.push({ url, body });
					const req = body as { title: string; projectId?: string };
					const n = noteRow(req.title, { id: "n-new", projectId: req.projectId ?? null });
					notes.push(n);
					const reply = jsonResponse(noteFull(n), 201);
					return noteCreateHold === null
						? Promise.resolve(reply)
						: noteCreateHold.then(() => reply);
				}
				const u = new URL(url, "http://localhost");
				const archivedOnly = u.searchParams.get("archived") === "1";
				const scope = u.searchParams.get("project");
				const fullActive = !archivedOnly && scope === null
					&& !u.searchParams.has("owner") && !u.searchParams.has("q");
				return Promise.resolve(
					jsonResponse({
						truncated: notesTruncated,
						notes: notes.filter(
							(n) =>
								(n.archivedAt !== null) === archivedOnly &&
								(scope === null || scope === "all"
									? true
									: scope === "loose"
										? n.projectId === null
										: n.projectId === scope),
						),
						...(notesTruncated && fullActive && additionalChecklists.length > 0
							? { additionalChecklists }
							: {}),
					}),
				);
			}
			if (url.endsWith("/pending")) return Promise.resolve(jsonResponse({ items: [] }));
			if (url.endsWith("/messages")) {
				const messages = rollingHistorySnapshots.shift() ?? stored;
				const reply = () =>
					jsonResponse({ messages, ratings: [], rateableMessageIds: [] });
				if (messagesHoldFor !== null && url.includes(messagesHoldFor) && messagesHold !== null) {
					return messagesHold.then(reply);
				}
				return Promise.resolve(reply());
			}
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			if (url.endsWith("/events")) {
				if (rollingEventControl) {
					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							rollingEventsControllers.push(controller);
							controller.enqueue(
								new TextEncoder().encode('data: {"type":"state","live":false}\n\n'),
							);
						},
					});
					return Promise.resolve(
						new Response(stream, { headers: { "content-type": "text/event-stream" } }),
					);
				}
				return Promise.resolve(
					new Response('data: {"type":"state","live":false}\n\n', {
						headers: { "content-type": "text/event-stream" },
					}),
				);
			}
			if (url.endsWith("/chat")) {
				posts.push({ url, body });
				if (failChat) return Promise.reject(new TypeError("Failed to fetch"));
				const request = body as { rolling?: unknown; message?: UIMessage };
				if (request.rolling === true && rollingHold !== null) {
					const gate = rollingHold;
					rollingHold = null;
					return gate.then(() => {
						if (failChat) throw new TypeError("Failed to fetch");
						if (createRefusedNotes !== null) return jsonResponse({ error: "Some notes can't be pinned in this chat", noteIds: createRefusedNotes }, 409);
						return jsonResponse({ submitted: true, ...rollingReply }, 202);
					});
				}
				if (request.rolling === true && createRefusedNotes !== null) {
					return Promise.resolve(jsonResponse({ error: "Some notes can't be pinned in this chat", noteIds: createRefusedNotes }, 409));
				}
				if (request.rolling === true && request.message !== undefined) {
					const shortReply: UIMessage = {
						id: "a-rolled",
						role: "assistant",
						parts: [{ type: "text", text: "rolled answer" }],
					};
					stored = [
						request.message,
						shortReply,
					];
					rollingHistorySnapshots =
						rollingHistoryTiming === "late"
							? [[request.message], [request.message, shortReply]]
							: rollingHistoryTiming === "live"
								? [[request.message], [request.message]]
							: [[request.message, shortReply]];
					if (rollingReply?.rolled === true) {
						rollingRows = [
							convRow("roll two", { id: rollingReply.conversationId }),
							...rollingRows,
						];
					}
				}
				return Promise.resolve(
					jsonResponse(
						rollingReply === null
							? { submitted: true }
							: { submitted: true, ...rollingReply },
						202,
					),
				);
			}
			// The composers' config loads and anything else.
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
	});

	afterEach(async () => {
		await act(async () => {
			for (const g of pendingGates) g.resolve();
		});
		if (root !== null) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		restoreChatLayout();
		restoreChatLayout = () => {};
		await win.happyDOM.close();
		globalThis.fetch = realFetch;
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	const waitFor = async (predicate: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (predicate()) return;
			await settle();
		}
		throw new Error(`timed out waiting for ${label}`);
	};

	const installChatLayout = () => {
		const prototype = win.HTMLElement.prototype;
		const previous = new Map<string, PropertyDescriptor | undefined>();
		for (const name of ["scrollHeight", "clientHeight", "scrollTop", "getBoundingClientRect"]) {
			previous.set(name, Object.getOwnPropertyDescriptor(prototype, name));
		}
		const tops = new WeakMap<Element, number>();
		Object.defineProperty(prototype, "scrollHeight", {
			configurable: true,
			get() {
				return (this as HTMLElement).classList.contains("transcript") ? rollingScrollHeight : 0;
			},
		});
		Object.defineProperty(prototype, "clientHeight", {
			configurable: true,
			get() {
				return (this as HTMLElement).classList.contains("transcript") ? 800 : 0;
			},
		});
		Object.defineProperty(prototype, "scrollTop", {
			configurable: true,
			get() {
				return tops.get(this as Element) ?? 0;
			},
			set(value: number) {
				tops.set(this as Element, value);
			},
		});
		Object.defineProperty(prototype, "getBoundingClientRect", {
			configurable: true,
			value(this: HTMLElement) {
				const scroller = this.closest(".transcript") as HTMLElement | null;
				const top = this.classList.contains("transcript")
					? 0
					: this.matches(".msg.assistant")
						? 1500 - (scroller?.scrollTop ?? 0)
						: 0;
				return {
					top,
					right: 800,
					bottom: top + 800,
					left: 0,
					width: 800,
					height: 800,
				} as DOMRect;
			},
		});
		restoreChatLayout = () => {
			for (const [name, descriptor] of previous) {
				if (descriptor === undefined) Reflect.deleteProperty(prototype, name);
				else Object.defineProperty(prototype, name, descriptor);
			}
		};
	};

	const mount = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
	};

	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};

	// The leave ask is a sheet in the app chrome — answering is a click
	// on its buttons, like the operator.
	const answerConfirm = async (ok: boolean) => {
		await act(async () => {
			clickConfirm(container, ok);
		});
		await settle();
	};

	const typeInto = async (el: Element, value: string, proto: object) => {
		await act(async () => {
			const editor = boxView(el);
			if (editor !== undefined) {
				editor.focus();
				let hasChip = false;
				editor.state.doc.descendants((node) => {
					if (node.type.name === "goblinChip") hasChip = true;
				});
				editor.dispatch(
					hasChip
						? editor.state.tr.insertText(value)
						: editor.state.tr.replaceWith(
								1,
								editor.state.doc.content.size - 1,
								value === "" ? [] : editor.state.schema.text(value),
							),
				);
			} else {
				(el as HTMLElement).focus();
				Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
				el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				el.dispatchEvent(
					new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
				);
			}
		});
		await settle();
	};

	test("T1 and T2: sidebar shows Little Goblin with its avatar and opens it", async () => {
		await mount();
		expect(container.querySelector(".gutter")).toBeNull();
		const rail = container.querySelector('nav[aria-label="Sidebar"]')!;
		expect(rail.querySelector('input[aria-label="Search history"]')).not.toBeNull();
		expect(rail.querySelector('button[aria-label="New side chat"]')).not.toBeNull();
		expect(rail.querySelector('button[aria-label="Settings"]')).not.toBeNull();
		expect(rail.textContent).not.toContain("Projects");
		const rolling = rail.querySelector('a[href="/app/rolling"]')!;
		expect(rolling.querySelector(".conv-title")?.textContent).toBe("Main chat");
		expect(rolling.querySelector("img")).not.toBeNull();
		await click(rolling);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("T4: the gear beside Search opens Settings", async () => {
		await mount();
		await click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="Settings"]'));
		expect(win.location.pathname).toBe("/app/settings");
	});

	test("T5 and T6: panel hides on request and stays hidden after remount", async () => {
		await mount();
		expect(container.querySelector("aside.goblin-column")).not.toBeNull();
		await click(container.querySelector(".goblin-panel-toggle"));
		expect(container.querySelector("aside.goblin-column")).toBeNull();
		await act(async () => root?.unmount());
		root = null;
		await mount();
		expect(container.querySelector("aside.goblin-column")).toBeNull();
		await click(container.querySelector(".goblin-panel-toggle"));
		expect(container.querySelector("aside.goblin-column")).not.toBeNull();
		await click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="Settings"]'));
		expect(container.querySelector("aside.goblin-column")).toBeNull();
	});

	test("T7: profile marks Memory current and opens Log", async () => {
		const fetch = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).startsWith("/api/app/log?")) {
				return Promise.resolve(jsonResponse({ lines: [], matched: 0 }));
			}
			return fetch(input, init);
		}) as typeof fetch;
		win.history.replaceState(null, "", "/app/memory");
		await mount();
		const profile = container.querySelector('nav[aria-label="Little Goblin\'s profile"]')!;
		expect([...profile.querySelectorAll("a")].map((link) => link.textContent))
			.toEqual(["Settings", "Status", "Memory", "Skills", "Log"]);
		expect(profile.querySelector('a[href="/app/memory"]')?.getAttribute("aria-current")).toBe("page");
		await click(profile.querySelector('a[href="/app/log"]'));
		expect(win.location.pathname).toBe("/app/log");
	});

	const newNoteOnIndex = async () =>
		click([...container.querySelectorAll("main button")].find((b) => b.textContent === "New note"));

	test("a held index note create cannot override later navigation, but refreshes the Library tab", async () => {
		await mount();
		await openPage("Notes");
		const gate = hold();
		noteCreateHold = gate.promise;
		await newNoteOnIndex();
		await openNewChat();
		expect(win.location.pathname).toBe("/app/");
		gate.resolve();
		await settle();
		expect(win.location.pathname).toBe("/app/");
		expect(await libraryRows()).toEqual(["Untitled note"]);
	});

	test("creating from the index updates the Library tab", async () => {
		await mount();
		await openPage("Notes");
		await newNoteOnIndex();
		await settle();
		expect(win.location.pathname).toBe("/app/n/n-new");
		await openNewChat();
		expect(await libraryRows()).toEqual(["Untitled note"]);
	});

	test("note pin and archive mutations reach the Library tab", async () => {
		notes = [noteRow("Other"), noteRow("Shopping")];
		await notePage("/app/n/n-shopping");
		const flag = (label: string) =>
			[...container.querySelectorAll(".note-flags button")].find((b) => b.textContent === label);
		await click(flag("Pin"));
		await settle();
		await openNewChat();
		expect(await libraryRows()).toEqual(["Shopping", "Other"]);
		await click(
			[...container.querySelectorAll(".goblin-column .goblin-panel-row")].find((row) =>
				row.textContent?.startsWith("Shopping"),
			),
		);
		for (let i = 0; i < 20 && flag("Archive") === undefined; i++) await settle();
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		await click(flag("Archive"));
		await settle();
		await openNewChat();
		expect(await libraryRows()).toEqual(["Other"]);
	});

	const packing = "🎒\r\n- [ ] Keys\r\n- [x] Hat\r\n- [ ] Keys";
	const mountPacking = async () => {
		notes = [noteRow("Packing", { checklist: noteChecklist(packing)! })];
		noteBodies = { "n-packing": packing };
		await mount();
	};
	const tasks = () => container.querySelectorAll<HTMLElement>('.panel-checklist [role="checkbox"]');

	test("Activity finds older lists beyond the Library preview and offers the rest on demand", async () => {
		notes = [
			...Array.from({ length: 6 }, (_, i) => noteRow(`Page${i}`)),
			noteRow("Finished", { checklist: noteChecklist("- [x] Done")! }),
			...["Packing", "Shopping", "Workshop"].map((title) =>
				noteRow(title, { checklist: noteChecklist(`- [ ] ${title} task`)! })),
		];
		await mount();
		expect(container.querySelector(".goblin-panel-group")?.textContent).toBe("3 to do");
		expect(tasks()).toHaveLength(2);
		const more = container.querySelector(".panel-section .goblin-panel-footer");
		expect(more?.textContent).toBe("Show 1 more list");
		await click(more);
		expect(tasks()).toHaveLength(3);
		expect(more?.getAttribute("aria-expanded")).toBe("true");
		await click(more);
		expect(tasks()).toHaveLength(2);
		expect(await libraryRows()).toHaveLength(6);
	});

	test("Activity includes older checklists beyond the first 1000 notes without widening Library", async () => {
		notes = Array.from({ length: 1000 }, (_, i) => noteRow(`Plain ${i}`, {
			id: `n-plain-${i}`,
			updatedAt: "2099-01-01T00:00:00.000Z",
		}));
		notesTruncated = true;
		additionalChecklists = [noteRow("Older open", {
			id: "n-older-open",
			updatedAt: "2026-10-01T00:00:00.000Z",
			checklist: noteChecklist("- [ ] Older open task")!,
		})];
		noteBodies["n-older-open"] = "- [ ] Older open task";
		await mount();
		expect(container.querySelector(".goblin-panel-group")?.textContent).toBe("1 to do");
		expect(tasks()).toHaveLength(1);
		expect(container.querySelector(".panel-todo-text")?.textContent).toBe("Older open task");
		expect(container.querySelector(".panel-checklist-open")?.textContent).toContain("Older open");
		expect(await libraryRows()).toHaveLength(6);
		expect(container.querySelector(".goblin-column .goblin-panel-row")?.textContent).toContain("Plain 0");
	});

	test("Activity combines first-page and overflow checklists in order and keeps an overflow detail open when it finishes", async () => {
		notes = [
			noteRow("Top plain", { id: "n-top-plain", updatedAt: "2099-01-01T00:00:00.000Z" }),
			noteRow("Top open", {
				id: "n-top-open",
				updatedAt: "2026-12-05T00:00:00.000Z",
				checklist: noteChecklist("- [ ] Top task")!,
			}),
		];
		notesTruncated = true;
		additionalChecklists = [
			noteRow("Older done", {
				id: "n-older-done",
				updatedAt: "2026-10-01T00:00:00.000Z",
				checklist: noteChecklist("- [x] Older done task")!,
			}),
			noteRow("Older earlier", {
				id: "n-older-earlier",
				updatedAt: "2026-11-01T00:00:00.000Z",
				checklist: noteChecklist("- [ ] Older earlier task")!,
			}),
			noteRow("Older later", {
				id: "n-older-later",
				updatedAt: "2026-11-02T00:00:00.000Z",
				checklist: noteChecklist("- [ ] Older later task")!,
			}),
		];
		noteBodies = {
			"n-top-open": "- [ ] Top task",
			"n-older-done": "- [x] Older done task",
			"n-older-earlier": "- [ ] Older earlier task",
			"n-older-later": "- [ ] Older later task",
		};
		await mount();
		expect(container.querySelector(".goblin-panel-group")?.textContent).toBe("3 to do");
		const labels = () => [...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent);
		expect(labels()).toEqual(["Top task", "Older later task"]);
		await click(container.querySelector(".panel-section .goblin-panel-footer"));
		expect(labels()).toEqual(["Top task", "Older later task", "Older earlier task"]);
		await openTaskDetail("Older later task");
		await waitFor(() => container.querySelector(".task-detail") !== null, "overflow detail");
		await waitFor(
			() => container.querySelector('[aria-label="Complete Older later task"]') !== null,
			"overflow step",
		);
		const doneBody = "- [x] Older later task";
		additionalChecklists = additionalChecklists.map((note) =>
			note.id === "n-older-later"
				? { ...note, rev: 2, stateRev: 2, checklist: noteChecklist(doneBody)! }
				: note,
		);
		noteBodies["n-older-later"] = doneBody;
		await act(async () => emitLiveVersions({ notes: `n${++liveN}` }));
		await waitFor(
			() => container.querySelector(".task-detail-done-trigger")?.textContent?.includes("1 completed step") === true,
			"overflow detail finished",
		);
		expect(container.querySelector(".task-detail")).not.toBeNull();
		expect(container.querySelector(".task-detail-done-trigger")?.textContent).toContain("1 completed step");
	});

	for (const phone of [false, true]) {
		test(`Activity filters overflow checklists to the current bot in the ${phone ? "sheet" : "column"}`, async () => {
			if (phone) {
				Reflect.set(win, "matchMedia", (query: string) => ({
					matches: query.includes("max-width: 720"),
					media: query,
					addEventListener() {},
					removeEventListener() {},
				}));
			}
			listBots = [{
				id: "bot-cook",
				name: "Cook",
				instructions: "",
				folder: null,
				model: null,
				thinking: null,
				mainConversationId: "app/cook-main",
				sideConversationIds: [],
				canMoveBack: false,
			}];
			convs = [convRow("Cook", { id: "app/cook-main" })];
			notes = [noteRow("Top plain", { id: "n-top-plain", botId: "bot-cook", updatedAt: "2099-01-01T00:00:00.000Z" })];
			notesTruncated = true;
			additionalChecklists = [
				noteRow("Cook overflow", {
					id: "n-cook",
					botId: "bot-cook",
					updatedAt: "2026-12-02T00:00:00.000Z",
					checklist: noteChecklist("- [ ] Cook overflow task")!,
				}),
				noteRow("Global overflow", {
					id: "n-global",
					botId: null,
					updatedAt: "2026-12-01T00:00:00.000Z",
					checklist: noteChecklist("- [ ] Global overflow task")!,
				}),
				noteRow("Other overflow", {
					id: "n-other",
					botId: "bot-other",
					updatedAt: "2026-12-03T00:00:00.000Z",
					checklist: noteChecklist("- [ ] Other overflow task")!,
				}),
				noteRow("Goblin overflow", {
					id: "n-goblin",
					updatedAt: "2026-12-04T00:00:00.000Z",
					checklist: noteChecklist("- [ ] Goblin overflow task")!,
				}),
			];
			win.history.replaceState(null, "", "/app/c/cook-main");
			await mount();
			if (phone) {
				await waitFor(() => container.querySelector("main > header .goblin-panel-toggle") !== null, "panel toggle");
				await click(container.querySelector("main > header .goblin-panel-toggle"));
				await waitFor(() => container.querySelector('[role="dialog"] .goblin-panel-sheet') !== null, "sheet");
			}
			const panel = phone
				? container.querySelector('[role="dialog"] .goblin-panel-sheet')
				: container.querySelector(".goblin-column");
			await waitFor(() => panel?.querySelector(".goblin-panel-group")?.textContent === "2 to do", "activity count");
			expect([...panel?.querySelectorAll(".panel-todo-text") ?? []].map((el) => el.textContent)).toEqual([
				"Cook overflow task", "Global overflow task",
			]);
			expect(panel?.textContent).not.toContain("Other overflow");
			expect(panel?.textContent).not.toContain("Goblin overflow");
		});
	}

	test("Activity ticks the chosen checkbox in place and Undo uses the new revision", async () => {
		await mountPacking();
		expect(tasks()).toHaveLength(2);
		await click(tasks()[1]);
		expect(notePatches).toEqual([{
			id: "n-packing", ifMatch: '"1"', body: { body: "🎒\r\n- [ ] Keys\r\n- [x] Hat\r\n- [x] Keys", expectedStateRev: 1 },
		}]);
		expect(tasks()).toHaveLength(1);
		expect(container.querySelector(".panel-checklist > button")?.textContent).toContain("2 of 3 done");
		await click(container.querySelector(".undo-action"));
		expect(notePatches[1]).toEqual({ id: "n-packing", ifMatch: '"2"', body: { body: packing, expectedStateRev: 2 } });
		expect(tasks()).toHaveLength(2);
		await click(container.querySelector(".panel-checklist > button"));
		expect(win.location.pathname).toBe("/app/");
		await waitFor(() => container.querySelector(".task-detail") !== null, "task detail");
		await click([...container.querySelectorAll(".task-detail button")].find((button) => button.textContent === "Open note"));
		expect(win.location.pathname).toBe("/app/n/n-packing");
	});

	test("Activity won't undo a checkbox over a newer edit while the save response was pending", async () => {
		await mountPacking();
		const gate = hold();
		notePatchHold = gate.promise;
		await click(tasks()[0]);
		expect(notePatches).toHaveLength(1);
		const newer = "- [ ] Passport";
		notes = [noteRow("Packing", { rev: 3, stateRev: 3, checklist: noteChecklist(newer)! })];
		noteBodies = { "n-packing": newer };
		gate.resolve();
		await settle();
		await click(container.querySelector(".undo-action"));
		expect(notePatches[1]?.ifMatch).toBe('"2"');
		expect(noteBodies["n-packing"]).toBe(newer);
		expect(container.querySelector(".goblin-panel [role=alert]")?.textContent).toContain("note changed");
		expect(container.querySelector(".panel-checklist")?.textContent).toContain("Passport");
	});

	test("Activity keeps a pending checklist action and Undo toast across list to detail", async () => {
		const body = ["- [x] One", "- [x] Two", "- [x] Three", "- [ ] Four", "- [ ] Five"].join("\n");
		notes = [noteRow("Print", { id: "n-print", checklist: noteChecklist(body)! })];
		noteBodies = { "n-print": body };
		await mount();
		const gate = hold();
		notePatchHold = gate.promise;
		await click(tasks()[0]);
		await waitFor(() => notePatches.length === 1, "list patch started");
		await openTaskDetailByFooter("n-print");
		await waitFor(() => container.querySelector('[aria-label="Complete Five"]') !== null, "detail loaded");
		expect((container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled).toBe(true);
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".undo-action") !== null, "shared undo toast in detail");
		expect(container.querySelector(".task-detail-meta")?.textContent).toContain("4 of 5 done");
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · Four");
		await click(container.querySelector(".undo-action"));
		await waitFor(() => notePatches.length === 2, "undo patch from detail");
		expect(notePatches[1]).toEqual({
			id: "n-print",
			ifMatch: '"2"',
			body: { body, expectedStateRev: 2 },
		});
		await waitFor(
			() => container.querySelector(".task-detail-meta")?.textContent?.includes("3 of 5 done") === true,
			"detail restored",
		);
	});

	test("Activity keeps a pending detail checklist action and Undo toast after Back to list", async () => {
		const body = "- [ ] One\n- [ ] Two";
		notes = [noteRow("Detail", { id: "n-detail", checklist: noteChecklist(body)! })];
		noteBodies = { "n-detail": body };
		await mount();
		await openTaskDetailByFooter("n-detail");
		await waitFor(() => container.querySelector('[aria-label="Complete One"]') !== null, "detail step");
		const gate = hold();
		notePatchHold = gate.promise;
		await click(container.querySelector('[aria-label="Complete One"]'));
		await waitFor(() => notePatches.length === 1, "detail patch started");
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to list");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".undo-action") !== null, "shared undo toast in list");
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · One");
		await click(container.querySelector(".undo-action"));
		await waitFor(() => notePatches.length === 2, "undo patch from list");
		expect(notePatches[1]).toEqual({
			id: "n-detail",
			ifMatch: '"2"',
			body: { body, expectedStateRev: 2 },
		});
		await waitFor(
			() => container.querySelectorAll(".panel-todo-text").length === 2,
			"list restored",
		);
	});

	test("Activity keeps an existing Undo toast across list and detail", async () => {
		const body = "- [ ] One\n- [ ] Two";
		notes = [noteRow("Toast", { id: "n-toast", checklist: noteChecklist(body)! })];
		noteBodies = { "n-toast": body };
		await mount();
		await click(container.querySelector('[aria-label="Complete One"]'));
		await waitFor(() => container.querySelector(".undo-message")?.textContent === "Done · One", "undo toast");
		await openTaskDetailByFooter("n-toast");
		await waitFor(() => container.querySelector(".task-detail") !== null, "detail open");
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · One");
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to list");
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · One");
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-toast"] === body, "toast undo reached original note");
		expect(notePatches[1]).toEqual({
			id: "n-toast",
			ifMatch: '"2"',
			body: { body, expectedStateRev: 2 },
		});
	});

	test("Activity resets pending task work and Undo on bot changes", async () => {
		listBots = [{
			id: "bot-cook",
			name: "Cook",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/cook-main",
			sideConversationIds: [],
			canMoveBack: false,
		}];
		convs = [convRow("Cook", { id: "app/cook-main" })];
		notes = [
			noteRow("Goblin", { id: "n-goblin", checklist: noteChecklist("- [ ] One")! }),
			noteRow("Cook", { id: "n-cook", botId: "bot-cook", checklist: noteChecklist("- [ ] Two")! }),
		];
		noteBodies = { "n-goblin": "- [ ] One", "n-cook": "- [ ] Two" };
		await mount();
		const gate = hold();
		notePatchHold = gate.promise;
		await click(container.querySelector('[aria-label="Complete One"]'));
		await waitFor(() => notePatches.length === 1, "old pending patch");
		notePatchHold = null;
		await act(async () => {
			win.history.pushState(null, "", "/app/c/cook-main");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
		await waitFor(() => container.querySelector('[aria-label="Complete Two"]') !== null, "cook panel");
		await click(container.querySelector('[aria-label="Complete Two"]'));
		await waitFor(() => notePatches.length === 2 && notePatches[1]?.id === "n-cook", "new scope patch");
		await waitFor(() => container.querySelector(".undo-action") !== null, "cook undo toast");
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · Two");
		await act(async () => gate.resolve());
		await settle();
		expect(container.querySelector(".undo-message")?.textContent).toBe("Done · Two");
		expect(container.querySelector(".goblin-panel")?.textContent).not.toContain("Done · One");
	});

	test("Activity shares task errors across views and resets them on bot changes", async () => {
		listBots = [{
			id: "bot-cook",
			name: "Cook",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/cook-main",
			sideConversationIds: [],
			canMoveBack: false,
		}];
		convs = [convRow("Cook", { id: "app/cook-main" })];
		notes = [
			noteRow("Goblin", { id: "n-goblin", checklist: noteChecklist("- [ ] One")! }),
			noteRow("Cook", { id: "n-cook", botId: "bot-cook", checklist: noteChecklist("- [ ] Two")! }),
		];
		noteBodies = { "n-goblin": "- [ ] One", "n-cook": "- [ ] Two" };
		await mount();
		await openTaskDetailByFooter("n-goblin");
		await waitFor(() => container.querySelector('[aria-label="Complete One"]') !== null, "detail step");
		conflictPatch = true;
		await click(container.querySelector('[aria-label="Complete One"]'));
		await waitFor(
			() => container.querySelector(".task-detail-error")?.textContent?.includes("note changed") === true,
			"detail error",
		);
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to list");
		await waitFor(
			() => container.querySelector(".goblin-panel [role=alert]")?.textContent?.includes("note changed") === true,
			"list error",
		);
		await act(async () => {
			win.history.pushState(null, "", "/app/c/cook-main");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
		await waitFor(() => container.querySelector('[aria-label="Complete Two"]') !== null, "cook panel");
		expect(container.querySelector(".goblin-panel [role=alert]")).toBeNull();
	});

	test("Activity scopes a failed Undo error to its own note in list and detail", async () => {
		const winter = "- [ ] Winter task";
		const packing = "- [ ] Packing task";
		notes = [
			noteRow("Winter", { id: "n-winter", checklist: noteChecklist(winter)! }),
			noteRow("Packing", { id: "n-packing", checklist: noteChecklist(packing)! }),
		];
		noteBodies = { "n-winter": winter, "n-packing": packing };
		await mount();
		await click(container.querySelector('[aria-label="Complete Winter task"]'));
		await waitFor(() => container.querySelector(".undo-action") !== null, "winter undo");
		const edited = "- [ ] Winter task edited";
		notes[0]!.rev = 3;
		notes[0]!.stateRev = 3;
		notes[0]!.checklist = noteChecklist(edited)!;
		noteBodies["n-winter"] = edited;
		await click(container.querySelector(".undo-action"));
		await waitFor(
			() => container.querySelector(".goblin-panel [role=alert]")?.textContent?.includes("Open it to undo this item") === true,
			"failed undo feedback",
		);
		await openTaskDetailByFooter("n-packing");
		await waitFor(() => container.querySelector('[aria-label="Complete Packing task"]') !== null, "packing detail loaded");
		expect(container.querySelector(".task-detail-error")).toBeNull();
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to list");
		expect(container.querySelector(".goblin-panel [role=alert]")?.textContent).toContain("Open it to undo this item");
		await openTaskDetailByFooter("n-winter");
		await waitFor(
			() => container.querySelector(".task-detail-error")?.textContent?.includes("Open it to undo this item") === true,
			"same note undo error",
		);
	});

	test("Activity scopes a failed tick error to its own note in list and detail", async () => {
		const winter = "- [ ] Winter task";
		const packing = "- [ ] Packing task";
		notes = [
			noteRow("Winter", { id: "n-winter", checklist: noteChecklist(winter)! }),
			noteRow("Packing", { id: "n-packing", checklist: noteChecklist(packing)! }),
		];
		noteBodies = { "n-winter": winter, "n-packing": packing };
		await mount();
		noteGetOverride = noteFull(
			noteRow("Winter", { id: "n-winter", rev: 2, stateRev: 2, checklist: noteChecklist(winter)! }),
			winter,
		);
		await click(container.querySelector('[aria-label="Complete Winter task"]'));
		noteGetOverride = null;
		await waitFor(
			() => container.querySelector(".goblin-panel [role=alert]")?.textContent?.includes("Check the list and try again") === true,
			"failed tick feedback",
		);
		await openTaskDetailByFooter("n-packing");
		await waitFor(() => container.querySelector('[aria-label="Complete Packing task"]') !== null, "packing detail loaded");
		expect(container.querySelector(".task-detail-error")).toBeNull();
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to list");
		expect(container.querySelector(".goblin-panel [role=alert]")?.textContent).toContain("Check the list and try again");
		await openTaskDetailByFooter("n-winter");
		await waitFor(
			() => container.querySelector(".task-detail-error")?.textContent?.includes("Check the list and try again") === true,
			"same note tick error",
		);
	});

	test("Activity refuses to tick a different item at the same position", async () => {
		await mountPacking();
		noteGetOverride = noteFull(noteRow("Packing", { rev: 2, stateRev: 2 }), packing.replace("Keys", "Coat"));
		await click(tasks()[0]);
		expect(notePatches).toEqual([]);
		expect(container.querySelector(".goblin-panel [role=alert]")?.textContent).toContain("note changed");
	});

	const winterTask = [
		"Waiting for gallery wall dimensions before ordering.",
		"",
		"- [x] Measure wall",
		"- [x] Pick frame",
		"- [x] Choose mat",
		"- [ ] Confirm print size with gallery",
		"- [ ] Place the order",
		"- [ ] Check the hanging rail",
		"- [ ] Arrange pickup",
		"",
		"Gallery confirmed the **oak frame** is in stock.",
	].join("\n");
	const openTaskDetail = async (triggerText?: string) => {
		const buttons = [...container.querySelectorAll<HTMLButtonElement>(".panel-todo-text")];
		await click(triggerText === undefined ? buttons[0] : buttons.find((button) => button.textContent === triggerText));
		await waitFor(() => container.querySelector(".task-detail") !== null, "task detail");
	};
	const openTaskDetailByFooter = async (noteId: string) => {
		await click(container.querySelector(`.panel-checklist[data-note-id="${noteId}"] .panel-checklist-open`));
		await waitFor(() => container.querySelector(".task-detail") !== null, "task detail");
	};

	test("Activity task detail opens in place with every step, intro, update and focus return", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		await mount();
		expect(tasks()).toHaveLength(3);
		expect(container.querySelectorAll(".panel-todo-text")).toHaveLength(3);
		expect(container.querySelector(".panel-checklist")?.textContent).not.toContain("Arrange pickup");
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(
			() => container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step').length === 4,
			"full open steps",
		);
		expect(win.location.pathname).toBe("/app/");
		expect(container.querySelector(".goblin-panel-header")).toBeNull();
		expect(container.querySelector(".goblin-panel [data-slot='tabs-list']")).toBeNull();
		const heading = container.querySelector(".task-detail-title");
		expect(heading?.textContent).toBe("Winter print show");
		expect((win.document.activeElement as unknown) === (heading as unknown)).toBe(true);
		expect(container.querySelector(".task-detail-intro")?.textContent).toContain(
			"Waiting for gallery wall dimensions before ordering.",
		);
		expect(container.querySelector(".task-detail-meta")?.textContent).toContain("3 of 7 done");
		expect(container.querySelector(".task-detail-meta")?.textContent).toContain("Updated");
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual([
			"Confirm print size with gallery",
			"Place the order",
			"Check the hanging rail",
			"Arrange pickup",
		]);
		expect(container.querySelector(".task-steps-done")).toBeNull();
		expect(container.querySelector(".task-detail-done-trigger")?.textContent).toContain("3 completed steps");
		expect(container.querySelector(".task-detail-update")?.textContent).toContain(
			"Gallery confirmed the oak frame is in stock.",
		);
		expect(container.querySelector(".task-detail-update strong")?.textContent).toBe("oak frame");
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back to Activity");
		expect(container.querySelector(".goblin-panel-header")).not.toBeNull();
		const focused = win.document.activeElement as unknown as HTMLElement | null;
		expect(focused?.classList.contains("panel-todo-text")).toBe(true);
		expect(focused?.textContent).toBe("Confirm print size with gallery");
	});

	test("Activity task detail selects a preview step immediately while the footer opens the whole task", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(
			() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label') !== null,
			"steps loaded",
		);
		const labels = () => [...container.querySelectorAll<HTMLButtonElement>('.task-steps[aria-label="Open steps"] button.task-step-label')];
		const selected = () => labels().filter((label) => label.getAttribute("aria-pressed") === "true");
		expect(selected()).toHaveLength(1);
		expect(selected()[0]?.textContent).toBe("Confirm print size with gallery");
		expect(container.querySelector(".task-detail-reply")?.textContent).toContain("Reply about step");
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back");
		await openTaskDetailByFooter("n-winter");
		await waitFor(
			() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label') !== null,
			"steps loaded",
		);
		expect(selected()).toEqual([]);
		expect(labels().every((label) => label.getAttribute("aria-pressed") === "false")).toBe(true);
		expect(container.querySelector(".task-detail-reply")?.textContent).toContain("Reply to task");
	});

	test("Activity keeps a third list expanded on Back and restores focus to that step", async () => {
		const titles = ["Packing", "Shopping", "Workshop"];
		notes = titles.map((title) =>
			noteRow(title, { checklist: noteChecklist(`- [ ] ${title} task`)! }),
		);
		noteBodies = Object.fromEntries(
			titles.map((title) => [`n-${title.toLowerCase()}`, `- [ ] ${title} task`]),
		);
		await mount();
		expect(tasks()).toHaveLength(2);
		await click(container.querySelector(".panel-section .goblin-panel-footer"));
		expect(tasks()).toHaveLength(3);
		await openTaskDetail("Workshop task");
		await waitFor(
			() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label') !== null,
			"workshop detail",
		);
		await click(container.querySelector('button[aria-label="Back to Activity"]'));
		await waitFor(() => container.querySelector(".task-detail") === null, "back");
		expect(tasks()).toHaveLength(3);
		expect(container.querySelector(".panel-section .goblin-panel-footer")?.textContent).toBe("Show fewer");
		const focused = win.document.activeElement as unknown as HTMLElement | null;
		expect(focused?.classList.contains("panel-todo-text")).toBe(true);
		expect(focused?.textContent).toBe("Workshop task");
	});

	test("Activity Back focuses the restored row without preventScroll and falls back to the tab", async () => {
		notes = ["Packing", "Shopping", "Workshop"].map((title) =>
			noteRow(title, { checklist: noteChecklist(`- [ ] ${title} task`)! }),
		);
		noteBodies = Object.fromEntries(notes.map((note) => [note.id, `- [ ] ${note.title} task`]));
		await mount();
		await click(container.querySelector(".panel-section .goblin-panel-footer"));
		const scrollAllowed = new Set<typeof win.document.activeElement>();
		const proto = win.HTMLElement.prototype;
		const original = proto.focus;
		proto.focus = function (this: typeof proto, options?: FocusOptions) {
			if (!options?.preventScroll) scrollAllowed.add(this);
			return original.call(this);
		};
		try {
			await openTaskDetail("Workshop task");
			await waitFor(
				() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label') !== null,
				"workshop detail",
			);
			scrollAllowed.clear();
			await click(container.querySelector('button[aria-label="Back to Activity"]'));
			await waitFor(() => container.querySelector(".task-detail") === null, "back");
			expect(win.document.activeElement?.textContent).toContain("Workshop task");
			expect(scrollAllowed.has(win.document.activeElement)).toBe(true);

			await openTaskDetail("Packing task");
			await waitFor(
				() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label') !== null,
				"packing detail",
			);
			scrollAllowed.clear();
			notes = [];
			await act(async () => emitLiveVersions({ notes: `n${++liveN}` }));
			await waitFor(() => container.querySelector(".task-detail") === null, "removed detail");
			await waitFor(() => win.document.activeElement?.getAttribute("role") === "tab", "fallback tab");
			expect(scrollAllowed.has(win.document.activeElement)).toBe(true);
		} finally {
			proto.focus = original;
		}
	});

	test("Activity task detail clears a selected step when the label changes and keeps the linked chat", async () => {
		notes = [noteRow("Links", { checklist: noteChecklist("- [ ] Old label\n- [ ] Keep")! })];
		noteBodies = { "n-links": "- [ ] Old label\n- [ ] Keep" };
		noteLastChat = { "n-links": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		win.history.replaceState(null, "", "/app/c/winter");
		await mount();
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "composer");
		await openTaskDetail("Old label");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat");
		expect(container.querySelector(".task-step-label[aria-pressed='true']")?.textContent).toBe("Old label");
		const changed = "- [ ] New label\n- [ ] Keep";
		notes = [noteRow("Links", { rev: 2, stateRev: 2, checklist: noteChecklist(changed)! })];
		noteBodies = { "n-links": changed };
		await act(async () => {
			emitLiveVersions({ notes: `n${++liveN}` });
		});
		await waitFor(
			() => [...container.querySelectorAll(".task-steps .task-step-label")].some((label) => label.textContent === "New label"),
			"changed label loaded",
		);
		expect(container.querySelector(".task-step-label[aria-pressed='true']")).toBeNull();
		expect(container.querySelector(".task-detail-reply")?.textContent).toContain("Reply to task");
		expect(container.querySelector(".task-detail-chat")).not.toBeNull();
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Links"), "reply in composer");
		expect(composerText()).not.toContain("Old label");
		expect(composerText()).not.toContain("New label");
	});

	test("Activity ignores a delayed first read and never selects a replacement at the same offset", async () => {
		const first = "- [ ] First";
		const third = "- [ ] Third";
		notes = [noteRow("Race", { checklist: noteChecklist(first)! })];
		noteBodies = { "n-race": first };
		noteLastChat = { "n-race": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		await mount();
		const gate = hold();
		noteGetHold = gate.promise;
		await openTaskDetail("First");
		await waitFor(() => noteGetHold === null, "initial read parked");
		notes = [noteRow("Race", { rev: 3, stateRev: 3, checklist: noteChecklist(third)! })];
		noteBodies = { "n-race": third };
		await act(async () => {
			emitLiveVersions({ notes: `n${++liveN}` });
		});
		await waitFor(
			() => container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label')?.textContent === "Third",
			"newer content",
		);
		expect(container.querySelector(".task-detail-chat")).not.toBeNull();
		gate.resolve();
		await settle();
		await settle();
		expect(container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label')?.textContent).toBe("Third");
		expect(container.querySelector(".task-step-label[aria-pressed=true]")).toBeNull();
		expect(container.querySelector(".task-detail-reply")?.textContent).toBe("Reply to task");
		expect(container.querySelector(".task-detail-chat")).not.toBeNull();
	});

	test("Activity ignores a held PATCH snapshot after a newer revision lands", async () => {
		const start = "- [ ] One\n- [ ] Two";
		const newer = "- [ ] One\n- [x] Two";
		notes = [noteRow("Held", { checklist: noteChecklist(start)! })];
		noteBodies = { "n-held": start };
		noteLastChat = { "n-held": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		await mount();
		await openTaskDetailByFooter("n-held");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat");
		await waitFor(() => container.querySelector('[aria-label^="Complete One"]') !== null, "step control");
		const gate = hold();
		notePatchHold = gate.promise;
		await click(container.querySelector('[aria-label^="Complete One"]'));
		expect(notePatches).toHaveLength(1);
		notes[0]!.rev = 3;
		notes[0]!.stateRev = 3;
		notes[0]!.checklist = noteChecklist(newer)!;
		noteBodies["n-held"] = newer;
		await act(async () => {
			emitLiveVersions({ notes: `n${++liveN}` });
		});
		await waitFor(
			() =>
				container.querySelector(".task-detail-done-trigger")?.textContent?.includes("1 completed step") === true &&
				[...container.querySelectorAll(".task-steps .task-step-label")].some((label) => label.textContent === "One"),
			"newer revision loaded",
		);
		expect(container.querySelector(".task-detail-chat")).not.toBeNull();
		gate.resolve();
		await settle();
		await settle();
		expect(container.querySelector(".task-detail-done-trigger")?.textContent).toContain("1 completed step");
		expect([...container.querySelectorAll(".task-steps .task-step-label")].map((label) => label.textContent)).toContain("One");
		expect(container.querySelector(".task-detail-chat")).not.toBeNull();
	});

	test("Activity task detail refuses a mismatched owner body and recovers with Retry", async () => {
		notes = [noteRow("Own", { checklist: noteChecklist("- [ ] Original")! })];
		noteBodies = { "n-own": "- [ ] Original" };
		const other = noteRow("Own", { checklist: noteChecklist("- [ ] Other owner")! });
		noteGetOverride = { ...noteFull(other, "- [ ] Other owner"), botId: "other-bot" };
		await mount();
		await openTaskDetail("Original");
		await waitFor(
			() => container.querySelector(".task-detail-error")?.textContent?.includes("changed") === true,
			"mismatch error",
		);
		expect(container.querySelector(".task-detail")?.textContent).not.toContain("Other owner");
		expect((container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled).toBe(true);
		noteGetOverride = null;
		await click([...container.querySelectorAll(".task-detail-error button")].find((button) => button.textContent === "Retry"));
		await waitFor(() => container.querySelector('[aria-label="Complete Original"]') !== null, "recovered detail");
		expect(container.querySelector(".task-detail-error")).toBeNull();
	});

	test("Activity long step labels stay bounded, plain and sibling to Open note", async () => {
		const long = "x".repeat(4001);
		const body = `- [ ] ${long}\n- [ ] Short`;
		notes = [noteRow("Long", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-long": body };
		await mount();
		await openTaskDetailByFooter("n-long");
		await waitFor(() => container.querySelector(".task-step-more") !== null, "long step fallback");
		const detail = container.querySelector(".task-detail")!;
		expect(detail.querySelector("button button")).toBeNull();
		expect(detail.querySelector(".task-step-label button")).toBeNull();
		expect(detail.querySelector(".task-step-label a")).toBeNull();
		const label = detail.querySelector<HTMLElement>("button.task-step-label");
		expect(label?.querySelector("button, a")).toBeNull();
		expect((label?.textContent ?? "").length).toBeLessThanOrEqual(501);
		expect(label?.textContent).not.toContain(long);
		const more = detail.querySelector<HTMLElement>(".task-step-more");
		expect(more?.textContent).toBe("Open note for the full step");
		expect(more?.parentElement?.classList.contains("task-step-body")).toBe(true);
		const checkbox = detail.querySelector<HTMLElement>('[aria-label^="Complete "]');
		expect(checkbox?.getAttribute("aria-label")?.length ?? 0).toBeLessThanOrEqual(130);
		await click(checkbox);
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo toast");
		const toast = container.querySelector(".undo-message")?.textContent ?? "";
		expect(toast.startsWith("Done · ")).toBe(true);
		expect(toast.length).toBeLessThanOrEqual(130);
		expect(toast).not.toContain(long);
	});

	test("Activity task detail keeps step context under its step and in completed disclosure", async () => {
		const body = [
			"* [ ] Measure the gallery wall\\",
			"  Waiting for the caretaker…",
			"",
			"  - Ask for the floor plan.",
			"* [ ] Order",
			"",
			"A real standalone update with **care**.",
		].join("\n");
		notes = [noteRow("Context", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-context": body };
		noteLastChat = { "n-context": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		win.history.replaceState(null, "", "/app/c/winter");
		await mount();
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "composer");
		expect(container.querySelector(".panel-checklist")?.textContent).not.toContain("Waiting for the caretaker");
		await openTaskDetailByFooter("n-context");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "step context");
		const openSteps = () =>
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step')];
		expect(openSteps()).toHaveLength(2);
		expect(openSteps()[0]?.querySelector(".task-step-label")?.textContent).toBe("Measure the gallery wall");
		expect(openSteps()[0]?.querySelector(".task-step-context")?.textContent).toContain(
			"Waiting for the caretaker…",
		);
		expect(openSteps()[0]?.querySelector(".task-step-context li")?.textContent).toContain("Ask for the floor plan.");
		expect(openSteps()[0]?.querySelector('[role="checkbox"]')?.getAttribute("aria-label")).toBe(
			"Complete Measure the gallery wall",
		);
		expect(openSteps()[1]?.querySelector(".task-step-context")).toBeNull();
		const update = container.querySelector(".task-detail-update")?.textContent ?? "";
		expect(update).toContain("A real standalone update with care.");
		expect(update).not.toContain("Waiting for the caretaker");
		await click(openSteps()[0]?.querySelector("button.task-step-label"));
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Context — Measure the gallery wall"),
			"reply without context",
		);
		expect(composerText()).toBe("Re: Context — Measure the gallery wall\n");
		expect(composerText()).not.toContain("Waiting for the caretaker");

		await waitFor(
			() => container.querySelector('[aria-label^="Complete Measure the gallery wall"]') !== null,
			"step control",
		);
		await click(container.querySelector('[aria-label^="Complete Measure the gallery wall"]'));
		await waitFor(
			() => container.querySelector(".task-detail-done-trigger")?.textContent?.includes("1 completed step") === true,
			"step completed",
		);
		expect(container.querySelector('.task-steps[aria-label="Open steps"] .task-step-context')).toBeNull();
		expect(container.querySelector(".task-detail-update")?.textContent).not.toContain("Waiting for the caretaker");
		expect(container.querySelector(".task-steps-done")).toBeNull();
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(
			() => container.querySelector(".task-steps-done .task-step-context") !== null,
			"completed context visible",
		);
		const doneStep = container.querySelector(".task-steps-done .task-step");
		expect(doneStep?.querySelector(".task-step-label")?.textContent).toBe("Measure the gallery wall");
		expect(doneStep?.querySelector(".task-step-context")?.textContent).toContain(
			"Waiting for the caretaker…",
		);
		expect(doneStep?.querySelector(".task-step-context li")?.textContent).toContain("Ask for the floor plan.");
		expect(noteBodies["n-context"]).toBe(body.replace("[ ]", "[x]"));
		expect(container.querySelectorAll(".task-step-context")).toHaveLength(1);
		expect(container.querySelector(".task-detail-update")?.textContent).toContain(
			"A real standalone update with care.",
		);
	});

	test("Activity can only tick the real task following a list item with a fenced example", async () => {
		const body = "- [x] Sand\n- ```\n  - [ ] example in a fence\n  ```\n- [ ] Varnish the shelf";
		notes = [noteRow("Shelf", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-shelf": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Varnish the shelf",
		]);
		await openTaskDetail("Varnish the shelf");
		const checkbox = '[aria-label="Complete Varnish the shelf"]';
		await waitFor(() => container.querySelector(checkbox) !== null, "real task");
		expect(container.querySelectorAll('.task-step [role="checkbox"]')).toHaveLength(1);
		await click(container.querySelector(checkbox));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo available");
		expect(noteBodies["n-shelf"]).toBe(body.replace("[ ] Varnish", "[x] Varnish"));
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-shelf"] === body, "original Markdown restored");
	});

	test("Activity task detail renders editor blank paragraphs without literal markup", async () => {
		const body = [
			"- [ ] Collect the order",
			"",
			"  ```",
			"  ref 4417",
			"  ```",
			"",
			"  Waiting for the pickup text",
			"",
			"The gallery opens on Friday.",
			"",
			"<br />",
			"",
			"Extra line.",
		].join("\n");
		notes = [noteRow("Pickup", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-pickup": body };
		await mount();
		await openTaskDetailByFooter("n-pickup");
		await waitFor(() => container.querySelector(".task-detail-update") !== null, "update");
		const update = container.querySelector(".task-detail-update");
		expect([...update?.querySelectorAll("p") ?? []].map((p) => p.textContent)).toEqual([
			"The gallery opens on Friday.",
			"Extra line.",
		]);
		expect(update?.textContent).not.toContain("<br />");
		expect(update?.querySelector("br")).toBeNull();
		expect(container.querySelector(".task-step-context .codeblock code")?.textContent).toBe("ref 4417");
	});

	test("Activity task detail hides blank-only intro, context and update bubbles", async () => {
		const body = "<br />\n\n- [ ] Collect the order\n  <br />\n\n<br />";
		notes = [noteRow("Collect", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-collect": body };
		await mount();
		await openTaskDetailByFooter("n-collect");
		await waitFor(
			() => container.querySelector('[aria-label="Complete Collect the order"]') !== null,
			"detail loaded",
		);
		expect(container.querySelector(".task-detail-intro")).toBeNull();
		expect(container.querySelector(".task-step-context")).toBeNull();
		expect(container.querySelector(".task-detail-update")).toBeNull();
		expect(container.querySelector(".task-detail")?.textContent).not.toContain("<br />");
	});

	test("Activity task detail shows bullet fenced examples as real code blocks", async () => {
		const body = [
			"- [x] Sand",
			"- ```",
			"  - [ ] example in a fence",
			"  ```",
			"- [ ] Varnish the shelf",
			"- [x] Hang",
			"  - ```",
			"    wall: brick",
			"    ```",
			"  - [ ] Buy picture rail",
		].join("\n");
		notes = [noteRow("Fixtures", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-fixtures": body };
		await mount();
		await openTaskDetailByFooter("n-fixtures");
		await waitFor(() => container.querySelector(".task-detail-update") !== null, "update");
		const update = container.querySelector(".task-detail-update");
		expect(update?.querySelector(".codeblock code")?.textContent).toBe("- [ ] example in a fence");
		expect(update?.querySelector(".md-list")).toBeNull();
		expect(update?.querySelector(".md-check")).toBeNull();
		expect(update?.textContent).not.toContain("```");
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed steps");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(
			() => container.querySelector(".task-steps-done .task-step-context .codeblock code") !== null,
			"context code",
		);
		const context = container.querySelector(".task-steps-done .task-step-context");
		expect(context?.querySelector(".codeblock code")?.textContent).toBe("wall: brick");
		expect(context?.querySelector(".md-list")).toBeNull();
		expect(context?.querySelector(".md-check")).toBeNull();
		expect(context?.textContent).not.toContain("```");
		expect([...container.querySelectorAll(".task-detail .md-check")]).toHaveLength(0);
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual(["Varnish the shelf", "Buy picture rail"]);
	});

	test("Activity task detail shows editor-saved blank bullets and fences as code", async () => {
		const body = [
			"* [x] Sand",
			"* <br />",
			"  ```",
			"  - [ ] example in a fence",
			"  ```",
			"* [ ] Varnish the shelf",
			"* [x] Hang",
			"  * <br />",
			"    ```",
			"    wall: brick",
			"    ```",
			"  * [ ] Buy picture rail",
		].join("\n");
		notes = [noteRow("Saved", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-saved": body };
		await mount();
		await openTaskDetailByFooter("n-saved");
		await waitFor(() => container.querySelector(".task-detail-update") !== null, "update");
		const update = container.querySelector(".task-detail-update");
		expect(update?.querySelector(".codeblock code")?.textContent).toBe("- [ ] example in a fence");
		expect(update?.querySelector(".md-list")).toBeNull();
		expect(update?.querySelector(".md-check")).toBeNull();
		expect(update?.textContent).not.toContain("```");
		expect(update?.textContent).not.toContain("<br />");
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed steps");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(
			() => container.querySelector(".task-steps-done .task-step-context .codeblock code") !== null,
			"context code",
		);
		const context = container.querySelector(".task-steps-done .task-step-context");
		expect(context?.querySelector(".codeblock code")?.textContent).toBe("wall: brick");
		expect(context?.querySelector(".md-list")).toBeNull();
		expect(context?.querySelector(".md-check")).toBeNull();
		expect(context?.textContent).not.toContain("```");
		expect(context?.textContent).not.toContain("<br />");
		expect([...container.querySelectorAll(".task-detail .md-check")]).toHaveLength(0);
	});

	test("Activity ignores a saved empty checkbox row and ticks the real step at its original mark", async () => {
		const body = "* [ ] Collect the order\n* [ ] <br />\n\nThe gallery opens on Friday.\n";
		notes = [noteRow("One Enter", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-one": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Collect the order",
		]);
		expect(container.querySelector(".panel-checklist")?.textContent).not.toContain("<br />");
		await openTaskDetailByFooter("n-one");
		const checkbox = '[aria-label="Complete Collect the order"]';
		await waitFor(() => container.querySelector(checkbox) !== null, "real step");
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual(["Collect the order"]);
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("<br />");
		expect(container.querySelector(".task-detail-update")?.textContent).toContain(
			"The gallery opens on Friday.",
		);
		await click(container.querySelector(checkbox));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo available");
		expect(noteBodies["n-one"]).toBe(body.replace("[ ] Collect", "[x] Collect"));
	});

	test("Activity task detail renders a quoted bullet fence as code inside the quote", async () => {
		const body = "- [ ] Paint\n\n> - ```\n>   quoted sample\n>   ```";
		notes = [noteRow("Quoted fence", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-quoted": body };
		await mount();
		await openTaskDetailByFooter("n-quoted");
		await waitFor(() => container.querySelector(".task-detail-update") !== null, "update");
		const update = container.querySelector(".task-detail-update");
		expect(update?.querySelectorAll("blockquote .codeblock")).toHaveLength(1);
		expect(update?.querySelector("blockquote .codeblock code")?.textContent).toBe("quoted sample");
		expect(update?.querySelector(".md-list")).toBeNull();
		expect(update?.querySelector(".md-check")).toBeNull();
		expect(update?.textContent).not.toContain("```");
	});

	test("Activity labels a typed line after editor breaks and ticks its original marker", async () => {
		const body = "* [ ] Seal the box\n* [ ] \\\n   \\\n  Book pickup\\\n  After lunch\n\nPost closes at four.\n";
		notes = [noteRow("Breaks", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-breaks": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Seal the box",
			"Book pickup",
		]);
		await openTaskDetailByFooter("n-breaks");
		const checkbox = '[aria-label="Complete Book pickup"]';
		await waitFor(() => container.querySelector(checkbox) !== null, "filled step");
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual(["Seal the box", "Book pickup"]);
		const steps = container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step');
		expect(steps[1]?.querySelector(".task-step-context")?.textContent).toBe("After lunch");
		expect(container.querySelector(".task-detail-update")?.textContent).toContain("Post closes at four.");
		await click(container.querySelector(checkbox));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo available");
		const mark = body.indexOf("[ ] \\") + 1;
		expect(noteBodies["n-breaks"]).toBe(body.slice(0, mark) + "x" + body.slice(mark + 1));
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed step");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(
			() => container.querySelector(".task-steps-done .task-step-context") !== null,
			"done context",
		);
		const done = container.querySelector(".task-steps-done .task-step-context");
		expect(done?.textContent).toBe("After lunch");
	});

	test("Activity task detail decodes whitespace entities in a typed label's context", async () => {
		const body = "* [ ] Seal the box\n* [ ] \\\n  &#x20;Send receipt\\\n  &#x20;For the buyer\n\nPost closes at four.\n";
		notes = [noteRow("Receipt", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-receipt": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Seal the box",
			"Send receipt",
		]);
		await openTaskDetailByFooter("n-receipt");
		await waitFor(() => container.querySelector('[aria-label="Complete Send receipt"]') !== null, "step");
		const steps = container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step');
		expect(steps[1]?.querySelector(".task-step-context")?.textContent).toBe("For the buyer");
		expect(container.querySelector(".task-detail")?.textContent).not.toContain("&#x20;");
		expect(container.querySelector(".task-detail-update")?.textContent).toContain("Post closes at four.");
	});

	test("Activity task detail keeps entity-prefixed explanation lines separate", async () => {
		const body = "* [ ] Seal the box\\\n  &#x20;Keep a copy\\\n  &#x20;For the buyer\n\nPost closes at four.\n";
		notes = [noteRow("Copy", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-copy": body };
		await mount();
		await openTaskDetailByFooter("n-copy");
		await waitFor(() => container.querySelector('[aria-label="Complete Seal the box"]') !== null, "step");
		const context = container.querySelector(".task-step-context");
		expect(context?.textContent?.split("\n").map((line) => line.trim())).toEqual([
			"Keep a copy",
			"For the buyer",
		]);
		expect(context?.textContent).not.toContain("&#x20;");
		expect(context?.querySelectorAll("p")).toHaveLength(1);
		expect(context?.querySelector("br")).not.toBeNull();
		expect(container.querySelector(".task-detail-update")?.textContent).toContain("Post closes at four.");
	});

	test("Activity task detail hides whitespace-only entity prose bubbles", async () => {
		const body = "&#x20;\n\n- [ ] Seal the box\n  &#9;\n\n&#32;\n";
		notes = [noteRow("Spaces", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-spaces": body };
		await mount();
		await openTaskDetailByFooter("n-spaces");
		await waitFor(() => container.querySelector('[aria-label="Complete Seal the box"]') !== null, "step");
		expect(container.querySelector(".task-detail-intro")).toBeNull();
		expect(container.querySelector(".task-step-context")).toBeNull();
		expect(container.querySelector(".task-detail-update")).toBeNull();
		expect(container.querySelector(".task-detail")?.textContent).not.toContain("&#");
	});

	test("Activity task detail keeps ordinary soft wraps without line breaks", async () => {
		const body = "- [ ] Seal the box\n  Waiting for the wall thickness so the\n  anchors match the plaster.\n\nThe gallery opens on Friday and\nPriya brings the ladder.";
		notes = [noteRow("Wrap", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-wrap": body };
		await mount();
		await openTaskDetailByFooter("n-wrap");
		await waitFor(() => container.querySelector('[aria-label="Complete Seal the box"]') !== null, "step");
		const context = container.querySelector(".task-step-context");
		expect(context?.textContent).toContain("Waiting for the wall thickness so the");
		expect(context?.textContent).toContain("anchors match the plaster.");
		expect(context?.querySelector("br")).toBeNull();
		const update = container.querySelector(".task-detail-update");
		expect(update?.textContent).toContain("The gallery opens on Friday and");
		expect(update?.textContent).toContain("Priya brings the ladder.");
		expect(update?.querySelector("br")).toBeNull();
	});

	test("Activity task detail renders escaped punctuation and hard breaks literally", async () => {
		const body = "- [ ] Frame prints\n  Frame is 5\\*7, file IMG_2041 \\[draft]\\\n  \\> 40 cm wide\\\n  \\- 2 spare hooks\\\n  \\# 12 on the ticket";
		notes = [noteRow("Frame", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-frame": body };
		await mount();
		await openTaskDetailByFooter("n-frame");
		await waitFor(() => container.querySelector('[aria-label="Complete Frame prints"]') !== null, "step");
		const context = container.querySelector(".task-step-context");
		const text = context?.textContent ?? "";
		expect(text).toContain("Frame is 5*7, file IMG_2041 [draft]");
		expect(text).toContain("> 40 cm wide");
		expect(text).toContain("- 2 spare hooks");
		expect(text).toContain("# 12 on the ticket");
		expect(text).not.toContain("\\");
		expect(context?.querySelectorAll("br")).toHaveLength(3);
		expect(context?.querySelector(".md-list")).toBeNull();
		expect(context?.querySelector("blockquote")).toBeNull();
		expect(context?.querySelector(".md-h")).toBeNull();
	});

	test("Activity step labels stay plain after the editor saves autolinks", async () => {
		const body = "* [ ] Order from <https://example.org/new> today\n* [x] Read <https://example.org/done> first\n\nEdit this line";
		notes = [noteRow("Label", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-label": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Order from https://example.org/new today",
		]);
		expect(container.querySelector(".panel-todo-text a")).toBeNull();
		await openTaskDetail("Order from https://example.org/new today");
		const checkbox = '[aria-label="Complete Order from https://example.org/new today"]';
		await waitFor(() => container.querySelector(checkbox) !== null, "open label");
		const openLabel = container.querySelector('.task-steps[aria-label="Open steps"] .task-step-label');
		expect(openLabel?.textContent).toBe("Order from https://example.org/new today");
		expect(openLabel?.querySelector("a")).toBeNull();
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("<https");
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "done trigger");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(() => container.querySelector(".task-step-done") !== null, "done step");
		const done = container.querySelector(".task-steps-done .task-step");
		expect(done?.querySelector(".task-step-label")?.textContent).toBe("Read https://example.org/done first");
		expect(done?.querySelector(".task-step-label a")).toBeNull();
		expect(done?.querySelector('[role="checkbox"]')?.getAttribute("aria-label")).toBe(
			"Reopen Read https://example.org/done first",
		);
		expect(openLabel?.getAttribute("aria-pressed")).toBe("true");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Label — Order from https://example.org/new today"),
			"reply",
		);
		expect(composerText()).toBe("Re: Label — Order from https://example.org/new today\n");
		await click(container.querySelector(checkbox));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
		expect(noteBodies["n-label"]).toBe(body.replace("[ ] Order", "[x] Order"));
		expect(container.querySelector(".undo-message")?.textContent).toBe(
			"Done · Order from https://example.org/new today",
		);
		expect(container.querySelector(".undo-message a")).toBeNull();
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-label"] === body, "undo body");
	});

	test("Activity keeps emphasized step labels plain with URL punctuation", async () => {
		const body = [
			"* [ ] Order the **frames at <https://example.org/foo>**, then call",
			"* [ ] **Buy <https://example.org/foo>**.",
			"* [ ] *See <https://example.org/new>*?",
			"* [x] ~~Skip <https://example.org/old>~~: done",
			"* [ ] **Tail <https://example.org/dir/_draft>\\_**",
		].join("\n");
		notes = [noteRow("Emph", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-emph": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Order the frames at https://example.org/foo, then call",
			"Buy https://example.org/foo.",
			"See https://example.org/new?",
		]);
		expect(container.querySelector(".panel-todo-text a")).toBeNull();
		await openTaskDetail("Order the frames at https://example.org/foo, then call");
		await waitFor(
			() => container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step').length === 4,
			"open steps",
		);
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual([
			"Order the frames at https://example.org/foo, then call",
			"Buy https://example.org/foo.",
			"See https://example.org/new?",
			"Tail https://example.org/dir/_draft_",
		]);
		for (const label of [
			"Order the frames at https://example.org/foo, then call",
			"Buy https://example.org/foo.",
			"See https://example.org/new?",
			"Tail https://example.org/dir/_draft_",
		]) {
			expect(container.querySelector(`[aria-label="Complete ${label}"]`)).not.toBeNull();
		}
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("**");
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("\\");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Emph — Order the frames at https://example.org/foo, then call"),
			"reply",
		);
		expect(composerText()).toBe("Re: Emph — Order the frames at https://example.org/foo, then call\n");
		await click(container.querySelector('[aria-label="Complete Buy https://example.org/foo."]'));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
		expect(noteBodies["n-emph"]).toBe(body.replace("[ ] **Buy", "[x] **Buy"));
		expect(container.querySelector(".undo-message")?.textContent).toBe(
			"Done · Buy https://example.org/foo.",
		);
		expect(container.querySelector(".undo-message a")).toBeNull();
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-emph"] === body, "undo body");
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "done trigger");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(() => container.querySelector(".task-step-done") !== null, "done step");
		const done = container.querySelector(".task-steps-done .task-step");
		expect(done?.querySelector(".task-step-label")?.textContent).toBe("Skip https://example.org/old: done");
		expect(done?.querySelector(".task-step-label a")).toBeNull();
		expect(done?.querySelector('[role="checkbox"]')?.getAttribute("aria-label")).toBe(
			"Reopen Skip https://example.org/old: done",
		);
	});

	test("Activity keeps nested URL labels plain beside punctuation in steps and replies", async () => {
		const body = [
			"* [ ] **Buy <https://example.org/foo>**—today",
			"* [ ] *See <https://example.org/new>*…",
			"* [ ] ~~Skip <https://example.org/old>~~;",
			"* [ ] **Read <https://example.org/done>**'s page",
			"* [ ] ~~**Buy https://example.org/foo**~~.",
			"* [ ] _**Send <https://example.org/baz>**_;",
		].join("\n");
		const labels = [
			"Buy https://example.org/foo—today",
			"See https://example.org/new…",
			"Skip https://example.org/old;",
			"Read https://example.org/done's page",
			"Buy https://example.org/foo.",
			"Send https://example.org/baz;",
		];
		notes = [noteRow("Angle", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-angle": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual(labels.slice(0, 3));
		await openTaskDetail(labels[0]!);
		await waitFor(() => container.querySelectorAll(".task-step-label").length === labels.length, "labels");
		expect([...container.querySelectorAll(".task-step-label")].map((el) => el.textContent)).toEqual(labels);
		expect([...container.querySelectorAll(".task-step [role=checkbox]")].map((el) => el.getAttribute("aria-label")))
			.toEqual(labels.map((label) => `Complete ${label}`));
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Angle"), "reply draft");
		expect(composerText()).toBe(`Re: Angle — ${labels[0]}\n`);
		await click(container.querySelector(`[aria-label="Complete ${labels[0]}"]`));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
		expect(container.querySelector(".undo-message")?.textContent).toBe(`Done · ${labels[0]}`);
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-angle"] === body, "restored source");
	});

	test("Activity preserves wildcard paths and consecutive styled links in labels and replies", async () => {
		const body = [
			"* [ ] *See <https://example.org/glob/*.js>*—then",
			"* [ ] *Find <https://example.org/search?q=*&n=1>*…",
			"* [ ] _Open <https://example.org/a/_/b>_;",
			"* [ ] **Old <https://example.org/a>**—**new <https://example.org/b>**;",
			"* [x] *Check <https://web.archive.org/web/*/example.org>*;",
		].join("\n");
		const labels = [
			"See https://example.org/glob/*.js—then",
			"Find https://example.org/search?q=*&n=1…",
			"Open https://example.org/a/_/b;",
			"Old https://example.org/a—new https://example.org/b;",
			"Check https://web.archive.org/web/*/example.org;",
		];
		notes = [noteRow("Paths", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-paths": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual(labels.slice(0, 3));
		await openTaskDetail(labels[0]!);
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(() => container.querySelectorAll(".task-step-label").length === labels.length, "labels");
		expect([...container.querySelectorAll(".task-step-label")].map((el) => el.textContent)).toEqual(labels);
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Paths"), "reply draft");
		expect(composerText()).toBe(`Re: Paths — ${labels[0]}\n`);
		await click(container.querySelector(`[aria-label="Complete ${labels[0]}"]`));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
		expect(container.querySelector(".undo-message")?.textContent).toBe(`Done · ${labels[0]}`);
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-paths"] === body, "restored source");
	});

	test("Activity keeps URL punctuation in plain step labels", async () => {
		const body = "* [ ] Star <https://example.org/a*b*c> today\n* [ ] Double <https://example.org/__init__/x> today\n* [ ] Tail <https://example.org/dir/_draft_> today\n* [ ] Photo <https://example.org/photo_2026> today";
		notes = [noteRow("Urls", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-urls": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Star https://example.org/a*b*c today",
			"Double https://example.org/__init__/x today",
			"Tail https://example.org/dir/_draft_ today",
		]);
		await openTaskDetailByFooter("n-urls");
		await waitFor(() => container.querySelector('[aria-label^="Complete Star"]') !== null, "steps");
		expect(
			[...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].map(
				(label) => label.textContent,
			),
		).toEqual([
			"Star https://example.org/a*b*c today",
			"Double https://example.org/__init__/x today",
			"Tail https://example.org/dir/_draft_ today",
			"Photo https://example.org/photo_2026 today",
		]);
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("<https");
	});

	for (const saved of [false, true]) {
		test(`Activity keeps full destinations inside formatting in ${saved ? "saved" : "bare"} previews`, async () => {
			const url = `https://example.org/orders/view?id=1406&token=${"abcdefgh".repeat(30)}&end=1`;
			const link = saved ? `<${url}>` : url;
			const body = `- [ ] First\n  (${link})\n- [ ] Second\n  **${link}**\n- [ ] Third\n  *${link}*?\n- [ ] Fourth\n  \`${link}\``;
			notes = [noteRow("Wrapped", { checklist: noteChecklist(body)! })];
			noteBodies = { "n-wrapped": body };
			await mount();
			await openTaskDetailByFooter("n-wrapped");
			await waitFor(() => container.querySelectorAll(".task-step-context").length === 4, "contexts");
			for (const expanded of [false, true, false]) {
				const rows = [...container.querySelectorAll(".task-step-context p")];
				const links = rows.flatMap((row) => [...row.querySelectorAll("a")]);
				expect(links.map((a) => a.getAttribute("href"))).toEqual([url, url, url]);
				for (const a of links) {
					const label = a.textContent ?? "";
					if (expanded) expect(label).toBe(url);
					else {
						expect(label.length).toBeLessThanOrEqual(231);
						expect(label).toBe(url.slice(0, label.length - 1) + "…");
					}
				}
				expect(rows[0]?.textContent).toBe(`(${links[0]?.textContent})`);
				expect(rows[1]?.querySelector("strong a")).toBe(links[1]);
				expect(rows[1]?.textContent).toBe(links[1]?.textContent);
				expect(rows[2]?.querySelector("em a")).toBe(links[2]);
				expect(rows[2]?.textContent).toBe(`${links[2]?.textContent}?`);
				expect(rows[3]?.querySelector("code")?.textContent?.startsWith(link.slice(0, 20))).toBe(true);
				for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
					await click(button);
				}
			}
		});
	}

	for (const saved of [false, true]) {
		test(`Activity closes emphasis around long ${saved ? "saved" : "bare"} links before trailing words`, async () => {
			const url = `https://example.org/orders/view?id=1406&token=${"abcdefgh".repeat(30)}&end=1`;
			const link = saved ? `<${url}>` : url;
			const examples = [
				[`**${link}**—then call`, "strong", "—then call"],
				[`**${link} today**`, "strong", " today"],
				[`*${link}*…later`, "em", "…later"],
				[`~~${link}~~; later`, "s", "; later"],
				[`~~**${link}**~~'s page`, "s strong", "'s page"],
				[`_(${link})_—after`, "em", ")—after"],
			] as const;
			const body = examples.map(([text], i) => `- [ ] Step ${i}\n  ${text}`).join("\n");
			notes = [noteRow("Dash", { checklist: noteChecklist(body)! })];
			noteBodies = { "n-dash": body };
			await mount();
			await openTaskDetailByFooter("n-dash");
			await waitFor(() => container.querySelectorAll(".task-step-context").length === examples.length, "contexts");
			for (const expanded of [false, true, false]) {
				const rows = [...container.querySelectorAll(".task-step-context p")];
				expect(rows.map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual(examples.map(() => url));
				for (const [i, [, tag, suffix]] of examples.entries()) {
					const row = rows[i]!;
					const anchor = row.querySelector(`${tag} a`);
					expect(anchor).not.toBeNull();
					expect(row.textContent).not.toMatch(/[*~_<>]/);
					if (expanded) expect(row.textContent?.endsWith(suffix)).toBe(true);
					else expect(anchor?.textContent?.endsWith("…")).toBe(true);
				}
				for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
					await click(button);
				}
			}
		});
	}

	test("Activity keeps named links across the preview cutoff even before the URL starts", async () => {
		const url = `https://example.org/orders/view?id=1406&token=${"abcdefgh".repeat(30)}&end=1`;
		const short = "https://example.org/short";
		const lead = "Ask the framer whether the oak sample arrived, then confirm the wall measurements with Sam and check that the hanging wire is rated for the weight of the two large pieces before anyone drills. When that is settled, open ";
		const examples = [
			[lead, "the framer order page", url, "the framer order page"],
			[lead, "the \\*framer\\* order", short, "the *framer* order"],
			[lead.slice(0, 145), "Long name with \\*stars\\* and more words that keep going on and on to the end", url, "Long name with *stars* and more words that keep going on and on to the end"],
			["[Earlier](https://example.org/first) " + lead.slice(0, 180), "the framer order page", short, "the framer order page"],
			[lead, "the **framer** order page", url, "the framer order page"],
			[lead.slice(0, 175), "the \\*framer\\* order", short, "the *framer* order"],
			["<https://example.org/first> " + lead.slice(0, 186), "the framer order page", short, "the framer order page"],
		] as const;
		const body = examples.map(([prefix, name, href], index) => {
			const link = `[${name}](${href})`;
			if (index === 5) return `- [ ] Step ${index}\n  ${prefix}**${link}**—then ask again`;
			return `- [ ] Step ${index}\n  ${prefix}${index === 2 ? `**${link}**` : link} today`;
		}).join("\n");
		notes = [noteRow("Boundary", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-boundary": body };
		await mount();
		await openTaskDetailByFooter("n-boundary");
		await waitFor(() => container.querySelectorAll(".task-step-context").length === examples.length, "contexts");
		for (const expanded of [false, true, false]) {
			const rows = [...container.querySelectorAll(".task-step-context p")];
			for (const [i, [, , href, expected]] of examples.entries()) {
				const row = rows[i];
				const link = [...(row?.querySelectorAll("a") ?? [])].at(-1);
				expect(link?.getAttribute("href")).toBe(href);
				expect(row?.textContent).not.toMatch(/[\[\]\uE000\uE001]|\*\*/);
				if (expanded) expect(link?.textContent).toBe(expected);
				else {
					expect(link?.textContent).toStartWith(expected.slice(0, 10));
					expect(link?.textContent).toEndWith("…");
					expect(row?.textContent?.length).toBeLessThanOrEqual(231);
				}
			}
			expect(rows[2]?.querySelector("strong a")?.textContent).toContain("*stars*");
			expect(rows[4]?.querySelector("a strong")?.textContent).toBe("framer");
			expect(rows[5]?.querySelector("strong a")?.textContent).toContain("*framer*");
			for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
				await click(button);
			}
		}
	});

	test("Activity renders named links with escapes and formatting before and after expanding", async () => {
		const url = `https://example.org/orders/view?id=1406&token=${"abcdefgh".repeat(30)}&end=1`;
		const saved = url.replaceAll("&", "\\&");
		const body = [
			`- [ ] Name\n  [Frame \\*A\\* order](${url}) after`,
			`- [ ] Saved\n  [framer order](${saved}) after`,
			`- [ ] Strike\n  **[~~${saved}~~](${saved})**'s page`,
			`- [ ] Other\n  [**A \\& B** and \\*C\\*](${saved}) after`,
		].join("\n");
		notes = [noteRow("Escapes", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-escapes": body };
		await mount();
		await openTaskDetailByFooter("n-escapes");
		await waitFor(() => container.querySelectorAll(".task-step-context").length === 4, "contexts");
		for (const expanded of [false, true, false]) {
			const rows = [...container.querySelectorAll(".task-step-context p")];
			const links = rows.map((row) => row.querySelector("a"));
			const suffix = expanded ? "" : "…";
			expect(links[0]?.textContent).toBe("Frame *A* order" + suffix);
			expect(links[0]?.querySelector("em")).toBeNull();
			expect(links[1]?.textContent).toBe("framer order" + suffix);
			expect(links[3]?.textContent).toBe("A & B and *C*" + suffix);
			expect(links[3]?.querySelector("strong")?.textContent).toBe("A & B");
			expect(rows[2]?.querySelector("strong a s")?.textContent).toStartWith(url.slice(0, 55));
			expect(links[2]?.textContent).not.toMatch(/[~\uE000\uE001]/);
			if (expanded) expect(links[2]?.textContent).toBe(url);
			else expect(links[2]?.textContent?.length).toBeLessThanOrEqual(231);
			expect(links.map((a) => a?.getAttribute("href"))).toEqual([url, url, url, url]);
			for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
				await click(button);
			}
		}
	});

	test("Activity preserves typed backslashes in the list and detail completion messages", async () => {
		const body = "- [ ] Delete " + "\\".repeat(3) + "*.tmp and C:" + "\\".repeat(3) + "_old";
		const label = "Delete \\*.tmp and C:\\_old";
		notes = [noteRow("Paths", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-paths": body };
		await mount();
		for (const selector of [".panel-todo-row", ".task-step"]) {
			if (selector === ".task-step") await openTaskDetailByFooter("n-paths");
			const control = () => container.querySelector(selector + ' [role="checkbox"]');
			await waitFor(() => control() !== null, "step control");
			expect(control()?.getAttribute("aria-label")).toBe("Complete " + label);
			await click(control());
			await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
			expect(container.querySelector(".undo-message")?.textContent).toBe("Done · " + label);
			await click(container.querySelector(".undo-action"));
			await waitFor(() => noteBodies["n-paths"] === body, "restored source");
		}
	});

	test("Activity keeps the literal star from an editor-saved step in the draft and toast", async () => {
		const body = "* [ ] Rate \\*best <https://example.org/glob/*.js> today\n* [x] Rate \\*best frame";
		const label = "Rate *best https://example.org/glob/*.js today";
		notes = [noteRow("Rate", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-rate": body };
		await mount();
		expect(container.querySelector(".panel-todo-text")?.textContent).toBe(label);
		await openTaskDetail(label);
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(() => container.querySelector('[aria-label="Reopen Rate *best frame"]') !== null, "saved label");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Rate"), "reply draft");
		expect(composerText()).toBe(`Re: Rate — ${label}\n`);
		await click(container.querySelector(`[aria-label="Complete ${label}"]`));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo");
		expect(container.querySelector(".undo-message")?.textContent).toBe(`Done · ${label}`);
		await click(container.querySelector(".undo-action"));
		await waitFor(() => noteBodies["n-rate"] === body, "restored source");
	});

	test("Activity preserves escaped backticks and brackets in labels and Reply drafts", async () => {
		const body = [
			"- [ ] Use \\`literal\\`",
			"- [ ] Read \\[docs](https://example.org)",
			"- [ ] Normal `code` [docs](https://example.org)",
		].join("\n");
		notes = [noteRow("Escapes", { id: "n-escapes", checklist: noteChecklist(body)! })];
		noteBodies = { "n-escapes": body };
		await mount();
		const labels = () => [...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent);
		expect(labels()).toEqual([
			"Use `literal`",
			"Read [docs](https://example.org)",
			"Normal code docs",
		]);
		await openTaskDetail("Use `literal`");
		await waitFor(
			() => container.querySelectorAll(".task-steps .task-step-label").length === 3,
			"detail steps",
		);
		expect([...container.querySelectorAll(".task-steps .task-step-label")].map((el) => el.textContent)).toEqual([
			"Use `literal`",
			"Read [docs](https://example.org)",
			"Normal code docs",
		]);
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Escapes"), "reply draft");
		expect(composerText()).toBe("Re: Escapes — Use `literal`\n");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity preserves multi-backtick code in labels and selected-step Reply drafts", async () => {
		const body = [
			"- [ ] Use ``a`b``",
			"- [ ] Use ```a``b```",
			"- [ ] **Mix** ``a *x* ` b`` and [docs](https://example.org)",
		].join("\n");
		notes = [noteRow("Code", { id: "n-code", checklist: noteChecklist(body)! })];
		noteBodies = { "n-code": body };
		await mount();
		expect([...container.querySelectorAll(".panel-todo-text")].map((el) => el.textContent)).toEqual([
			"Use a`b",
			"Use a``b",
			"Mix a *x* ` b and docs",
		]);
		await openTaskDetail("Use a`b");
		await waitFor(
			() => container.querySelectorAll(".task-steps .task-step-label").length === 3,
			"detail steps",
		);
		expect([...container.querySelectorAll(".task-steps .task-step-label")].map((el) => el.textContent)).toEqual([
			"Use a`b",
			"Use a``b",
			"Mix a *x* ` b and docs",
		]);
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Code"), "reply draft");
		expect(composerText()).toBe("Re: Code — Use a`b\n");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity preserves emphasis before long links and keeps named links with spaces intact", async () => {
		const url = `https://example.org/orders/view?id=1406&token=${"abcdefgh".repeat(30)}&end=1`;
		const body = [
			`- [ ] Bare\n  **Order ${url}**—then call`,
			`- [ ] Saved\n  **Order <${url}>**—then call`,
			`- [ ] Nested\n  First ~~*See <${url}> today*~~`,
			`- [ ] Named\n  [Framer order](${url})`,
		].join("\n");
		notes = [noteRow("Phrase", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-phrase": body };
		await mount();
		await openTaskDetailByFooter("n-phrase");
		await waitFor(() => container.querySelectorAll(".task-step-context").length === 4, "contexts");
		for (const expanded of [false, true, false]) {
			const rows = [...container.querySelectorAll(".task-step-context p")];
			expect(rows.map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([url, url, url, url]);
			for (const row of rows.slice(0, 2)) {
				expect(row.querySelector("strong")?.textContent).toStartWith("Order https://");
				expect(row.textContent).not.toContain("**");
				if (expanded) expect(row.textContent).toBe(`Order ${url}—then call`);
				else expect(row.textContent?.length).toBeLessThanOrEqual(231);
			}
			expect(rows[2]?.querySelector("s em")?.textContent).toStartWith("See https://");
			expect(rows[3]?.textContent).toBe(expanded ? "Framer order" : "Framer order…");
			for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
				await click(button);
			}
		}
	});

	test("Activity protects literal marks inside formatted saved links when shortening them", async () => {
		const urls = ["a*b*c", "a~~b~~c"].map((path) => `https://example.org/${path}/${"abcdefgh".repeat(30)}`);
		const body = `- [ ] First\n  *<${urls[0]}>*—then call\n- [ ] Second\n  ~~<${urls[1]}>~~…later`;
		notes = [noteRow("Literal", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-literal": body };
		await mount();
		await openTaskDetailByFooter("n-literal");
		await waitFor(() => container.querySelectorAll(".task-step-context").length === 2, "contexts");
		for (const action of ["Show more", "Show less"]) {
			const links = container.querySelectorAll(".task-step-context :is(em, s) a");
			expect([...links].map((a) => a.getAttribute("href"))).toEqual(urls);
			for (const button of container.querySelectorAll(".task-step-context .task-detail-prose-actions button")) {
				expect(button.textContent).toBe(action);
				await click(button);
			}
		}
	});

	for (const kind of ["bare", "angle", "named", "escaped"] as const) {
		test(`Activity shortens a long leading ${kind} link without breaking its href`, async () => {
			const longUrl = `https://example.org/orders/view?id=1406&token=${"abc_defg".repeat(30)}&end=1`;
			const label = kind === "named" ? "Order" : longUrl;
			const source = {
				bare: longUrl,
				angle: `<${longUrl}>`,
				named: `[Order](${longUrl})`,
				escaped: longUrl.replaceAll("_", "\\_"),
			}[kind];
			const body = `- [ ] Open order\n  ${source}\n\nEdit this line`;
			notes = [noteRow("Order", { checklist: noteChecklist(body)! })];
			noteBodies = { "n-order": body };
			await mount();
			await openTaskDetailByFooter("n-order");
			await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
			const context = () => container.querySelector(".task-step-context");
			const link = () => context()?.querySelector("p a");
			expect(link()?.getAttribute("href")).toBe(longUrl);
			expect(link()?.textContent).toBe(`${label.slice(0, 230)}…`);
			expect(context()?.textContent).not.toContain("<");
			const more = [...(context()?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Show more",
			);
			await click(more);
			expect(link()?.getAttribute("href")).toBe(longUrl);
			expect(link()?.textContent).toBe(label);
			const less = [...(context()?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Show less",
			);
			await click(less);
			expect(link()?.getAttribute("href")).toBe(longUrl);
			expect(link()?.textContent).toBe(`${label.slice(0, 230)}…`);
		});
	}

	test("Activity keeps a normal leading link with long trailing text intact", async () => {
		const body = `- [ ] Open order\n  https://example.org/start ${"word ".repeat(60)}end\n\nEdit this line`;
		notes = [noteRow("Normal", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-normal": body };
		await mount();
		await openTaskDetailByFooter("n-normal");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
		const context = () => container.querySelector(".task-step-context");
		const link = () => context()?.querySelector("p a");
		expect(link()?.getAttribute("href")).toBe("https://example.org/start");
		expect(link()?.textContent).toBe("https://example.org/start");
		const more = [...(context()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show more",
		);
		await click(more);
		expect(link()?.getAttribute("href")).toBe("https://example.org/start");
		expect(link()?.textContent).toBe("https://example.org/start");
		expect(context()?.textContent).toContain("end");
		const less = [...(context()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show less",
		);
		await click(less);
		expect(link()?.getAttribute("href")).toBe("https://example.org/start");
		expect(context()?.querySelector("p")?.textContent?.endsWith("…")).toBe(true);
	});

	test("Activity keeps the preview ellipsis out of a trailing complete bare URL href", async () => {
		const trailingUrl = "https://example.org/end";
		const body = `- [ ] Open order\n  ${"word ".repeat(40)}${trailingUrl} following words continue well past the preview cutoff\n\nEdit this line`;
		notes = [noteRow("Trailing", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-trailing": body };
		await mount();
		await openTaskDetailByFooter("n-trailing");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
		const context = () => container.querySelector(".task-step-context");
		const link = () => context()?.querySelector("p a");
		expect(link()?.getAttribute("href")).toBe(trailingUrl);
		expect(link()?.textContent).toBe(trailingUrl);
		expect(context()?.querySelector("p")?.textContent?.endsWith(`${trailingUrl}…`)).toBe(true);
		const more = [...(context()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show more",
		);
		await click(more);
		expect(link()?.getAttribute("href")).toBe(trailingUrl);
		expect(context()?.textContent).toContain("following words");
		const less = [...(context()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show less",
		);
		await click(less);
		expect(link()?.getAttribute("href")).toBe(trailingUrl);
		expect(link()?.textContent).toBe(trailingUrl);
	});

	test("Activity keeps a target beyond the render cap non-clickable", async () => {
		const huge = `https://example.org/${"a".repeat(20_050)}`;
		const body = `- [ ] Huge\n  ${huge}\n\nEdit this line`;
		notes = [noteRow("Huge", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-huge": body };
		await mount();
		await openTaskDetailByFooter("n-huge");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
		const context = () => container.querySelector(".task-step-context");
		expect(context()?.querySelector("a")).toBeNull();
		expect(context()?.textContent).not.toContain("<");
		expect(context()?.querySelector("p")?.textContent?.endsWith("…")).toBe(true);
		const more = [...(context()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show more",
		);
		await click(more);
		expect(context()?.querySelector("a")).toBeNull();
		expect(
			[...(context()?.querySelectorAll("button") ?? [])].some(
				(button) => button.textContent === "Open note for the rest",
			),
		).toBe(true);
	});

	test("Activity keeps the destination of a bare link with escaped punctuation before a hard break", async () => {
		const body = "- [ ] Send link\n  See https://example.org/photo\\_2026\\\n  For the buyer";
		notes = [noteRow("Photo", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-photo": body };
		await mount();
		await openTaskDetailByFooter("n-photo");
		await waitFor(() => container.querySelector('[aria-label="Complete Send link"]') !== null, "step");
		const context = container.querySelector(".task-step-context");
		const link = context?.querySelector("a");
		expect(link?.textContent).toBe("https://example.org/photo_2026");
		expect(link?.getAttribute("href")).toBe("https://example.org/photo_2026");
		expect(link?.querySelector("br")).toBeNull();
		expect(context?.querySelectorAll("br")).toHaveLength(1);
	});

	test("Activity task detail collapses hard-break prose without a stray backslash", async () => {
		const body = "- [ ] Seal\n\nCall the gallery about the hanging rail before Friday morning\\\nAsk whether they still hold the two spare picture hooks for the buyer\\\nMeasure the alcove wall again since the first figure looked wrong and note it on the ticket\\\nPhotograph the frames before wrapping them and send the pictures to Priya";
		notes = [noteRow("Rail", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-rail": body };
		await mount();
		await openTaskDetailByFooter("n-rail");
		await waitFor(() => container.querySelector('[aria-label="Complete Seal"]') !== null, "step");
		const update = () => container.querySelector(".task-detail-update");
		const copy = () => container.querySelector(".task-detail-update p");
		expect(copy()?.textContent?.endsWith("ticket…")).toBe(true);
		expect(copy()?.textContent).not.toContain("ticket\\");
		expect(copy()?.querySelectorAll("br")).toHaveLength(2);
		const more = [...(update()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show more",
		);
		await click(more);
		expect(copy()?.textContent).toContain(
			"Photograph the frames before wrapping them and send the pictures to Priya",
		);
		expect(copy()?.querySelectorAll("br")).toHaveLength(3);
		const less = [...(update()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Show less",
		);
		await click(less);
		expect(copy()?.textContent?.endsWith("ticket…")).toBe(true);
		expect(copy()?.querySelectorAll("br")).toHaveLength(2);
	});

	test("Activity task detail renders editor-saved autolinks and keeps other links intact", async () => {
		const body = [
			"- [ ] Seal",
			"  See <https://example.org/new> now.",
			"  (<https://example.org/punctuation>).",
			"  <https://example.org/photos>\\",
			"  Second buyer",
			"  Code `<https://example.org/code>` stays.",
			"  Plain https\\://example.org/plain stays.",
			"",
			"Named [docs](https://example.org/named) and bare https://example.org/bare stay.",
			"",
			"```",
			"<https://example.org/fenced>",
			"```",
		].join("\n");
		notes = [noteRow("Links", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-links": body };
		await mount();
		await openTaskDetailByFooter("n-links");
		await waitFor(() => container.querySelector('[aria-label="Complete Seal"]') !== null, "step");
		const context = container.querySelector(".task-step-context");
		const contextLinks = [...(context?.querySelectorAll("a") ?? [])];
		expect(contextLinks.map((link) => link.getAttribute("href"))).toEqual([
			"https://example.org/new",
			"https://example.org/punctuation",
			"https://example.org/photos",
		]);
		expect(contextLinks.map((link) => link.textContent)).toEqual([
			"https://example.org/new",
			"https://example.org/punctuation",
			"https://example.org/photos",
		]);
		expect(contextLinks.every((link) => link.getAttribute("target") === "_blank" && link.getAttribute("rel") === "noreferrer")).toBe(true);
		expect(context?.textContent).toContain("See https://example.org/new now.");
		expect(context?.textContent).toContain("(https://example.org/punctuation).");
		expect(context?.textContent).toContain("\nSecond buyer");
		expect(context?.querySelectorAll("br")).toHaveLength(1);
		expect(context?.querySelector("code")?.textContent).toBe("<https://example.org/code>");
		expect(context?.querySelector("code a")).toBeNull();
		expect(context?.textContent).toContain("https://example.org/plain stays.");
		expect(contextLinks.some((link) => link.getAttribute("href") === "https://example.org/plain")).toBe(false);
		const update = container.querySelector(".task-detail-update");
		const updateLinks = [...(update?.querySelectorAll("a") ?? [])];
		expect(updateLinks.map((link) => ({
			label: link.textContent,
			href: link.getAttribute("href"),
			target: link.getAttribute("target"),
			rel: link.getAttribute("rel"),
		}))).toEqual([
			{ label: "docs", href: "https://example.org/named", target: "_blank", rel: "noreferrer" },
			{ label: "https://example.org/bare", href: "https://example.org/bare", target: "_blank", rel: "noreferrer" },
		]);
		expect(update?.querySelector(".codeblock code")?.textContent).toBe("<https://example.org/fenced>");
		expect(update?.querySelector(".codeblock a")).toBeNull();
	});

	test("Activity task detail links mixed and uppercase editor autolinks with case preserved", async () => {
		const body = "- [ ] Seal\n  Mixed <HtTpS://Example.org/Mixed> and <HTTP://Example.org/Up> now.";
		notes = [noteRow("Case", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-case": body };
		await mount();
		await openTaskDetailByFooter("n-case");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
		const links = [...(container.querySelector(".task-step-context")?.querySelectorAll("a") ?? [])];
		expect(links.map((link) => link.textContent)).toEqual([
			"HtTpS://Example.org/Mixed",
			"HTTP://Example.org/Up",
		]);
		expect(links.map((link) => link.getAttribute("href"))).toEqual([
			"HtTpS://Example.org/Mixed",
			"HTTP://Example.org/Up",
		]);
		expect(container.querySelector(".task-step-context")?.textContent).toContain(
			"Mixed HtTpS://Example.org/Mixed and HTTP://Example.org/Up now.",
		);
	});

	test("Activity keeps adjacent bare and bracketed links separate", async () => {
		const body = "- [ ] Send links\n  https://example.org/a,<https://example.org/b>\\\n  For the buyer";
		notes = [noteRow("Adjacent", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-adjacent": body };
		await mount();
		await openTaskDetailByFooter("n-adjacent");
		await waitFor(() => container.querySelector(".task-step-context") !== null, "context");
		const context = container.querySelector(".task-step-context");
		expect(context?.querySelector("a a, a br")).toBeNull();
		expect([...(context?.querySelectorAll("a") ?? [])].map((link) => link.getAttribute("href"))).toEqual([
			"https://example.org/a",
			"https://example.org/b",
		]);
		expect(context?.querySelectorAll("br")).toHaveLength(1);
	});

	test("Activity task detail keeps parent paragraphs and code after a child with the completed parent", async () => {
		const body = [
			"- [ ] Frame the prints",
			"  - [ ] Order the glass",
			"",
			"  ```",
			"  ref 4417",
			"  ```",
			"",
			"  Waiting for the framer to reopen.",
			"",
			"The gallery opens on Friday.",
		].join("\n");
		notes = [noteRow("Prints", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-prints": body };
		await mount();
		await openTaskDetailByFooter("n-prints");
		const parent = '[aria-label="Complete Frame the prints"]';
		await waitFor(() => container.querySelector(parent) !== null, "parent step");
		const update = () => container.querySelector(".task-detail-update")?.textContent?.trim();
		expect(update()).toBe("The gallery opens on Friday.");
		await click(container.querySelector(parent));
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "parent completed");
		expect(container.querySelector(".task-detail-scroll")?.textContent).not.toContain("Waiting for the framer");
		await click(container.querySelector(".task-detail-done-trigger"));
		await waitFor(() => container.querySelector(".task-step-done") !== null, "completed step");
		const done = container.querySelector(".task-step-done");
		expect(done?.textContent).toContain("Waiting for the framer to reopen.");
		expect(done?.querySelector("code")?.textContent).toContain("ref 4417");
		expect(done?.textContent).not.toContain("Order the glass");
		expect(container.querySelector('[aria-label="Complete Order the glass"]')).not.toBeNull();
		expect(update()).toBe("The gallery opens on Friday.");
	});

	test("Activity task detail shows a reply failure and can retry", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/other" };
		convs = [convRow("Other", { id: "app/other" })];
		await mount();
		await openTaskDetailByFooter("n-winter");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat");
		const originalPush = win.history.pushState;
		const push = originalPush.bind(win.history);
		let fail = true;
		win.history.pushState = ((state: unknown, unused: string, url?: string | URL | null) => {
			if (fail) {
				fail = false;
				throw new Error("pushState failed");
			}
			push(state, unused, url ?? undefined);
		}) as History["pushState"];
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => container.querySelector(".task-detail-reply-error")?.textContent?.includes("Couldn't start a reply") === true,
			"reply error",
		);
		expect(win.location.pathname).toBe("/app/");
		win.history.pushState = originalPush;
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Winter print show"),
			"reply retry in composer",
		);
		expect(container.querySelector(".task-detail-reply-error")).toBeNull();
	});

	test("Activity phone Reply closes the sheet and focuses the real composer", async () => {
		Reflect.set(win, "matchMedia", (query: string) => ({
			matches: query.includes("max-width: 720"),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		}));
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		win.history.replaceState(null, "", "/app/c/winter");
		await mount();
		await waitFor(() => container.querySelector("main > header .goblin-panel-toggle") !== null, "header toggle");
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "composer");
		await click(container.querySelector("main > header .goblin-panel-toggle"));
		await waitFor(() => container.querySelector('[role="dialog"] .goblin-panel-sheet') !== null, "sheet");
		await click(container.querySelector('[role="dialog"] .panel-checklist-open'));
		await waitFor(() => container.querySelector(".task-detail") !== null, "task detail");
		await waitFor(() => container.querySelector('[aria-label^="Complete Confirm print size"]') !== null, "detail loaded");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => container.querySelector('[role="dialog"]') === null, "sheet closed");
		await waitFor(() => composerText().includes("Re: Winter print show"), "reply in composer");
		await waitFor(
			() => win.document.activeElement?.classList.contains("message-box") === true,
			"composer focused",
		);
		expect(win.document.activeElement?.classList.contains("goblin-panel-toggle")).toBe(false);
	});

	test("Activity task detail discloses completed steps and reopens one", async () => {
		const body = ["- [x] Done one", "- [ ] Open one", "- [x] Done two"].join("\n");
		notes = [noteRow("Mix", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-mix": body };
		await mount();
		await openTaskDetail("Open one");
		await waitFor(() => container.querySelector(".task-detail-done-trigger") !== null, "completed disclosure");
		expect(container.textContent).not.toContain("Done one");
		await click(container.querySelector(".task-detail-done-trigger"));
		expect(container.querySelectorAll(".task-step-done")).toHaveLength(2);
		expect(container.querySelector(".task-steps-done")?.textContent).toContain("Done one");
		await click(container.querySelector('[aria-label="Reopen Done one"]'));
		expect(notePatches).toEqual([{
			id: "n-mix",
			ifMatch: '"1"',
			body: { body: "- [ ] Done one\n- [ ] Open one\n- [x] Done two", expectedStateRev: 1 },
		}]);
		await waitFor(
			() => [...container.querySelectorAll('.task-steps[aria-label="Open steps"] .task-step-label')].some(
				(label) => label.textContent === "Done one",
			),
			"reopened step in open list",
		);
		expect(container.querySelector(".task-detail-done-trigger")?.textContent).toContain("1 completed step");
	});

	test("Activity task detail keeps the last ticked step open and Undo restores it", async () => {
		notes = [noteRow("Single", { checklist: noteChecklist("- [ ] Only step")! })];
		noteBodies = { "n-single": "- [ ] Only step" };
		await mount();
		await openTaskDetail("Only step");
		await waitFor(() => container.querySelector('[aria-label="Complete Only step"]') !== null, "step control");
		await click(container.querySelector('[aria-label="Complete Only step"]'));
		expect(notePatches[0]).toEqual({
			id: "n-single",
			ifMatch: '"1"',
			body: { body: "- [x] Only step", expectedStateRev: 1 },
		});
		await waitFor(
			() => container.querySelector(".task-detail-meta")?.textContent?.includes("1 of 1 done") === true,
			"all done",
		);
		expect(container.querySelector(".task-detail")).not.toBeNull();
		expect(container.querySelector(".panel-checklist")).toBeNull();
		await click(container.querySelector(".undo-action"));
		expect(notePatches[1]).toEqual({
			id: "n-single",
			ifMatch: '"2"',
			body: { body: "- [ ] Only step", expectedStateRev: 2 },
		});
		await waitFor(() => container.querySelector('[aria-label="Complete Only step"]') !== null, "reopened after undo");
	});

	test("Activity task detail previews long intro and update near 230 chars with Show more and less", async () => {
		const intro = `${"wall ".repeat(60)}INTRO_TAIL`;
		const update = `${"frame ".repeat(60)}UPDATE_TAIL **bold**`;
		const body = `${intro}\n\n- [ ] Check the wall\n\n${update}`;
		notes = [noteRow("Long update", { checklist: noteChecklist(body)! })];
		noteBodies = { "n-long": body };
		await mount();
		await openTaskDetailByFooter("n-long");
		await waitFor(() => container.querySelector(".task-detail-update") !== null, "update area");
		const introEl = container.querySelector(".task-detail-intro");
		const updateEl = container.querySelector(".task-detail-update");
		const introText = introEl?.querySelector("p")?.textContent ?? "";
		const updateText = updateEl?.querySelector("p")?.textContent ?? "";
		expect(introText).not.toContain("INTRO_TAIL");
		expect(updateText).not.toContain("UPDATE_TAIL");
		expect(introText.endsWith("wall…")).toBe(true);
		expect(updateText.endsWith("frame…")).toBe(true);
		expect(introText.length).toBeLessThanOrEqual(236);
		expect(updateText.length).toBeLessThanOrEqual(236);

		const introMore = [...(introEl?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent === "Show more",
		);
		await click(introMore);
		expect(container.querySelector(".task-detail-intro")?.textContent).toContain("INTRO_TAIL");
		const introLess = [...container.querySelectorAll<HTMLButtonElement>(".task-detail-intro button")].find(
			(button) => button.textContent === "Show less",
		);
		expect(introLess?.getAttribute("aria-expanded")).toBe("true");
		await click(introLess);
		expect(container.querySelector(".task-detail-intro")?.textContent).not.toContain("INTRO_TAIL");

		const updateMore = [...container.querySelectorAll<HTMLButtonElement>(".task-detail-update button")].find(
			(button) => button.textContent === "Show more",
		);
		await click(updateMore);
		expect(container.querySelector(".task-detail-update")?.textContent).toContain("UPDATE_TAIL");
		expect(container.querySelector(".task-detail-update strong")?.textContent).toBe("bold");
		const updateLess = [...container.querySelectorAll<HTMLButtonElement>(".task-detail-update button")].find(
			(button) => button.textContent === "Show less",
		);
		await click(updateLess);
		expect(container.querySelector(".task-detail-update")?.textContent).not.toContain("UPDATE_TAIL");
	});

	test("Activity task detail retries a failed load", async () => {
		notes = [noteRow("Retry", { checklist: noteChecklist("- [ ] Later")! })];
		noteBodies = { "n-retry": "- [ ] Later" };
		noteGetFail = true;
		await mount();
		await openTaskDetail("Later");
		await waitFor(
			() => container.querySelector(".task-detail-error")?.textContent?.includes("Couldn't load this checklist.") === true,
			"load error",
		);
		noteGetFail = false;
		await click([...container.querySelectorAll(".task-detail-error button")].find((button) => button.textContent === "Retry"));
		await waitFor(
			() => container.querySelector('[aria-label="Complete Later"]') !== null,
			"retried detail",
		);
	});

	test("Activity task detail opens a verified linked chat", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		const openChat = container.querySelector(".task-detail-chat");
		expect(openChat?.textContent).toBe("Open chat");
		await click(openChat);
		expect(win.location.pathname).toBe("/app/c/winter");
	});

	test("Activity task detail opens the exact old roll from a linked chat", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		rollingRows = [
			convRow("Latest roll", { id: "app/roll-latest" }),
			convRow("Older roll", { id: "app/roll-old" }),
		];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(
			() => container.querySelector(".rolling-history-bar")?.textContent?.includes("Back to latest") === true,
			"old roll open",
		);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("Activity task detail opens an older rolling chat beyond the chain and replies to current", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		noteLastChatRolling = { "n-winter": true };
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(
			() => container.querySelector(".rolling-history-bar")?.textContent?.includes("Back to latest") === true,
			"older rolling chat opened",
		);
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".task-detail")).not.toBeNull();
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Winter print show — Confirm print size with gallery"),
			"reply in latest roll",
		);
		expect(composerText()).toBe("Re: Winter print show — Confirm print size with gallery\n");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".rolling-history-bar")?.textContent).not.toContain("Back to latest");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity rechecks an older rolling link archived while detail was open", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		noteLastChatRolling = { "n-winter": true };
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		noteLastChatRolling = {};
		const gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "checking the archived link");
		await act(async () => gate.resolve());
		await waitFor(
			() => container.querySelector<HTMLButtonElement>(".task-detail-reply")?.disabled === false,
			"detail refreshed",
		);
		expect(container.querySelector(".task-detail-chat")).toBeNull();
		expect(container.querySelector(".rolling-history-bar")?.textContent).not.toContain("Back to latest");
	});

	test("Activity cancels a pending older rolling open after moving chats and still opens later", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		noteLastChatRolling = { "n-winter": true };
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		convs = [convRow("Side chat", { id: "app/side" })];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		let gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "first old open parked");
		await click(container.querySelector('nav[aria-label="Sidebar"] .conv-main[href="/app/c/side"]'));
		await waitFor(() => win.location.pathname === "/app/c/side", "side chat");
		await click(container.querySelector('nav[aria-label="Sidebar"] .conv-main[href="/app/rolling"]'));
		await waitFor(() => win.location.pathname === "/app/rolling", "back to main chat");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "detail refreshed after return");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".rolling-history-bar")?.textContent ?? "").not.toContain("Back to latest");

		gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "second old open parked");
		await click(container.querySelector('nav[aria-label="Sidebar"] .conv-main[href="/app/c/side"]'));
		await waitFor(() => win.location.pathname === "/app/c/side", "side chat with draft");
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "side composer");
		await typeInto(container.querySelector("form.composer .message-box")!, "side draft", win.HTMLTextAreaElement.prototype);
		expect(composerText()).toBe("side draft");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "detail refreshed in side chat");
		expect(win.location.pathname).toBe("/app/c/side");
		expect(composerText()).toBe("side draft");
		expect(container.querySelector(".rolling-history-bar")?.textContent ?? "").not.toContain("Back to latest");
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(
			() => container.querySelector(".rolling-history-bar")?.textContent?.includes("Back to latest") === true,
			"old roll opens deliberately",
		);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("Activity cancels a pending older rolling open from profile to a new side chat draft", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		noteLastChatRolling = { "n-winter": true };
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		convs = [convRow("Side chat", { id: "app/side" })];
		win.history.replaceState(null, "", "/app/c/side");
		await mount();
		await waitFor(() => container.querySelector(".goblin-profile-button") !== null, "panel profile button");
		await click(container.querySelector(".goblin-profile-button"));
		await waitFor(() => win.location.pathname === "/app/b/little-goblin", "profile page");
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		const gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "old open parked");
		await click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="New side chat"]'));
		await waitFor(() => win.location.pathname === "/app/", "new side chat");
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "new side composer");
		await typeInto(container.querySelector("form.composer .message-box")!, "new side draft", win.HTMLTextAreaElement.prototype);
		expect(composerText()).toBe("new side draft");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "detail refreshed");
		expect(win.location.pathname).toBe("/app/");
		expect(composerText()).toBe("new side draft");
		expect(container.querySelector(".rolling-history-bar")?.textContent ?? "").not.toContain("Back to latest");
	});

	test("Activity cancels a pending older rolling open from profile to Memory and back", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/roll-old" };
		noteLastChatRolling = { "n-winter": true };
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		convs = [convRow("Side chat", { id: "app/side" })];
		win.history.replaceState(null, "", "/app/c/side");
		await mount();
		await waitFor(() => container.querySelector(".goblin-profile-button") !== null, "panel profile button");
		await click(container.querySelector(".goblin-profile-button"));
		await waitFor(() => win.location.pathname === "/app/b/little-goblin", "profile page");
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		let gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "first old open parked");
		const profileNav = 'nav[aria-label="Little Goblin\'s profile"]';
		await click(container.querySelector(`${profileNav} a[href="/app/memory"]`));
		await waitFor(() => win.location.pathname === "/app/memory", "memory page");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "detail refreshed on memory");
		expect(win.location.pathname).toBe("/app/memory");
		expect(container.querySelector(".rolling-history-bar")?.textContent ?? "").not.toContain("Back to latest");

		gate = hold();
		noteGetHold = gate.promise;
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => noteGetHold === null, "second old open parked");
		await click(container.querySelector(`${profileNav} a[href="/app/b/little-goblin"]`));
		await waitFor(() => win.location.pathname === "/app/b/little-goblin", "profile again");
		await click(container.querySelector(`${profileNav} a[href="/app/memory"]`));
		await waitFor(() => win.location.pathname === "/app/memory", "memory again");
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "detail refreshed after return");
		expect(win.location.pathname).toBe("/app/memory");
		expect(container.querySelector(".rolling-history-bar")?.textContent ?? "").not.toContain("Back to latest");
	});

	test("Activity task detail ignores an older rolling indicator outside Little Goblin", async () => {
		listBots = [{
			id: "bot-cook",
			name: "Cook",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/cook-main",
			sideConversationIds: [],
			canMoveBack: false,
		}];
		convs = [convRow("Cook", { id: "app/cook-main" })];
		const body = "- [ ] Shared task";
		notes = [noteRow("Shared", { id: "n-shared", botId: null, checklist: noteChecklist(body)! })];
		noteBodies = { "n-shared": body };
		noteLastChat = { "n-shared": "app/roll-old" };
		noteLastChatRolling = { "n-shared": true };
		win.history.replaceState(null, "", "/app/c/cook-main");
		await mount();
		await waitFor(
			() => container.querySelector('.panel-checklist[data-note-id="n-shared"]') !== null,
			"shared task in cook panel",
		);
		await openTaskDetailByFooter("n-shared");
		await waitFor(() => container.querySelector('[aria-label="Complete Shared task"]') !== null, "detail loaded");
		expect(container.querySelector(".task-detail-chat")).toBeNull();
	});

	test("Activity task detail hides a linked chat that is missing", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/gone" };
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		expect(container.querySelector(".task-detail-chat")).toBeNull();
	});

	test("Activity task detail hides a linked chat that is archived", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/old" };
		convs = [convRow("Old chat", { id: "app/old", archivedAt: "2026-10-10T00:00:00.000Z" })];
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		expect(container.querySelector(".task-detail-chat")).toBeNull();
	});

	test("Activity task detail Reply keeps the draft, adds the selected step and sends nothing", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		win.history.replaceState(null, "", "/app/c/winter");
		await mount();
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "composer");
		await typeInto(
			container.querySelector(".message-box")!,
			"half a thought",
			win.HTMLTextAreaElement.prototype,
		);
		expect(composerText()).toBe("half a thought");
		await openTaskDetailByFooter("n-winter");
		await waitFor(() => container.querySelector('[aria-label="Complete Confirm print size with gallery"]') !== null, "detail loaded");
		expect(container.querySelector(".task-detail-reply")?.textContent).toContain("Reply to task");
		const step = [...container.querySelectorAll<HTMLButtonElement>('.task-steps[aria-label="Open steps"] .task-step-label')].find(
			(button) => button.textContent === "Confirm print size with gallery",
		);
		await click(step);
		expect(step?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector(".task-detail-reply")?.textContent).toContain("Reply about step");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => composerText().includes("Re: Winter print show — Confirm print size with gallery"),
			"reply in composer",
		);
		expect(composerText()).toBe(
			"half a thought\n\nRe: Winter print show — Confirm print size with gallery\n",
		);
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity Reply resolves a linked previous custom bot main to its latest chat draft", async () => {
		listBots = [{
			id: "bot-helper",
			name: "Helper",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/latest",
			previousMainConversationIds: ["app/old"],
			sideConversationIds: ["app/side"],
			canMoveBack: false,
		}];
		convs = [
			convRow("Latest main", { id: "app/latest" }),
			convRow("Old main", { id: "app/old" }),
			convRow("Side chat", { id: "app/side" }),
		];
		const body = "- [ ] Check the guest list";
		notes = [noteRow("Event", { id: "n-event", botId: "bot-helper", checklist: noteChecklist(body)! })];
		noteBodies = { "n-event": body };
		noteLastChat = { "n-event": "app/old" };
		win.history.replaceState(null, "", "/app/c/latest");
		saveComposerDraft("app/latest", textDraft("saved latest draft"));
		await mount();
		await waitFor(() => composerText() === "saved latest draft", "saved latest draft");
		await openTaskDetailByFooter("n-event");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		await click(container.querySelector(".task-detail-chat"));
		await waitFor(() => win.location.pathname === "/app/c/old", "historical chat");
		expect(container.querySelector(".task-detail")).not.toBeNull();
		expect(composerText()).toBe("");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => win.location.pathname === "/app/c/latest", "latest chat");
		await waitFor(() => composerText().includes("Re: Event"), "reply in latest draft");
		expect(composerText()).toBe("saved latest draft\n\nRe: Event\n");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
		await waitFor(
			() => JSON.stringify(loadComposerDraft("app/latest")) === JSON.stringify(textDraft("saved latest draft\n\nRe: Event\n")),
			"persisted latest draft",
		);
	});

	test("Activity Reply keeps a linked custom bot side chat as the target", async () => {
		listBots = [{
			id: "bot-helper",
			name: "Helper",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: "app/latest",
			previousMainConversationIds: ["app/old"],
			sideConversationIds: ["app/side"],
			canMoveBack: false,
		}];
		convs = [
			convRow("Latest main", { id: "app/latest" }),
			convRow("Old main", { id: "app/old" }),
			convRow("Side chat", { id: "app/side" }),
		];
		const body = "- [ ] Side task";
		notes = [noteRow("Side note", { id: "n-side", botId: "bot-helper", checklist: noteChecklist(body)! })];
		noteBodies = { "n-side": body };
		noteLastChat = { "n-side": "app/side" };
		win.history.replaceState(null, "", "/app/c/latest");
		await mount();
		await openTaskDetailByFooter("n-side");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat link");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => win.location.pathname === "/app/c/side", "side chat reply");
		await waitFor(() => composerText().includes("Re: Side note"), "side reply");
		expect(composerText()).toBe("Re: Side note\n");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity Reply cancels an undelivered task share after leaving and lets the operator reply again", async () => {
		notes = [noteRow("Winter print show", { checklist: noteChecklist(winterTask)! })];
		noteBodies = { "n-winter": winterTask };
		noteLastChat = { "n-winter": "app/winter" };
		convs = [convRow("Winter print show", { id: "app/winter" })];
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		win.history.replaceState(null, "", "/app/rolling");
		saveComposerDraft("app/winter", textDraft("existing side draft"));
		await mount();
		await openTaskDetail("Confirm print size with gallery");
		await waitFor(() => container.querySelector(".task-detail-chat") !== null, "open chat");
		const gate = hold();
		messagesHoldFor = "winter/messages";
		messagesHold = gate.promise;
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => win.location.pathname === "/app/c/winter", "destination route");
		expect((container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(container.querySelector("form.composer .message-box")).toBeNull();
		await act(async () => {
			win.history.replaceState(null, "", "/app/rolling");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
		await waitFor(() => win.location.pathname === "/app/rolling", "back to rolling");
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === false,
			"reply enabled after leaving",
		);
		expect(loadComposerDraft("app/winter")).toEqual(textDraft("existing side draft"));
		expect(composerText()).not.toContain("Re:");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => win.location.pathname === "/app/c/winter", "second destination route");
		expect(container.querySelector("form.composer .message-box")).toBeNull();
		messagesHoldFor = null;
		messagesHold = null;
		await act(async () => gate.resolve());
		await settle();
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "side composer");
		await waitFor(() => composerText().includes("Re: Winter print show"), "reply in existing draft");
		expect(composerText()).toBe(
			"existing side draft\n\nRe: Winter print show — Confirm print size with gallery\n",
		);
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === false,
			"new share acknowledged",
		);
		await waitFor(
			() => JSON.stringify(loadComposerDraft("app/winter")) === JSON.stringify(
				textDraft("existing side draft\n\nRe: Winter print show — Confirm print size with gallery\n"),
			),
			"persisted reply draft",
		);
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity Reply cancels an undelivered rolling share when the rolling chat changes", async () => {
		notes = [noteRow("Roll", { id: "n-roll", checklist: noteChecklist("- [ ] Check")! })];
		noteBodies = { "n-roll": "- [ ] Check" };
		rollingRows = [convRow("Roll one", { id: "app/roll-1" })];
		await mount();
		await openTaskDetail("Check");
		await waitFor(() => container.querySelector('[aria-label="Complete Check"]') !== null, "detail loaded");
		const gate = hold();
		messagesHoldFor = "roll-1/messages";
		messagesHold = gate.promise;
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => win.location.pathname === "/app/rolling", "rolling destination");
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === true,
			"rolling share pending",
		);
		rollingRows = [
			convRow("Roll two", { id: "app/roll-2" }),
			convRow("Roll one", { id: "app/roll-1" }),
		];
		await act(async () => {
			emitLiveVersions({ conversations: `c${++liveN}` });
		});
		await settle();
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === false,
			"rolling share canceled",
		);
		expect(composerText()).not.toContain("Re:");
		messagesHoldFor = null;
		messagesHold = null;
		await act(async () => gate.resolve());
		await settle();
		expect(composerText()).not.toContain("Re:");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Roll"), "reply in current rolling chat");
		expect(composerText()).toBe("Re: Roll — Check\n");
	});

	const startHeldRoutedReply = async () => {
		notes = [noteRow("Roll", { id: "n-roll", checklist: noteChecklist("- [ ] Check")! })];
		noteBodies = { "n-roll": "- [ ] Check" };
		rollingRows = [convRow("Roll old", { id: "app/roll-old" })];
		stored = [textMessage("old-message", "user", "old roll message")];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await waitFor(
			() => container.querySelector(".transcript")?.textContent?.includes("old roll message") === true,
			"old roll loaded",
		);
		await openTaskDetail("Check");
		await waitFor(() => container.querySelector('[aria-label="Complete Check"]') !== null, "detail loaded");
		const listGate = hold();
		const messagesGate = hold();
		conversationsListHold = listGate.promise;
		rollingRollReply = { conversationId: "app/roll-new", rolled: true };
		messagesHoldFor = "roll-new/messages";
		messagesHold = messagesGate.promise;
		stored = [];
		await click(container.querySelector(".ctx-gauge > .ctx-btn"));
		await waitFor(
			() => [...container.querySelectorAll(".ctx-act")].some((button) => button.textContent === "New conversation"),
			"new conversation action",
		);
		await click([...container.querySelectorAll(".ctx-act")].find((button) => button.textContent === "New conversation"));
		await waitFor(() => conversationsListHold === null, "list refresh parked");
		await waitFor(() => container.querySelector(".chat-loading-composer") !== null, "routed chat loading");
		saveComposerDraft("app/roll-new", textDraft("existing new draft"));
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === true,
			"reply pending while routed",
		);
		expect(container.querySelector(".transcript")?.textContent ?? "").not.toContain("old roll message");
		return { listGate, messagesGate };
	};

	test("Activity Reply cancels in the routed roll when another client rolls before the list returns", async () => {
		const { listGate, messagesGate } = await startHeldRoutedReply();
		rollingRows = [
			convRow("Roll later", { id: "app/roll-next" }),
			convRow("Roll new", { id: "app/roll-new" }),
			...rollingRows,
		];
		await act(async () => listGate.resolve());
		await settle();
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === false,
			"reply canceled before history resolves",
		);
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "later roll composer");
		await waitFor(() => composerText() === "existing new draft", "existing draft carried to later roll");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(composerText()).not.toContain("Re:");
		expect(loadComposerDraft("app/roll-new")).toBeNull();
		expect(JSON.stringify(loadComposerDraft("app/roll-next") ?? null)).not.toContain("Re:");
		messagesHoldFor = null;
		messagesHold = null;
		await act(async () => messagesGate.resolve());
		await settle();
		expect(win.location.pathname).toBe("/app/rolling");
		expect(composerText()).toBe("existing new draft");
		expect(composerText()).not.toContain("Re:");
		expect(JSON.stringify(loadComposerDraft("app/roll-new") ?? null)).not.toContain("Re:");
		expect(JSON.stringify(loadComposerDraft("app/roll-next") ?? null)).not.toContain("Re:");
		await click(container.querySelector(".task-detail-reply"));
		await waitFor(() => composerText().includes("Re: Roll"), "fresh reply in later roll");
		expect(composerText()).toBe("existing new draft\n\nRe: Roll — Check\n");
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity Reply lands once in a routed new rolling chat through held refreshes", async () => {
		const { listGate, messagesGate } = await startHeldRoutedReply();
		rollingRows = [convRow("Roll new", { id: "app/roll-new" }), ...rollingRows];
		await act(async () => listGate.resolve());
		await settle();
		expect(container.querySelector(".chat-loading-composer")).not.toBeNull();
		expect((container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(win.location.pathname).toBe("/app/rolling");
		messagesHoldFor = null;
		messagesHold = null;
		await act(async () => messagesGate.resolve());
		await settle();
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "new composer");
		await waitFor(() => composerText().includes("Re: Roll"), "reply once in new composer");
		expect(composerText()).toBe("existing new draft\n\nRe: Roll — Check\n");
		expect(composerText().match(/Re:/g)?.length).toBe(1);
		expect(container.querySelector(".transcript")?.textContent ?? "").not.toContain("old roll message");
		await waitFor(
			() => (container.querySelector(".task-detail-reply") as HTMLButtonElement | null)?.disabled === false,
			"reply acknowledged",
		);
		await waitFor(
			() => JSON.stringify(loadComposerDraft("app/roll-new")) === JSON.stringify(
				textDraft("existing new draft\n\nRe: Roll — Check\n"),
			),
			"draft persisted once",
		);
		expect(posts.some((post) => post.url === "/api/app/chat")).toBe(false);
	});

	test("Activity task detail refuses a stale stateRev and leaves the note body intact", async () => {
		notes = [noteRow("Stale", { checklist: noteChecklist("- [ ] One")! })];
		noteBodies = { "n-stale": "- [ ] One" };
		await mount();
		await openTaskDetail("One");
		await waitFor(() => container.querySelector('[aria-label="Complete One"]') !== null, "step control");
		notes[0]!.stateRev = 2;
		await click(container.querySelector('[aria-label="Complete One"]'));
		expect(notePatches).toEqual([]);
		expect(container.querySelector(".task-detail [role=alert]")?.textContent).toContain("note changed");
		expect(noteBodies["n-stale"]).toBe("- [ ] One");
	});

	test("Activity task detail Undo refuses after a stateRev-only owner move", async () => {
		notes = [noteRow("Stale undo", { checklist: noteChecklist("- [ ] One")! })];
		noteBodies = { "n-stale": "- [ ] One" };
		await mount();
		await openTaskDetail("One");
		await waitFor(() => container.querySelector('[aria-label="Complete One"]') !== null, "step control");
		await click(container.querySelector('[aria-label="Complete One"]'));
		await waitFor(() => container.querySelector(".undo-action") !== null, "undo toast");
		notes[0]!.stateRev = 3;
		await click(container.querySelector(".undo-action"));
		await waitFor(
			() => container.querySelector(".task-detail [role=alert]")?.textContent?.includes("note changed") === true,
			"undo conflict",
		);
		expect(noteBodies["n-stale"]).toBe("- [x] One");
		expect(notePatches[1]?.ifMatch).toBe('"2"');
		expect((notePatches[1]?.body as { expectedStateRev?: number }).expectedStateRev).toBe(2);
	});

	test("the Library tab lists pinned notes first and All notes opens the index", async () => {
		notes = [noteRow("Shopping"), noteRow("Trip plans", { pinnedAt: "2026-10-09T00:00:00Z" })];
		await mount();

		expect(await libraryRows()).toEqual(["Trip plans", "Shopping"]);

		await openPage("Notes");
		await settleSlow();
		expect(win.location.pathname).toBe("/app/notes");
		const main = container.querySelector("main")!;
		expect(main.textContent).toContain("Shopping");
		expect(main.textContent).toContain("Trip plans");
	});

	// The picker's debounce outlasts settle() — give it its own wait.
	const settleSlow = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 300));
		});
	};

	// The note autosave outlasts even that: PM's DOM observer →
	// Milkdown's ~200ms listener debounce → the editor's own 1s
	// save debounce. Real time — the debounce is the product's.
	const settleLong = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 1500));
		});
	};

	const notesTrigger = () => container.querySelector<HTMLButtonElement>("form.composer .notes-trigger");
	const openNotes = async () => {
		if (notesTrigger() !== null) return click(notesTrigger());
		await click(container.querySelector('form.composer button[aria-label="Add"]'));
		await click([...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent?.startsWith("Notes")) ?? null);
	};
	const pinStaged = async (title: string) => {
		await openNotes();
		await settleSlow();
		await click(document.querySelector(`button[aria-label="Pin ${title}"]`));
		await click(document.querySelector('button[aria-label="Close Notes"]'));
	};

	const changePinsInOtherTab = async (scope: "new" | "rolling", pins: ReturnType<typeof loadStagedPins>) => {
		const key = `goblin.composer-draft.v1:${scope}`;
		await act(async () => {
			const oldValue = win.localStorage.getItem(key);
			saveStagedPins(scope, pins);
			const newValue = win.localStorage.getItem(key);
			win.dispatchEvent(new win.StorageEvent("storage", {
				key, storageArea: win.localStorage,
				...(oldValue === null ? {} : { oldValue }),
				...(newValue === null ? {} : { newValue }),
			}));
		});
	};

	for (const rolling of [false, true]) {
		for (const result of ["success", "refusal", "failure"] as const) {
			test(`${rolling ? "rolling" : "new"} staged pins follow other tabs without changing the pending send on ${result}`, async () => {
				notes = [noteRow("Shopping"), noteRow("Plans"), noteRow("Later")];
				const scope = rolling ? "rolling" : "new";
				const shopping = { id: "n-shopping", title: "Shopping", owner: "Global" };
				const plans = { id: "n-plans", title: "Plans", owner: "Global" };
				const later = { id: "n-later", title: "Later", owner: "Global" };
				if (rolling) {
					win.history.replaceState(null, "", "/app/rolling");
					if (result !== "failure") rollingReply = { conversationId: "app/roll-first", rolled: true };
				} else if (result === "failure") failCreate = true;
				await mount();
				expect(notesTrigger()).toBeNull();
				await changePinsInOtherTab(scope, [shopping, plans]);
				expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
				await changePinsInOtherTab(scope, []);
				expect(notesTrigger()).toBeNull();
				await changePinsInOtherTab(scope, [plans]);
				expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");

				const gate = hold();
				if (rolling) rollingHold = gate.promise;
				else createHold = gate.promise;
				if (result === "refusal") createRefusedNotes = ["n-plans"];
				try {
					await sendComposer("send the visible selection");
					await changePinsInOtherTab(scope, [plans, later]);
					expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
				} finally {
					gate.resolve();
					await settle();
				}
				const send = posts.find((p) => p.url === (rolling ? "/api/app/chat" : "/api/app/conversations"));
				expect(send?.body).toMatchObject({ pinnedNoteIds: ["n-plans"] });
				expect(loadStagedPins(scope)).toEqual(result === "failure" ? [plans, later] : [later]);
				if (result !== "success") {
					expect(composerText()).toBe("send the visible selection");
					expect(notesTrigger()?.getAttribute("aria-label")).toBe(result === "failure" ? "Notes, 2 pinned" : "Notes, 1 pinned");
				}
			});
		}

		test(`${rolling ? "rolling" : "new"} staged pins survive remount and lock during a refused first send`, async () => {
			notes = [noteRow("Shopping"), noteRow("Plans"), noteRow("Later")];
			if (rolling) {
				win.history.replaceState(null, "", "/app/rolling");
				rollingReply = { conversationId: "app/roll-first", rolled: true };
			}
			await mount();
			await pinStaged("Shopping");
			await pinStaged("Plans");
			await typeInto(container.querySelector("form.composer .message-box")!, "keep me", win.HTMLTextAreaElement.prototype);
			await act(async () => root?.unmount());
			root = null;
			await mount();
			expect(composerText()).toBe("keep me");
			expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
			const gate = hold();
			if (rolling) rollingHold = gate.promise;
			else createHold = gate.promise;
			createRefusedNotes = ["n-shopping"];
			await act(async () => container.querySelector("form.composer")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
			await settle();
			await openNotes();
			await settleSlow();
			const pin = document.querySelector<HTMLButtonElement>('button[aria-label="Pin Later"]')!;
			expect(pin.disabled).toBe(true);
			await click(pin);
			expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
			gate.resolve();
			await settle();
			expect(composerText()).toBe("keep me");
			expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
			expect(loadStagedPins(rolling ? "rolling" : "new").map((pin) => pin.id)).toEqual(["n-plans"]);
			expect(document.querySelector<HTMLButtonElement>('button[aria-label="Pin Later"]')?.disabled).toBe(false);
			const send = posts.find((p) => p.url === (rolling ? "/api/app/chat" : "/api/app/conversations"));
			expect(send?.body).toMatchObject({ pinnedNoteIds: ["n-shopping", "n-plans"] });
		});

		test(`${rolling ? "rolling" : "new"} first send locks its pins and clears only its own selection on success`, async () => {
			notes = [noteRow("Shopping"), noteRow("Plans")];
			const other = rolling ? "new" : "rolling";
			saveStagedPins(other, [{ id: "other", title: "Other", owner: "Global" }]);
			if (rolling) {
				win.history.replaceState(null, "", "/app/rolling");
				rollingReply = { conversationId: "app/roll-first", rolled: true };
			}
			await mount();
			await pinStaged("Shopping");
			const gate = hold();
			if (rolling) rollingHold = gate.promise;
			else createHold = gate.promise;
			await sendComposer("send these pins");
			await openNotes();
			await settleSlow();
			expect(document.querySelector<HTMLButtonElement>('button[aria-label="Unpin Shopping"]')?.disabled).toBe(true);
			expect(document.querySelector<HTMLButtonElement>('button[aria-label="Pin Plans"]')?.disabled).toBe(true);
			expect(document.querySelector<HTMLButtonElement>('button[aria-label="Open Shopping"]')?.disabled).toBe(false);
			expect(loadStagedPins(other)).toEqual([{ id: "other", title: "Other", owner: "Global" }]);
			gate.resolve();
			await settle();
			expect(loadStagedPins(rolling ? "rolling" : "new")).toEqual([]);
			expect(loadStagedPins(other)).toHaveLength(1);
			const send = posts.find((p) => p.url === (rolling ? "/api/app/chat" : "/api/app/conversations"));
			expect(send?.body).toMatchObject({ pinnedNoteIds: ["n-shopping"] });
		});

		test(`${rolling ? "rolling" : "new"} first send unlocks and retains pins on failure`, async () => {
			notes = [noteRow("Shopping"), noteRow("Plans")];
			if (rolling) win.history.replaceState(null, "", "/app/rolling");
			else failCreate = true;
			await mount();
			await pinStaged("Shopping");
			const gate = hold();
			if (rolling) rollingHold = gate.promise;
			else createHold = gate.promise;
			await sendComposer("retry later");
			gate.resolve();
			await settle();
			expect(composerText()).toBe("retry later");
			expect(loadStagedPins(rolling ? "rolling" : "new").map((pin) => pin.id)).toEqual(["n-shopping"]);
			await openNotes();
			await settleSlow();
			expect(document.querySelector<HTMLButtonElement>('button[aria-label="Pin Plans"]')?.disabled).toBe(false);
			await click(document.querySelector('button[aria-label="Pin Plans"]'));
			expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
		});

		test(`${rolling ? "rolling" : "new"} pending pins do not lock the other draft`, async () => {
			notes = [noteRow("Shopping"), noteRow("Plans")];
			if (rolling) {
				win.history.replaceState(null, "", "/app/rolling");
				rollingReply = { conversationId: "app/roll-first", rolled: true };
			}
			await mount();
			await pinStaged("Shopping");
			const gate = hold();
			if (rolling) rollingHold = gate.promise;
			else createHold = gate.promise;
			await sendComposer("pending elsewhere");
			if (rolling) {
				await click(container.querySelector('button[aria-label="New side chat"]'));
			} else {
				await click(container.querySelector('a[href="/app/rolling"]'));
			}
			await pinStaged("Plans");
			expect(loadStagedPins(rolling ? "new" : "rolling").map((pin) => pin.id)).toEqual(["n-plans"]);
			expect(loadStagedPins(rolling ? "rolling" : "new").map((pin) => pin.id)).toEqual(["n-shopping"]);
			gate.resolve();
			await settle();
		});
	}

	test("Chat with this note cannot change a sending new draft, but another bot's note stays available", async () => {
		notes = [noteRow("Shopping"), noteRow("Recipes", { botId: "bot-cook" })];
		listBots = [{ id: "bot-cook", name: "Cook", instructions: "", folder: null, model: null, thinking: null, mainConversationId: "app/cook-main", sideConversationIds: [], canMoveBack: false }];
		await mount();
		await pinStaged("Shopping");
		const gate = hold();
		createHold = gate.promise;
		await sendComposer("pending");
		await click(notesTrigger());
		await settleSlow();
		await click(document.querySelector('button[aria-label="Open Shopping"]'));
		await settle();
		for (let i = 0; i < 20 && container.querySelector(".note-chat") === null; i++) await settle();
		expect(container.querySelector<HTMLButtonElement>(".note-chat")?.disabled).toBe(true);
		await act(async () => {
			win.history.pushState(null, "", "/app/n/n-recipes");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
		expect(container.querySelector<HTMLButtonElement>(".note-chat")?.disabled).toBe(false);
		gate.resolve();
		await settle();
		expect(loadStagedPins("new").map((pin) => pin.id)).toEqual(["n-shopping"]);
	});

	test("the composer offers no attach-a-note mode", async () => {
		notes = [noteRow("Shopping")];
		await mount();
		expect(container.querySelector('button[aria-label="Attach a note"]')).toBeNull();
		expect(notesTrigger()).toBeNull();
		await openNotes();
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes");
	});

	test("a new chat stages a pinned note and creates the chat with it", async () => {
		notes = [noteRow("Shopping")];
		await mount();
		await pinStaged("Shopping");
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
		await sendComposer("plan the week");
		const creates = posts.filter((p) => p.url === "/api/app/conversations");
		expect(creates).toHaveLength(1);
		expect((creates[0]!.body as { pinnedNoteIds?: string[] }).pinnedNoteIds).toEqual(["n-shopping"]);
		const chat = posts.find((p) => p.url === "/api/app/chat");
		const parts = (chat!.body as { message: { parts: { type: string }[] } }).message.parts;
		expect(parts.some((part) => part.type === "data-note")).toBe(false);
	});

	test("the first Little Goblin chat stages pins and sends them with its first message", async () => {
		notes = [noteRow("Shopping")];
		rollingRows = [];
		rollingReply = { conversationId: "app/roll-first", rolled: true };
		createRefusedNotes = ["n-shopping"];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		expect(container.textContent).toContain("your chat with Little Goblin starts here");
		await pinStaged("Shopping");
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
		await sendComposer("first words");
		expect(composerText()).toBe("first words");
		expect(container.querySelector('p.error[role="alert"]')?.textContent).toBe(
			"This chat can't use Shopping, so it was unpinned. Send again to start without it.",
		);
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes");
		createRefusedNotes = null;
		await pinStaged("Shopping");
		await act(async () =>
			container
				.querySelector("form.composer")!
				.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event),
		);
		await settle();
		const sends = posts.filter((p) => p.url === "/api/app/chat");
		expect(sends).toHaveLength(2);
		expect((sends[0]!.body as { pinnedNoteIds?: string[] }).pinnedNoteIds).toEqual(["n-shopping"]);
		expect((sends[1]!.body as { rolling?: boolean; pinnedNoteIds?: string[] })).toMatchObject({ rolling: true, pinnedNoteIds: ["n-shopping"] });
		expect(container.textContent).not.toContain("your chat with Little Goblin starts here");
	});

	test("a create that refuses a staged note unpins it and keeps the draft", async () => {
		notes = [noteRow("Shopping")];
		createRefusedNotes = ["n-shopping"];
		await mount();
		await pinStaged("Shopping");
		await sendComposer("keep this compose");
		expect(posts.filter((p) => p.url === "/api/app/chat")).toHaveLength(0);
		expect(composerText()).toBe("keep this compose");
		expect(container.querySelector('main p.error[role="alert"]')?.textContent).toBe(
			"This chat can't use Shopping, so it was unpinned. Send again to start without it.",
		);
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes");
		createRefusedNotes = null;
		await act(async () =>
			container
				.querySelector("form.composer")!
				.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event),
		);
		await settle();
		const creates = posts.filter((p) => p.url === "/api/app/conversations");
		expect(creates).toHaveLength(2);
		expect((creates[1]!.body as { pinnedNoteIds?: string[] }).pinnedNoteIds).toBeUndefined();
	});

	test("a stored data-note part renders as a chip that opens the note", async () => {
		notes = [noteRow("Shopping", { rev: 3 })];
		convs = [convRow("note chat")];
		stored = [
			{
				id: "m1",
				role: "user",
				parts: [
					{ type: "text", text: "take a look" },
					{
						type: "data-note",
						data: { id: "n-shopping", title: "Shopping", rev: 3, body: "milk", projectId: null },
					} as never,
				],
			},
		];
		await mount();
		await click(
			[...container.querySelectorAll(".conv-title")].find((t) => t.textContent === "note chat"),
		);
		const chip = container.querySelector(".note-chip");
		expect(chip).not.toBeNull();
		expect(chip!.textContent).toContain("Note · Shopping · rev 3");
		await click(chip!.querySelector("button.attachment-name"));
		expect(win.location.pathname).toBe("/app/n/n-shopping");
	});

	test("a fenced note block offers an append card that POSTs the body", async () => {
		notes = [noteRow("Shopping")];
		convs = [convRow("fence chat")];
		stored = [
			{
				id: "m1",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: 'here:\n\n````note title="List ideas"\nbread\n- milk\n\n```ts\ninner();\n```\n````',
					},
				],
			},
		];
		await mount();
		await click(
			[...container.querySelectorAll(".conv-title")].find((t) => t.textContent === "fence chat"),
		);
		const card = container.querySelector(".note-card");
		expect(card).not.toBeNull();
		expect(card!.textContent).toContain("inner()");
		await click(
			[...card!.querySelectorAll("button")].find((b) => b.textContent === "Append to note…"),
		);
		await settleSlow();
		await click(
			[...card!.querySelectorAll(".note-pick [role=option] button")].find(
				(b) => b.textContent === "Shopping",
			),
		);
		await settle();
		const append = posts.find((p) => p.url === "/api/app/notes/n-shopping/append");
		expect(append).toBeTruthy();
		expect((append!.body as { text: string }).text).toBe("bread\n- milk\n\n```ts\ninner();\n```");
		const status = card!.querySelector(".note-card-status")!.textContent!;
		expect(status).toContain("Appended to");
		expect(status).not.toContain("Created");
	});

	test("the append note picker discloses truncation until a complete search returns", async () => {
		notes = [noteRow("Shopping")];
		notesTruncated = true;
		convs = [convRow("fence chat")];
		stored = [
			{
				id: "m1",
				role: "assistant",
				parts: [{ type: "text", text: "```note\nbread" }],
			},
		];
		win.history.replaceState(null, "", "/app/c/fence");
		await mount();
		await click(container.querySelector(".note-card-append"));
		await settleSlow();
		const picker = container.querySelector(".note-pick")!;
		expect(picker.querySelector('[role="status"]')?.textContent).toContain(
			"Showing the first 1 matching notes",
		);
		notesTruncated = false;
		await typeInto(picker.querySelector("input")!, "Shopping", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(picker.querySelector('[role="status"]')).toBeNull();
		expect(picker.textContent).toContain("Shopping");
	});

	test("the note page shows the conflict bar when a title save hits a newer rev", async () => {
		notes = [noteRow("Shopping")];
		conflictPatch = true;
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		expect(win.location.pathname).toBe("/app/n/n-shopping");

		const title = container.querySelector("input.note-title")!;
		await typeInto(title, "Shopping 2", win.HTMLInputElement.prototype);
		await act(async () => {
			title.dispatchEvent(
				new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event,
			);
		});
		await settle();
		const bar = container.querySelector(".note-conflict");
		expect(bar).not.toBeNull();
		expect(bar!.textContent).toContain("rev 5");
		expect(bar!.textContent).toContain("Load theirs");
		expect(bar!.textContent).toContain("Keep mine");
	});

	test("confirming a dirty note's discard drops the unmount save; declining keeps the draft", async () => {
		notes = [noteRow("Shopping")];
		noteGetOverride = noteFull(notes[0]!, "original");
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		let pm: Element | null = null;
		for (let i = 0; i < 30 && pm === null; i++) {
			await settle();
			pm = container.querySelector(".ProseMirror");
		}
		expect(pm).not.toBeNull();
		const warnsOnUnload = () => {
			const event = new win.Event("beforeunload", { cancelable: true });
			win.dispatchEvent(event);
			return event.defaultPrevented;
		};
		expect(warnsOnUnload()).toBe(false);
		await act(async () => {
			pm!.querySelector("p")!.firstChild!.textContent = "paragraph to discard";
			await new Promise((resolve) => setTimeout(resolve, 280));
		});
		expect(warnsOnUnload()).toBe(true);
		await openPage("Archive");
		expect(confirmText(container)).toBe("Discard unsaved note edits and any conflict?");
		await answerConfirm(false);
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		expect(container.querySelector(".ProseMirror")?.textContent).toContain("paragraph to discard");
		await openPage("Archive");
		await answerConfirm(true);
		expect(win.location.pathname).toBe("/app/archive");
		await settleSlow();
		expect(patchCalls).toBe(0);
	});

	test("a clean focus refresh updates the title and flags", async () => {
		notes = [noteRow("Shopping")];
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		// The remote moved forward while we were away — clean page, so
		// the new title lands.
		noteGetOverride = {
			...noteFull(notes[0]!),
			title: "Groceries",
			rev: 2,
			stateRev: 2,
			pinnedAt: "2026-10-11T00:00:00.000Z",
			updatedAt: "2026-10-11T00:00:00.000Z",
		};
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Groceries",
		);
		expect(container.querySelector("main .pill")!.textContent).toBe("pinned");
	});

	test("a focus refresh meeting a dirty title raises the conflict bar", async () => {
		notes = [noteRow("Shopping")];
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		const title = container.querySelector("input.note-title")!;
		await typeInto(title, "Shopping 2", win.HTMLInputElement.prototype);
		noteGetOverride = {
			...noteFull(notes[0]!),
			rev: 2,
			stateRev: 2,
			title: "Remote",
			updatedAt: "z",
		};
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		const bar = container.querySelector(".note-conflict");
		expect(bar).not.toBeNull();
		// The local draft stands.
		expect((title as HTMLInputElement).value).toBe("Shopping 2");
	});

	test("a failed focus refresh shows an inline error and keeps the editor", async () => {
		notes = [noteRow("Shopping")];
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		noteGetFail = true;
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".error")!.textContent).toContain("Couldn't refresh");
		// The editor must still be mounted — a fatal return would have
		// dropped the buffer.
		expect(container.querySelector(".note-editor")).not.toBeNull();
	});

	test("a title blur while conflicted sends nothing — and restore stays locked", async () => {
		notes = [noteRow("Shopping")];
		conflictPatch = true;
		versionRows = [{ rev: 1, source: "app", conversation: null, at: "x", bytes: 4 }];
		versionPreview = {
			rev: 1,
			source: "app",
			conversation: null,
			at: "x",
			bytes: 4,
			title: "Shopping",
			body: "milk",
		};
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		const title = container.querySelector("input.note-title")!;
		await typeInto(title, "Shopping 2", win.HTMLInputElement.prototype);
		await act(async () => {
			title.dispatchEvent(
				new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event,
			);
		});
		await settle();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		expect(patchCalls).toBe(1);
		// A blur under the bar must not send the draft.
		await typeInto(title, "Shopping 3", win.HTMLInputElement.prototype);
		await act(async () => {
			title.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
		});
		await settle();
		expect(patchCalls).toBe(1);
		// Restore is locked while the conflict stands — it swaps the doc.
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Versions"),
		);
		await click(container.querySelector(".note-versions button.link"));
		const restore = [...container.querySelectorAll(".note-version-preview button")].find(
			(b) => b.textContent === "Restore",
		) as HTMLButtonElement;
		expect(restore.disabled).toBe(true);
		expect(container.querySelector(".note-version-preview")!.textContent).toContain(
			"Save or resolve edits before restoring",
		);
	});

	test("a focus refresh that shows our own unanswered save raises no conflict", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")!;
		const gate = hold();
		notePatchHold = gate.promise;
		await typeInto(title, "Groceries", win.HTMLInputElement.prototype);
		await act(async () => {
			(title as HTMLInputElement).blur();
		});
		expect(notePatches).toHaveLength(1);
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-conflict")).toBeNull();
		gate.resolve();
		await settle();
		expect(container.querySelector(".note-conflict")).toBeNull();
		const chat = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
			(b) => b.textContent === "Chat with this note",
		)!;
		expect(chat.disabled).toBe(false);
		expect(notePatches).toHaveLength(1);
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("milk");
	});

	test("a title reverted and blurred before the rename acknowledgement is saved next", async () => {
		notes = [noteRow("Shopping")];
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")! as HTMLInputElement;
		const gate = hold();
		notePatchHold = gate.promise;
		await typeInto(title, "Groceries", win.HTMLInputElement.prototype);
		await act(async () => {
			title.blur();
		});
		await typeInto(title, "Shopping", win.HTMLInputElement.prototype);
		await act(async () => {
			title.blur();
		});
		expect(notePatches).toHaveLength(1);
		gate.resolve();
		await settle();
		expect(notePatches).toHaveLength(2);
		expect((notePatches[1]!.body as { title: string }).title).toBe("Shopping");
		expect(notes[0]!.title).toBe("Shopping");
		expect(title.value).toBe("Shopping");
	});

	test("a delayed initial note fetch cannot roll back a newer focus response", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "old body" };
		const gate = hold();
		const fetch = globalThis.fetch;
		let first = true;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const result = fetch(input, init);
			if (first && input === "/api/app/notes/n-shopping" && (init?.method ?? "GET") === "GET") {
				first = false;
				return gate.promise.then(() => result);
			}
			return result;
		}) as typeof fetch;
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		noteGetOverride = {
			...noteFull(notes[0]!, "new body"),
			title: "Groceries",
			rev: 2,
			stateRev: 2,
		};
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Groceries",
		);
		gate.resolve();
		await settle();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Groceries",
		);
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("new body");
	});

	test("Enter + blur during a held title PATCH commit once — no false conflict", async () => {
		notes = [noteRow("Shopping")];
		const gate = hold();
		notePatchHold = gate.promise;
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")!;
		await typeInto(title, "Shopping 2", win.HTMLInputElement.prototype);
		await act(async () => {
			title.dispatchEvent(
				new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event,
			);
		});
		// The first PATCH is in flight — the blur's commit re-arms; a
		// second write on the same If-Match would land 409 after the
		// first and raise a conflict that never happened.
		await act(async () => {
			(title as HTMLInputElement).blur();
		});
		await settle();
		expect(patchCalls).toBe(1);
		// The held write already landed server-side (rev 2); releasing
		// the reply runs the armed commit, which no-ops on the landed
		// title instead of re-firing.
		gate.resolve();
		await settle();
		expect(patchCalls).toBe(1);
		expect(container.querySelector(".note-conflict")).toBeNull();
		// A later distinct commit still writes — the guard isn't a wedge.
		await typeInto(title, "Shopping 3", win.HTMLInputElement.prototype);
		await act(async () => {
			(title as HTMLInputElement).blur();
		});
		await settle();
		expect(patchCalls).toBe(2);
		expect(notePatches.at(-1)?.ifMatch).toBe('"2"');
	});

	// Mutate the rendered PM text node — the DOM observer reads it into
	// the doc, dirty lands synchronously via editor.dirty() even though
	// the autosave debounce (~1s) hasn't fired.
	const editBody = async (extra: string) => {
		const pm = container.querySelector(".ProseMirror")!;
		expect(pm).not.toBeNull();
		const textNode = pm.querySelector("p")!.firstChild!;
		await act(async () => {
			textNode.nodeValue = `${textNode.nodeValue ?? ""}${extra}`;
		});
		await settleSlow();
	};

	test("a same-rev archive flip under a dirty body raises the bar — the editor survives", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const pm = container.querySelector(".ProseMirror")!;
		await editBody("x");
		expect(notePatches).toHaveLength(0);
		// The server side archived the note — a flag flip moves only
		// the token, not rev or the stored body.
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.stateRev += 1;
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		// The same editor element stayed mounted — the readonly swap
		// would have dropped the dirty buffer it warns about.
		expect(container.querySelector(".ProseMirror")).toBe(pm);
		expect(pm.textContent).toContain("milkx");
		expect(container.querySelector(".note-readonly")).toBeNull();
		// Nothing may PATCH under the bar.
		await settleLong();
		expect(notePatches).toHaveLength(0);
	});

	test("Keep mine on an edited+archived conflict saves the buffer at the remote rev, then reads readonly", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		await editBody("x");
		// Remote wrote new content AND archived — a real rev bump.
		notes[0]!.rev = 2;
		notes[0]!.stateRev = 2;
		notes[0]!.title = "Remote";
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.updatedAt = "2026-10-12T00:00:00.000Z";
		noteBodies["n-shopping"] = "remote body";
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Keep mine"),
		);
		await settle();
		const mine = notePatches.at(-1);
		expect(mine).toBeTruthy();
		expect(mine!.ifMatch).toBe('"2"');
		expect((mine!.body as { body?: string }).body).toContain("milkx");
		// The saved note is still archived — the page settles to the
		// readonly view of what was written.
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.querySelector(".note-readonly")!.textContent).toContain("milkx");
	});

	test("Load theirs on an edited+archived conflict discards the buffer only on the click", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const pm = container.querySelector(".ProseMirror")!;
		await editBody("x");
		notes[0]!.rev = 2;
		notes[0]!.stateRev = 2;
		notes[0]!.title = "Remote";
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.updatedAt = "2026-10-12T00:00:00.000Z";
		noteBodies["n-shopping"] = "remote body";
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		// The buffer is still there.
		expect(pm.textContent).toContain("milkx");
		expect(notePatches).toHaveLength(0);
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Load theirs"),
		);
		await settle();
		expect(container.querySelector(".note-conflict")).toBeNull();
		const ro = container.querySelector(".note-readonly");
		expect(ro).not.toBeNull();
		expect(ro!.textContent).toContain("remote body");
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe("Remote");
	});

	test("a same-rev archive flip on a clean page just goes readonly", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.stateRev += 1;
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.querySelector(".note-readonly")!.textContent).toContain("milk");
	});

	// An archived note never mounts the editor — a stored draft would
	// hide in localStorage until somebody unarchived on faith. The bar
	// discloses it and offers the explicit paths without unarchiving.
	const DRAFT_KEY = `goblin.note-draft.v1:${encodeURIComponent("n-shopping")}`;
	const draftBar = () =>
		[...container.querySelectorAll('[role="alert"]')].find((el) =>
			el.textContent?.includes("draft"),
		);

	test("an archived note with a stored draft discloses it — show and discard", async () => {
		notes = [noteRow("Shopping", { archivedAt: "2026-10-12T00:00:00.000Z" })];
		noteBodies = { "n-shopping": "milk" };
		win.localStorage.setItem(
			DRAFT_KEY,
			JSON.stringify({
				version: 1,
				noteId: "n-shopping",
				baseRev: 1,
				baseBody: "milk",
				body: "unsaved typing",
			}),
		);
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		await settle();

		expect(container.querySelector(".ProseMirror")).toBeNull();
		expect(container.querySelector(".note-readonly")!.textContent).toContain("milk");
		const bar = draftBar();
		expect(bar?.textContent).toContain("Unsaved local edits");

		await click([...bar!.querySelectorAll("button")].find((b) => b.textContent === "Show draft"));
		expect(container.textContent).toContain("unsaved typing");
		// Nothing touched the record — viewing isn't consent to drop it.
		expect(win.localStorage.getItem(DRAFT_KEY)).toContain("unsaved typing");

		await click(
			[...bar!.querySelectorAll("button")].find((b) => b.textContent === "Discard draft"),
		);
		expect(win.localStorage.getItem(DRAFT_KEY)).toBeNull();
		expect(draftBar()).toBeUndefined();
	});

	test("an unreadable stored draft on an archived note warns without deleting it", async () => {
		notes = [noteRow("Shopping", { archivedAt: "2026-10-12T00:00:00.000Z" })];
		win.localStorage.setItem(DRAFT_KEY, "{not json");
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		await settle();

		const bar = draftBar();
		expect(bar?.textContent).toContain("couldn't be read");
		// The raw bytes never reach the alert text.
		expect(bar?.textContent).not.toContain("not json");
		// Held until the operator's explicit discard.
		expect(win.localStorage.getItem(DRAFT_KEY)).toBe("{not json");
		expect(bar?.textContent).toContain("Download draft");
		expect(bar?.textContent).not.toContain("Show draft");
		await click(
			[...bar!.querySelectorAll("button")].find((b) => b.textContent === "Discard draft"),
		);
		expect(win.localStorage.getItem(DRAFT_KEY)).toBeNull();
	});

	// A cleared title is a real in-progress edit too — the dirty
	// predicate compares drafts, not truthiness.
	for (const draft of ["Local title", ""]) {
		test(`a same-rev archive flip under a dirty title (${draft === "" ? "cleared" : "typed"}) keeps the draft and raises the bar`, async () => {
			notes = [noteRow("Shopping")];
			noteBodies = { "n-shopping": "milk" };
			await notePage("/app/n/n-shopping");
			const pm = container.querySelector(".ProseMirror")!;
			const title = container.querySelector("input.note-title")! as HTMLInputElement;
			await typeInto(title, draft, win.HTMLInputElement.prototype);
			notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
			notes[0]!.stateRev += 1;
			await act(async () => {
				win.dispatchEvent(new win.Event("focus"));
			});
			await settle();
			expect(container.querySelector(".note-conflict")).not.toBeNull();
			expect(title.value).toBe(draft);
			expect(container.querySelector(".ProseMirror")).toBe(pm);
			// Nothing may PATCH under the bar.
			await settleLong();
			expect(notePatches).toHaveLength(0);
		});
	}

	test("a trimmed title save syncs the draft — a remote flip doesn't read it as dirty", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")! as HTMLInputElement;
		await typeInto(title, "Groceries ", win.HTMLInputElement.prototype);
		await act(async () => {
			title.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
		});
		await settle();
		expect(notePatches).toHaveLength(1);
		expect((notePatches[0]!.body as { title?: string }).title).toBe("Groceries");
		// The stored title is trimmed — the draft follows it, or the
		// trailing whitespace reads as an unsaved edit forever.
		expect(title.value).toBe("Groceries");
		// Proof: a remote flag flip under a clean page goes readonly —
		// a stale-dirty draft would have raised the bar instead.
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.stateRev += 1;
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.querySelector(".note-readonly")!.textContent).toContain("milk");
	});

	const flagBtn = (label: string) =>
		[...container.querySelectorAll(".note-flags button")].find(
			(b) => b.textContent === label,
		) as HTMLButtonElement;

	test("a delayed flag ack can't resurrect the state it left — a newer remote stands", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const gate = hold();
		notePatchHold = gate.promise;
		await click(flagBtn("Pin"));
		expect(notePatches).toHaveLength(1); // parked, unanswered
		// While the pin ack hangs, a remote archive lands via focus —
		// newer than anything the held reply can describe.
		notes[0]!.archivedAt = "2026-10-12T00:00:00.000Z";
		notes[0]!.stateRev += 1;
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(container.querySelector(".note-readonly")).not.toBeNull();
		// The parked pin ack answers a state behind the adopted one —
		// it can't pull the page back to unarchived.
		gate.resolve();
		await settle();
		expect(container.querySelector(".note-readonly")).not.toBeNull();
		expect(container.querySelector(".note-conflict")).toBeNull();
	});

	for (const dirty of [false, true] as const) {
		test(`a flag ack carrying a remote rename ${dirty ? "keeps the dirty title behind the bar" : "lands the clean title"}`, async () => {
			notes = [noteRow("Shopping")];
			noteBodies = { "n-shopping": "milk" };
			await notePage("/app/n/n-shopping");
			const title = container.querySelector("input.note-title")! as HTMLInputElement;
			if (dirty) await typeInto(title, "Local title", win.HTMLInputElement.prototype);
			// A remote rename+content write landed before our pin PATCH —
			// the flag ack carries that state.
			notes[0]!.title = "Renamed Remotely";
			notes[0]!.rev = 2;
			notes[0]!.stateRev = 2;
			notes[0]!.updatedAt = "2026-10-12T00:00:00.000Z";
			noteBodies["n-shopping"] = "remote body";
			await click(flagBtn("Pin"));
			await settle();
			if (dirty) {
				// The local draft stands — the remote rename is theirs
				// to resolve, not ours to overwrite.
				expect(container.querySelector(".note-conflict")).not.toBeNull();
				expect(title.value).toBe("Local title");
			} else {
				expect(container.querySelector(".note-conflict")).toBeNull();
				expect(title.value).toBe("Renamed Remotely");
				expect(container.querySelector(".ProseMirror")!.textContent).toContain("remote body");
			}
		});
	}

	test("edits typed over an in-flight title PATCH aren't stamped over by its ack", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")! as HTMLInputElement;
		const gate = hold();
		notePatchHold = gate.promise;
		await typeInto(title, "Renamed", win.HTMLInputElement.prototype);
		await act(async () => {
			(title as HTMLInputElement).blur();
		});
		expect(notePatches).toHaveLength(1); // the "Renamed" write is held
		// A revert typed while the write hangs is dirty work — the
		// ack's trimmed echo must not overwrite it back to "Renamed".
		await typeInto(title, "Shopping", win.HTMLInputElement.prototype);
		gate.resolve();
		await settle();
		expect(title.value).toBe("Shopping");
		expect(container.querySelector(".note-conflict")).toBeNull();
		// The revert commits on the next blur like any edit.
		await act(async () => {
			title.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
		});
		await settle();
		expect(notePatches).toHaveLength(2);
		expect((notePatches[1]!.body as { title?: string }).title).toBe("Shopping");
	});

	const openVersions = async () => {
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Versions"),
		);
		await click(container.querySelector(".note-versions button.link"));
		return [...container.querySelectorAll(".note-version-preview button")].find(
			(b) => b.textContent === "Restore" || b.textContent === "Restoring…",
		) as HTMLButtonElement;
	};

	// The real restore endpoint writes the version's title/body at a
	// fresh rev — the fixture store reflects that the moment the POST
	// lands, so GETs and held replies stay coherent.
	const restoreFixture = () => {
		notes = [noteRow("Shopping", { rev: 5, stateRev: 5 })];
		noteBodies = { "n-shopping": "current" };
		versionRows = [{ rev: 1, source: "app", conversation: null, at: "x", bytes: 4 }];
		versionPreview = {
			rev: 1,
			source: "app",
			conversation: null,
			at: "x",
			bytes: 4,
			title: "Old Title",
			body: "old",
		};
		restoreReply = {
			...noteFull(notes[0]!, "old"),
			rev: 6,
			stateRev: 6,
			title: "Old Title",
			updatedAt: "2026-10-12T00:00:00.000Z",
		};
	};

	test("an in-flight restore can't clobber intervening edits — the bar decides", async () => {
		restoreFixture();
		const gate = hold();
		await notePage("/app/n/n-shopping");
		const restore = await openVersions();
		expect(restore.disabled).toBe(false);
		restoreHold = gate.promise;
		await click(restore);
		expect(posts.filter((p) => p.url.endsWith("/restore"))).toHaveLength(1);
		// A duplicate click can't launch a second swap while one flies.
		expect(
			(
				[...container.querySelectorAll(".note-version-preview button")].find(
					(b) => b.textContent === "Restoring…",
				) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await editBody("x");
		gate.resolve();
		await settle();
		// The edit wins the swap — bar up, buffer kept.
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("currentx");
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Shopping",
		);
		// No autosave may overwrite under the bar.
		await settleLong();
		expect(notePatches).toHaveLength(0);
		// Keep mine writes the local buffer at the restore's rev.
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Keep mine"),
		);
		await settle();
		const mine = notePatches.at(-1)!;
		expect(mine.ifMatch).toBe('"6"');
		expect((mine.body as { body?: string }).body).toContain("currentx");
	});

	test("an in-flight restore meeting an unsaved title keeps the draft and adopts metadata", async () => {
		restoreFixture();
		const gate = hold();
		await notePage("/app/n/n-shopping");
		const restore = await openVersions();
		restoreHold = gate.promise;
		await click(restore);
		const title = container.querySelector("input.note-title")! as HTMLInputElement;
		await typeInto(title, "Local title", win.HTMLInputElement.prototype);
		gate.resolve();
		await settle();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		// The returned title must not stamp over the draft.
		expect(title.value).toBe("Local title");
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("current");
	});

	test("a restore on a clean buffer reloads the doc and title", async () => {
		restoreFixture();
		await notePage("/app/n/n-shopping");
		await click(await openVersions());
		await settle();
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("old");
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Old Title",
		);
		expect(container.querySelector(".note-conflict")).toBeNull();
	});

	test("a stale restore answer can't roll back a newer saved rev", async () => {
		restoreFixture();
		const gate = hold();
		await notePage("/app/n/n-shopping");
		const restore = await openVersions();
		restoreHold = gate.promise;
		await click(restore);
		// The restore landed server-side the moment the POST did — a
		// focus refresh adopts it cleanly while the reply is held.
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Old Title",
		);
		await editBody("x");
		await settleLong();
		expect(notePatches).toHaveLength(1);
		expect(notePatches[0]!.ifMatch).toBe('"6"');
		gate.resolve();
		await settle();
		// The rev-6 reply under a rev-7 page is stale — ignored, no
		// bar, the saved buffer stands.
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("oldx");
		expect(notePatches).toHaveLength(1);
	});

	test("a restore answer matching the adopted state isn't a conflict over new edits", async () => {
		restoreFixture();
		const gate = hold();
		await notePage("/app/n/n-shopping");
		const restore = await openVersions();
		restoreHold = gate.promise;
		await click(restore);
		// The POST already wrote server-side — a focus refresh adopts
		// and reloads rev 6 while the reply is still held.
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe(
			"Old Title",
		);
		await editBody("x");
		gate.resolve();
		await settle();
		// The reply restates exactly what the page holds — the edits on
		// top of it are unsaved work, not a divergence to resolve.
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("oldx");
		// Autosave proceeds against the adopted rev.
		await settleLong();
		expect(notePatches).toHaveLength(1);
		expect(notePatches[0]!.ifMatch).toBe('"6"');
		expect((notePatches[0]!.body as { body?: string }).body).toContain("oldx");
	});

	test("a failed restore releases the pending guard", async () => {
		restoreFixture();
		restoreFail = true;
		await notePage("/app/n/n-shopping");
		await click(await openVersions());
		await settle();
		expect(container.querySelector(".note-versions .error")!.textContent).toContain(
			"Couldn't restore",
		);
		const again = [...container.querySelectorAll(".note-version-preview button")].find(
			(b) => b.textContent === "Restore",
		) as HTMLButtonElement;
		expect(again).toBeTruthy();
		expect(again.disabled).toBe(false);
		expect(posts.filter((p) => p.url.endsWith("/restore"))).toHaveLength(1);
	});

	test("a rewrite flow locks the page controls until it closes", async () => {
		notes = [noteRow("Shopping")];
		noteGetOverride = {
			...noteFull(notes[0]!, "alpha beta gamma"),
			rev: 1,
		};
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		// The lazy editor mounts async — wait for its DOM.
		let pm: Element | null = null;
		for (let i = 0; i < 20 && pm === null; i++) {
			pm = container.querySelector(".ProseMirror");
			if (pm === null) await settle();
		}
		expect(pm).not.toBeNull();
		const title = container.querySelector("input.note-title")! as HTMLInputElement;
		const flagButton = (label: string) =>
			[...container.querySelectorAll(".note-flags button")].find(
				(b) => b.textContent === label,
			) as HTMLButtonElement;
		const chat = flagButton("Chat with this note");
		expect(title.disabled).toBe(false);
		expect(chat.disabled).toBe(false);

		// A real DOM selection inside the doc — ProseMirror maps it to a
		// state selection, which is what the toolbar button watches.
		const text = pm!.querySelector("p")!.firstChild!;
		await act(async () => {
			(pm as HTMLElement).focus();
			win
				.getSelection()!
				.setBaseAndExtent(
					text as unknown as import("happy-dom").Node,
					6,
					text as unknown as import("happy-dom").Node,
					10,
				);
			document.dispatchEvent(new win.Event("selectionchange") as unknown as Event);
		});
		await settle();
		const rewriteBtn = [...container.querySelectorAll("button")].find(
			(b) => b.textContent === "Rewrite selection",
		) as HTMLButtonElement;
		expect(rewriteBtn.disabled).toBe(false);
		await click(rewriteBtn);
		await settle();
		expect(container.querySelector(".note-rewrite")).not.toBeNull();
		expect(title.disabled).toBe(true);
		expect(flagButton("Pin").disabled).toBe(true);
		expect(flagButton("Archive").disabled).toBe(true);
		expect(chat.disabled).toBe(true);

		await typeInto(
			container.querySelector(".note-rewrite-field textarea")!,
			"tighten it",
			win.HTMLTextAreaElement.prototype,
		);
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Generate rewrite"),
		);
		await settle();
		expect(container.querySelector(".note-rewrite-preview")!.textContent).toContain(
			"a tighter take",
		);
		expect(title.disabled).toBe(true);

		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Discard"));
		await settle();
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(title.disabled).toBe(false);
		expect(chat.disabled).toBe(false);
	});

	test("Chat with this note stages a Little Goblin note and sends nothing", async () => {
		notes = [noteRow("Shopping")];
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		let pm: Element | null = null;
		for (let i = 0; i < 20 && pm === null; i++) {
			pm = container.querySelector(".ProseMirror");
			if (pm === null) await settle();
		}
		expect(pm).not.toBeNull();

		await click(
			[...container.querySelectorAll("button")].find(
				(b) => b.textContent === "Chat with this note",
			),
		);
		await settle();
		expect(win.location.pathname).toBe("/app/");
		expect(posts.some((p) => p.url === "/api/app/conversations" || p.url === "/api/app/chat")).toBe(false);
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
		expect(notesTrigger()?.getAttribute("title")).toBe("Pinned notes\n• Shopping");

		await sendComposer("what is left?");
		const create = posts.find((p) => p.url === "/api/app/conversations");
		expect(create?.body).toMatchObject({
			pinnedNoteIds: ["n-shopping"],
		});
	});

	test("Chat with this note on a bot's note pins it to that bot's chat and creates nothing", async () => {
			listBots = [{ id: "bot-cook", name: "Cook", instructions: "", folder: null, model: null, thinking: null, mainConversationId: "app/cook-main", sideConversationIds: [], canMoveBack: false }];
		convs = [convRow("Cook", { id: "app/cook-main" })];
		notes = [noteRow("Recipes", { botId: "bot-cook" })];
		win.history.replaceState(null, "", "/app/n/n-recipes");
		await mount();
		let pm: Element | null = null;
		for (let i = 0; i < 20 && pm === null; i++) {
			pm = container.querySelector(".ProseMirror");
			if (pm === null) await settle();
		}
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Chat with this note"),
		);
		await settle();
		expect(posts.filter((p) => p.url.endsWith("/note-pins"))).toEqual([
			{ url: "/api/app/conversations/cook-main/note-pins", body: { noteId: "n-recipes", pinned: true } },
		]);
		expect(posts.some((p) => p.url === "/api/app/conversations" || p.url === "/api/app/chat")).toBe(false);
		expect(win.location.pathname).toBe("/app/c/cook-main");
	});

	const chatButton = () =>
		[...container.querySelectorAll(".note-flags button")].find(
			(b) => b.textContent === "Chat with this note",
		) as HTMLButtonElement;

	test("chat flushes the pending edit before staging — held PATCH, no early navigation", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		await editBody("x");
		const gate = hold();
		notePatchHold = gate.promise;
		await click(chatButton());
		expect(notePatches).toHaveLength(1);
		expect((notePatches[0]!.body as { body?: string }).body).toContain("milkx");
		expect(notePatches[0]!.ifMatch).toBe('"1"');
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		expect(posts.some((p) => p.url === "/api/app/chat")).toBe(false);
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		await click(chatButton());
		gate.resolve();
		await settle();
		await settleSlow();
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		expect(win.location.pathname).toBe("/app/");
		expect(notesTrigger()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
	});

	test("chat joins an in-flight title PATCH — the flush rides the landed rev", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		await notePage("/app/n/n-shopping");
		const title = container.querySelector("input.note-title")!;
		await typeInto(title, "Shopping 2", win.HTMLInputElement.prototype);
		const gate = hold();
		notePatchHold = gate.promise;
		// The click's blur commits the title — the write mutates the
		// stored rev at request time while its reply stays held. A
		// body flush fired now would ride the stale If-Match and 409
		// over the operator's own rename.
		await act(async () => {
			(title as HTMLInputElement).blur();
		});
		await settle();
		expect(patchCalls).toBe(1);
		await editBody("x");
		await click(chatButton());
		// Still held — the flush queued behind the title write.
		expect(patchCalls).toBe(1);
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		gate.resolve();
		await settle();
		await settleSlow();
		// The body write rode the title's landed rev.
		expect(notePatches).toHaveLength(2);
		expect((notePatches[0]!.body as { title?: string }).title).toBe("Shopping 2");
		expect(notePatches[0]!.ifMatch).toBe('"1"');
		expect((notePatches[1]!.body as { body?: string }).body).toContain("milkx");
		expect(notePatches[1]!.ifMatch).toBe('"2"');
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		expect(win.location.pathname).toBe("/app/");
		expect(notesTrigger()?.getAttribute("title")).toBe("Pinned notes\n• Shopping 2");
	});

	test("a refused flush save blocks the mint — buffer stays, error shows", async () => {
		notes = [noteRow("Shopping")];
		noteBodies = { "n-shopping": "milk" };
		conflictPatch = true;
		await notePage("/app/n/n-shopping");
		await editBody("x");
		await click(chatButton());
		await settle();
		expect(notePatches).toHaveLength(1);
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		expect(posts.some((p) => p.url === "/api/app/chat")).toBe(false);
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("milkx");
		const alert = container.querySelector('p.error[role="alert"]');
		expect(alert?.textContent).toContain("Couldn't save pending edits");
	});

	test("an archived note's chat control is disabled — no mint on click", async () => {
		notes = [noteRow("Shopping", { archivedAt: "2026-10-12T00:00:00.000Z" })];
		noteBodies = { "n-shopping": "milk" };
		win.history.replaceState(null, "", "/app/n/n-shopping");
		await mount();
		await settle();
		const chat = chatButton();
		expect(chat).toBeTruthy();
		expect(chat.disabled).toBe(true);
		expect(chat.title).toBe("Unarchive this note to chat with it.");
		await click(chat);
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(false);
		expect(posts.some((p) => p.url === "/api/app/chat")).toBe(false);
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		expect(container.querySelector(".note-readonly")).not.toBeNull();
	});

	const openPage = async (page: DesktopPage) => openDesktopPage(container, click, page);
	const openNewChat = async () =>
		click(container.querySelector('nav[aria-label="Sidebar"] button[aria-label="New side chat"]'));
	const libraryRows = async () => {
		await click(
			[...container.querySelectorAll('.goblin-column [role="tab"]')].find(
				(tab) => tab.getAttribute("aria-label") === "Library",
			),
		);
		return [...container.querySelectorAll(".goblin-column .goblin-panel-row strong")].map(
			(title) => title.textContent,
		);
	};
	const railSearch = () => container.querySelector("input.rail-search")!;
	const searchAlert = () =>
		[...container.querySelectorAll("p.error")].find((p) =>
			p.textContent?.includes("Search failed:"),
		)?.textContent ?? null;
	const startAlert = () =>
		[...container.querySelectorAll("main p.error")].find((p) =>
			p.textContent?.includes("Couldn't start a conversation"),
		)?.textContent ?? null;
	const hold = () => {
		const g = Promise.withResolvers<void>();
		pendingGates.push(g);
		return g;
	};
	const sendComposer = async (text: string) => {
		const form = container.querySelector("form.composer")!;
		expect(form).not.toBeNull();
		await typeInto(form.querySelector(".message-box")!, text, win.HTMLTextAreaElement.prototype);
		await act(async () => {
			form.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await settle();
	};
	const notePage = async (path: string) => {
		win.history.replaceState(null, "", path);
		await mount();
		for (let i = 0; i < 20 && container.querySelector(".ProseMirror") === null; i++) {
			await settle();
		}
		expect(container.querySelector(".ProseMirror")).not.toBeNull();
	};
	const searchHit = (text: string): AppSearchHit => ({
		conversationId: "app/fixture",
		title: "fixture chat",
		messageId: "u1",
		seq: 1,
		role: "user",
		text,
		createdAt: "2026-10-10T00:00:00.000Z",
	});
	const programNeedsYou = (
		conversationId: string,
		messageId: string,
	): OperatorProgramsResponse["programs"][number] => ({
		id: 1,
		name: "nightly",
		charter: "Run the nightly check.",
		cron: "0 3 * * *",
		maxLatenessMinutes: null,
		hasHook: false,
		mailFilter: null,
		runMode: "fresh",
		enabled: true,
		target: "app/chat",
		chatId: 0,
		threadId: null,
		createdAt: "2026-10-10T00:00:00.000Z",
		lastRun: "2026-10-10T00:00:05.000Z",
		nextRun: "2026-10-11T03:00:00.000Z",
		lastSkippedAt: null,
		lastSkipReason: null,
		recentRuns: [{
			id: 41,
			scheduledFor: "2026-10-10T00:00:00.000Z",
			startedAt: "2026-10-10T00:00:05.000Z",
			updatedAt: "2026-10-10T00:01:00.000Z",
			status: "turn_completed",
			outcome: "needs_operator",
			reason: "needs a decision",
			conversationId,
			notice: { conversationId, messageId },
		}],
	});
	const clickProgramRow = async () => {
		await waitFor(
			() => [...container.querySelectorAll(".goblin-column .activity-row")]
				.some((row) => row.querySelector("strong")?.textContent === "nightly"),
			"program activity row",
		);
		const row = [...container.querySelectorAll(".goblin-column .activity-row")]
			.find((el) => el.querySelector("strong")?.textContent === "nightly");
		await click(row);
	};

	const startRolledView = async (timing: "complete" | "late" | "live") => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		rollingReply = { conversationId: "app/roll-2", rolled: true };
		rollingHistoryTiming = timing;
		rollingEventControl = true;
		rollingScrollHeight = 2000;
		win.history.replaceState(null, "", "/app/rolling");
		installChatLayout();
		await mount();
		await sendComposer("rolling follow");
		for (let i = 0; i < 20; i++) {
			if (
				timing === "live" ||
				container.querySelector(".transcript")?.textContent?.includes("rolled answer")
			)
				break;
			await settle();
		}
		expect(rollingEventsControllers.length).toBeGreaterThan(1);
		if (timing !== "live") expect(container.textContent).toContain("rolled answer");
		else expect(container.textContent).not.toContain("rolled answer");
	};
	const publishRollingEvent = async (event: { type: string; live?: boolean; elapsedMs?: number }) => {
		const controller = rollingEventsControllers.at(-1);
		expect(controller).toBeDefined();
		await act(async () => {
			controller!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
		});
		await settle();
	};
	const addRemoteLongTurn = async () => {
		const [user, assistant] = stored;
		stored = [
			user!,
			assistant!,
			{
				id: "remote-user",
				role: "user",
				parts: [{ type: "text", text: "remote turn" }],
			},
			{
				id: "remote-assistant",
				role: "assistant",
				parts: [{ type: "text", text: "long remote answer" }],
			},
		] as UIMessage[];
		rollingScrollHeight = 3800;
		await publishRollingEvent({ type: "turn-start", elapsedMs: 0 });
		await publishRollingEvent({ type: "state", live: true, elapsedMs: 0 });
	};

	const textMessage = (id: string, role: "user" | "assistant" | "system", text: string) =>
		({ id, role, parts: [{ type: "text", text }] }) as UIMessage;
	const resume = async () => {
		await act(async () => {
			win.document.dispatchEvent(new win.Event("visibilitychange"));
			emitLiveVersions({ conversations: `c${++liveN}` });
		});
		await settle();
		await settle();
	};

	test("returning to the app shows a roll that began while it was hidden", async () => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("old-u", "user", "old roll message")];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		expect(container.querySelector(".transcript")?.textContent).toContain("old roll message");

		rollingRows = [convRow("roll two", { id: "app/roll-2" }), ...rollingRows];
		stored = [textMessage("new-u", "user", "new roll message")];
		await resume();
		const transcript = container.querySelector(".transcript")?.textContent ?? "";
		expect(transcript).toContain("new roll message");
		expect(transcript).not.toContain("old roll message");
	});

	test("a voice note that failed to upload stays in the box when a new roll begins", async () => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("old-u", "user", "old roll message")];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await act(async () => keepNote("app/roll-1", new File(["voice"], "voice-note.ogg"), "offline"));
		expect(container.textContent).toContain("The voice note failed to upload: offline");

		rollingRows = [convRow("roll two", { id: "app/roll-2" }), ...rollingRows];
		stored = [textMessage("new-u", "user", "new roll message")];
		await resume();
		expect(container.textContent).toContain("new roll message");
		expect(container.textContent).toContain("The voice note failed to upload: offline");
		await act(async () => {
			[...container.querySelectorAll("button")].find((button) => button.textContent === "Discard")?.click();
		});
	});

	const typeDraft = (text: string) =>
		typeInto(container.querySelector("form.composer .message-box")!, text, win.HTMLTextAreaElement.prototype);
	const caretAtEnd = () => {
		const state = boxView(container.querySelector("form.composer .message-box")!)!.state;
		return state.selection.empty && state.selection.to === state.doc.content.size - 1;
	};
	const boxFocused = () => win.document.activeElement?.classList.contains("message-box") === true;

	const openRollOne = async () => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("old-u", "user", "old roll message")];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
	};
	const rollElsewhere = async () => {
		rollingRows = [convRow("roll two", { id: "app/roll-2" }), ...rollingRows];
		stored = [textMessage("new-u", "user", "new roll message")];
		await resume();
	};

	test("typed text and the focused box go to a new roll that began on another device", async () => {
		await openRollOne();
		await act(async () => container.querySelector<HTMLElement>("form.composer .message-box")!.focus());
		await typeDraft("half a thought");
		expect(boxFocused()).toBe(true);
		await rollElsewhere();
		expect(container.textContent).toContain("new roll message");
		expect(composerText()).toBe("half a thought");
		expect(boxFocused()).toBe(true);
		expect(caretAtEnd()).toBe(true);
		expect(loadComposerDraft("app/roll-2")).toEqual(textDraft("half a thought"));
		expect(loadComposerDraft("app/roll-1")).toBeNull();
	});

	test("typed text goes to a new roll that began while another page was open", async () => {
		await openRollOne();
		await typeDraft("half a thought");
		await openDesktopPage(container, click, "Archive");
		expect(container.querySelector("form.composer")).toBeNull();
		await rollElsewhere();
		await click(container.querySelector('a[href="/app/rolling"]'));
		expect(composerText()).toBe("half a thought");
		expect(loadComposerDraft("app/roll-1")).toBeNull();
	});

	test("a draft already in the new roll is kept beside the text that moves there", async () => {
		await openRollOne();
		await typeDraft("half a thought");
		saveComposerDraft("app/roll-2", textDraft("kept words"));
		await rollElsewhere();
		expect(composerText()).toBe("half a thought\n\nkept words");
		expect(loadComposerDraft("app/roll-1")).toBeNull();
	});

	for (const listFirst of [true, false]) {
		test(`text typed during a send goes to the new roll when the list shows it ${listFirst ? "before" : "after"} the POST settles`, async () => {
			await openRollOne();
			rollingReply = { conversationId: "app/roll-2", rolled: true };
			const gate = Promise.withResolvers<void>();
			rollingHold = gate.promise;
			await sendComposer("first");
			await typeDraft("first and more");
			if (listFirst) await rollElsewhere();
			await act(async () => gate.resolve());
			await settle();
			if (!listFirst) await rollElsewhere();
			expect(composerText()).toBe(" and more");
			expect(loadComposerDraft("app/roll-2")).toEqual(textDraft(" and more"));
			expect(loadComposerDraft("app/roll-1")).toBeNull();
		});
	}

	test("text typed during a send from an earlier roll goes along; the latest roll's own draft stays there", async () => {
		await openRollOne();
		await rollElsewhere();
		await typeDraft("words for roll two");
		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Previous conversation"),
		));
		expect(composerText()).toBe("");
		rollingReply = { conversationId: "app/roll-3", rolled: true };
		const gate = Promise.withResolvers<void>();
		rollingHold = gate.promise;
		await sendComposer("first");
		await typeDraft("first and more");
		await act(async () => gate.resolve());
		await settle();
		expect(composerText()).toBe(" and more");
		expect(loadComposerDraft("app/roll-1")).toBeNull();
		expect(loadComposerDraft("app/roll-2")).toEqual(textDraft("words for roll two"));
	});

	test("returning to the app re-reads the roll on screen and reopens its events", async () => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("u1", "user", "first message")];
		rollingEventControl = true;
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		const opened = rollingEventsControllers.length;

		stored = [...stored, textMessage("a1", "assistant", "reply sent while hidden")];
		await resume();
		expect(container.querySelector(".transcript")?.textContent).toContain("reply sent while hidden");
		expect(rollingEventsControllers.length).toBe(opened + 1);
	});

	test("a backgrounded Android chat releases both readers so the reply can ring", async () => {
		let visibility: DocumentVisibilityState = "visible";
		Object.defineProperty(win.document, "visibilityState", { get: () => visibility });
		Reflect.set(win, "Capacitor", { Plugins: { GoblinPush: {
			registration: () => Promise.resolve(null),
		} } });
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("u1", "user", "first message")];
		const appFetch = globalThis.fetch;
		const events: AbortSignal[] = [];
		const streams: AbortSignal[] = [];
		globalThis.fetch = ((input, init) => {
			const path = String(input);
			if (path === "/api/app/conversations/roll-1/events" && init?.signal != null)
				events.push(init.signal);
			if (path === "/api/app/conversations/roll-1/stream" && init?.signal != null)
				streams.push(init.signal);
			return appFetch(input, init);
		}) as typeof fetch;
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		expect(events.length).toBeGreaterThan(0);

		visibility = "hidden";
		await act(async () => { win.document.dispatchEvent(new win.Event("visibilitychange")); });
		expect(events.every((signal) => signal.aborted)).toBe(true);
		expect(streams.length).toBeGreaterThan(0);
		expect(streams.every((signal) => signal.aborted)).toBe(true);

		const opened = events.length;
		visibility = "visible";
		await resume();
		expect(events.length).toBeGreaterThan(opened);
		expect(events.at(-1)?.aborted).toBe(false);
	});

	test("an idle mounted short reply resolves its rolling follow before a remote turn", async () => {
		await startRolledView("complete");
		await addRemoteLongTurn();
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(3000);
	});

	test("a short reply arriving through idle history merge resolves its rolling follow", async () => {
		await startRolledView("late");
		await addRemoteLongTurn();
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(3000);
	});

	test("a live reply that grows past the viewport still holds its head", async () => {
		await startRolledView("live");
		await publishRollingEvent({ type: "turn-start", elapsedMs: 0 });
		const [user] = stored;
		stored = [
			user!,
			{
				id: "a-rolled",
				role: "assistant",
				parts: [{ type: "text", text: "short live answer" }],
			},
		] as UIMessage[];
		await publishRollingEvent({ type: "state", live: true, elapsedMs: 0 });
		expect(container.textContent).toContain("short live answer");
		rollingScrollHeight = 3800;
		stored = [
			user!,
			{
				id: "a-rolled",
				role: "assistant",
				parts: [{ type: "text", text: "long live answer grows past the viewport" }],
			},
		] as UIMessage[];
		await publishRollingEvent({ type: "state", live: true, elapsedMs: 0 });
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(
			1500 - 24,
		);
	});

	test("a rolled send transfers reply-head follow once; a same-roll send stays mounted", async () => {
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		rollingReply = { conversationId: "app/roll-2", rolled: true };
		win.history.replaceState(null, "", "/app/rolling");
		installChatLayout();
		await mount();
		await sendComposer("rolling follow");
		const chatPost = posts.find((post) => post.url === "/api/app/chat");
		expect(chatPost).toBeDefined();
		const postedMessageId = (chatPost!.body as { message: UIMessage }).message.id;
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(
			1500 - 24,
		);

		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Previous conversation"),
		));
		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Back to latest"),
		));
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(2200);

		const latestTranscript = container.querySelector(".transcript");
		rollingReply = { conversationId: "app/roll-2", rolled: false };
		await sendComposer("same roll");
		expect(container.querySelector(".transcript")).toBe(latestTranscript);
		expect(posts.some((post) => {
			if (post.url !== "/api/app/chat") return false;
			const message = (post.body as { message?: UIMessage }).message;
			return message?.id === postedMessageId;
		})).toBe(true);
		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Previous conversation"),
		));
		await click([...container.querySelectorAll(".rolling-history-bar button")].find((button) =>
			button.textContent?.includes("Back to latest"),
		));
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(2200);
	});

	test("the first rolling send keeps its delivery warning when the chat appears", async () => {
		rollingRows = [];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		failChat = true;
		await sendComposer("check once");
		expect(container.textContent).toContain("Couldn’t confirm delivery");
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		stored = [textMessage("first", "user", "check once"), textMessage("answer", "assistant", "already saved")];
		await resume();
		expect(container.textContent).toContain("already saved");
		expect(container.textContent).toContain("Couldn’t confirm delivery");
		expect(composerText()).toBe("check once");
		expect(loadComposerDraft("app/roll-1")).toEqual(textDraft("check once"));
		expect(loadComposerDraft("rolling")).toBeNull();
		expect(posts.filter(p => p.url.endsWith("/chat"))).toHaveLength(1);

		failChat = false;
		rollingReply = { conversationId: "app/roll-1", rolled: false };
		await act(async () => container.querySelector<HTMLButtonElement>(".send-btn")!.click());
		for (let i = 0; i < 20 && composerText() !== ""; i++) await settle();
		expect(composerText()).toBe("");
		expect(loadComposerDraft("app/roll-1")).toBeNull();
		expect(container.textContent).not.toContain("Couldn’t confirm delivery");
	});

	for (const listFirst of [true, false]) {
		for (const confirmed of [true, false]) {
			test(`text typed during a ${confirmed ? "confirmed" : "lost"} first rolling send survives when the chat appears ${listFirst ? "before" : "after"} the POST settles`, async () => {
				rollingRows = [];
				rollingReply = { conversationId: "app/roll-1", rolled: false };
				win.history.replaceState(null, "", "/app/rolling");
				await mount();
				const gate = Promise.withResolvers<void>();
				rollingHold = gate.promise;
				await sendComposer("first");
				const type = (text: string) =>
					typeInto(container.querySelector("form.composer .message-box")!, text, win.HTMLTextAreaElement.prototype);
				await type("first and more");
				const showChat = async () => {
					rollingRows = [convRow("roll one", { id: "app/roll-1" })];
					stored = [textMessage("first", "user", "first")];
					await resume();
				};
				if (listFirst) {
					await showChat();
					expect(composerText()).toBe("first and more");
					await type("first and more, later");
					await act(async () => container.querySelector("form.composer")!.dispatchEvent(
						new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
					));
					await settle();
					expect(posts.filter((p) => p.url.endsWith("/chat"))).toHaveLength(1);
				}
				await act(async () => {
					failChat = !confirmed;
					gate.resolve();
				});
				await settle();
				if (!listFirst) await showChat();
				const typed = listFirst ? "first and more, later" : "first and more";
				const kept = confirmed ? typed.slice("first".length) : typed;
				expect(composerText()).toBe(kept);
				expect(loadComposerDraft("app/roll-1")).toEqual(textDraft(kept));
				expect(loadComposerDraft("rolling")).toBeNull();
				expect(container.textContent?.includes("Couldn’t confirm delivery")).toBe(!confirmed);
			});
		}
	}

	test("an unconfirmed first rolling send joins a draft already kept for the new chat", async () => {
		rollingRows = [];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		failChat = true;
		await sendComposer("check once");
		saveComposerDraft("app/roll-1", textDraft("newer words"));
		rollingRows = [convRow("roll one", { id: "app/roll-1" })];
		await resume();
		expect(composerText()).toBe("check once\n\nnewer words");
		expect(loadComposerDraft("rolling")).toBeNull();
	});

	test("the rolling starter transfers reply-head follow into its new conversation", async () => {
		rollingRows = [];
		rollingReply = { conversationId: "app/roll-first", rolled: true };
		rollingHistoryTiming = "complete";
		rollingScrollHeight = 3000;
		win.history.replaceState(null, "", "/app/rolling");
		installChatLayout();
		await mount();
		expect(container.textContent).toContain("your chat with Little Goblin starts here");
		await sendComposer("[long] first rolling reply");
		expect(container.querySelector(".transcript")).not.toBeNull();
		expect((container.querySelector(".transcript") as HTMLElement).scrollTop).toBe(
			1500 - 24,
		);
	});

	test("a failed rail search reports the error instead of reading as no matches", async () => {
		convs = [convRow("fixture chat")];
		searchScript = new Map([["missing", { fail: true }]]);
		await mount();

		await typeInto(railSearch(), "missing", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(searchCalls).toContain("missing");
		expect(searchAlert()).toBe("Search failed: search down");
		expect(container.textContent).not.toContain("No matches.");
		// The hit branch owns the rail on failure — conversation rows must
		// not linger there looking like an outcome.
		expect(container.querySelectorAll(".conv-title").length).toBe(0);
	});

	test("Escape that only drops an input method word keeps the history search", async () => {
		convs = [convRow("fixture chat")];
		await mount();
		await typeInto(railSearch(), "half typ", win.HTMLInputElement.prototype);
		await act(async () => {
			railSearch().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }) as unknown as Event);
		});
		expect((railSearch() as unknown as HTMLInputElement).value).toBe("half typ");
	});

	test("clearing a failed search then querying again drops the stale alert immediately", async () => {
		searchScript = new Map([["missing", { fail: true }]]);
		await mount();
		const box = railSearch();
		await typeInto(box, "missing", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(searchAlert()).toBe("Search failed: search down");

		await typeInto(box, "", win.HTMLInputElement.prototype);
		expect(searchAlert()).toBeNull();
		const gate = hold();
		searchScript.set("fresh", { hold: gate.promise, hits: [searchHit("needle")] });
		await typeInto(box, "fresh", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(searchCalls).toContain("fresh");
		expect(searchAlert()).toBeNull();
		gate.resolve();
		await settle();
		expect(container.textContent).toContain("needle");
		expect(searchAlert()).toBeNull();
	});

	test("a fresh query typed over a displayed failure never flashes 'No matches.'", async () => {
		searchScript = new Map([["missing", { fail: true }]]);
		await mount();
		const box = railSearch();
		await typeInto(box, "missing", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(searchAlert()).toBe("Search failed: search down");

		// Straight to a new query — no clearing step. The old alert stays
		// until the reply lands; the empty hit list must never render as
		// "No matches." in between.
		const gate = hold();
		searchScript.set("fresh", { hold: gate.promise, hits: [searchHit("needle")] });
		await typeInto(box, "fresh", win.HTMLInputElement.prototype);
		await settleSlow();
		expect(searchCalls).toContain("fresh");
		expect(container.textContent).not.toContain("No matches.");
		expect(searchAlert()).toBe("Search failed: search down");
		gate.resolve();
		await settle();
		expect(container.textContent).toContain("needle");
		expect(searchAlert()).toBeNull();
	});

	for (const outcome of ["success", "failure"] as const) {
		test(`a held search cleared mid-flight settles ${outcome} without stale rail state`, async () => {
			convs = [convRow("fixture chat")];
			const gate = hold();
			searchScript = new Map([
				["gone", { hold: gate.promise, fail: outcome === "failure", hits: [searchHit("needle")] }],
			]);
			await mount();
			const box = railSearch();
			await typeInto(box, "gone", win.HTMLInputElement.prototype);
			await settleSlow();
			expect(searchCalls).toContain("gone");
			// Escape is the pane's clear — it empties the box and drops
			// back to Chats, exercising the same sequence fence.
			await act(async () => {
				box.dispatchEvent(
					new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
				);
			});
			gate.resolve();
			await settle();
			expect(container.textContent).not.toContain("No matches.");
			expect(container.textContent).not.toContain("Search failed:");
			expect(container.textContent).not.toContain("needle");
			expect(
				[...container.querySelectorAll(".conv-title")].some(
					(t) => t.textContent === "fixture chat",
				),
			).toBe(true);
		});
	}

	test("a rail search hit in a rolling chat opens the rolling page and flashes the message", async () => {
		rollingRows = [convRow("Roll one", { id: "app/roll-1" })];
		stored = [textMessage("u1", "user", "find me in a roll")];
		searchScript = new Map([[
			"needle",
			{ hits: [{ ...searchHit("find me in a roll"), conversationId: "app/roll-1", title: "Little Goblin" }] },
		]]);
		await mount();
		await typeInto(railSearch(), "needle", win.HTMLInputElement.prototype);
		await settleSlow();
		await waitFor(() => container.querySelector(".search-results .hit") !== null, "search hit");
		await click(container.querySelector(".search-results .hit"));
		await waitFor(
			() => container.querySelector(".quote-source-flash[data-message-id='u1']") !== null,
			"search hit flash",
		);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("a refused start says why instead of blaming the tailnet", async () => {
		failCreate = true;
		await mount();
		await openNewChat();
		await sendComposer("hi");
		expect(startAlert()).toContain("Couldn't start a conversation: mint down");
		expect(startAlert()).not.toContain("tailnet");
	});

	test("a rejected first Rolling message says why", async () => {
		const answer = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			input === "/api/app/chat"
				? Promise.resolve(jsonResponse({ error: "a public lookup takes no chat input" }, 409))
				: answer(input, init)) as typeof fetch;
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await sendComposer("hi");
		expect(container.textContent).toContain("Message rejected: a public lookup takes no chat input. Your draft is still here.");
	});

	test("a rejected first Rolling message whose reason is a sentence ends it once", async () => {
		const answer = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			input === "/api/app/chat"
				? Promise.resolve(jsonResponse({ error: "An attached note was deleted. Remove it and send again." }, 422))
				: answer(input, init)) as typeof fetch;
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await sendComposer("hi");
		expect(container.textContent).toContain("Message rejected: An attached note was deleted. Remove it and send again. Your draft is still here.");
	});

	test("a cleared start failure stays gone through index and operator pages, and reopening the source", async () => {
		notes = [noteRow("Shopping")];
		failCreate = true;
		await mount();
		await openNewChat();
		await sendComposer("hi");
		expect(startAlert()).toContain("Couldn't start a conversation");

		await openPage("Archive");
		expect(win.location.pathname).toBe("/app/archive");
		expect(startAlert()).toBeNull();
		await openPage("Settings");
		expect(win.location.pathname).toBe("/app/settings");
		expect(startAlert()).toBeNull();
		await openNewChat();
		expect(win.location.pathname).toBe("/app/");
		expect(startAlert()).toBeNull();

		await openPage("Notes");
		expect(win.location.pathname).toBe("/app/notes");
		expect(startAlert()).toBeNull();
		await settleSlow();
		await click(
			[...container.querySelectorAll("button.note-list-title")].find((b) =>
				b.textContent?.startsWith("Shopping"),
			),
		);
		expect(win.location.pathname).toBe("/app/n/n-shopping");
		expect(startAlert()).toBeNull();
	});

	test("an accepted back/forward traversal clears a stale start failure", async () => {
		notes = [noteRow("Shopping")];
		failCreate = true;
		await mount();
		await openNewChat();
		await sendComposer("hi");
		expect(startAlert()).toContain("Couldn't start a conversation");

		await act(async () => {
			win.history.replaceState(null, "", "/app/notes");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
		expect(win.location.pathname).toBe("/app/notes");
		expect(startAlert()).toBeNull();
	});

	test("a first message that fails after its chat was created survives a reload and sends into that chat", async () => {
		failChat = true;
		await mount();
		await openNewChat();
		await sendComposer("do not lose this");
		for (let i = 0; i < 20 && composerText() !== "do not lose this"; i++) await settle();
		expect(win.location.pathname).toBe("/app/c/minted");
		expect(composerText()).toBe("do not lose this");
		expect(loadComposerDraft("new")).toBeNull();

		expect(loadComposerDraft("app/minted")).not.toBeNull();
		convs = [convRow("minted", { id: "app/minted" })];
		act(() => root?.unmount());
		container.replaceChildren();
		await mount();
		for (let i = 0; i < 20 && composerText() !== "do not lose this"; i++) await settle();
		expect(composerText()).toBe("do not lose this");
		expect(posts.filter((p) => p.url === "/api/app/chat")).toHaveLength(1);

		failChat = false;
		await act(async () => container.querySelector<HTMLButtonElement>(".send-btn")!.click());
		for (let i = 0; i < 20 && composerText() !== ""; i++) await settle();
		expect(composerText()).toBe("");
		expect(posts.filter((p) => p.url === "/api/app/conversations")).toHaveLength(1);
		expect(posts.filter((p) => p.url === "/api/app/chat")).toHaveLength(2);
	});

	test("a create that fails after navigating away can't post its alert on the destination", async () => {
		notes = [noteRow("Shopping")];
		await mount();
		await openNewChat();
		const gate = hold();
		createHold = gate.promise;
		await sendComposer("hi");
		expect(posts.some((p) => p.url === "/api/app/conversations")).toBe(true);
		expect(startAlert()).toBeNull();

		await openDesktopPage(container, click, "Archive");
		expect(win.location.pathname).toBe("/app/archive");
		failCreate = true;
		gate.resolve();
		await settle();
		expect(win.location.pathname).toBe("/app/archive");
		expect(startAlert()).toBeNull();
	});

	test("a create that fails after you left and came back posts no alert on the new page", async () => {
		notes = [noteRow("Shopping")];
		await mount();
		await openNewChat();
		const gate = hold();
		createHold = gate.promise;
		await sendComposer("hi");
		await openDesktopPage(container, click, "Archive");
		await openNewChat();
		failCreate = true;
		gate.resolve();
		await settle();
		expect(win.location.pathname).toBe("/app/");
		expect(startAlert()).toBeNull();
		expect(composerText()).toBe("hi");
	});


	test("navigating between notes remounts the editor — the autosave writes B at B's rev", async () => {
		notes = [noteRow("Alpha", { rev: 3 }), noteRow("Beta", { rev: 4 })];
		noteBodies = { "n-alpha": "alpha body", "n-beta": "beta body" };
		await notePage("/app/n/n-alpha");
		expect(container.querySelector(".ProseMirror")!.textContent).toContain("alpha body");

		// The only note→note transition that keeps NoteView mounted is
		// a history traversal — every in-app link leaves through the
		// index (unmounting the subtree regardless of the key). A
		// traversal landing on another note page is the path the key
		// exists for — same popstate shape as the traversal test above.
		await act(async () => {
			win.history.replaceState(null, "", "/app/n/n-beta");
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		expect(win.location.pathname).toBe("/app/n/n-beta");

		// A fresh editor for B — its own body and title.
		let pm: Element | null = null;
		for (let i = 0; i < 30; i++) {
			const cand = container.querySelector(".ProseMirror");
			if (cand !== null && cand.textContent?.includes("beta body") === true) {
				pm = cand;
				break;
			}
			await settle();
		}
		expect(pm).not.toBeNull();
		expect((container.querySelector("input.note-title") as HTMLInputElement).value).toBe("Beta");

		// A real ProseMirror edit — mutate the rendered text node. The
		// DOM observer reads it into the doc, the listener flags dirty,
		// and the autosave PATCHes at B's rev.
		const textNode = pm!.querySelector("p")!.firstChild!;
		await act(async () => {
			textNode.nodeValue = `${textNode.nodeValue ?? ""}x`;
		});
		await settleLong();
		expect(notePatches).toHaveLength(1);
		expect(notePatches[0]!.id).toBe("n-beta");
		expect(notePatches[0]!.ifMatch).toBe('"4"');
		expect((notePatches[0]!.body as { body?: string }).body).toContain("beta bodyx");
	});

	test("a needs-operator notice in an earlier roll opens the rolling page, flashes it, and replies to the current roll", async () => {
		rollingRows = [
			convRow("Latest roll", { id: "app/roll-latest" }),
			convRow("Older roll", { id: "app/roll-old" }),
		];
		stored = [textMessage("old-notice", "system", "Please pick a time for the plumber.")];
		programRows = [programNeedsYou("app/roll-old", "old-notice")];
		await mount();
		await clickProgramRow();
		await waitFor(
			() => container.querySelector(".quote-source-flash[data-message-id='old-notice']") !== null,
			"old roll notice flash",
		);
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector(".rolling-history-bar")?.textContent).toContain("Back to latest");
		expect(container.querySelector(".transcript")?.textContent).toContain("Please pick a time for the plumber.");
		await sendComposer("Five o'clock works");
		const chatPost = posts.filter((post) => post.url === "/api/app/chat").at(-1);
		expect(chatPost).toBeDefined();
		const chatBody = chatPost?.body as { rolling?: boolean; conversationId?: string } | undefined;
		expect(chatBody?.rolling).toBe(true);
		expect(chatBody?.conversationId).toBeUndefined();
	});

	test("a needs-operator notice in the latest roll opens the rolling page and flashes it", async () => {
		rollingRows = [
			convRow("Latest roll", { id: "app/roll-latest" }),
			convRow("Older roll", { id: "app/roll-old" }),
		];
		stored = [textMessage("latest-notice", "system", "Please approve the budget.")];
		programRows = [programNeedsYou("app/roll-latest", "latest-notice")];
		await mount();
		await clickProgramRow();
		await waitFor(
			() => container.querySelector(".quote-source-flash[data-message-id='latest-notice']") !== null,
			"latest roll notice flash",
		);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("a notice in the latest roll flashes when the rolling page is already open", async () => {
		rollingRows = [convRow("Latest roll", { id: "app/roll-latest" })];
		stored = [textMessage("latest-notice", "system", "Please approve the budget.")];
		programRows = [programNeedsYou("app/roll-latest", "latest-notice")];
		win.history.replaceState(null, "", "/app/rolling");
		await mount();
		await clickProgramRow();
		await waitFor(
			() => container.querySelector(".quote-source-flash[data-message-id='latest-notice']") !== null,
			"latest roll notice flash",
		);
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("a needs-operator notice in a side chat still opens that chat and flashes the message", async () => {
		convs = [convRow("Side chat", { id: "app/side" })];
		stored = [textMessage("side-notice", "system", "Please check the invoice.")];
		programRows = [programNeedsYou("app/side", "side-notice")];
		await mount();
		await clickProgramRow();
		await waitFor(
			() => container.querySelector(".quote-source-flash[data-message-id='side-notice']") !== null,
			"side notice flash",
		);
		expect(win.location.pathname).toBe("/app/c/side");
	});

	test("the Attention page and the panel read one copy; an announcement moves both", async () => {
		attentionItems = ["1", "2", "3", "4"].map(
			(n): AppAttentionItem => ({
				id: `delegation-input:${n}`,
				kind: "delegation-input",
				title: `Delegation needs input — worker ${n}`,
				detail: "finish the report",
				createdAt: "2026-11-05T00:00:00.000Z",
				conversationId: "app/fixture",
				target: { kind: "conversation", conversationId: "app/fixture" },
			}),
		);
		await mount();
		const needs = () => container.querySelector('.goblin-column [aria-label="Needs you"]');
		expect(needs()?.querySelector("h2")?.textContent).toBe("Needs you · 4");

		attentionItems = [];
		await click([...needs()!.querySelectorAll("button")].find((b) => b.textContent === "See all 4"));
		expect(win.location.pathname).toBe("/app/attention");
		expect(container.textContent).toContain("Delegation needs input — worker 1");
		liveN += 1;
		await act(async () => {
			emitLiveVersions({ attention: `a${liveN}` });
		});
		await settle();
		expect(container.textContent).toContain("All clear");
		await openNewChat();
		expect(win.location.pathname).toBe("/app/");
		expect(needs()).toBeNull();
	});
});

// The refresh error path fences like its success path: a stale failure
// resolving after a newer refresh settled must not paint "Couldn't
// refresh the list." over a list that did refresh. The overlap is
// routine — the gate effect, row actions, and startChat all refresh.
describe("a stale refresh failure does not clobber a newer refresh", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let created = false;
	// Conversations GETs queue in order: [probe, refresh #1, refresh #2].
	let gets: PromiseWithResolvers<Response>[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	beforeEach(() => {
		win = new Window();
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		created = false;
		gets = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/conversations") {
				if (method === "POST") {
					created = true;
					return Promise.resolve(jsonResponse({ id: "app/kept", title: null }));
				}
				const g = Promise.withResolvers<Response>();
				gets.push(g);
				return g.promise;
			}
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			if (url.endsWith("/chat"))
				return Promise.resolve(
					new Response("data: [DONE]\n\n", {
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-vercel-ai-ui-message-stream": "v1",
						},
					}),
				);
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	test("a failure landing after a settled refresh paints nothing", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		// Probe queued. Answer it (trust mode — gate passes); refresh #1
		// queues behind the flip.
		expect(gets.length).toBe(1);
		await act(async () =>
			gets[0]!.resolve(jsonResponse({ conversations: [], rolling: { chain: [] } })),
		);
		await settle();
		expect(gets.length).toBe(2);
		// Send from the empty state: the create resolves, selects the new
		// conversation, and its refresh — the newer sequence — settles
		// with the row.
		await act(async () => {
			const editor = boxView(container.querySelector("form.composer .message-box"));
			editor?.dispatch(editor.state.tr.insertText("hi", 1));
		});
		await act(async () => {
			container
				.querySelector("form.composer")!
				.dispatchEvent(
					new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
				);
		});
		await settle();
		expect(created).toBe(true);
		expect(gets.length).toBeGreaterThanOrEqual(3);
		await act(async () =>
			gets[gets.length - 1]!.resolve(
				jsonResponse({
					conversations: [
						{
							id: "app/kept",
							title: "kept chat",
							preview: "",
							createdAt: "2026-10-13T00:00:00Z",
							updatedAt: "2026-10-13T00:00:00Z",
							archivedAt: null,
							pinnedAt: null,
							projectId: null,
							parentId: null,
							newReply: null,
							busy: false,
						},
					],
					rolling: { chain: [] },
				}),
			),
		);
		await settle();
		expect(container.textContent).toContain("kept chat");
		// Only now does the stale failure land — after the newer refresh
		// settled. It must paint nothing.
		await act(async () =>
			gets[1]!.resolve(
				new Response(JSON.stringify({ error: "boom" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				}),
			),
		);
		await settle();
		expect(container.textContent).not.toContain("Couldn't load the chat list.");
		expect(container.textContent).toContain("kept chat");
	});

	test("a chat list that fails to refresh says so and Try again reloads it", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		await act(async () =>
			gets[0]!.resolve(jsonResponse({ conversations: [], rolling: { chain: [] } })),
		);
		await settle();
		await act(async () => {
			const editor = boxView(container.querySelector("form.composer .message-box"));
			editor?.dispatch(editor.state.tr.insertText("hi", 1));
		});
		await act(async () => {
			container
				.querySelector("form.composer")!
				.dispatchEvent(
					new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
				);
		});
		await settle();
		await act(async () =>
			gets[gets.length - 1]!.resolve(
				new Response(JSON.stringify({ error: "database busy for list" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				}),
			),
		);
		await settle();
		expect(container.textContent).toContain("Couldn't load the chat list. Database busy for list");
		const before = gets.length;
		const tryAgain = [...container.querySelectorAll(".load-failed button")].find(
			(b) => b.textContent === "Try again",
		) as HTMLElement | undefined;
		await act(async () => tryAgain?.click());
		await settle();
		expect(gets.length).toBeGreaterThan(before);
	});
});

// The notes and attention feeds ride the same refresh() as the
// conversation list, but their failures must not read as "no notes,
// nothing needs attention" — both feeds mark the miss and keep their
// last good rows (issue #213).
describe("notes and attention load failures surface (issue #213)", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	// Feed control: the endpoint 500s while its flag is up.
	let notesFail: boolean;
	let attnFail: boolean;
	let notesRows: AppNoteSummary[];
	let attentionRows: AppAttentionItem[];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const convRow = {
		id: "app/fixture",
		title: "fixture chat",
		preview: "fixture preview",
		createdAt: "2026-11-08T00:00:00.000Z",
		updatedAt: "2026-11-09T00:00:00.000Z",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		newReply: null,
		busy: false,
	};
	const noteRow: AppNoteSummary = {
		id: "n-shopping",
		projectId: null,
		title: "shopping list",
		rev: 1,
		stateRev: 1,
		pinnedAt: null,
		archivedAt: null,
		updatedAt: "2026-11-09T00:00:00.000Z",
		preview: "eggs",
	};
	const attnRow: AppAttentionItem = {
		id: "delegation-input:3",
		kind: "delegation-input",
		title: "Delegation needs input — worker",
		detail: "finish the report",
		createdAt: "2026-11-05T00:00:00.000Z",
		conversationId: "app/fixture",
		target: { kind: "conversation", conversationId: "app/fixture" },
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/" });
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		notesFail = false;
		attnFail = false;
		notesRows = [];
		attentionRows = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("Element", win.Element);
		installGlobal("MutationObserver", win.MutationObserver);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/notes") {
				if (notesFail) return Promise.resolve(jsonResponse({ error: "notes endpoint down" }, 500));
				return Promise.resolve(jsonResponse({ notes: notesRows, truncated: false }));
			}
			if (url === "/api/app/attention") {
				if (attnFail)
					return Promise.resolve(jsonResponse({ error: "attention endpoint down" }, 500));
				return Promise.resolve(jsonResponse({ items: attentionRows, unavailable: [] }));
			}
			if (url === "/api/app/push")
				return Promise.resolve(jsonResponse({ configured: false, subscriptions: [] }));
			if (url === "/api/app/conversations" && method === "GET") {
				return Promise.resolve(jsonResponse({ conversations: [convRow], rolling: { chain: [] } }));
			}
			if (url === "/api/app/conversations/fixture" && method === "PATCH") {
				return Promise.resolve(jsonResponse({ pinned: true }));
			}
			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	const click = async (el: Element | null | undefined) => {
		await act(async () => {
			el?.dispatchEvent(
				new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await settle();
	};

	const mount = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
	};

	const clickPin = async () => {
		await click(container.querySelector('[role="toolbar"] button[aria-label="Pin"]'));
	};

	const panel = () => container.querySelector("aside.goblin-column")!;
	const needsHead = () => panel().querySelector('[aria-label="Needs you"] h2')?.textContent ?? null;
	const library = async () => {
		await click(
			[...panel().querySelectorAll('[role="tab"]')].find((tab) => tab.getAttribute("aria-label") === "Library"),
		);
		return panel().querySelector('[role="tabpanel"]')!;
	};
	let liveN = 0;
	const reloadPanel = async () => {
		liveN += 1;
		await act(async () => {
			emitLiveVersions({ notes: `n${liveN}`, attention: `a${liveN}` });
		});
		await settle();
	};
	const goTo = async (path: string) => {
		await act(async () => {
			win.history.pushState(null, "", path);
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await settle();
	};

	test("T8: a failing notes load shows an error in the Library tab, not a silent empty state", async () => {
		notesFail = true;
		await mount();
		const tab = await library();
		expect(tab.querySelector("p.error")?.textContent).toBe("Couldn't load notes.");
		expect(tab.textContent).not.toContain("No notes yet.");
	});

	test("T8: a failing attention load names the miss, and a healthy reload shows the item", async () => {
		attnFail = true;
		await mount();
		expect(needsHead()).toBe("Couldn't load what needs you.");

		attnFail = false;
		attentionRows = [attnRow];
		await reloadPanel();
		expect(needsHead()).toBe("Needs you · 1");
		expect(panel().textContent).not.toContain("Couldn't load what needs you.");
		expect(panel().textContent).toContain("Delegation needs input — worker");
	});

	test("T8: a healthy load on the Attention page clears the panel's error", async () => {
		attnFail = true;
		await mount();
		expect(needsHead()).toBe("Couldn't load what needs you.");

		attnFail = false;
		await goTo("/app/attention");
		await goTo("/app/");
		expect(panel().querySelector('[aria-label="Needs you"]')).toBeNull();
	});

	test("T8: a later successful refresh clears both feed errors", async () => {
		notesFail = true;
		attnFail = true;
		await mount();
		expect((await library()).querySelector("p.error")?.textContent).toBe("Couldn't load notes.");
		expect(needsHead()).toBe("Couldn't load what needs you.");

		notesFail = false;
		attnFail = false;
		await clickPin();
		await reloadPanel();
		const tab = await library();
		expect(tab.querySelector("p.error")).toBeNull();
		expect(tab.textContent).toContain("No notes yet.");
		expect(panel().querySelector('[aria-label="Needs you"]')).toBeNull();
	});

	test("T8: a failed feed load keeps the last good rows beside the error", async () => {
		notesRows = [noteRow];
		attentionRows = [attnRow];
		await mount();
		expect((await library()).textContent).toContain("shopping list");
		expect(needsHead()).toBe("Needs you · 1");

		notesFail = true;
		attnFail = true;
		await clickPin();
		await reloadPanel();
		const tab = await library();
		expect(tab.querySelector("p.error")?.textContent).toBe("Couldn't load notes.");
		expect(tab.textContent).toContain("shopping list");
		expect(needsHead()).toBe("Couldn't load what needs you.");
		expect(panel().textContent).toContain("Delegation needs input — worker");
	});
});

describe("chat width selector", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/c/fixture" });
		win.history.replaceState(LIST_ENTRY, "");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("MutationObserver", win.MutationObserver);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			if (url === "/api/app/notes")
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			if (url === "/api/app/attention")
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			if (url === "/api/app/conversations")
				return Promise.resolve(jsonResponse({
					conversations: [{
						id: "app/fixture", title: "fixture chat", preview: "fixture preview",
						createdAt: "2026-11-08T00:00:00.000Z", updatedAt: "2026-11-09T00:00:00.000Z",
						archivedAt: null, pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false,
					}],
					rolling: { chain: [] },
				}));
			if (url.endsWith("/window")) return new Promise<Response>(() => {});

			if (url.endsWith("/messages"))
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	const mount = async () => {
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
	};

	const openTools = async () => {
		const trigger = container.querySelector<HTMLButtonElement>('main > header .header-tools [aria-label="Chat tools"]');
		expect(trigger).not.toBeNull();
		await act(async () => trigger?.click());
		await settle();
	};
	const wideItem = () =>
		[...container.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent?.includes("Wide column"));

	test("chat note pins live in the composer, not the header", async () => {
		const fallback = globalThis.fetch;
		const note = { id: "reading", title: "Reading list", rev: 2, owner: "Little Goblin" };
		const writes: { noteId: string; pinned: boolean }[] = [];
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (typeof input !== "string" || !input.startsWith("/api/app/conversations/fixture/note-pins")) {
				return fallback(input, init);
			}
			if (init?.method === "PATCH") {
				expect(new Headers(init.headers).get("content-type")).toBe("application/json");
				writes.push(JSON.parse(String(init.body)) as { noteId: string; pinned: boolean });
			}
			return Promise.resolve(jsonResponse({
				pins: writes.at(-1)?.pinned ? [{ ...note, changes: [] }] : [],
				matches: input.includes("?q=") ? [note] : [],
				truncated: false,
			}));
		}) as typeof fetch;
		await mount();
		const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
		expect(container.querySelector('main > header button[aria-label^="Notes"]')).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('form.composer button[aria-label="Add"]')?.click());
		await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Notes")?.click());
		await settle();
		const trigger = container.querySelector<HTMLButtonElement>("form.composer .notes-trigger");
		expect(trigger?.getAttribute("aria-label")).toBe("Notes");
		await act(async () => button("Pin Reading list")?.click());
		await settle();
		expect(trigger?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
		await act(async () => button("Unpin Reading list")?.click());
		await settle();
		expect(trigger?.getAttribute("aria-label")).toBe("Notes");
		expect(writes).toEqual([{ noteId: "reading", pinned: true }, { noteId: "reading", pinned: false }]);
	});

	test("the chat tools menu flips the width, and the choice survives a remount", async () => {
		await mount();
		expect(container.querySelector("main > header h1")?.className).toBe("sr-only");
		expect(container.querySelector("main > header [aria-label^='Context window']")).toBeNull();
		expect(container.querySelector("main > header [aria-label^='From this thread']")).toBeNull();
		expect(container.querySelector(".header-tools .goblin-panel-toggle")).not.toBeNull();
		expect(container.querySelector("main")?.className ?? "").not.toContain("chat-wide");

		await openTools();
		expect(wideItem()?.getAttribute("aria-checked")).toBe("false");
		await act(async () => wideItem()?.click());
		await settle();
		expect(container.querySelector("main")?.className).toContain("chat-wide");
		expect(wideItem()?.getAttribute("aria-checked")).toBe("true");
		expect(win.localStorage.getItem("goblin.chat-width.v1")).toBe("wide");

		await act(async () => {
			root?.unmount();
		});
		root = null;
		await mount();
		expect(container.querySelector("main")?.className).toContain("chat-wide");
	});

	test("a new chat keeps the width choice in the chat tools menu", async () => {
		await mount();
		const newChat = container.querySelector<HTMLButtonElement>('button[aria-label="New side chat"]');
		expect(newChat).not.toBeNull();
		await act(async () => newChat?.click());
		await settle();
		await openTools();
		const items = [...container.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].map((item) => item.textContent);
		expect(items).toEqual(["Wide column"]);
		await act(async () => wideItem()?.click());
		await settle();
		expect(container.querySelector("main")?.className).toContain("chat-wide");
	});

	test("the chat tools menu opens the context window", async () => {
		await mount();
		await openTools();
		const context = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Context window");
		expect(context).not.toBeNull();
		await act(async () => context?.click());
		await settle();
		expect(win.location.pathname).toBe("/app/c/fixture/window");
	});

	test("narrow stays the default on a fresh device", async () => {
		await mount();
		expect(container.querySelector("main")?.className ?? "").not.toContain("chat-wide");
	});
});

describe("the player bar follows the operator across pages", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	class FakeAudio {
		static made: FakeAudio[] = [];
		url: string;
		preload = "";
		duration = 0;
		currentTime = 0;
		playbackRate = 1;
		preservesPitch = false;
		paused = true;
		error: { code: number } | null = null;
		onended: (() => void) | null = null;
		onerror: (() => void) | null = null;
		ontimeupdate: (() => void) | null = null;
		onloadedmetadata: (() => void) | null = null;
		constructor(url: string) {
			this.url = url;
			FakeAudio.made.push(this);
		}
		play(): Promise<void> {
			this.paused = false;
			return Promise.resolve();
		}
		pause() {
			this.paused = true;
		}
		metadata(seconds: number) {
			this.duration = seconds;
			this.onloadedmetadata?.();
		}
	}

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const conv = (id: string, title: string) => ({
		id,
		title,
		preview: `${title} preview`,
		createdAt: "2026-10-08T00:00:00.000Z",
		updatedAt: "2026-10-09T00:00:00.000Z",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		newReply: null,
		busy: false,
	});

	const audioMessage = {
		id: "m-audio",
		role: "assistant",
		parts: [
			{
				type: "data-attachment",
				data: {
					path: "attachments/voice-1-voice-note.ogg",
					mediaType: "audio/ogg",
					filename: "voice-note.ogg",
					size: 3,
				},
			},
		],
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/c/one" });
		win.history.replaceState(null, "", "/app/c/one");
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		FakeAudio.made = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		win.localStorage.setItem("goblin.rail-side-chats-open.v1", "true");
		installGlobal("sessionStorage", win.sessionStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		installGlobal("Audio", FakeAudio as unknown as typeof Audio);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const feed = goblinFeedResponse(url);
			if (feed !== null) return Promise.resolve(feed);
			if (url === "/api/app/conversations") {
				return Promise.resolve(
					jsonResponse({
						conversations: [conv("app/one", "One"), conv("app/two", "Two")],
						rolling: { chain: [] },
						bots: [],
					}),
				);
			}
			if (url === "/api/app/conversations/one") {
				return Promise.resolve(jsonResponse({ id: "app/one", title: "One" }));
			}
			if (url === "/api/app/conversations/two") {
				return Promise.resolve(jsonResponse({ id: "app/two", title: "Two" }));
			}
			if (url === "/api/app/conversations/one/messages") {
				return Promise.resolve(
					jsonResponse({ messages: [audioMessage], ratings: [], rateableMessageIds: [] }),
				);
			}
			if (url.endsWith("/messages")) {
				return Promise.resolve(jsonResponse({ messages: [], ratings: [], rateableMessageIds: [] }));
			}
			if (url.endsWith("/stream")) return Promise.resolve(new Response(null, { status: 204 }));
			if (url.endsWith("/events")) {
				return Promise.resolve(
					new Response('data: {"type":"state","live":false}\n\n', {
						headers: { "content-type": "text/event-stream" },
					}),
				);
			}
			if (url === "/api/app/attachments/voice-1-voice-note.ogg") {
				return Promise.resolve(
					new Response(new Uint8Array([1, 2, 3]), {
						headers: { "content-type": "audio/ogg" },
					}),
				);
			}
			if (url === "/api/app/attachments") return Promise.resolve(jsonResponse({ ref: null }, 404));
			if (url === "/api/app/notes") {
				return Promise.resolve(jsonResponse({ notes: [], truncated: false }));
			}
			if (url === "/api/app/attention") {
				return Promise.resolve(jsonResponse({ items: [], unavailable: [] }));
			}
			if (url === "/api/app/push") {
				return Promise.resolve(jsonResponse({ configured: false, subscriptions: [] }));
			}
			return Promise.resolve(
				jsonResponse({
					model: "fixture/model",
					thinking: "off",
					favorites: [],
					catalog: [],
					thinkingLevels: ["off"],
				}),
			);
		}) as typeof fetch;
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
		installed = [];
	});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};

	test("play in one chat survives another chat and Settings; unmount stops it", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<App />);
		});
		await settle();
		const play = container.querySelector('button[aria-label="Play voice-note"]');
		expect(play).not.toBeNull();
		await click(play);
		expect(FakeAudio.made.length).toBe(2);
		const audio = FakeAudio.made[1]!;
		await act(async () => {
			audio.metadata(5);
			await new Promise((r) => setTimeout(r, 0));
		});
		const bar = () => container.querySelector(".player-bar");
		expect(bar()).not.toBeNull();
		const main = container.querySelector("main");
		expect(main?.querySelector("header")?.nextElementSibling?.classList.contains("player-bar")).toBe(true);
		expect(bar()?.textContent).toContain("0:00 / 0:05");
		expect(audio.paused).toBe(false);

		await click(container.querySelector('a[href="/app/c/two"]'));
		expect(win.location.pathname).toBe("/app/c/two");
		expect(bar()).not.toBeNull();
		expect(audio.paused).toBe(false);

		await openDesktopPage(container, click, "Settings");
		expect(win.location.pathname).toBe("/app/settings");
		expect(bar()).not.toBeNull();
		expect(audio.paused).toBe(false);

		await act(async () => {
			root?.unmount();
			root = null;
		});
		expect(audio.paused).toBe(true);
	});
});
