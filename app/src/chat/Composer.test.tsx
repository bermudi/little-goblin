// Interactive Composer behavior — the staged-upload lifecycle that
// static markup can't see. Mounted with happy-dom; the network edge
// (api.ts) is faked at globalThis.fetch, the only place uploads and
// config loads touch the wire. Two staged files may share a filename
// (pasted images all arrive "image.png"), so upload completion must
// resolve by the entry's client key, never by name — otherwise the
// first completion captures every same-named row and the later one
// lands nowhere.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import { useState, type ReactElement } from "react";
import { Composer } from "./Composer.tsx";
import { LiveStore } from "../live.ts";
import { withLive } from "../testkit.ts";
import type { NotesTarget, StagedPin } from "./ComposerNotes.tsx";
import { boxView } from "./MessageBox.tsx";
import { draftText, emptyDraft } from "./draft.ts";
import { loadComposerDraft, moveComposerDraft, saveComposerDraft } from "../composerDraft.ts";
import { whenNothingHeld } from "../holds.ts";
import { handOffComposerDraft } from "./useSubmit.ts";

// The server's side of the contract: each upload lands on its own
// UUID-stemmed path (persistAttachment), so distinct uploads NEVER share
// a path even for identical filenames.
const refFor = (path: string) => ({
	path,
	mediaType: "image/jpeg",
	filename: "image.jpg",
	size: 3,
});

interface Deferred {
	promise: Promise<Response>;
	settle: { ok: (ref: { path: string; mediaType?: string; filename?: string; size?: number }) => void; fail: () => void };
}

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Uploads resolve only when the test says so — that's what makes the
// completions "overlapping": both requests are in flight before either
// answers.
function deferredUpload(): Deferred {
	let ok!: (res: Response) => void;
	let fail!: (err: unknown) => void;
	const promise = new Promise<Response>((res, rej) => {
		ok = res;
		fail = rej;
	});
	return {
		promise,
		settle: {
			ok: (ref) => ok(jsonResponse({ ref }, 201)),
			fail: () => fail(new Error("upload boom")),
		},
	};
}

describe("Composer staged uploads (same filename, issue #78)", () => {
	let win: Window;
	// The container lives in the lib.dom type world (what react-dom's
	// types expect); the happy-dom realm supplies the runtime. One
	// deliberate cast at the seam — inside the test everything comes
	// from the same happy-dom window, so the values are coherent.
	let container: HTMLElement;
	let root: Root | null = null;
	let uploads: Deferred[] = [];
	const sent: UIMessage["parts"][] = [];
	let sentModelSettings: { model: string; thinking: string } | undefined;
	const configCalls: { url: string; method: string }[] = [];
	const library: StagedPin[] = [
		{ id: "n1", title: "Budget", owner: "Global" },
		{ id: "n2", title: "Trip plan", owner: "Global" },
		{ id: "n3", title: "Recipes", owner: "Global" },
	];
	let pinned: string[] = [];
	let pinChanges: Record<string, { rev: number; actor: string | null; what: string; reason: string | null }[]> = {};
	let pinCalls: { noteId: string; pinned: boolean }[] = [];
	let candidateUrls: string[] = [];
	const noteMatches = (q: string | null) => q === null
		? []
		: library.filter((note) => note.title.toLowerCase().includes(q.toLowerCase())).map((note) => ({ ...note, rev: 1 }));
	let phoneWidth = false;
	let coarsePointer = false;
	// Globals the React tree expects; installed per test, removed after.
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};
	const restores: (() => void)[] = [];
	const stub = (target: object, key: string, value: unknown) => {
		const descriptor = Object.getOwnPropertyDescriptor(target, key);
		Object.defineProperty(target, key, { configurable: true, writable: true, value });
		restores.push(() => {
			if (descriptor === undefined) Reflect.deleteProperty(target, key);
			else Object.defineProperty(target, key, descriptor);
		});
	};
	const ANDROID_UA =
		"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
	const DESKTOP_UA =
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
	const WEBVIEW_UA =
		"Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		uploads = [];
		phoneWidth = false;
		coarsePointer = false;
		pinned = [];
		pinChanges = {};
		pinCalls = [];
		candidateUrls = [];
		sent.length = 0;
		sentModelSettings = undefined;
		configCalls.length = 0;
		installed = [];
		restores.length = 0;
		// React's client scheduler and event system need a coherent DOM
		// world; happy-dom's window provides it, Bun provides the rest
		// (crypto, Response, MessageChannel).
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		installGlobal("localStorage", win.localStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("PointerEvent", win.PointerEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		installGlobal("HTMLElement", win.HTMLElement);
		installGlobal("HTMLFieldSetElement", win.HTMLFieldSetElement);
		installGlobal("HTMLInputElement", win.HTMLInputElement);
		installGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
		installGlobal("Element", win.Element);
		installGlobal("Node", win.Node);
		installGlobal("ShadowRoot", win.ShadowRoot);
		installGlobal("MutationObserver", win.MutationObserver);
		installGlobal("ResizeObserver", win.ResizeObserver);
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		Reflect.set(win, "matchMedia", (query: string) => ({
			matches: (phoneWidth && query.includes("max-width: 720"))
				|| (coarsePointer && query.includes("pointer: coarse")),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		}));
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/app/config")) {
				configCalls.push({
					url,
					method: init?.method ?? "GET",
				});
			}
			// The mount-time config load answers immediately; uploads queue
			// and settle only when the test says so — that is the overlap.
			if (url.startsWith("/api/app/conversations/c1/note-pins")) {
				if (init?.method === "PATCH") {
					const change = JSON.parse(String(init.body)) as { noteId: string; pinned: boolean };
					pinCalls.push(change);
					pinned = change.pinned
						? [...pinned.filter((id) => id !== change.noteId), change.noteId]
						: pinned.filter((id) => id !== change.noteId);
				}
				const q = new URL(url, "http://goblin.test").searchParams.get("q");
				return Promise.resolve(jsonResponse({
					pins: pinned.map((id) => ({ ...library.find((note) => note.id === id)!, rev: 1, changes: pinChanges[id] ?? [] })),
					matches: noteMatches(q),
					truncated: false,
				}));
			}
			if (url.startsWith("/api/app/note-pin-candidates")) {
				candidateUrls.push(url);
				const q = new URL(url, "http://goblin.test").searchParams.get("q");
				return Promise.resolve(jsonResponse({ matches: noteMatches(q), truncated: false }));
			}
			if (url === "/api/app/attachments") {
				const d = deferredUpload();
				uploads.push(d);
				return d.promise;
			}
			if (url === "/api/app/config/preview") {
				const requested = JSON.parse(String(init?.body)) as {
					model: string;
					thinking: string;
				};
				return Promise.resolve(
					jsonResponse({
						...requested,
						favorites: [],
						catalog: [],
						thinkingLevels: ["off", "high"],
					}),
				);
			}
			return Promise.resolve(
				jsonResponse({
					model: "prov/model",
					thinking: "off",
					favorites: ["prov/chat-only"],
					catalog: [],
					thinkingLevels: ["off", "high"],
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
		await act(async () => {
			for (const upload of uploads) upload.settle.ok(refFor("/a/left-over.png"));
		});
		for (const restore of restores.splice(0)) restore();
		await win.happyDOM.close();
		globalThis.fetch = realFetch;
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		installed = [];
	});

	function ComposerHarness({
		seed,
		onSend,
		draftRestore = null,
		onDraftRestored,
		draftScope = "test",
		busy = false,
		onStop,
		quote,
		shared,
		onSharedApplied,
		notes,
		onOpenNote,
		messages,
	}: {
		seed?: UIMessage["parts"];
		onSend: (
			parts: UIMessage["parts"],
			whenBusy?: "steer" | "followUp",
			initialModelSettings?: { model: string; thinking: string },
		) => void | boolean | Promise<boolean>;
		draftRestore?: { messages: UIMessage["parts"][]; source?: "pending-edit" } | null;
		onDraftRestored?: () => void;
		draftScope?: string;
		busy?: boolean;
		onStop?: () => void;
		quote?: { text: string; speaker: null; messageId?: string | null; n: number } | null;
		shared?: { text: string; subject: string | null; files: File[]; n: number } | null;
		onSharedApplied?: (n: number) => void;
		notes?: NotesTarget;
		onOpenNote?: (id: string) => void;
		messages?: UIMessage[];
	}) {
		return (
			<Composer
				token={null}
				draftScope={draftScope}
				seed={seed}
				{...(messages === undefined ? {} : { messages })}
				{...(notes === undefined ? {} : { notes })}
				{...(onOpenNote === undefined ? {} : { onOpenNote })}
				busy={busy}
				{...(quote === undefined ? {} : { quote })}
				{...(shared === undefined ? {} : { shared })}
				{...(onSharedApplied === undefined ? {} : { onSharedApplied })}
				{...(onStop === undefined ? {} : { onStop })}
				onSend={onSend}
				draftRestore={draftRestore}
				{...(onDraftRestored === undefined ? {} : { onDraftRestored })}
			/>
		);
	}

	const mount = async (
		draftRestore: { messages: UIMessage["parts"][] } | null = null,
		extra: { notes?: NotesTarget; onOpenNote?: (id: string) => void; messages?: UIMessage[] } = {},
	) => {
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts, _whenBusy, settings) => {
						sent.push(parts);
						sentModelSettings = settings;
					}}
					draftRestore={draftRestore}
					{...extra}
				/>,
			);
			await Promise.resolve();
		});
	};

	// Stage files through the real hidden input — the one picking seam
	// every entry path (picker, paste, drop) funnels through.
	const stage = async (contents: string[]) => {
		const input = container.querySelector('input[type="file"]');
		expect(input).not.toBeNull();
		const files = contents.map((c) => new File([c], "image.jpg", { type: "image/jpeg" }));
		Object.defineProperty(input, "files", { value: files });
		await act(async () => {
			input?.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
	};

	const submit = async () => {
		const form = container.querySelector("form");
		expect(form).not.toBeNull();
		await act(async () => {
			form?.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
	};

	test("draft model selection is staged for this chat without writing defaults", async () => {
		await mount({ messages: [[{ type: "text", text: "hello" }]] });
		const model = container.querySelector<HTMLButtonElement>('button[aria-label="Model for this chat"]');
		expect(model).not.toBeNull();
		await act(async () => model!.click());
		const alternate = container.querySelector<HTMLButtonElement>('button[role="menuitemradio"][title="prov/chat-only"]');
		expect(alternate).not.toBeNull();
		await act(async () => alternate!.click());
		expect(model!.title).toBe("prov/chat-only");
		const thinking = container.querySelector(
			'select[aria-label="New app chat thinking"]',
		) as HTMLSelectElement | null;
		expect(thinking).not.toBeNull();
		await act(async () => {
			thinking!.value = "high";
			thinking!.dispatchEvent(
				new win.Event("change", { bubbles: true }) as unknown as Event,
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await submit();
		expect(sent).toHaveLength(1);
		expect(sentModelSettings).toEqual({ model: "prov/chat-only", thinking: "high" });
		expect(configCalls.some((call) => call.url === "/api/app/config" && call.method !== "GET")).toBe(false);
	});

	test("a fallback reply shows selected → serving until the selected model answers", async () => {
		const selected = "anthropic/claude-opus-5.6";
		const servedBy = "deepseek/deepseek-v4.1-flash";
		const config = {
			model: selected,
			thinking: "off",
			favorites: [],
			catalog: [
				{
					provider: "anthropic",
					models: [{ id: "claude-opus-5.6", name: "Claude Opus 5.6", releaseDate: "2026-01-01" }],
				},
				{
					provider: "deepseek",
					models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214", releaseDate: "2026-01-01" }],
				},
			],
			thinkingLevels: ["off"],
		};
		globalThis.fetch = (() => Promise.resolve(jsonResponse(config))) as unknown as typeof fetch;
		const sentence = "Claude Opus 5.6: quota exhausted. DeepSeek V4.1 Flash 1214 answered last.";
		const messages: UIMessage[] = [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] },
			{
				id: "a1",
				role: "assistant",
				parts: [{ type: "text", text: "hi" }],
				metadata: {
					model: servedBy,
					durationMs: 1000,
					fallback: { from: [{ ref: selected, reason: "quota exhausted" }] },
				},
			},
		];
		await mount(null, { messages });
		const button = () =>
			container.querySelector<HTMLButtonElement>('button[aria-label="Model for this chat"]')!;
		expect(button().textContent).toBe("Opus 5.6 → DeepSeek");
		expect(button().title).toBe(`${selected} — ${sentence}`);
		expect(button().getAttribute("aria-label")).toBe("Model for this chat");
		await act(async () => button().click());
		expect(container.querySelector(".model-fallback")?.textContent).toBe(sentence);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={() => true}
					messages={[
						...messages,
						{
							id: "a2",
							role: "assistant",
							parts: [{ type: "text", text: "normal" }],
							metadata: { model: selected, durationMs: 1000 },
						},
					]}
				/>,
			);
		});
		expect(button().textContent).toBe("Claude Opus 5.6");
		expect(button().title).toBe(selected);
		expect(container.querySelector(".model-fallback")).toBeNull();
	});

	test("an open chat's model follows a change made elsewhere, but not over a choice being saved", async () => {
		const base = globalThis.fetch;
		let stored = "prov/model";
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url !== "/api/app/conversations/c1/config") return base(input, init);
			const view = (model: string) => jsonResponse({
				model,
				thinking: "off",
				favorites: ["prov/mine"],
				catalog: [],
				thinkingLevels: ["off", "high"],
			});
			if (init?.method === "PATCH") {
				await held;
				stored = "prov/mine";
			}
			return view(stored);
		}) as typeof fetch;
		const live = new LiveStore(null);
		const listed = (model: string) => live.update("conversations", () => ({
			conversations: [{ id: "app/c1", title: null, createdAt: "", updatedAt: "", preview: "", archivedAt: null, pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false, model, thinking: "off" }],
			rolling: { chain: [] },
			bots: [],
		}));
		listed("prov/model");
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<Composer token={null} conversationId="app/c1" draftScope="app/c1" busy={false} onSend={() => true} />, live));
		});
		const model = () => container.querySelector<HTMLButtonElement>('button[aria-label="Conversation model"]')!;
		expect(model().title).toBe("prov/model");

		stored = "prov/other-tab";
		await act(async () => listed(stored));
		expect(model().title).toBe("prov/other-tab");

		await act(async () => model().click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[role="menuitemradio"][title="prov/mine"]')!.click());
		stored = "prov/bot-page";
		await act(async () => listed(stored));
		expect(model().title).toBe("prov/other-tab");
		await act(async () => {
			release();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(model().title).toBe("prov/mine");
	});

	describe("the memory switch and another device", () => {
		const mountMemory = async (excluded: boolean) => {
			const base = globalThis.fetch;
			const server = {
				excluded,
				read: async () => jsonResponse({ memoryExcluded: server.excluded }),
				save: async (next: boolean) => {
					server.excluded = next;
					return jsonResponse({ memoryExcluded: next, cancelled: 0 });
				},
			};
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url !== "/api/app/conversations/c1/memory") return base(input, init);
				if (init?.method !== "PATCH") return server.read();
				return server.save((JSON.parse(String(init.body)) as { memoryExcluded: boolean }).memoryExcluded);
			}) as typeof fetch;
			const live = new LiveStore(null);
			const listed = (memoryExcluded: boolean, where: "conversations" | "rolling" = "conversations") => live.update("conversations", () => {
				const row = { id: "app/c1", title: null, createdAt: "", updatedAt: "", preview: "", archivedAt: null, pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false, memoryExcluded };
				return {
					conversations: where === "conversations" ? [row] : [],
					rolling: { chain: where === "rolling" ? [row] : [] },
					bots: [],
				};
			});
			listed(excluded);
			root = createRoot(container);
			await act(async () => {
				root?.render(withLive(<Composer token={null} conversationId="app/c1" draftScope="app/c1" busy={false} onSend={() => true} />, live));
			});
			const memory = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("memory "))!;
			return { server, listed, memory };
		};

		test("follows a change made elsewhere, in a listed chat and in the rolling chat", async () => {
			const { server, listed, memory } = await mountMemory(true);
			expect(memory().textContent).toBe("memory off");
			server.excluded = false;
			await act(async () => listed(false));
			expect(memory().textContent).toBe("memory on");
			server.excluded = true;
			await act(async () => listed(true, "rolling"));
			expect(memory().textContent).toBe("memory off");
		});

		test("waits while the operator's own change is saving, then shows what is stored", async () => {
			const { server, listed, memory } = await mountMemory(false);
			const answer = Promise.withResolvers<Response>();
			server.save = () => answer.promise;
			await act(async () => memory().click());
			await act(async () => listed(true));
			expect(memory().textContent).toBe("memory on");
			server.excluded = false;
			await act(async () => {
				answer.resolve(jsonResponse({ memoryExcluded: true, cancelled: 0 }));
				await answer.promise;
			});
			await act(async () => listed(false));
			expect(memory().textContent).toBe("memory on");
		});

		test("a list older than the operator's own change does not undo it", async () => {
			const { memory } = await mountMemory(false);
			await act(async () => memory().click());
			expect(memory().textContent).toBe("memory off");
		});

		test("does not say memory off when the change cannot be read or the answer is lost", async () => {
			const { server, listed, memory } = await mountMemory(true);
			const read = server.read;
			server.read = async () => { throw new TypeError("network"); };
			await act(async () => listed(false));
			expect(memory().textContent).toBe("memory on");
			expect(container.textContent).toContain("couldn't be read");
			server.read = read;
			await act(async () => listed(true));
			expect(memory().textContent).toBe("memory off");
			expect(container.textContent).not.toContain("couldn't be read");

			server.save = async () => { throw new TypeError("network"); };
			await act(async () => memory().click());
			expect(memory().textContent).toBe("memory off");
			expect(container.textContent).toContain("Memory setting failed");

			server.save = async (next) => {
				server.excluded = next;
				throw new TypeError("network");
			};
			await act(async () => memory().click());
			expect(memory().textContent).toBe("memory on");
			expect(container.textContent).toContain("Memory setting failed");
		});
	});

	test("saving a knob leaves it focusable, so a keyboard user keeps their place", async () => {
		const base = globalThis.fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		let memoryWrites = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "/api/app/conversations/c1/config") {
				if (init?.method === "PATCH") await held;
				return jsonResponse({ model: "prov/model", thinking: "off", favorites: [], catalog: [], thinkingLevels: ["off", "high"] });
			}
			if (url === "/api/app/conversations/c1/memory") {
				if (init?.method === "PATCH") {
					memoryWrites++;
					await held;
				}
				return jsonResponse({ memoryExcluded: init?.method === "PATCH" });
			}
			return base(input, init);
		}) as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(<Composer token={null} conversationId="app/c1" draftScope="app/c1" busy={false} onSend={() => true} />);
		});
		const memory = () => container.querySelector<HTMLButtonElement>('button[aria-label$="from memory"]')!;
		const thinking = () => container.querySelector('select[aria-label="Conversation thinking"]') as unknown as HTMLSelectElement;
		await act(async () => memory().click());
		expect(memory().disabled).toBe(false);
		expect(memory().getAttribute("aria-disabled")).toBe("true");
		await act(async () => memory().click());
		expect(memoryWrites).toBe(1);
		await act(async () => {
			thinking().value = "high";
			thinking().dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		expect(thinking().disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>('button[aria-label="Conversation model"]')!.disabled).toBe(false);
		await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
	});

	test("a second quick change carries the first one with it", async () => {
		const saved = Promise.withResolvers<void>();
		const base = globalThis.fetch;
		const sent: unknown[] = [];
		const config = { model: "prov/model", thinking: "off", favorites: ["prov/other"], catalog: [], thinkingLevels: ["off", "high"] };
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url !== "/api/app/conversations/c1/config") return base(input, init);
			if (init?.method === "PATCH") {
				sent.push(JSON.parse(String(init.body)));
				await saved.promise;
			}
			return jsonResponse(config);
		}) as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(<Composer token={null} conversationId="app/c1" draftScope="app/c1" busy={false} onSend={() => true} />);
		});
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Conversation model"]')!.click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[title="prov/other"]')!.click());
		const thinking = container.querySelector('select[aria-label="Conversation thinking"]') as unknown as HTMLSelectElement;
		await act(async () => {
			thinking.value = "high";
			thinking.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		expect(sent).toEqual([{ model: "prov/other" }, { model: "prov/other", thinking: "high" }]);
		await act(async () => { saved.resolve(); await new Promise((resolve) => setTimeout(resolve, 20)); });
	});

	test("the model menu is used with the arrow keys and hands focus back", async () => {
		await mount({ messages: [[{ type: "text", text: "hello" }]] });
		const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Model for this chat"]')!;
		const press = async (key: string) => act(async () => {
			(win.document.activeElement as unknown as HTMLElement).dispatchEvent(
				new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		const focused = () => (win.document.activeElement as unknown as HTMLElement).textContent;
		button().focus();
		await act(async () => button().click());
		const items = [...container.querySelectorAll<HTMLElement>('.model-pop [role^="menuitem"]')];
		expect(items.length).toBeGreaterThan(1);
		expect(win.document.activeElement as unknown).toBe(container.querySelector('.model-pop [aria-checked="true"]'));
		const first = focused();
		await press("ArrowDown");
		expect(focused()).not.toBe(first);
		await press("ArrowUp");
		expect(focused()).toBe(first);
		await press("End");
		expect(focused()).toContain("All models");
		await press("Home");
		expect(win.document.activeElement as unknown).toBe(items[0]);
		await act(async () => items[1]!.click());
		expect(container.querySelector(".model-pop")).toBeNull();
		expect(win.document.activeElement as unknown).toBe(button());
	});

	test("untouched draft model settings do not override the defaults at creation", async () => {
		await mount({ messages: [[{ type: "text", text: "hello" }]] });
		await submit();
		expect(sent).toHaveLength(1);
		expect(sentModelSettings).toBeUndefined();
	});

	const type = async (text: string) => {
		const editor = boxView(container.querySelector(".message-box-wrap")!);
		expect(editor).toBeDefined();
		await act(async () => {
			const v = editor!;
			v.focus();
			v.dispatch(
				v.state.tr.replaceWith(
					1,
					v.state.doc.content.size - 1,
					text === "" ? [] : v.state.schema.text(text),
				),
			);
		});
	};
	const textareaValue = () => {
		const editor = boxView(container.querySelector(".message-box-wrap")!);
		return editor === undefined ? null : draftText({
			items: (() => {
				const items: Array<{ type: "text"; text: string }> = [];
				editor.state.doc.forEach((paragraph, index) => {
					if (index > 0) items.push({ type: "text", text: "\n" });
					paragraph.forEach((node) => {
						if (node.isText) items.push({ type: "text", text: node.text ?? "" });
					});
				});
				return items;
			})(),
			shelf: [],
		});
	};

	const click = async (element: Element | null) => {
		expect(element).not.toBeNull();
		await act(async () => {
			element?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
	};

	const expectEnterAddsLine = async () => {
		await type("hello");
		await act(async () => {
			container.querySelector(".message-box")?.dispatchEvent(
				new win.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(sent).toHaveLength(0);
		const editor = boxView(container.querySelector(".message-box-wrap")!);
		expect(editor).toBeDefined();
		await act(async () => {
			editor!.dispatch(editor!.state.tr.insertText("world"));
		});
		expect(textareaValue()).toBe("hello\nworld");
	};

	test("phone Enter adds a line and never sends", async () => {
		phoneWidth = true;
		await mount();
		await expectEnterAddsLine();
	});

	test("coarse-pointer Enter adds a line and never sends", async () => {
		coarsePointer = true;
		await mount();
		await expectEnterAddsLine();
	});

	test("phone composer groups its add actions in one menu", async () => {
		phoneWidth = true;
		await mount();
		const bar = container.querySelector(".composer-bar");
		expect(bar?.querySelector('button[aria-label="Attach"]')).toBeNull();
		expect(bar?.querySelector('button[aria-label="Attach a note"]')).toBeNull();
		expect(bar?.querySelector('button[aria-label="Invoke a skill"]')).toBeNull();
		await click(bar?.querySelector('button[aria-label="Add"]') ?? null);
		expect(
			[...win.document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim()),
		).toEqual(["Attach a file", "Invoke a skill"]);
	});

	test("phone add menu opens the skill picker and clicks the file input", async () => {
		phoneWidth = true;
		await mount();
		const fileInput = container.querySelector('input[type="file"]');
		expect(fileInput).not.toBeNull();
		let fileClicks = 0;
		fileInput?.addEventListener("click", () => fileClicks++);
		const choose = async (label: string) => {
			await click(container.querySelector('button[aria-label="Add"]'));
			const item = [...win.document.querySelectorAll('[role="menuitem"]')].find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			await click(item === undefined ? null : (item as unknown as Element));
		};
		await choose("Invoke a skill");
		expect(container.querySelector('[role="dialog"]')).not.toBeNull();
		await click(container.querySelector('button[aria-label="Close"]'));
		await choose("Attach a file");
		expect(fileClicks).toBe(1);
	});

	test("Escape on a skill sheet opened from the phone add menu puts focus back on Add", async () => {
		phoneWidth = true;
		await mount();
		const add = container.querySelector<HTMLElement>('button[aria-label="Add"]');
		await click(add);
		const item = [...win.document.querySelectorAll('[role="menuitem"]')].find(
			(candidate) => candidate.textContent?.trim() === "Invoke a skill",
		);
		await click(item === undefined ? null : (item as unknown as Element));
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
		expect((win.document.activeElement as unknown) === (add as unknown)).toBe(true);
	});

	const openAddMenu = async () => {
		await click(container.querySelector('button[aria-label="Add"]'));
		return [...win.document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim());
	};
	const chooseFromAddMenu = async (label: string) => {
		await click(container.querySelector('button[aria-label="Add"]'));
		const item = [...win.document.querySelectorAll('[role="menuitem"]')].find(
			(candidate) => candidate.textContent?.trim() === label,
		);
		await click(item === undefined ? null : (item as unknown as Element));
	};
	const cameraInput = () => container.querySelector<HTMLInputElement>('input[type="file"][capture]');

	test("in the Android app the add menu takes a photo and attaches it", async () => {
		phoneWidth = true;
		Reflect.set(win, "Capacitor", { Plugins: { GoblinCamera: {} } });
		await mount();
		const input = cameraInput();
		expect(input?.getAttribute("capture")).toBe("environment");
		expect(input?.getAttribute("accept")).toBe("image/*");
		let opened = 0;
		input?.addEventListener("click", () => opened++);
		await chooseFromAddMenu("Take a photo");
		expect(opened).toBe(1);
		const photo = new File(["jpeg"], "JPEG_1.jpg", { type: "image/jpeg" });
		Object.defineProperty(input, "files", { configurable: true, value: [photo] });
		await act(async () => {
			input?.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		expect(uploads).toHaveLength(1);
		await act(async () => uploads[0]?.settle.ok(refFor("/a/uuid-JPEG_1.jpg")));
		await settle();
		expect(container.querySelectorAll('[aria-label="Images"] li')).toHaveLength(1);
	});

	test.each([
		{ camera: "prompt", alert: "Camera denied \u2014 allow it in Android Settings, under Apps, Goblin, Permissions." },
		{ camera: "denied", alert: "Camera denied \u2014 allow it in Android Settings, under Apps, Goblin, Permissions." },
		{ camera: "granted", alert: undefined },
	])("a camera that closes with permission $camera", async ({ camera, alert }) => {
		phoneWidth = true;
		Reflect.set(win, "Capacitor", {
			Plugins: { GoblinCamera: { checkPermissions: async () => ({ camera }) } },
		});
		await mount();
		await chooseFromAddMenu("Take a photo");
		await act(async () => {
			cameraInput()?.dispatchEvent(new win.Event("cancel") as unknown as Event);
		});
		await settle();
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(alert);
	});

	test("a browser keeps its own file picker and adds no camera item", async () => {
		phoneWidth = true;
		await mount();
		expect(cameraInput()).toBeNull();
		await click(container.querySelector('button[aria-label="Add"]'));
		expect(win.document.body.textContent).not.toContain("Take a photo");
	});

	test("an Android app built before the camera offers no photo to take", async () => {
		phoneWidth = true;
		Reflect.set(win, "Capacitor", { Plugins: {} });
		await mount();
		expect(cameraInput()).toBeNull();
		await click(container.querySelector('button[aria-label="Add"]'));
		expect(win.document.body.textContent).not.toContain("Take a photo");
	});

	test("Android Chrome splits attaching into Photos, Take a photo and Files", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		stub(win, "showOpenFilePicker", async () => []);
		await mount();
		expect(await openAddMenu()).toEqual(["Photos", "Take a photo", "Files", "Invoke a skill"]);
		expect(container.querySelectorAll('input[type="file"]')).toHaveLength(2);
		expect(container.querySelector('input[type="file"]:not([accept])')).toBeNull();
	});

	test("Android Chrome Photos opens the image and video picker and uploads", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		stub(win, "showOpenFilePicker", async () => []);
		await mount();
		const input = container.querySelector<HTMLInputElement>('input[type="file"][accept="image/*,video/*"]');
		expect(input).not.toBeNull();
		expect(input?.multiple).toBe(true);
		let opened = 0;
		input?.addEventListener("click", () => opened++);
		await chooseFromAddMenu("Photos");
		expect(opened).toBe(1);
		const photo = new File(["jpeg"], "IMG_1.jpg", { type: "image/jpeg" });
		Object.defineProperty(input, "files", { configurable: true, value: [photo] });
		await act(async () => {
			input?.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		expect(uploads).toHaveLength(1);
		await act(async () => uploads[0]?.settle.ok(refFor("/a/uuid-IMG_1.jpg")));
		await settle();
		expect(container.querySelectorAll('[aria-label="Images"] li')).toHaveLength(1);
	});

	test("Android Chrome Take a photo opens the capture input and cancel is silent", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		stub(win, "showOpenFilePicker", async () => []);
		await mount();
		const input = cameraInput();
		expect(input?.getAttribute("capture")).toBe("environment");
		let opened = 0;
		input?.addEventListener("click", () => opened++);
		await chooseFromAddMenu("Take a photo");
		expect(opened).toBe(1);
		await act(async () => {
			input?.dispatchEvent(new win.Event("cancel") as unknown as Event);
		});
		await settle();
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});

	test("Android Chrome Files picks through showOpenFilePicker and uploads in order", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		const calls: unknown[] = [];
		const handles = ["first.txt", "second.txt"].map((name) => ({
			getFile: async () => new File([name], name, { type: "text/plain" }),
		}));
		stub(win, "showOpenFilePicker", async (options?: { multiple?: boolean }) => {
			calls.push(options);
			return handles;
		});
		const order: string[] = [];
		const baseFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "/api/app/attachments") {
				const form = init?.body as FormData;
				order.push((form.get("file") as File).name);
			}
			return baseFetch(input, init);
		}) as typeof fetch;
		await mount();
		await chooseFromAddMenu("Files");
		await settle();
		expect(calls).toEqual([{ multiple: true }]);
		expect(uploads).toHaveLength(2);
		expect(order).toEqual(["first.txt", "second.txt"]);
	});

	test("Android Chrome Files stages nothing and blocks Send until every picked file is read", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		const second = Promise.withResolvers<File>();
		stub(win, "showOpenFilePicker", async () => [
			{ getFile: async () => new File(["1"], "first.txt", { type: "text/plain" }) },
			{ getFile: () => second.promise },
		]);
		await mount();
		await type("words");
		const sendButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
		expect(sendButton()?.disabled).toBe(false);
		await chooseFromAddMenu("Files");
		await settle();
		expect(uploads).toHaveLength(0);
		expect(sendButton()?.disabled).toBe(true);
		await act(async () => second.resolve(new File(["2"], "second.txt", { type: "text/plain" })));
		await settle();
		expect(uploads).toHaveLength(2);
		await act(async () => {
			for (const upload of uploads) upload.settle.ok(refFor("/a/x.txt"));
		});
		await settle();
		expect(sendButton()?.disabled).toBe(false);
	});

	test.each([
		{
			name: "cancel",
			reject: () => new DOMException("The user aborted a request.", "AbortError"),
			alert: undefined,
		},
		{ name: "error", reject: () => new Error("denied"), alert: "Could not open the file picker: denied" },
	])("Android Chrome Files picker $name", async ({ reject, alert }) => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		stub(win, "showOpenFilePicker", async () => {
			throw reject();
		});
		await mount();
		await chooseFromAddMenu("Files");
		await settle();
		expect(uploads).toHaveLength(0);
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(alert);
	});

	test("Android Chrome Files keeps good picks when one handle cannot be read", async () => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ANDROID_UA);
		const good = new File(["ok"], "good.txt", { type: "text/plain" });
		stub(win, "showOpenFilePicker", async () => [
			{
				getFile: async () => {
					throw new Error("gone");
				},
			},
			{ getFile: async () => good },
		]);
		await mount();
		await chooseFromAddMenu("Files");
		await settle();
		expect(uploads).toHaveLength(1);
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not read a picked file: gone");
	});

	test.each([
		{ name: "Android without the picker", ua: ANDROID_UA, picker: false, capacitor: undefined },
		{ name: "desktop with the picker", ua: DESKTOP_UA, picker: true, capacitor: undefined },
		{ name: "Android WebView with the picker", ua: WEBVIEW_UA, picker: true, capacitor: undefined },
		{
			name: "Android app shell with the picker",
			ua: ANDROID_UA,
			picker: true,
			capacitor: { Plugins: {} },
		},
	])("the single attach item stays for $name", async ({ ua, picker, capacitor }) => {
		phoneWidth = true;
		stub(win.navigator, "userAgent", ua);
		stub(win, "showOpenFilePicker", picker ? async () => [] : undefined);
		stub(win, "Capacitor", capacitor);
		await mount();
		expect(await openAddMenu()).toEqual(["Attach a file", "Invoke a skill"]);
	});

	const chatNotes: NotesTarget = { kind: "chat", conversationId: "app/c1", rolling: false };
	const settle = async (ms = 0) => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	const notesButton = () => container.querySelector<HTMLButtonElement>(".composer-bar .notes-trigger");
	const openNotesPanel = async () => notesButton() === null ? chooseFromAddMenu("Notes") : click(notesButton());
	const inDocument = (selector: string) => win.document.querySelector(selector) as unknown as HTMLElement | null;
	const searchNotes = async (text: string) => {
		const input = win.document.querySelector('input[aria-label="Search notes"]') as unknown as HTMLInputElement;
		expect(input).not.toBeNull();
		await act(async () => {
			input.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, text);
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event);
		});
		await settle(220);
	};
	const keyOnSearch = async (key: string) => {
		const input = win.document.querySelector('input[aria-label="Search notes"]') as unknown as HTMLElement | null;
		await act(async () => {
			input?.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};

	test("desktop notes button shows the pinned count and lists the names on hover", async () => {
		pinned = ["n1", "n2"];
		await mount(null, { notes: chatNotes });
		await settle();
		expect(notesButton()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
		expect(notesButton()?.querySelector(".notes-count")?.textContent).toBe("2");
		expect(notesButton()?.getAttribute("title")).toBe("Pinned notes\n• Budget\n• Trip plan");
	});

	test("with nothing pinned the notes open from the add menu", async () => {
		await mount(null, { notes: chatNotes });
		await settle();
		expect(notesButton()).toBeNull();
		await openNotesPanel();
		await settle();
		expect(notesButton()?.getAttribute("aria-label")).toBe("Notes");
		expect(notesButton()?.getAttribute("title")).toBe("Pin a note");
		expect(notesButton()?.querySelector(".notes-count")).toBeNull();
		expect(win.document.querySelector('input[aria-label="Search notes"]')).not.toBeNull();
	});

	test("the notes panel pins and unpins without touching the draft", async () => {
		pinned = ["n1"];
		await mount(null, { notes: chatNotes });
		await settle();
		await type("hello");
		await openNotesPanel();
		await settle();
		const labels = [...win.document.querySelectorAll(".notes-group")].map((label) => label.textContent);
		expect(labels).toEqual(["Pinned", "Recent notes"]);
		await click(inDocument('button[aria-label="Pin Trip plan"]'));
		await settle();
		expect(pinCalls).toEqual([{ noteId: "n2", pinned: true }]);
		expect(notesButton()?.getAttribute("aria-label")).toBe("Notes, 2 pinned");
		await click(inDocument('button[aria-label="Unpin Budget"]'));
		await settle();
		expect(pinCalls.at(-1)).toEqual({ noteId: "n1", pinned: false });
		expect(notesButton()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
		expect(sent).toHaveLength(0);
		expect(textareaValue()).toBe("hello");
	});

	test("keys that only finish an input method word leave the notes search alone", async () => {
		await mount(null, { notes: chatNotes });
		await settle();
		await openNotesPanel();
		await settle();
		await searchNotes("recip");
		for (const key of ["Enter", "Escape"]) {
			const input = win.document.querySelector('input[aria-label="Search notes"]') as unknown as HTMLElement | null;
			await act(async () => {
				input?.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: true }) as unknown as Event);
			});
			await settle();
		}
		expect(pinCalls).toEqual([]);
		expect(inDocument(".notes-pop")).not.toBeNull();
	});

	test("Enter in the notes search pins the top match and never sends the draft", async () => {
		await mount(null, { notes: chatNotes });
		await settle();
		await type("hello");
		await openNotesPanel();
		await settle();
		await searchNotes("recip");
		await keyOnSearch("Enter");
		expect(pinCalls).toEqual([{ noteId: "n3", pinned: true }]);
		expect(sent).toHaveLength(0);
		await keyOnSearch("Escape");
		expect(inDocument(".notes-pop")).toBeNull();
		expect(textareaValue()).toBe("hello");
	});

	test("a pinned row says who edited it and lists each change on hover", async () => {
		pinned = ["n1"];
		pinChanges = { n1: [
			{ rev: 2, actor: null, what: "Edited the body", reason: "fix typo" },
			{ rev: 3, actor: "Scout", what: "Edited the title", reason: null },
		] };
		await mount(null, { notes: chatNotes });
		await settle();
		await openNotesPanel();
		await settle();
		const meta = inDocument('[data-value="n1"] .notes-row-meta');
		expect(meta?.textContent).toBe("Global · edited by Scout");
		expect(meta?.getAttribute("title")).toBe("You · Edited the body (fix typo)\nScout · Edited the title");
	});

	test("a pinned note you edited last says it was you", async () => {
		pinned = ["n1"];
		pinChanges = { n1: [{ rev: 2, actor: null, what: "Edited the body", reason: null }] };
		await mount(null, { notes: chatNotes });
		await settle();
		await openNotesPanel();
		await settle();
		expect(inDocument('[data-value="n1"] .notes-row-meta')?.textContent).toBe("Global · edited by you");
	});

	test("Enter with an empty notes search changes nothing", async () => {
		pinned = ["n1"];
		await mount(null, { notes: chatNotes });
		await settle();
		await openNotesPanel();
		await settle();
		await keyOnSearch("Enter");
		expect(pinCalls).toEqual([]);
		expect(sent).toHaveLength(0);
	});

	test("opening a note from the panel leaves its pin alone", async () => {
		pinned = ["n1"];
		const opened: string[] = [];
		await mount(null, { notes: chatNotes, onOpenNote: (id) => opened.push(id) });
		await settle();
		await openNotesPanel();
		await settle();
		await click(inDocument('button[aria-label="Open Budget"]'));
		expect(opened).toEqual(["n1"]);
		expect(pinCalls).toEqual([]);
		expect(inDocument(".notes-pop")).toBeNull();
	});

	test("phone opens the notes sheet from the add menu, with the count on the menu", async () => {
		phoneWidth = true;
		pinned = ["n1", "n2"];
		await mount(null, { notes: chatNotes });
		await settle();
		const add = container.querySelector('.composer-bar button[title="Add"]');
		expect(add?.getAttribute("aria-label")).toBe("Add, 2 notes pinned");
		await click(add);
		const items = [...win.document.querySelectorAll('[role="menuitem"]')];
		expect(items.map((item) => item.textContent?.trim())).toEqual(["Attach a file", "Notes · 2 pinned", "Invoke a skill"]);
		await click(items[1] as unknown as Element);
		await settle();
		const sheet = inDocument(".notes-sheet");
		expect(sheet?.textContent).toContain("Budget");
		expect(sheet?.textContent).toContain("Trip plan");
	});

	test("a chat that does not exist yet stages pins locally from candidates", async () => {
		const changes: StagedPin[][] = [];
		function Staged() {
			const [pins, setPins] = useState<StagedPin[]>([]);
			return (
				<ComposerHarness
					onSend={(parts) => { sent.push(parts); }}
					notes={{ kind: "staged", pins, onPinsChange: (next) => { changes.push(next); setPins(next); } }}
				/>
			);
		}
		root = createRoot(container);
		await act(async () => root?.render(<Staged />));
		await settle();
		expect(candidateUrls).toEqual([]);
		await openNotesPanel();
		await settle();
		expect(candidateUrls[0]).toContain("/api/app/note-pin-candidates?q=");
		await click(inDocument('button[aria-label="Pin Budget"]'));
		expect(changes).toEqual([[{ id: "n1", title: "Budget", owner: "Global" }]]);
		expect(pinCalls).toEqual([]);
		expect(notesButton()?.getAttribute("aria-label")).toBe("Notes, 1 pinned");
	});

	test("phone keeps the supported voice-note button in the composer bar", async () => {
		phoneWidth = true;
		installGlobal("MediaRecorder", class {});
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: { getUserMedia: async () => ({ getTracks: () => [] }) },
		});
		await mount();
		const mic = container.querySelector('button[aria-label="Record a voice note"]');
		expect(mic).not.toBeNull();
		expect(mic?.closest(".composer-bar")).not.toBeNull();
	});

	test.each([
		{ shell: "browser", capacitor: undefined, expected: "check the browser's permission for this page." },
		{ shell: "Android app", capacitor: { Plugins: { GoblinCamera: {} } }, expected: "allow it in Android Settings, under Apps, Goblin, Permissions." },
		{ shell: "older Android app", capacitor: { Plugins: {} }, expected: "install the newest app to record voice notes." },
	])("a refused microphone in the $shell says where to allow it", async ({ capacitor, expected }) => {
		Reflect.set(win, "Capacitor", capacitor);
		installGlobal("MediaRecorder", class {});
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: { getUserMedia: async () => { throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }); } },
		});
		await mount();
		await click(container.querySelector('button[aria-label="Record a voice note"]'));
		await settle();
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(`Microphone denied \u2014 ${expected}`);
	});

	test("desktop groups its add actions in the same menu and has no attach-a-note mode", async () => {
		await mount();
		const bar = container.querySelector(".composer-bar");
		expect(bar?.querySelector('button[aria-label="Attach"]')).toBeNull();
		expect(bar?.querySelector('button[aria-label="Attach a note"]')).toBeNull();
		expect(bar?.querySelector(".notes-trigger")).toBeNull();
		expect(bar?.querySelector('button[aria-label="Invoke a skill"]')).toBeNull();
		await click(bar?.querySelector('button[aria-label="Add"]') ?? null);
		expect(
			[...win.document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim()),
		).toEqual(["Attach a file", "Invoke a skill"]);
	});

	test("one action switches between stop and send as the draft changes", async () => {
		let stops = 0;
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness busy onStop={() => stops++} onSend={(parts) => { sent.push(parts); }} />);
		});
		expect(container.querySelectorAll(".stop-btn, .send-btn")).toHaveLength(1);
		await act(async () => (container.querySelector<HTMLButtonElement>(".stop-btn")?.click()));
		expect(stops).toBe(1);
		await type("  ");
		expect(container.querySelector(".stop-btn")).not.toBeNull();
		await type("steer");
		expect(container.querySelector(".stop-btn")).toBeNull();
		expect(container.querySelector<HTMLButtonElement>(".send-btn")?.disabled).toBe(false);
		await submit();
		expect(sent).toEqual([[{ type: "text", text: "steer" }]]);
		expect(container.querySelector(".stop-btn")).not.toBeNull();
		await type("changed my mind");
		await type("");
		expect(container.querySelector(".stop-btn")).not.toBeNull();
		expect(container.querySelector(".send-btn")).toBeNull();
	});

	test("queue sits in the send group at the end of the bar (issue #901)", async () => {
		root = createRoot(container);
		const render = async (busy: boolean, onStop?: () => void) => {
			await act(async () => {
				root?.render(
					<ComposerHarness
						busy={busy}
						{...(onStop === undefined ? {} : { onStop })}
						onSend={(parts) => {
							sent.push(parts);
						}}
					/>,
				);
			});
		};
		const barEnd = () => {
			const end = container.querySelector(".composer-bar")?.lastElementChild ?? null;
			if (end?.matches(".composer-send")) return [...end.children].map((child) => child.className);
			return end?.className ?? null;
		};
		await render(false);
		expect(barEnd()).toEqual(["send-btn"]);
		await render(true, () => {});
		expect(barEnd()).toBe("stop-btn");
		await type("steer");
		expect(barEnd()).toEqual(["queue-btn", "send-btn"]);
	});

	test("an attachment replaces stop with send, including while uploading", async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness busy onStop={() => {}} onSend={(parts) => { sent.push(parts); }} />);
		});
		await stage(["image"]);
		expect(container.querySelector(".stop-btn")).toBeNull();
		expect(container.querySelector<HTMLButtonElement>(".send-btn")?.disabled).toBe(true);
		await act(async () => {
			container.querySelector(".message-box")?.dispatchEvent(
				new win.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(container.querySelector('[role="status"]')?.textContent).toContain(
			"Upload still running. Send when it finishes.",
		);
		await act(async () => uploads[0]?.settle.ok(refFor("attachments/test")));
		expect(container.querySelector('[role="status"]')).toBeNull();
		expect(container.querySelector<HTMLButtonElement>(".send-btn")?.disabled).toBe(false);
		await submit();
		expect(sent).toEqual([[
			{ type: "data-attachment", data: refFor("attachments/test") },
		]]);
		expect(container.querySelector(".stop-btn")).not.toBeNull();
	});

	test("a shared item appends to a draft on each counter change without sending", async () => {
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness onSend={(parts) => { sent.push(parts); }} />));
		await type("existing");
		const share = { text: "shared text", subject: "Subject", files: [], n: 1 };
		await act(async () => root?.render(<ComposerHarness shared={share} onSend={(parts) => { sent.push(parts); }} />));
		expect(textareaValue()).toBe("existing\n\nSubject\nshared text");
		expect(sent).toEqual([]);
		await act(async () => root?.render(<ComposerHarness shared={{ ...share, n: 2 }} onSend={(parts) => { sent.push(parts); }} />));
		expect(textareaValue()).toBe("existing\n\nSubject\nshared text\n\nSubject\nshared text");
		expect(sent).toEqual([]);
	});

	test("shared files start uploads and remain composer chips until sent", async () => {
		root = createRoot(container);
		await act(async () => root?.render(
			<ComposerHarness
				shared={{
					text: "",
					subject: null,
					files: [new File(["photo"], "shared.png", { type: "image/png" })],
					n: 1,
				}}
				onSend={(parts) => { sent.push(parts); }}
			/>,
		));
		expect(uploads).toHaveLength(1);
		expect(container.querySelector('button[aria-label="Image shared.png, uploading"]')).not.toBeNull();
		expect(sent).toEqual([]);
		await act(async () => uploads[0]?.settle.ok(refFor("attachments/shared")));
		expect(container.querySelector<HTMLButtonElement>(".send-btn")?.disabled).toBe(false);
		expect(sent).toEqual([]);
	});

	test.each([false, true])(
		"a declined voice send inserts one resendable chip (restored while pending: %s)",
		async (restoreWhilePending) => {
			class FakeMediaRecorder {
				static isTypeSupported() {
					return true;
				}
				mimeType = "audio/ogg;codecs=opus";
				ondataavailable: ((event: { data: Blob }) => void) | null = null;
				onstop: (() => void) | null = null;
				start() {}
				stop() {
					this.ondataavailable?.({ data: new Blob(["voice"], { type: this.mimeType }) });
					this.onstop?.();
				}
			}
			installGlobal("MediaRecorder", FakeMediaRecorder);
			installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
			Object.defineProperty(win.navigator, "mediaDevices", {
				value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
			});
			let decline!: (accepted: boolean) => void;
			const pendingSend = new Promise<boolean>((resolve) => {
				decline = resolve;
			});
			const onSend = (parts: UIMessage["parts"]) => {
				sent.push(parts);
				return sent.length === 1 ? pendingSend : true;
			};
			root = createRoot(container);
			await act(async () => {
				root?.render(<ComposerHarness onSend={onSend} />);
			});
			const click = async (label: string) => {
				const button = container.querySelector(`button[aria-label="${label}"]`);
				expect(button).not.toBeNull();
				await act(async () => {
					button?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
				});
			};
			await click("Record a voice note");
			expect(container.querySelector(".rec-hint")?.textContent).toBe("recording — press the mic again to send");
			await click("Stop and send");
			expect(uploads.length).toBe(1);
			const ref = {
				path: "attachments/voice",
				mediaType: "audio/ogg;codecs=opus",
				filename: "voice-note.ogg",
				size: 5,
			};
			await act(async () => {
				uploads[0]?.settle.ok(ref);
			});
			expect(sent).toEqual([[{ type: "data-attachment", data: { ...ref, speech: true } }]]);
			if (restoreWhilePending) {
				// Lazy-create cancellation restores the scoped draft before its
				// cleanup request finishes and onSend resolves false.
				await act(async () => {
					root?.render(<ComposerHarness onSend={onSend} draftRestore={{ messages: [sent[0]!] }} />);
				});
				expect(container.querySelectorAll(".goblin-chip").length).toBe(1);
			}
			await act(async () => decline(false));
			expect(container.querySelectorAll(".goblin-chip").length).toBe(1);
			await submit();
			expect(sent.length).toBe(2);
			expect(sent[1]).toEqual([{ type: "data-attachment", data: { ...ref, speech: true, inline: true } }]);
			expect(container.querySelectorAll(".goblin-chip").length).toBe(0);
		},
	);

	test.each([false, true])("a voice note sent as you leave the chat waits in that chat's draft (back before it uploaded: %s)", async (backEarly) => {
		class FakeMediaRecorder {
			static isTypeSupported() {
				return true;
			}
			mimeType = "audio/ogg;codecs=opus";
			ondataavailable: ((event: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			start() {}
			stop() {
				this.ondataavailable?.({ data: new Blob(["voice"], { type: this.mimeType }) });
				this.onstop?.();
			}
		}
		installGlobal("MediaRecorder", FakeMediaRecorder);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness onSend={(parts) => { sent.push(parts); }} />);
		});
		for (const label of ["Record a voice note", "Stop and send"]) {
			await act(async () => {
				container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.click();
			});
		}
		const comeBack = async () => {
			root = createRoot(container);
			await act(async () => {
				root?.render(<ComposerHarness onSend={(parts) => { sent.push(parts); }} />);
			});
		};
		await act(async () => {
			root?.unmount();
			root = null;
		});
		if (backEarly) await comeBack();
		await act(async () => {
			uploads[0]?.settle.ok({
				path: "attachments/voice",
				mediaType: "audio/ogg;codecs=opus",
				filename: "voice-note.ogg",
				size: 5,
			});
		});
		expect(sent).toEqual([]);
		if (!backEarly) await comeBack();
		expect(container.querySelector(".goblin-chip-name")?.textContent).toBe("voice-note.ogg");
	});

	test("unmounting mid-recording stops the recorder and releases the mic", async () => {
		// The recorder is click-to-start and its stop affordances unmount
		// with the composer — a route change mid-recording must tear the
		// capture down at the unmount itself, or the mic stays hot with
		// no in-app path to stop it.
		let trackStops = 0;
		class FakeMediaRecorder {
			static isTypeSupported() {
				return true;
			}
			mimeType = "audio/ogg;codecs=opus";
			ondataavailable: ((event: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			state = "inactive";
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({ data: new Blob(["voice"], { type: this.mimeType }) });
				this.onstop?.();
			}
		}
		installGlobal("MediaRecorder", FakeMediaRecorder);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: {
				getUserMedia: async () => ({
					getTracks: () => [
						{
							stop: () => {
								trackStops += 1;
							},
						},
					],
				}),
			},
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		const mic = () => container.querySelector('button[aria-label="Record a voice note"]');
		expect(mic()).not.toBeNull();
		await act(async () => {
			mic()?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		// Recording is live: the flipped label and the rec row, tracks open.
		expect(container.querySelector('button[aria-label="Stop and send"]')).not.toBeNull();
		expect(container.querySelector(".rec-dot")).not.toBeNull();
		expect(trackStops).toBe(0);
		// Navigating away unmounts the composer mid-recording.
		await act(async () => {
			root?.unmount();
			root = null;
		});
		expect(trackStops).toBe(1);
		expect(uploads.length).toBe(1);
		expect(sent.length).toBe(0);
		await act(async () => uploads[0]?.settle.ok(voiceRef));
		expect(JSON.stringify(loadComposerDraft("test"))).toContain("voice-note.ogg");
	});

	const voiceRef = { path: "attachments/voice", mediaType: "audio/ogg", filename: "voice-note.ogg", size: 5 };
	let stopped = 0;
	const mountRecorder = async (grant: () => Promise<unknown> = async () => ({ getTracks: () => [{ stop: () => void stopped++ }] })) => {
		stopped = 0;
		class FakeMediaRecorder {
			static isTypeSupported() {
				return true;
			}
			mimeType = "audio/ogg;codecs=opus";
			ondataavailable: ((event: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			state = "inactive";
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({ data: new Blob(["voice"], { type: this.mimeType }) });
				this.onstop?.();
			}
		}
		installGlobal("MediaRecorder", FakeMediaRecorder);
		Object.defineProperty(win.navigator, "mediaDevices", { value: { getUserMedia: grant } });
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness onSend={(parts) => { sent.push(parts); }} />));
	};
	const press = async (label: string) => {
		await act(async () => {
			container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.click();
		});
	};
	const setVisibility = async (state: "hidden" | "visible") => {
		Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => state });
		await act(async () => {
			win.document.dispatchEvent(new win.Event("visibilitychange"));
		});
	};
	const afterReloadDelay = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 700))));

	test("leaving the app while recording stops the recording and keeps the note in the message box", async () => {
		await mountRecorder();
		await press("Record a voice note");
		await setVisibility("hidden");
		expect(stopped).toBe(1);
		expect(container.querySelector(".rec-dot")).toBeNull();
		await act(async () => uploads[0]?.settle.ok(voiceRef));
		expect(sent).toEqual([]);
		expect(container.querySelector(".goblin-chip-name")?.textContent).toBe("voice-note.ogg");
	});

	test("a microphone granted after the app was left does not start recording", async () => {
		const gate = Promise.withResolvers<unknown>();
		await mountRecorder(() => gate.promise);
		await press("Record a voice note");
		await setVisibility("hidden");
		await act(async () => gate.resolve({ getTracks: () => [{ stop: () => void stopped++ }] }));
		expect(stopped).toBe(1);
		expect(container.querySelector(".rec-dot")).toBeNull();
		expect(uploads).toHaveLength(0);
	});

	test("a reload waits for a recording until it is uploaded and sent", async () => {
		let reloads = 0;
		await mountRecorder();
		await press("Record a voice note");
		whenNothingHeld(() => void reloads++);
		await afterReloadDelay();
		expect(reloads).toBe(0);
		await press("Stop and send");
		await afterReloadDelay();
		expect(reloads).toBe(0);
		await act(async () => uploads[0]?.settle.ok(voiceRef));
		await afterReloadDelay();
		expect(sent).toHaveLength(1);
		expect(reloads).toBe(1);
	});

	test("a reload waits for every upload", async () => {
		let reloads = 0;
		await mount();
		await stage(["a", "b"]);
		whenNothingHeld(() => void reloads++);
		await act(async () => uploads[0]?.settle.ok(refFor("/a/one.png")));
		await afterReloadDelay();
		expect(reloads).toBe(0);
		await act(async () => uploads[1]?.settle.fail());
		await afterReloadDelay();
		expect(reloads).toBe(1);
	});

	test("a voice note that fails to upload is kept, holds the reload, and can be tried again", async () => {
		let reloads = 0;
		await mountRecorder();
		await press("Record a voice note");
		await press("Stop and send");
		await act(async () => uploads[0]?.settle.fail());
		whenNothingHeld(() => void reloads++);
		await afterReloadDelay();
		expect(reloads).toBe(0);
		expect(container.textContent).toContain("The voice note failed to upload: ");
		await act(async () => root?.unmount());
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness onSend={(parts) => { sent.push(parts); }} />));
		const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
		await act(async () => retry?.click());
		await act(async () => uploads[1]?.settle.ok(voiceRef));
		await afterReloadDelay();
		expect(container.querySelector(".goblin-chip-name")?.textContent).toBe("voice-note.ogg");
		expect(container.textContent).not.toContain("failed to upload");
		expect(reloads).toBe(1);
	});

	const showScope = (draftScope: string) =>
		act(async () => root?.render(<ComposerHarness key={draftScope} draftScope={draftScope} onSend={(parts) => { sent.push(parts); }} />));
	const discardKept = () =>
		act(async () => {
			[...container.querySelectorAll("button")].find((button) => button.textContent === "Discard")?.click();
		});

	test("a kept voice note follows the draft into a new conversation", async () => {
		await mountRecorder();
		await showScope("app/before-roll");
		await press("Record a voice note");
		await press("Stop and send");
		await act(async () => uploads[0]?.settle.fail());
		await act(async () => void moveComposerDraft("app/before-roll", "app/after-roll"));
		await showScope("app/after-roll");
		expect(container.textContent).toContain("The voice note failed to upload: ");
		await discardKept();
		expect(container.textContent).not.toContain("failed to upload");
	});

	test("a voice note that fails after the chat moved is kept where the draft went", async () => {
		await mountRecorder();
		await showScope("app/before-late");
		await press("Record a voice note");
		await press("Stop and send");
		await act(async () => handOffComposerDraft("app/before-late", "app/after-late"));
		await showScope("app/after-late");
		await act(async () => uploads[0]?.settle.fail());
		expect(container.textContent).toContain("The voice note failed to upload: ");
		await discardKept();
		expect(container.textContent).not.toContain("failed to upload");
	});

	test("a note recorded before the chat moved lands in the new draft", async () => {
		await mountRecorder();
		await showScope("app/before-land");
		await press("Record a voice note");
		await press("Stop and send");
		await act(async () => void moveComposerDraft("app/before-land", "app/after-land"));
		await showScope("app/after-land");
		await act(async () => root?.unmount());
		await act(async () => uploads[0]?.settle.ok(voiceRef));
		expect(sent).toEqual([]);
		expect(loadComposerDraft("app/before-land")).toBeNull();
		expect(JSON.stringify(loadComposerDraft("app/after-land"))).toContain("voice-note");
		root = createRoot(container);
	});

	test("a kept voice note can be thrown away", async () => {
		let reloads = 0;
		await mountRecorder();
		await press("Record a voice note");
		await press("Stop and send");
		await act(async () => uploads[0]?.settle.fail());
		whenNothingHeld(() => void reloads++);
		const discard = [...container.querySelectorAll("button")].find((button) => button.textContent === "Discard");
		await act(async () => discard?.click());
		await afterReloadDelay();
		expect(container.textContent).not.toContain("failed to upload");
		expect(reloads).toBe(1);
	});

	test("a second mic tap while the permission prompt is up opens no second capture", async () => {
		let asked = 0;
		const gate = Promise.withResolvers<{ getTracks: () => { stop: () => void }[] }>();
		class FakeMediaRecorder {
			static isTypeSupported() {
				return true;
			}
			state = "inactive";
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
			}
		}
		installGlobal("MediaRecorder", FakeMediaRecorder);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: {
				getUserMedia: () => {
					asked += 1;
					return gate.promise;
				},
			},
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness onSend={() => {}} />);
		});
		const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Record a voice note"]');
		await act(async () => {
			mic?.click();
			mic?.click();
		});
		expect(asked).toBe(1);
		await act(async () => {
			gate.resolve({ getTracks: () => [] });
		});
		expect(container.querySelector(".rec-dot")).not.toBeNull();
	});

	test("a permission grant landing after unmount releases the fresh tracks", async () => {
		// The getUserMedia window: the prompt can outlive the composer —
		// a grant landing on the dead tree must release the device it
		// just returned instead of opening a mic nobody owns.
		let trackStops = 0;
		const gate = Promise.withResolvers<{ getTracks: () => Array<{ stop: () => void }> }>();
		class FakeMediaRecorder {
			static isTypeSupported() {
				return true;
			}
			mimeType = "audio/ogg;codecs=opus";
			ondataavailable: ((event: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			state = "inactive";
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({ data: new Blob(["voice"], { type: this.mimeType }) });
				this.onstop?.();
			}
		}
		installGlobal("MediaRecorder", FakeMediaRecorder);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		Object.defineProperty(win.navigator, "mediaDevices", {
			value: { getUserMedia: () => gate.promise },
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		await act(async () => {
			container
				.querySelector('button[aria-label="Record a voice note"]')
				?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		// Still waiting on the prompt — nothing is recording yet.
		expect(container.querySelector('button[aria-label="Record a voice note"]')).not.toBeNull();
		await act(async () => {
			root?.unmount();
			root = null;
		});
		await act(async () => {
			gate.resolve({ getTracks: () => [{ stop: () => void trackStops++ }] });
		});
		// The grant landed on a dead composer: the tracks it returned were
		// released immediately, and no recorder was ever built.
		expect(trackStops).toBe(1);
		expect(uploads.length).toBe(0);
		expect(sent.length).toBe(0);
	});

	test("overlapping same-name uploads each resolve to their own ref (stage order)", async () => {
		await mount();
		await stage(["ONE", "TWO"]);
		// Both uploads fired before either settled — the overlap.
		expect(uploads.length).toBe(2);
		await act(async () => {
			uploads[0]?.settle.ok(refFor("attachments/one"));
		});
		await act(async () => {
			uploads[1]?.settle.ok(refFor("attachments/two"));
		});
		await act(async () => {
			container.querySelector(".message-box")?.dispatchEvent(
				new win.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}) as unknown as Event,
			);
		});
		expect(sent.length).toBe(1);
		expect(sent[0]).toEqual([
			{ type: "data-attachment", data: refFor("attachments/one") },
			{ type: "data-attachment", data: refFor("attachments/two") },
		]);
	});

	test("completion in reverse order still binds each entry to its own upload", async () => {
		await mount();
		await stage(["ONE", "TWO"]);
		expect(uploads.length).toBe(2);
		await act(async () => {
			uploads[1]?.settle.ok(refFor("attachments/two"));
		});
		await act(async () => {
			uploads[0]?.settle.ok(refFor("attachments/one"));
		});
		await submit();
		expect(sent.length).toBe(1);
		expect(sent[0]).toEqual([
			{ type: "data-attachment", data: refFor("attachments/one") },
			{ type: "data-attachment", data: refFor("attachments/two") },
		]);
	});

	test("a failed same-name upload leaves its chip out, says why, and its sibling still sends", async () => {
		await mount();
		await stage(["ONE", "TWO"]);
		expect(uploads.length).toBe(2);
		await act(async () => {
			uploads[0]?.settle.fail();
		});
		await act(async () => {
			uploads[1]?.settle.ok(refFor("attachments/two"));
		});
		expect(container.querySelectorAll('[aria-label="Images"] li')).toHaveLength(1);
		const alerts = [...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent ?? "");
		expect(alerts.filter((text) => text.startsWith("image.jpg failed to upload"))).toHaveLength(1);
		await submit();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toEqual([
			{ type: "data-attachment", data: refFor("attachments/two") },
		]);
		expect(
			[...container.querySelectorAll('[role="alert"]')].some((el) =>
				(el.textContent ?? "").startsWith("image.jpg failed to upload"),
			),
		).toBe(false);
	});

	test("typing persists the draft per scope; a fresh mount restores it", async () => {
		await mount();
		await type("saved from ctrl+w");
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain(
			"saved from ctrl+w",
		);
		// A closed and reopened tab is a fresh mount of the same scope.
		await act(async () => {
			root?.unmount();
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		expect(textareaValue()).toBe("saved from ctrl+w");
		// Another scope's composer starts clean — one conversation's
		// draft never leaks into another's.
		await act(async () => {
			root?.unmount();
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					draftScope="other"
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		expect(textareaValue()).toBe("");
	});

	test("a draft chip survives a composer remount and stays in its saved scope", async () => {
		await mount();
		const editor = boxView(container.querySelector(".message-box-wrap")!);
		expect(editor).toBeDefined();
		await act(async () => {
			const chip = editor!.state.schema.nodes.goblinChip!.create({
				chip: { kind: "note", id: "n-1", title: "Budget" },
			});
			editor!.dispatch(editor!.state.tr.insert(1, chip));
		});
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain('"title":"Budget"');
		await act(async () => root?.unmount());
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		expect(container.querySelector('.goblin-chip[aria-label="Note Budget"]')).not.toBeNull();
		await act(async () => root?.unmount());
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					draftScope="other"
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		expect(container.querySelector(".goblin-chip")).toBeNull();
	});

	test("an upload that settles after the composer leaves is ready when its scope returns", async () => {
		await mount();
		await stage(["IMAGE"]);
		expect(uploads).toHaveLength(1);
		await act(async () => {
			root?.unmount();
			root = null;
		});
		uploads[0]?.settle.ok(refFor("attachments/late"));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					onSend={(parts) => {
						sent.push(parts);
					}}
				/>,
			);
		});
		expect(loadComposerDraft("test")?.shelf).toMatchObject([{ state: "ready", ref: { path: "attachments/late" } }]);
		expect(container.querySelectorAll('[aria-label="Images"] li')).toHaveLength(1);
		expect(container.querySelector<HTMLButtonElement>(".send-btn")?.disabled).toBe(false);
	});

	test("send keeps notes, files and mentioned images at their places, and puts other images last", async () => {
		const image = { path: "attachments/a.png", mediaType: "image/png", filename: "a.png", size: 3 };
		const other = { ...image, path: "attachments/b.png", filename: "b.png" };
		const pdf = { path: "attachments/r.pdf", mediaType: "application/pdf", filename: "r.pdf", size: 9 };
		saveComposerDraft("test", {
			items: [
				{ type: "text", text: "look at " },
				{ type: "chip", chip: { kind: "note", id: "n-1", title: "Budget" } },
				{ type: "text", text: " and " },
				{ type: "chip", chip: { kind: "file", state: "ready", ref: image } },
				{ type: "text", text: " with " },
				{ type: "chip", chip: { kind: "file", state: "ready", ref: pdf } },
			],
			shelf: [{ kind: "file", state: "ready", ref: image }, { kind: "file", state: "ready", ref: other }],
		});
		await mount();
		await submit();
		expect(sent[0]).toEqual([
			{ type: "text", text: "look at " },
			{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
			{ type: "text", text: " and " },
			{ type: "data-attachment", data: { ...image, inline: true } },
			{ type: "text", text: " with " },
			{ type: "data-attachment", data: { ...pdf, inline: true } },
			{ type: "data-attachment", data: other },
		]);
	});

	test("inserting a quote keeps chips already in the draft", async () => {
		saveComposerDraft("test", {
			items: [{ type: "chip", chip: { kind: "note", id: "n-1", title: "Budget" } }],
			shelf: [],
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<ComposerHarness
					quote={{ text: "quoted words", speaker: null, n: 1 }}
					onSend={() => {}}
				/>,
			);
		});
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(container.querySelector('.goblin-chip[aria-label="Note Budget"]')).not.toBeNull();
		expect(container.querySelector('.goblin-chip[aria-label="Quote: quoted words"]')).not.toBeNull();
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain('"kind":"quote"');
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).not.toContain("> quoted words");
	});

	test.each([true, false])("remount during a send reconciles only the accepted draft (seed: %s)", async (seeded) => {
		const pending = Promise.withResolvers<boolean>();
		const seed: UIMessage["parts"] = [{ type: "text", text: "sent once" }];
		let posts = 0;
		const send = () => {
			posts++;
			return pending.promise;
		};
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness key="initial" onSend={send} {...(seeded ? { seed } : {})} />);
		});
		if (!seeded) {
			await type("sent once");
			await submit();
		}
		await act(async () => root?.render(<ComposerHarness key="returned" onSend={send} />));
		expect(textareaValue()).toBe("sent once");
		await submit();
		await act(async () => pending.resolve(true));
		expect(posts).toBe(1);
		expect(textareaValue()).toBe("");
	});

	test.each([true, false])("a first message keeps text another tab added to its chat (accepted: %s)", async (accepted) => {
		const pending = Promise.withResolvers<boolean>();
		saveComposerDraft("test", { items: [{ type: "text", text: "first message, typed later" }], shelf: [] });
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness onSend={() => pending.promise} seed={[{ type: "text", text: "first message" }]} />);
		});
		await act(async () => root?.render(<ComposerHarness key="reopened" onSend={() => false} />));
		expect(textareaValue()).toBe("first message\n\n, typed later");
		await act(async () => pending.resolve(accepted));
		const kept = accepted ? ", typed later" : "first message\n\n, typed later";
		expect(textareaValue()).toBe(kept);
		expect(draftText(loadComposerDraft("test") ?? emptyDraft())).toBe(kept);
	});

	test.each([true, false])("remount during delivery keeps newer text (accepted: %s)", async (accepted) => {
		const pending = Promise.withResolvers<boolean>();
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness key="initial" onSend={() => pending.promise} />));
		await type("original");
		await submit();
		await act(async () => root?.render(<ComposerHarness key="returned" onSend={() => false} />));
		await type("original plus more");
		await act(async () => pending.resolve(accepted));
		expect(textareaValue()).toBe(accepted ? " plus more" : "original plus more");
	});

	test("an accepted send clears the stored draft; a declined one keeps it", async () => {
		let accept = false;
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness onSend={() => accept} />);
		});
		await type("keep or clear");
		await submit();
		// Declined (failed lazy create): the draft stays for a resend.
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain("keep or clear");
		expect(textareaValue()).toBe("keep or clear");
		accept = true;
		await submit();
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toBeNull();
		expect(textareaValue()).toBe("");
	});

	test("an accepted send clears the stored draft even after the composer unmounts", async () => {
		// The lazy-create swap: onSend stays in flight while the view —
		// and this composer with it — unmounts. The accept lands on a
		// dead tree whose persist effect never runs, so the accept path
		// itself must write the clear.
		let accept!: (accepted: boolean) => void;
		const pendingSend = new Promise<boolean>((resolve) => {
			accept = resolve;
		});
		root = createRoot(container);
		await act(async () => {
			root?.render(<ComposerHarness onSend={() => pendingSend} />);
		});
		await type("sent from the start screen");
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain(
			"sent from the start screen",
		);
		await submit();
		await act(async () => {
			root?.unmount();
			root = null;
		});
		await act(async () => {
			accept(true);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toBeNull();
	});

	const send = () => container.querySelector<HTMLButtonElement>(".send-btn")!;
	const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent);
	const enter = async () => act(async () => {
		boxView(container.querySelector(".message-box-wrap")!)!.dom.dispatchEvent(
			new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event,
		);
		await Promise.resolve();
	});
	const show = async (element: ReactElement) => {
		root ??= createRoot(container);
		await act(async () => root?.render(element));
	};

	test("words typed while a send is on its way stay in the box", async () => {
		const pending = Promise.withResolvers<boolean>();
		await show(<ComposerHarness onSend={() => pending.promise} />);
		await type("first");
		await submit();
		await type("first and the next thought");
		await act(async () => pending.resolve(true));
		expect(textareaValue()).toBe(" and the next thought");
		expect(draftText(loadComposerDraft("test")!)).toBe(" and the next thought");
	});

	test("a send that fails says why, keeps the words, and the reason goes on the next send", async () => {
		let failing = true;
		const pending = Promise.withResolvers<boolean>();
		await show(<ComposerHarness onSend={() => {
			if (failing) throw new Error("no line");
			return pending.promise;
		}} />);
		await type("hello");
		await submit();
		expect(alerts()).toEqual(["Could not send: no line"]);
		expect(textareaValue()).toBe("hello");
		expect(send().disabled).toBe(false);
		failing = false;
		await submit();
		expect(alerts()).toEqual([]);
		await act(async () => pending.resolve(true));
	});

	test("a first message that fails to send comes back to the box", async () => {
		await show(<ComposerHarness
			seed={[{ type: "text", text: "from the start screen" }]}
			onSend={async () => { throw new Error("no line"); }}
		/>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		expect(alerts()).toEqual(["Could not send: no line"]);
		expect(textareaValue()).toBe("from the start screen");
		expect(draftText(loadComposerDraft("test")!)).toBe("from the start screen");
	});

	test("Enter on a box of spaces sends nothing", async () => {
		await mount();
		await type("   ");
		await enter();
		expect(sent).toEqual([]);
	});

	test("while a new chat is being made, Enter cannot send a second time", async () => {
		await show(<ComposerHarness busy onSend={(parts) => { sent.push(parts); }} />);
		await type("again");
		await enter();
		expect(sent).toEqual([]);
		expect(send().disabled).toBe(true);
	});

	test("Enter waits for a model change to be saved", async () => {
		const base = globalThis.fetch;
		const held = Promise.withResolvers<void>();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/app/config/preview") await held.promise;
			return base(input, init);
		}) as typeof fetch;
		await mount();
		await type("hello");
		const thinking = container.querySelector('select[aria-label="New app chat thinking"]') as unknown as HTMLSelectElement;
		await act(async () => {
			thinking.value = "high";
			thinking.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await enter();
		expect(sent).toEqual([]);
		expect(send().disabled).toBe(true);
		await act(async () => { held.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
		await enter();
		expect(sent).toHaveLength(1);
	});

	test("coming back to a chat whose send is on its way keeps Send off until it lands", async () => {
		const pending = Promise.withResolvers<boolean>();
		await show(<ComposerHarness onSend={() => pending.promise} />);
		await type("slow one");
		await submit();
		await show(<ComposerHarness key="returned" onSend={() => true} />);
		expect(send().disabled).toBe(true);
		await act(async () => pending.resolve(true));
		expect(textareaValue()).toBe("");
		expect(loadComposerDraft("test")).toBeNull();
	});

	test("a send still on its way moves with the draft into the chat that replaces its place", async () => {
		const pending = Promise.withResolvers<boolean>();
		await show(<ComposerHarness draftScope="rolling" onSend={() => pending.promise} />);
		await type("sent while the chat was new");
		await submit();
		await show(<div />);
		handOffComposerDraft("rolling", "app/next");
		await show(<ComposerHarness key="next" draftScope="app/next" onSend={(parts) => { sent.push(parts); }} />);
		expect(textareaValue()).toBe("sent while the chat was new");
		expect(send().disabled).toBe(true);
		await enter();
		expect(sent).toEqual([]);
		await act(async () => pending.resolve(true));
		expect(textareaValue()).toBe("");
		expect(loadComposerDraft("app/next")).toBeNull();
	});

	const drag = async (type: "dragover" | "drop", target: EventTarget, names: string[]) => {
		const event = new win.Event(type, { bubbles: true, cancelable: true }) as unknown as Event;
		Object.defineProperty(event, "dataTransfer", {
			value: {
				types: names.length === 0 ? ["text/plain"] : ["Files"],
				files: names.map((name) => new File([name], name, { type: "image/jpeg" })),
			},
		});
		await act(async () => { target.dispatchEvent(event); });
		return event.defaultPrevented;
	};

	test("files dropped anywhere are attached, and the page does not open them", async () => {
		await mount();
		expect(await drag("dragover", container, ["a.jpg"])).toBe(true);
		expect(await drag("drop", container, ["a.jpg", "b.jpg"])).toBe(true);
		expect(uploads).toHaveLength(2);
	});

	test("dragged words are left to the browser", async () => {
		await mount();
		expect(await drag("dragover", container, [])).toBe(false);
		expect(await drag("drop", container, [])).toBe(false);
		expect(uploads).toHaveLength(0);
	});

	test("a file dropped on a message being edited is not attached to the new message", async () => {
		await mount();
		const edit = win.document.createElement("div") as unknown as HTMLElement;
		edit.setAttribute("data-message-edit", "");
		edit.textContent = "editing";
		document.body.appendChild(edit);
		await drag("drop", edit.firstChild!, ["a.jpg"]);
		expect(uploads).toHaveLength(0);
	});

	test("a composer that is gone takes no more dropped files", async () => {
		await mount();
		await act(async () => root?.unmount());
		root = null;
		await drag("drop", document.body, ["a.jpg"]);
		expect(uploads).toHaveLength(0);
	});

	const box = () => boxView(container.querySelector(".message-box-wrap")!)!.dom as unknown;
	const active = () => win.document.activeElement as unknown;
	const thread = (props: { busy?: boolean; focusSignal?: number; stealFocus?: boolean } = {}) =>
		<Composer token={null} draftScope="focus" busy={props.busy ?? false} onSend={() => true}
			stealFocus={props.stealFocus ?? true} {...(props.focusSignal === undefined ? {} : { focusSignal: props.focusSignal })} />;
	const elsewhere = (tag: string, attrs: Record<string, string> = {}) => {
		const el = document.createElement(tag);
		for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
		document.body.appendChild(el);
		return el;
	};
	const windowFocus = () => act(async () => { win.dispatchEvent(new win.Event("focus")); });

	test("an open chat takes the keyboard, and takes it again when you come back to the window", async () => {
		await show(thread());
		expect(active()).toBe(box());
		const button = elsewhere("button");
		button.focus();
		await windowFocus();
		expect(active()).toBe(box());
	});

	test("the box does not take the keyboard from a field, a dialog or an open picker", async () => {
		const field = elsewhere("input");
		field.focus();
		await show(thread());
		expect(active()).toBe(field as unknown);
		await windowFocus();
		expect(active()).toBe(field as unknown);
		field.remove();
		for (const attrs of [{ role: "dialog" }, { class: "composer-pick" }]) {
			const open = elsewhere("div", attrs);
			const button = elsewhere("button");
			button.focus();
			await windowFocus();
			expect(active()).toBe(button as unknown);
			open.remove();
			button.remove();
		}
		const area = elsewhere("textarea");
		area.focus();
		await windowFocus();
		expect(active()).toBe(area as unknown);
	});

	test("the box does not take the keyboard while its own model menu is open", async () => {
		await show(thread());
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Model for this chat"]')!.click());
		const inMenu = active();
		expect(inMenu).not.toBe(box());
		await windowFocus();
		expect(active()).toBe(inMenu);
	});

	test("the box waits for the turn to end before taking the keyboard", async () => {
		const button = elsewhere("button");
		button.focus();
		await show(thread({ busy: true }));
		expect(active()).toBe(button as unknown);
		await show(thread({ busy: false }));
		expect(active()).toBe(box());
	});

	test("on a phone the box never takes the keyboard by itself", async () => {
		phoneWidth = true;
		const button = elsewhere("button");
		button.focus();
		await show(thread());
		expect(active()).toBe(button as unknown);
		await windowFocus();
		expect(active()).toBe(button as unknown);
	});

	test("asking for the box puts the keyboard there, even from another field", async () => {
		const field = elsewhere("input");
		field.focus();
		await show(thread({ stealFocus: false, focusSignal: 0 }));
		expect(active()).toBe(field as unknown);
		await show(thread({ stealFocus: false, focusSignal: 1 }));
		expect(active()).toBe(box());
	});

	test("a star that failed stops saying so once the next one works", async () => {
		const base = globalThis.fetch;
		let failing = true;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== "/api/app/favorites") return base(input, init);
			if (failing) return jsonResponse({ error: "disk full" }, 500);
			return jsonResponse({ favorites: ["prov/chat-only", "prov/model"] });
		}) as typeof fetch;
		await mount();
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Model for this chat"]')!.click());
		await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.model-pop [role="menuitem"]')].at(-1)!.click());
		const star = async () => act(async () => {
			document.querySelector<HTMLButtonElement>('[aria-label="favorite prov/model"]')!.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await star();
		expect(alerts().join()).toContain("disk full");
		failing = false;
		await star();
		expect(document.querySelector('[aria-label="unfavorite prov/model"]')).not.toBeNull();
		expect(alerts()).toEqual([]);
	});

	const VIEW = { model: "prov/model", thinking: "off", favorites: ["prov/other"], catalog: [], thinkingLevels: ["off", "high"] };
	const chatRoutes = (routes: Partial<Record<"config" | "memory", (init?: RequestInit) => Response | Promise<Response>>>) => {
		const base = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/app/conversations/c1/config") return routes.config?.(init) ?? jsonResponse(VIEW);
			if (url === "/api/app/conversations/c1/memory") return routes.memory?.(init) ?? jsonResponse({ memoryExcluded: false });
			return base(input, init);
		}) as typeof fetch;
	};
	const answered = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	const openChat = async (live?: LiveStore) => {
		root = createRoot(container);
		const composer = <Composer token={null} conversationId="app/c1" draftScope="app/c1" busy={false} onSend={() => true} />;
		await act(async () => root?.render(live === undefined ? composer : withLive(composer, live)));
		await answered();
	};
	const modelButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Conversation model"]')!;
	const chooseOtherModel = async () => {
		await act(async () => modelButton().click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[title="prov/other"]')!.click());
		await answered();
	};
	const chooseThinking = async (level: string) => {
		const select = container.querySelector('select[aria-label="Conversation thinking"]') as unknown as HTMLSelectElement;
		await act(async () => {
			select.value = level;
			select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await answered();
	};

	test("chat settings that cannot be read are reported", async () => {
		chatRoutes({
			config: () => jsonResponse({ error: "config offline" }, 500),
			memory: () => jsonResponse({ error: "memory offline" }, 500),
		});
		await openChat();
		expect(alerts().join()).toContain("config offline");
		expect(alerts().join()).toContain("memory offline");
	});

	test("a failed chat setting is told without the error's class name", async () => {
		chatRoutes({
			config: () => jsonResponse({ error: "config offline" }, 500),
			memory: (init) => init?.method === "PATCH" ? Promise.reject(new TypeError("Failed to fetch")) : jsonResponse({ memoryExcluded: false }),
		});
		await openChat();
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label$="from memory"]')!.click());
		await answered();
		expect(alerts()).toContain("Model settings failed: config offline");
		expect(alerts()).toContain("Memory setting failed: Can't reach goblin — offline or connection dropped");
	});

	test("a refused model or memory change says why and keeps what was there", async () => {
		chatRoutes({
			config: (init) => init?.method === "PATCH" ? jsonResponse({ error: "no such model" }, 400) : jsonResponse(VIEW),
			memory: (init) => init?.method === "PATCH" ? jsonResponse({ error: "memory is busy" }, 500) : jsonResponse({ memoryExcluded: false }),
		});
		await openChat();
		await chooseOtherModel();
		expect(alerts().join()).toContain("no such model");
		expect(modelButton().title).toBe("prov/model");
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label$="from memory"]')!.click());
		await answered();
		expect(alerts().join()).toContain("memory is busy");
		expect(container.querySelector('button[aria-label="Exclude this conversation from memory"]')).not.toBeNull();
	});

	test("an answer to an older choice does not undo the newer one", async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		let writes = 0;
		chatRoutes({
			config: async (init) => {
				if (init?.method !== "PATCH") return jsonResponse(VIEW);
				if (++writes === 1) {
					await held;
					return jsonResponse({ ...VIEW, model: "prov/other" });
				}
				return jsonResponse({ ...VIEW, model: "prov/other", thinking: "high" });
			},
		});
		await openChat();
		await chooseOtherModel();
		await chooseThinking("high");
		await act(async () => release());
		await answered();
		expect((container.querySelector('select[aria-label="Conversation thinking"]') as unknown as HTMLSelectElement).value).toBe("high");
	});

	test("a model changed elsewhere that cannot be re-read is called out until it can", async () => {
		let failing = false;
		chatRoutes({ config: () => failing ? jsonResponse({ error: "down" }, 500) : jsonResponse(VIEW) });
		const live = new LiveStore(null);
		const listed = (model: string) => live.update("conversations", () => ({
			conversations: [{ id: "app/c1", title: null, createdAt: "", updatedAt: "", preview: "", archivedAt: null, pinnedAt: null, projectId: null, parentId: null, newReply: null, busy: false, model, thinking: "off" }],
			rolling: { chain: [] },
			bots: [],
		}));
		listed("prov/model");
		await openChat(live);
		const warn = console.warn;
		console.warn = () => {};
		try {
			failing = true;
			await act(async () => listed("prov/other"));
			await answered();
			expect(alerts().join()).toContain("couldn't be read");
			failing = false;
			await act(async () => listed("prov/third"));
			await answered();
			expect(alerts()).toEqual([]);
		} finally {
			console.warn = warn;
		}
	});

	test("a draft that could not be saved stops saying so once one save works", async () => {
		await mount();
		const store = win.localStorage;
		let full = true;
		Reflect.set(globalThis, "localStorage", {
			getItem: (key: string) => store.getItem(key),
			removeItem: (key: string) => store.removeItem(key),
			setItem: (key: string, value: string) => {
				if (full) throw new Error("quota");
				store.setItem(key, value);
			},
		});
		await type("first words");
		expect(alerts().join()).toContain("closing the tab loses it");
		full = false;
		await type("more");
		expect(alerts()).toEqual([]);
	});

	test("the model menu works from the keyboard and closes on a press outside", async () => {
		chatRoutes({ config: () => jsonResponse({ ...VIEW, favorites: ["prov/other", "prov/third"] }) });
		await openChat();
		const menu = () => container.querySelector(".model-pop");
		const items = () => [...container.querySelectorAll<HTMLButtonElement>('.model-pop [role^="menuitem"]')];
		const key = async (name: string) => act(async () => {
			document.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event);
		});
		await act(async () => modelButton().click());
		expect(document.activeElement === items()[0]).toBe(true);
		await key("ArrowUp");
		expect(document.activeElement === items().at(-1)).toBe(true);
		await key("ArrowDown");
		expect(document.activeElement === items()[0]).toBe(true);
		await key("Escape");
		expect(menu()).toBeNull();
		expect(document.activeElement === modelButton()).toBe(true);
		await act(async () => modelButton().click());
		await act(async () => {
			container.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event);
		});
		expect(menu()).toBeNull();
	});

	test("picking the model already in use saves nothing", async () => {
		let writes = 0;
		chatRoutes({
			config: (init) => {
				if (init?.method === "PATCH") writes++;
				return jsonResponse(VIEW);
			},
		});
		await openChat();
		await act(async () => modelButton().click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[title="prov/model"]')!.click());
		await answered();
		expect(writes).toBe(0);
	});

	test("a shared item is added once and reported as taken", async () => {
		const share = { text: "shared text", subject: null, files: [], n: 1 };
		const taken: number[] = [];
		root = createRoot(container);
		const show = () => act(async () => root?.render(
			<ComposerHarness shared={{ ...share }} onSharedApplied={(n) => taken.push(n)} onSend={() => {}} />,
		));
		await show();
		await show();
		expect(textareaValue()).toBe("shared text");
		expect(taken).toEqual([1]);
	});

	test("a cancelled message is not restored over words typed since", async () => {
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness onSend={() => {}} />));
		await type("newer words");
		await act(async () => root?.render(
			<ComposerHarness onSend={() => {}} draftRestore={{ messages: [[{ type: "text", text: "cancelled words" }]] }} />,
		));
		expect(textareaValue()).toBe("newer words");
	});

	for (const [name, added] of [
		["a quote", { quote: { text: "quoted words", speaker: null, n: 1 } }],
		["a shared item", { shared: { text: "shared words", subject: null, files: [] as File[], n: 1 } }],
	] as const) {
		test(`a cancelled message is not restored over ${name} added since`, async () => {
			root = createRoot(container);
			await act(async () => root?.render(<ComposerHarness {...added} onSend={() => {}} />));
			await answered();
			await act(async () => root?.render(
				<ComposerHarness {...added} onSend={() => {}} draftRestore={{ messages: [[{ type: "text", text: "cancelled words" }]] }} />,
			));
			await answered();
			const stored = win.localStorage.getItem("goblin.composer-draft.v1:test");
			expect(stored).toContain(name === "a quote" ? "quoted words" : "shared words");
			expect(stored).not.toContain("cancelled words");
		});
	}

	test("a quote is sent trimmed and keeps where it came from", async () => {
		root = createRoot(container);
		await act(async () => root?.render(
			<ComposerHarness quote={{ text: "  quoted words \n", speaker: null, messageId: "m-7", n: 1 }} onSend={(parts) => { sent.push(parts); }} />,
		));
		await answered();
		expect(win.localStorage.getItem("goblin.composer-draft.v1:test")).toContain('"messageId":"m-7"');
		await submit();
		expect(sent).toEqual([[{ type: "text", text: "> quoted words" }]]);
	});

	test("a pasted picture is attached, and the file picker takes the same file again", async () => {
		await mount();
		const file = new File(["x"], "pasted.png", { type: "image/png" });
		await act(async () => {
			const event = new win.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "clipboardData", {
				value: { items: [{ kind: "file", getAsFile: () => file }], getData: () => "" },
			});
			boxView(container.querySelector(".message-box-wrap")!)!.dom.dispatchEvent(event as unknown as Event);
		});
		expect(uploads).toHaveLength(1);
		const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
		const emptied: string[] = [];
		Object.defineProperty(input, "value", { configurable: true, set: (v: string) => emptied.push(v), get: () => "" });
		await stage(["y"]);
		expect(emptied).toEqual([""]);
	});

	test("Queue waits for words, and memory cannot change while a reply runs", async () => {
		chatRoutes({});
		root = createRoot(container);
		await act(async () => root?.render(
			<Composer token={null} conversationId="app/c1" draftScope="app/c1" busy onStop={() => {}} onSend={() => true} />,
		));
		await answered();
		expect(container.querySelector<HTMLButtonElement>('button[aria-label$="from memory"]')!.disabled).toBe(true);
		await type("next thing");
		const queue = () => container.querySelector<HTMLButtonElement>(".queue-btn")!;
		expect(queue().disabled).toBe(false);
		await type("");
		expect(queue() === null || queue().disabled).toBe(true);
	});

	test("a first message that is refused goes back into the box", async () => {
		root = createRoot(container);
		await act(async () => root?.render(
			<ComposerHarness seed={[{ type: "text", text: "first message" }]} onSend={() => Promise.resolve(false)} />,
		));
		await answered();
		expect(textareaValue()).toBe("first message");
	});

	test("the same upload failure is said once, and a new pick clears it", async () => {
		await mount();
		const pick = async (names: string[]) => {
			const input = container.querySelector('input[type="file"]')!;
			Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new File([name], name)) });
			await act(async () => {
				input.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			await answered();
		};
		await pick(["a.txt", "a.txt"]);
		await act(async () => {
			uploads[0]?.settle.fail();
			uploads[1]?.settle.fail();
		});
		await answered();
		expect(alerts()).toHaveLength(1);
		await pick(["next.txt"]);
		expect(alerts()).toEqual([]);
	});

	test.each([
		[{ thinkingClamped: { from: "high", to: "off" } }, "thinking clamped high → off"],
		[{ appliesFrom: "next-turn" }, "applies from the next turn"],
	])("a change that does not take effect as asked says so (%o)", async (extra, said) => {
		chatRoutes({ config: (init) => jsonResponse(init?.method === "PATCH" ? { ...VIEW, ...extra } : VIEW) });
		await openChat();
		await chooseOtherModel();
		expect(container.querySelector(".composer-note")?.textContent).toContain(said);
	});

	test("a queued message taken back to edit goes before newer words, once", async () => {
		let restored = 0;
		const harness = (draftRestore: { messages: UIMessage["parts"][]; source: "pending-edit" } | null) => (
			<ComposerHarness draftRestore={draftRestore} onDraftRestored={() => restored++} onSend={() => {}} />
		);
		root = createRoot(container);
		await act(async () => root?.render(harness(null)));
		await type("newer words");
		await act(async () => root?.render(harness({ messages: [[{ type: "text", text: "queued words" }]], source: "pending-edit" })));
		expect(textareaValue()).toBe("queued words\n\nnewer words");
		expect(restored).toBe(1);
	});

	test("memory cannot be changed before the chat it belongs to exists", async () => {
		root = createRoot(container);
		await act(async () => root?.render(
			<Composer token={null} draftScope="test" busy={false} onSend={() => true} stagedMemory={{ excluded: false, locked: true }} />,
		));
		expect(container.querySelector<HTMLButtonElement>('button[aria-label$="from memory"]')!.disabled).toBe(true);
	});

	test("the quick menu leaves out a favorite the operator hid from the picker", async () => {
		chatRoutes({ config: () => jsonResponse({ ...VIEW, favorites: ["prov/hidden", "prov/other"], pickerModels: ["prov/other", "prov/plain"] }) });
		await openChat();
		await act(async () => modelButton().click());
		expect([...container.querySelectorAll<HTMLButtonElement>('.model-pop [role="menuitemradio"]')].map((item) => item.title))
			.toEqual(["prov/model", "prov/other", "prov/plain"]);
	});

	test("an unreadable stored draft says why, starts empty, and waits for typing", async () => {
		const KEY = "goblin.composer-draft.v1:test";
		const raw = "{not json";
		win.localStorage.setItem(KEY, raw);
		await mount();
		expect(textareaValue()).toBe("");
		expect(container.textContent).toContain("couldn't be read");
		// Unreadable bytes stay in place until the operator types over
		// them — no silent delete on mount.
		expect(win.localStorage.getItem(KEY)).toBe(raw);
		await type("fresh start");
		expect(win.localStorage.getItem(KEY)).toContain("fresh start");
	});
});
