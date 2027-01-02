import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppAttentionItem, AppBot, AppBotPatch, AppConfigView, AppConversationList } from "../../src/http/app-wire.ts";
import { App } from "./App.tsx";
import { loadAskAnswer, saveAskAnswer } from "./askAnswer.ts";
import { textDraft } from "./chat/draft.ts";
import { boxView } from "./chat/MessageBox.tsx";
import { loadComposerDraft, saveComposerDraft } from "./composerDraft.ts";
import { LIST_ENTRY, confirmText, emitLiveVersions, goblinFeedResponse, goblinLive } from "./testkit.ts";

const typeInBox = (box: Element, text: string) => {
	const view = boxView(box);
	if (view === undefined) throw new Error("no message box");
	view.dispatch(view.state.tr.insertText(text, 1, view.state.doc.content.size - 1));
};

type Conv = AppConversationList["conversations"][number];

const conv = (id: string, fields: Partial<Conv> = {}): Conv => ({
	id: `app/${id}`,
	title: id,
	preview: "A reply",
	createdAt: "2026-11-01T00:00:00Z",
	updatedAt: "2026-11-01T00:00:00Z",
	archivedAt: null,
	pinnedAt: null,
	projectId: null,
	parentId: null,
	newReply: null,
	busy: false,
	...fields,
});

const approval: AppAttentionItem = {
	id: "loose",
	kind: "program-approval",
	title: "Review program",
	detail: "Needs approval",
	createdAt: "2026-11-01T00:00:00Z",
	conversationId: null,
	target: { kind: "page", page: "programs" },
};

const appConfig: AppConfigView = {
	model: "codex/gpt-5",
	thinking: "medium",
	favorites: [],
	pickerModels: ["codex/gpt-5", "codex/gpt-6"],
	thinkingLevels: ["off", "minimal", "low", "medium", "high"],
	catalog: [],
};

describe("home screen", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null;
	let installed: string[];
	let phone: boolean;
	let hidden: boolean;
	let conversations: Conv[];
	let bots: AppBot[];
	let chain: Conv[];
	let attention: AppAttentionItem[];
	let skillsProposed: Record<string, unknown>[];
	let otherBusy: number;
	let listVersion: number;
	let listGets: number;
	let throughSeq: number;
	let shownMessages: unknown[];
	let tokenDead: boolean;
	let listDown = false;
	let messageGets: string[];
	let posts: string[];
	let botRequests: unknown[];
	let botRequestResponse: Promise<Response> | null;
	let botSaveGate: Promise<void> | null;
	let reads: { id: string; body: unknown; settle: (ok: boolean) => Promise<void> }[];
	let intercept: (method: string, path: string) => Response | Promise<Response> | null;
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const respond = (url: string, init?: RequestInit): Response | Promise<Response> => {
		const method = init?.method ?? "GET";
		const path = url.split("?")[0]!;
		if (method === "POST") posts.push(path);
		const taken = intercept(method, path);
		if (taken !== null) return taken;
		if (
			typeof init?.body === "string" &&
			new Headers(init.headers).get("content-type") !== "application/json"
		)
			return Response.json({ error: "expected application/json" }, { status: 415 });
		const read = /^\/api\/app\/conversations\/([^/]+)\/read$/.exec(path);
		if (read !== null && method === "POST") {
			return new Promise((resolve) => {
				reads.push({
					id: read[1]!,
					body: JSON.parse(String(init?.body)) as unknown,
					settle: (ok) =>
						act(async () => {
							resolve(
								ok
									? Response.json({ ok: true })
									: Response.json({ error: "failed" }, { status: 500 }),
							);
						}),
				});
			});
		}
		if (path === "/api/app/activity") return Response.json({ busy: [], otherBusy, posts: [] });
		if (path === "/api/app/chat" && method === "POST") {
			botRequests.push(JSON.parse(String(init?.body)) as unknown);
			if (botRequestResponse !== null) return botRequestResponse;
			return Response.json({ error: "In Little Goblin’s main chat, choose New conversation, then send this request again." }, { status: 409 });
		}
		if (path === "/api/app/attention")
			return Response.json({ items: attention, unavailable: [] });
		const feed = goblinFeedResponse(path);
		if (feed !== null) return feed;
		if (path === "/api/app/conversations") {
			listGets++;
			if (listDown && listGets > 1) return Response.json({ error: "database busy" }, { status: 500 });
			if (tokenDead) return Response.json({ error: "unauthorized" }, { status: 401 });
			return Response.json(
				{ conversations, rolling: { chain }, bots } satisfies AppConversationList,
				{ headers: { "x-goblin-version": `v${listVersion}` } },
			);
		}
		if (path === "/api/app/conversations/workshop/convert-to-bot" && method === "POST") {
			const body = JSON.parse(String(init?.body)) as { name: string };
			const bot: AppBot = {
				id: "bot-1", name: body.name, mainConversationId: "app/workshop",
				instructions: "", folder: null,
				model: null, thinking: null,
				sideConversationIds: [], canMoveBack: true,
			};
			bots = [bot];
			listVersion++;
			return Response.json(bot, { status: 201 });
		}
		if (path === "/api/app/bots/bot-1/move-back" && method === "POST") {
			bots = [];
			listVersion++;
			return Response.json({ conversationId: "app/workshop" });
		}
		if (path === "/api/app/config") return Response.json(appConfig);
		if (path === "/api/app/config/preview" && method === "POST") {
			const body = JSON.parse(String(init?.body)) as { model: string; thinking: string };
			if (body.model === "removed/gpt-6") return Response.json({ error: "invalid config — model: custom" }, { status: 422 });
			const levels = body.model === "codex/gpt-6" ? ["off", "low", "medium", "high", "xhigh", "max"] : appConfig.thinkingLevels;
			return Response.json({
				...appConfig, model: body.model, thinking: levels.includes(body.thinking) ? body.thinking : "high", thinkingLevels: levels,
			});
		}
		if (path === "/api/app/bots/bot-1" && method === "PATCH" && bots[0] !== undefined) {
			const patch = JSON.parse(String(init?.body)) as AppBotPatch;
			const saved = bots[0];
			const settle = () => {
				bots = [{
					...saved,
					name: patch.name ?? saved.name,
					instructions: patch.instructions ?? saved.instructions,
					model: patch.model === undefined ? saved.model : patch.model,
					thinking: patch.thinking === undefined ? saved.thinking : patch.thinking,
				}];
				listVersion++;
				return Response.json(bots[0]);
			};
			return botSaveGate === null ? settle() : botSaveGate.then(settle);
		}
		if (path === "/api/app/notes") return Response.json({ notes: [], truncated: false });
		if (path === "/api/app/approvals")
			return Response.json({ programs: [], mail: [], serverTimeZone: "UTC" });
		if (path === "/api/app/skills")
			return Response.json({ skills: [], proposed: skillsProposed, usage: [] });
		if (path === "/api/app/skills/file")
			return Response.json({ path: "x/SKILL.md", content: "body" });
		if (path === "/api/app/settings")
			return Response.json({
				config: {},
				providerKinds: [],
				searchKinds: [],
				fetchKinds: [],
				transcriptionKinds: [],
				transcriptionDefaults: {},
				authDefaults: {},
				authNames: [],
				modelCatalog: [],
			});
		if (path === "/api/app/identity" || path === "/api/app/attachments")
			return Response.json({ files: [] });
		if (path.endsWith("/messages")) {
			messageGets.push(path.split("/").at(-2)!);
			return Response.json({
				messages: shownMessages,
				start: 0,
				olderCursor: null,
				throughSeq,
				ratings: [],
				rateableMessageIds: [],
				compactions: [],
			});
		}
		if (path.endsWith("/pending")) return Response.json({ items: [] });
		if (path.endsWith("/events"))
			return new Response(new ReadableStream(), {
				headers: { "content-type": "text/event-stream" },
			});
		if (path.endsWith("/stream")) return new Response(null, { status: 204 });
		return Response.json({ error: `unfaked ${method} ${url}` }, { status: 500 });
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		root = null;
		installed = [];
		phone = false;
		hidden = false;
		conversations = [];
		bots = [];
		chain = [];
		attention = [];
		skillsProposed = [];
		otherBusy = 0;
		listVersion = 1;
		listGets = 0;
		throughSeq = 1000;
		shownMessages = [];
		tokenDead = false;
		listDown = false;
		messageGets = [];
		posts = [];
		botRequests = [];
		botRequestResponse = null;
		botSaveGate = null;
		reads = [];
		intercept = () => null;
		goblinLive.feed = null;
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			["localStorage", win.localStorage],
			["sessionStorage", win.sessionStorage],
			["Event", win.Event],
			["MouseEvent", win.MouseEvent],
			["PointerEvent", win.PointerEvent],
			["CustomEvent", win.CustomEvent],
			["getComputedStyle", win.getComputedStyle],
			["HTMLElement", win.HTMLElement],
			["HTMLButtonElement", win.HTMLButtonElement],
			["HTMLFieldSetElement", win.HTMLFieldSetElement],
			["HTMLInputElement", win.HTMLInputElement],
			["HTMLSelectElement", win.HTMLSelectElement],
			["HTMLTextAreaElement", win.HTMLTextAreaElement],
			["Element", win.Element],
			["ShadowRoot", win.ShadowRoot],
			["MutationObserver", win.MutationObserver],
			["ResizeObserver", win.ResizeObserver],
			["NodeFilter", win.NodeFilter],
			["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
			["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
		] as const) installGlobal(name, value);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		Reflect.set(win, "matchMedia", (query: string) => ({
			matches: phone && query.includes("max-width: 720"),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		}));
		Object.defineProperty(win.document, "visibilityState", {
			configurable: true,
			get: () => (hidden ? "hidden" : "visible"),
		});
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
			respond(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
				init,
			)) as typeof fetch;
	});

	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		globalThis.fetch = realFetch;
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		await win.happyDOM.close();
	});

	const settle = () => act(async () => {});
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 400; i++) {
			if (pred()) return;
			await settle();
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const quiet = async () => {
		for (let i = 0; i < 10; i++) {
			await settle();
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const open = async (path: string, entry: typeof LIST_ENTRY | null = LIST_ENTRY) => {
		win.history.replaceState(entry, "", path);
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(
			() => container.querySelector(".rail-body, .chatlist-screen") !== null && goblinLive.feed !== null,
			"the app",
		);
		await quiet();
	};
	const goTo = async (path: string) => {
		await act(async () => {
			win.history.pushState(null, "", path);
			win.dispatchEvent(new win.PopStateEvent("popstate"));
		});
		await quiet();
	};
	const publish = async (changes: {
		conversations?: Conv[];
		chain?: Conv[];
	} = {}) => {
		conversations = changes.conversations ?? conversations;
		chain = changes.chain ?? chain;
		listVersion++;
		const before = listGets;
		await act(async () => emitLiveVersions({ conversations: `v${listVersion}` }));
		await waitFor(() => listGets > before, "the list read");
		await quiet();
	};
	const setHidden = async (value: boolean) => {
		hidden = value;
		await act(async () => {
			win.document.dispatchEvent(new win.Event("visibilitychange"));
		});
		await quiet();
	};
	const click = async (selector: string) => {
		const element = container.querySelector(selector);
		if (element === null) throw new Error(`nothing to click at ${selector}`);
		await act(async () => {
			element.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await quiet();
	};
	const typeInto = async (selector: string, prototype: object, value: string) => {
		await act(async () => {
			const field = container.querySelector<HTMLElement>(selector)!;
			field.focus();
			Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
			field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
		});
	};
	const workshopBot = (extra: Partial<AppBot> = {}): AppBot => ({
		id: "bot-1", name: "Workshop", mainConversationId: "app/workshop", instructions: "",
		folder: null, model: null, thinking: null, sideConversationIds: [], canMoveBack: false, ...extra,
	});
	const markOf = (id: string) =>
		container.querySelector(`.conv-main[href="/app/c/${id}"]`)?.closest(".conv")?.getAttribute("data-mark") ?? null;
	const list = () => [...container.querySelectorAll(phone ? ".chatlist-screen li" : ".rail-body li")]
		.map((item) => {
			if (item.matches(".rail-chats-label")) return `# ${item.textContent}`;
			return item.querySelector(":scope > .conv .conv-title")?.textContent ?? null;
		})
		.filter((label) => label !== null);

	test("a side chat becomes a bot in place and moves back from its settings page", async () => {
		conversations = [conv("workshop", { title: "Repair workshop" })];
		await open("/app/c/workshop");
		await click("button.title-trigger");
		const chooseConversion = async () => {
			const item = [...container.querySelectorAll('[role="menuitem"]')].find(
				(element) => element.textContent === "Convert to bot…",
			);
			expect(item).toBeDefined();
			await act(async () => {
				item?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
			});
		};
		await chooseConversion();
		expect(container.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe("Repair workshop");
		await click('[role="dialog"] .confirm-cancel');
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(posts).toEqual([]);

		await click("button.title-trigger");
		await chooseConversion();
		await act(async () => {
			container.querySelector('[role="dialog"] form')?.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await waitFor(() => container.querySelector('[role="dialog"]') === null, "the conversion dialog to close");
		expect(posts).toContain("/api/app/conversations/workshop/convert-to-bot");
		expect(bots[0]).toMatchObject({ name: "Repair workshop", mainConversationId: "app/workshop" });
		expect(win.location.pathname).toBe("/app/c/workshop");
		await click("button.title-trigger");
		expect([...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent))
			.not.toContain("Convert to bot…");
		const settings = [...container.querySelectorAll('[role="menuitem"]')].find(
			(item) => item.textContent === "Bot settings",
		);
		expect(list()).toEqual(["Main chat", "# Side chats", "# Bots", "Repair workshop"]);
		expect(container.querySelector(".goblin-column")?.getAttribute("aria-label")).toBe("Repair workshop");
		expect(settings).toBeUndefined();
		await click('.goblin-profile-button[aria-label="Bot page"]');
		await waitFor(() => win.location.pathname === "/app/b/bot-1", "bot settings route");
		expect(container.querySelector<HTMLInputElement>("#bot-name")?.value).toBe("Repair workshop");
		await click(".rail-body .bot-row a");
		expect(win.location.pathname).toBe("/app/c/workshop");
		await click('.goblin-profile-button[aria-label="Bot page"]');
		expect(win.location.pathname).toBe("/app/b/bot-1");
		await click(".bot-settings .danger");
		expect(confirmText(container)).toContain("keeps its messages and links");
		await click(".confirm-ok");
		await waitFor(() => container.querySelector(".bot-row") === null, "the bot row to disappear");
		expect(win.location.pathname).toBe("/app/c/workshop");
			expect(list()).toEqual(["Main chat", "# Side chats", "Repair workshop", "# Bots"]);
		expect(container.querySelector(".goblin-column")?.getAttribute("aria-label")).toBe("Little Goblin");
	});

	test("bot settings offer thinking levels for the selected draft model", async () => {
		conversations = [conv("workshop")];
		bots = [{
			id: "bot-1", name: "Workshop", mainConversationId: "app/workshop", instructions: "",
			folder: null, model: null, thinking: "minimal", sideConversationIds: [], canMoveBack: false,
		}];
		await open("/app/b/bot-1");
		const thinking = () => container.querySelector<HTMLSelectElement>("#bot-thinking")!;
		const levels = () => [...thinking().options].map((option) => option.value);
		const select = async (selector: string, value: string) => {
			await act(async () => {
				const control = container.querySelector<HTMLSelectElement>(selector)!;
				control.value = value;
				control.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
		};
		expect(levels()).toContain("minimal");
		expect(levels()).not.toContain("max");
		await select("#bot-model", "codex/gpt-6");
		expect(levels()).toContain("max");
		expect(levels()).not.toContain("minimal");
		await select("#bot-thinking", "max");
		await click(".bot-settings-fields button.addbtn");
		expect(bots[0]).toMatchObject({ model: "codex/gpt-6", thinking: "max" });
		await select("#bot-model", "");
		expect(levels()).toContain("minimal");
		expect(levels()).not.toContain("max");
		expect(thinking().value).toBe("high");
		await click(".bot-settings-fields button.addbtn");
		expect(bots[0]).toMatchObject({ model: null, thinking: "high" });
	});

	test("a removed model provider does not block edits to a bot's name and instructions", async () => {
		conversations = [conv("workshop")];
		bots = [{
			id: "bot-1", name: "Workshop", mainConversationId: "app/workshop", instructions: "",
			folder: null, model: "removed/gpt-6", thinking: "max", sideConversationIds: [], canMoveBack: false,
		}];
		await open("/app/b/bot-1");
		await waitFor(() => container.querySelector(".bot-settings [role=alert]")?.textContent?.includes("invalid config") === true, "the missing model error");
		expect(container.querySelector<HTMLSelectElement>("#bot-thinking")?.disabled).toBe(true);
		await typeInto("#bot-name", win.HTMLInputElement.prototype, "New workshop");
		await typeInto("#bot-instructions", win.HTMLTextAreaElement.prototype, "Track repairs.");
		const save = ".bot-settings-fields button.addbtn";
		expect(container.querySelector<HTMLButtonElement>(save)?.disabled).toBe(false);
		await click(save);
		expect(bots[0]).toMatchObject({
			name: "New workshop", instructions: "Track repairs.", model: "removed/gpt-6", thinking: "max",
		});
		expect(container.querySelector<HTMLSelectElement>("#bot-thinking")?.value).toBe("max");
	});

	test("leaving bot settings asks before discarding unsaved instructions", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		await open("/app/b/bot-1");
		const unload = () => {
			const event = new win.Event("beforeunload", { cancelable: true });
			win.dispatchEvent(event);
			return event.defaultPrevented;
		};
		expect(unload()).toBe(false);
		await typeInto("#bot-instructions", win.HTMLTextAreaElement.prototype, "Draft instructions");
		expect(unload()).toBe(true);
		await click('.bot-settings [role=tab]:last-child');
		expect(win.location.pathname).toBe("/app/b/bot-1/memory");
		expect(confirmText(container)).toBeNull();
		await click('.bot-settings [role=tab]:first-child');
		await click(".bot-page-header a");
		expect(confirmText(container)).toBe("Discard unsaved bot settings changes?");
		await click(".confirm-cancel");
		expect(win.location.pathname).toBe("/app/b/bot-1");
		expect(container.querySelector<HTMLTextAreaElement>("#bot-instructions")?.value).toBe("Draft instructions");
		await goTo("/app/c/workshop");
		expect(confirmText(container)).toBe("Discard unsaved bot settings changes?");
		await click(".confirm-ok");
		expect(container.querySelector("#bot-instructions")).toBeNull();
		expect(unload()).toBe(false);
	});

	test("bot settings cannot accept edits while the save and refresh are pending", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		const gate = Promise.withResolvers<void>();
		botSaveGate = gate.promise;
		await open("/app/b/bot-1");
		await typeInto("#bot-instructions", win.HTMLTextAreaElement.prototype, "Saved instructions");
		await click(".bot-settings-fields button.addbtn");
		const editor = () => container.querySelector<HTMLTextAreaElement>("#bot-instructions")!;
		expect(bots[0]?.instructions).toBe("");
		expect(editor().disabled).toBe(true);
		expect(container.querySelector<HTMLInputElement>("#bot-name")?.disabled).toBe(true);
		expect(container.querySelector<HTMLSelectElement>("#bot-model")?.disabled).toBe(true);
		await act(async () => gate.resolve());
		await waitFor(() => !editor().disabled, "editable settings after save");
		expect(bots[0]?.instructions).toBe("Saved instructions");
		expect(editor().value).toBe("Saved instructions");
	});

	test("a pending bot request does not close a side chat opened on the same path", async () => {
		const accepted = Promise.withResolvers<Response>();
		botRequestResponse = accepted.promise;
		await open("/app/");
		expect(container.querySelector(".bot-ask-box")).toBeNull();
		await click('.rail-bots-label [aria-label="New bot"]');
		await typeInto(".bot-ask-box input", win.HTMLInputElement.prototype, "Keep stock");
		await click('.bot-ask-box button[type="submit"]');
		expect(botRequests).toHaveLength(1);
		await click('.bot-ask-cancel');
		expect(container.querySelector(".bot-ask-box")).toBeNull();
		await click('.rail-side-label [aria-label="New side chat"]');
		expect(win.location.pathname).toBe("/app/");
		await act(async () => accepted.resolve(Response.json({ submitted: true, conversationId: "app/main", rolled: false }, { status: 202 })));
		await click('.rail-bots-label [aria-label="New bot"]');
		await waitFor(() => container.querySelector<HTMLInputElement>(".bot-ask-box input")?.value === "", "the accepted request");
		expect(win.location.pathname).toBe("/app/");
	});

	test("history navigation restores separate bot composer drafts", async () => {
		conversations = [conv("workshop"), conv("warehouse")];
		bots = [workshopBot(), workshopBot({ id: "bot-2", name: "Warehouse", mainConversationId: "app/warehouse" })];
		saveComposerDraft("bot-chat:bot-1", textDraft("Workshop draft"));
		saveComposerDraft("bot-chat:bot-2", textDraft("Warehouse draft"));
		await open("/app/b/bot-1/new");
		const editor = () => container.querySelector(".message-box-wrap [contenteditable=true]")?.textContent;
		expect(editor()).toBe("Workshop draft");
		await goTo("/app/b/bot-2/new");
		expect(editor()).toBe("Warehouse draft");
		expect(loadComposerDraft("bot-chat:bot-1")).toEqual(textDraft("Workshop draft"));
		expect(loadComposerDraft("bot-chat:bot-2")).toEqual(textDraft("Warehouse draft"));
	});

	test("the message box says which chat it writes to, unless that is a main chat", async () => {
		conversations = [
			conv("workshop"),
			conv("side", { title: "Drill bits" }),
			conv("plain", { title: "Tomato plan" }),
			conv("untitled", { title: null }),
			conv("shelved", { title: "Kite repair", archivedAt: "2026-11-01T00:00:00Z" }),
			conv("child", { title: "Three pots", parentId: "app/plain" }),
		];
		bots = [workshopBot({ sideConversationIds: ["app/side"] })];
		const box = () => {
			const form = container.querySelector("form.composer");
			const name = form?.getAttribute("aria-labelledby");
			return [
				name == null ? null : win.document.getElementById(name)?.textContent,
				container.querySelector(".box-placeholder")?.textContent,
			];
		};
		await open("/app/rolling");
		expect(box()).toEqual([null, "Message goblin"]);
		await goTo("/app/c/workshop");
		expect(box()).toEqual([null, "Message Workshop"]);
		await goTo("/app/c/side");
		expect(box()).toEqual(["Side chat with Workshop", "Message in “Drill bits”"]);
		await goTo("/app/c/plain");
		expect(box()).toEqual(["Side chat", "Message in “Tomato plan”"]);
		await goTo("/app/c/untitled");
		expect(box()).toEqual(["Side chat", "Message goblin"]);
		await goTo("/app/c/shelved");
		expect(box()).toEqual(["Archived chat", "Message in “Kite repair”"]);
		await goTo("/app/c/child");
		expect(box()).toEqual(["Subagent chat", "Message in “Three pots”"]);
		await goTo("/app/b/bot-1/new");
		expect(box()).toEqual(["New side chat with Workshop", "Message Workshop"]);
	});

	const openBeforeList = async (path: string) => {
		const list = Promise.withResolvers<void>();
		intercept = (method, url) => {
			if (method !== "GET" || url !== "/api/app/conversations" || listGets === 0) return null;
			return list.promise.then(() =>
				Response.json({ conversations, rolling: { chain }, bots } satisfies AppConversationList));
		};
		win.history.replaceState(LIST_ENTRY, "", path);
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => container.querySelector("form.composer") !== null, "the message box");
		return () => act(async () => list.resolve());
	};
	const label = () => container.querySelector(".composer-place")?.textContent ?? null;

	test("a linked chat's box has no label until the chat is known", async () => {
		conversations = [conv("workshop"), conv("shelved", { archivedAt: "2026-11-01T00:00:00Z" })];
		bots = [workshopBot()];
		const arrive = await openBeforeList("/app/c/shelved");
		expect(label()).toBeNull();
		await arrive();
		await waitFor(() => label() === "Archived chat", "the archived chat's label");
	});

	test("a new bot side chat's label waits for the bot's name", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		const arrive = await openBeforeList("/app/b/bot-1/new");
		expect(label()).toBe("New side chat");
		await arrive();
		await waitFor(() => label() === "New side chat with Workshop", "the bot's name");
	});

	test("a dead chat link leaves a new side chat's box", async () => {
		await openBeforeList("/app/c/gone").then((arrive) => {
			const before = intercept;
			intercept = (method, url) => url === "/api/app/conversations/gone"
				? Response.json({ error: "not found" }, { status: 404 }) : before(method, url);
			return arrive();
		});
		await waitFor(() => win.location.pathname === "/app/", "the root address");
		await waitFor(() => label() === "New side chat", "the new side chat's label");
	});

	test("a chat just started keeps its label while the list is slow", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		saveComposerDraft("bot-chat:bot-1", textDraft("Order drill bits"));
		await open("/app/b/bot-1/new");
		const list = Promise.withResolvers<Response>();
		intercept = (method, url) => {
			if (url !== "/api/app/conversations") return null;
			return method === "POST"
				? Response.json({ id: "app/fresh", title: null, createdAt: "2026-12-31T00:00:00Z" }, { status: 201 })
				: list.promise;
		};
		await click('button[aria-label="Send"]');
		await waitFor(() => win.location.pathname === "/app/c/fresh", "the started chat");
		await waitFor(() => container.querySelector("form.composer .message-box") !== null, "its message box");
		expect(label()).toBe("Side chat with Workshop");
	});

	for (const [from, expected] of [
		["workshop", "Side chat with Workshop"],
		["side", "Side chat with Workshop"],
		["child", "Side chat"],
		["plain", "Side chat"],
	] as const) {
		test(`a branch of ${from} has its label while the list is slow`, async () => {
			conversations = [conv("workshop"), conv("side"), conv("child", { parentId: "app/side" }), conv("plain")];
			bots = [workshopBot({ sideConversationIds: ["app/side"] })];
			const list = Promise.withResolvers<Response>();
			let branched = false;
			intercept = (method, url) => {
				if (url === `/api/app/conversations/${from}/messages`)
					return Response.json({
						messages: [{ id: "m1", role: "assistant", parts: [{ type: "text", text: "hi there" }] }],
						start: 0, olderCursor: null, ratings: [], rateableMessageIds: [], compactions: [],
					});
				if (method === "POST" && url === `/api/app/conversations/${from}/branch`) {
					branched = true;
					return Response.json({ id: "app/fresh", title: "Drill bits", createdAt: "2026-12-31T00:00:00Z" }, { status: 201 });
				}
				return branched && url === "/api/app/conversations" ? list.promise : null;
			};
			await open(`/app/c/${from}`);
			await waitFor(() => container.querySelector('button[aria-label="Branch conversation"]') !== null, "the branch button");
			await click('button[aria-label="Branch conversation"]');
			await waitFor(() => win.location.pathname === "/app/c/fresh", "the branch");
			await waitFor(() => container.querySelector("form.composer .message-box") !== null, "its message box");
			expect(label()).toBe(expected);
		});
	}

	test("Branch from Little Goblin's main chat refreshes the list and opens the copy", async () => {
		chain = [conv("roll", { title: "Main roll" })];
		intercept = (method, url) => {
			if (url === "/api/app/conversations/roll/messages")
				return Response.json({
					messages: [{ id: "m1", role: "assistant", parts: [{ type: "text", text: "hi there" }] }],
					start: 0, olderCursor: null, ratings: [], rateableMessageIds: [], compactions: [],
				});
			if (method === "POST" && url === "/api/app/conversations/roll/branch") {
				conversations = [conv("fresh", { title: "Fresh copy" })];
				return Response.json({ id: "app/fresh", title: "Fresh copy", createdAt: "2026-12-31T00:00:00Z" }, { status: 201 });
			}
			return null;
		};
		await open("/app/rolling");
		await waitFor(() => container.querySelector('button[aria-label="Branch conversation"]') !== null, "the branch button");
		const listGetsBefore = listGets;
		await click('button[aria-label="Branch conversation"]');
		await waitFor(() => win.location.pathname === "/app/c/fresh", "the branch");
		await waitFor(() => listGets > listGetsBefore, "the conversation list refresh");
		expect(posts.filter((path) => path === "/api/app/conversations/roll/branch")).toEqual([
			"/api/app/conversations/roll/branch",
		]);
		if (container.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded") === "false")
			await click('[aria-label="Side chats"]');
		await waitFor(
			() => container.querySelector('.rail-body [href="/app/c/fresh"]') !== null,
			"the branch row in the list",
		);
		expect(container.querySelector('.rail-body [href="/app/c/fresh"]')?.textContent).toContain("Fresh copy");
		expect(label()).toBe("Side chat");
	});

	test("a side chat's label stays when the box has a draft", async () => {
		conversations = [conv("plain", { title: "Tomato plan" })];
		saveComposerDraft("app/plain", textDraft("Two bags of soil"));
		await open("/app/c/plain");
		expect(container.querySelector(".box-placeholder")).toBeNull();
		expect(container.querySelector(".composer-place")?.textContent).toBe("Side chat");
	});

	test("a new side chat's header says what it is", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		const title = () => container.querySelector("main > header .header-title")?.textContent;
		await open("/app/c/workshop");
		await click('.rail-body [aria-label="New side chat"]');
		expect(title()).toBe("New side chat");
		await goTo("/app/b/bot-1/new");
		expect(title()).toBe("New side chat with Workshop");
	});

	test("an archive that did not load says so and offers Try again", async () => {
		conversations = [conv("shelved", { archivedAt: "2026-11-01T00:00:00Z" })];
		listDown = true;
		win.history.replaceState(LIST_ENTRY, "", "/app/archive");
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => container.querySelector("main .load-failed") !== null, "the archive failure");
		const page = () => container.querySelector("main .ops")?.textContent ?? "";
		expect(page()).toContain("Couldn't load the archive.");
		expect(page()).not.toContain("Nothing archived");
		listDown = false;
		await click("main .ops .load-failed button");
		await waitFor(() => container.querySelector("main .archive-table .dt-row") !== null, "the archived chat");
		expect(page()).not.toContain("Couldn't load");
	});

	test("deleting an archived chat moves focus to the next row", async () => {
		conversations = ["one", "two", "three"].map((id) => conv(id, { title: id, archivedAt: "2026-11-01T00:00:00Z" }));
		await open("/app/archive");
		const remove = container.querySelector<HTMLElement>('main [aria-label="Delete two"]');
		remove?.focus();
		await click('main [aria-label="Delete two"]');
		await click(".confirm-ok");
		await waitFor(() => win.document.activeElement !== win.document.body, "focus after the delete");
		expect(container.querySelector('main [aria-label="Delete two"]')).toBeNull();
		const active = win.document.activeElement as unknown as Element | null;
		expect(active?.closest(".dt-row")?.textContent).toContain("three");
	});

	test("the open bot side chat and its descendants keep their row beyond the first page", async () => {
		const sideChats = Array.from({ length: 6 }, (_, index) => conv(`side-${index}`));
		conversations = [conv("workshop"), ...sideChats, conv("descendant", { parentId: "app/side-5" })];
		bots = [workshopBot({ sideConversationIds: sideChats.map(({ id }) => id) })];
		await open("/app/c/side-5");
		const sideRow = () => container.querySelector('.rail-body a[href="/app/c/side-5"]');
		expect(sideRow()).not.toBeNull();
		await goTo("/app/c/descendant");
		expect(sideRow()).not.toBeNull();
	});

	test("a collapsed bot shows the side chat's unread mark after its main chat is seen", async () => {
		conversations = [conv("main", { newReply: 2 }), conv("branch", { newReply: 3 })];
		bots = [{
			id: "bot-1", name: "Workshop", mainConversationId: "app/main",
			instructions: "", folder: null,
			model: null, thinking: null,
			sideConversationIds: ["app/branch"], canMoveBack: false,
		}];
		await open("/app/c/main");
		expect(reads.map((read) => read.id)).toEqual(["main"]);
		expect(markOf("main")).toBeNull();
		expect(markOf("branch")).toBe("new");
		await click('.rail-body [aria-label="Side chats for Workshop"]');
		expect(container.querySelector('.rail-body [href="/app/c/branch"]')).toBeNull();
		expect(markOf("main")).toBe("new");
		expect(container.querySelector(".bot-row .conv-preview")?.textContent).toBe(conversations[1]?.preview);
	});

	test("a bot's previous main conversation stays in its history, not its side chats", async () => {
		conversations = [conv("workshop"), conv("workshop-old"), conv("side")];
		bots = [workshopBot({ previousMainConversationIds: ["app/workshop-old"], sideConversationIds: ["app/side"] })];
		await open("/app/c/workshop");
		expect(container.querySelector('.rail-body [href="/app/c/side"]')).not.toBeNull();
		expect(container.querySelector('.rail-body [href="/app/c/workshop-old"]')).toBeNull();
		expect(container.querySelector(".rolling-history-bar")?.textContent).toContain("— new conversation —");
		await click(".rolling-history-bar button");
		expect(win.location.pathname).toBe("/app/c/workshop-old");
		expect(container.querySelector(".rolling-history-bar")?.textContent).toContain("Earlier conversation");
		expect(container.querySelector('.bot-row a[aria-current="page"]')?.textContent).toContain("Workshop");
		await click(".rolling-history-bar button");
		expect(win.location.pathname).toBe("/app/c/workshop");
	});

	test("text typed during a send that starts a bot's new conversation goes along with the box and its focus on a phone", async () => {
		phone = true;
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		await open("/app/c/workshop");
		const reply = Promise.withResolvers<Response>();
		botRequestResponse = reply.promise;
		const box = () => container.querySelector("form.composer .message-box")!;
		await act(async () => typeInBox(box(), "first"));
		await act(async () => {
			container.querySelector("form.composer")!.dispatchEvent(
				new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		await act(async () => {
			boxView(box())!.focus();
			typeInBox(box(), "first and more");
		});
		conversations = [conv("workshop-2"), conv("workshop")];
		bots = [workshopBot({ mainConversationId: "app/workshop-2", previousMainConversationIds: ["app/workshop"] })];
		await act(async () => reply.resolve(Response.json({ submitted: true, conversationId: "app/workshop-2", rolled: true }, { status: 202 })));
		await act(async () => {});
		expect(win.location.pathname).toBe("/app/c/workshop-2");
		expect(box().textContent).toBe(" and more");
		expect(win.document.activeElement === (box() as unknown)).toBe(true);
		expect(loadComposerDraft("app/workshop-2")).toEqual(textDraft(" and more"));
		expect(loadComposerDraft("app/workshop")).toBeNull();
	});

	test("opening the app clears typed answers of closed questions and keeps the open one's", async () => {
		attention = [{ ...approval, id: "ask:7", kind: "ask" }];
		saveAskAnswer(7, "still open");
		saveAskAnswer(8, "closed elsewhere");
		await open("/app/");
		expect(loadAskAnswer(7)).toBe("still open");
		expect(loadAskAnswer(8)).toBe("");
	});

	test("a bot row links to the same earlier conversation that its click opens", async () => {
		conversations = [conv("workshop"), conv("workshop-old")];
		bots = [workshopBot({ previousMainConversationIds: ["app/workshop-old"] })];
		attention = [{
			...approval,
			conversationId: "app/workshop-old",
			target: { kind: "conversation", conversationId: "app/workshop-old" },
		}];
		await open("/app/c/workshop");
		const href = container.querySelector(".bot-row a")?.getAttribute("href");
		await click(".bot-row a");
		expect(win.location.pathname).toBe("/app/c/workshop-old");
		expect(href).toBe(win.location.pathname);
	});

	test("the bot request box shows the fresh-main-chat refusal and keeps the draft", async () => {
		await open("/app/rolling");
		await click('.rail-bots-label [aria-label="New bot"]');
		const box = container.querySelector(".bot-ask-box");
		const input = box?.querySelector("input");
		if (input === undefined || input === null) throw new Error("the bot request box is missing");
		await act(async () => {
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "  Keep stock  ");
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		});
		await act(async () => {
			box?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		expect(botRequests).toEqual([{
			rolling: true,
			requireBotTool: true,
			message: { id: expect.any(String), role: "user", parts: [{ type: "text", text: "New bot: Keep stock" }] },
		}]);
		expect(box?.querySelector("[role=alert]")?.textContent).toContain("choose New conversation");
		expect(input.value).toBe("  Keep stock  ");
		expect(win.location.pathname).toBe("/app/rolling");
	});

	test("the phone list does not say it is empty once Little Goblin has history", async () => {
		phone = true;
		chain = [conv("newest", { preview: "Booked the table" })];
		await open("/app/");
		expect(container.querySelector(".chatlist-screen")?.textContent).toContain("Booked the table");
		expect(container.querySelector(".chatlist-screen .empty")).toBeNull();
	});

	test("the bot request box stays open when you choose to keep your unsaved bot settings", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		await open("/app/b/bot-1");
		await typeInto("#bot-instructions", win.HTMLTextAreaElement.prototype, "Unsaved instructions");
		await click('.rail-bots-label [aria-label="New bot"]');
		await typeInto(".bot-ask-box input", win.HTMLInputElement.prototype, "Keep stock");
		await click('.bot-ask-box button[type="submit"]');
		await click(".confirm-actions .confirm-cancel");
		expect(botRequests).toEqual([]);
		expect(container.querySelector<HTMLInputElement>(".bot-ask-box input")?.value).toBe("Keep stock");
		expect(container.querySelector<HTMLTextAreaElement>("#bot-instructions")?.value).toBe("Unsaved instructions");
	});

	test("the phone list is empty only before its first bot appears", async () => {
		phone = true;
		await open("/app/");
		expect(container.querySelector(".chatlist-screen .empty")?.textContent).toContain("Nothing here yet");
		bots = [{
			id: "bot-1", name: "Workshop", mainConversationId: "app/main",
			instructions: "", folder: null,
			model: null, thinking: null,
			sideConversationIds: [], canMoveBack: true,
		}];
		await publish({ conversations: [conv("main")] });
		expect(container.querySelector(".chatlist-screen .bot-row")?.textContent).toContain("Workshop");
		expect(container.querySelector(".chatlist-screen .empty")).toBeNull();
	});

	test("T14: an open chat with a new reply is marked read once, and the list is read again", async () => {
		conversations = [conv("one", { newReply: 42 })];
		await open("/app/c/one");
		expect(reads.map(({ id, body }) => ({ id, body }))).toEqual([
			{ id: "one", body: { seq: 42 } },
		]);
		await publish();
		expect(reads).toHaveLength(1);
		const before = listGets;
		conversations = [conv("one")];
		await reads[0]!.settle(true);
		await waitFor(() => listGets > before, "the list read after the mark");
		await publish();
		expect(reads).toHaveLength(1);
	});

	test("a reply the open chat has not shown is not marked read until it has", async () => {
		throughSeq = 3;
		conversations = [conv("one")];
		await open("/app/c/one");
		await publish({ conversations: [conv("one", { newReply: 4 })] });
		expect(reads).toEqual([]);
		throughSeq = 4;
		await setHidden(true);
		await setHidden(false);
		await waitFor(() => reads.length > 0, "the mark after the chat caught up");
		expect(reads.map(({ id, body }) => ({ id, body }))).toEqual([{ id: "one", body: { seq: 4 } }]);
	});

	test("a chat that ends in a notice is marked read through that notice, without a new reply", async () => {
		throughSeq = 11;
		shownMessages = [{ id: "n1", role: "system", parts: [{ type: "text", text: "Reminder: Hydrate" }] }];
		conversations = [conv("one")];
		await open("/app/c/one");
		expect(reads.map(({ id, body }) => ({ id, body }))).toEqual([{ id: "one", body: { seq: 11 } }]);
		await publish();
		expect(reads).toHaveLength(1);
	});

	test("T15: a chat that still replies is marked read only when the reply ends", async () => {
		conversations = [conv("one", { newReply: 7, busy: true })];
		await open("/app/c/one");
		await publish();
		expect(reads).toEqual([]);
		await publish({ conversations: [conv("one", { newReply: 9 })] });
		expect(reads.map((read) => read.body)).toEqual([{ seq: 9 }]);
	});

	test("T16: a hidden tab reads nothing and shows the new reply; visible again marks it", async () => {
		conversations = [conv("one")];
		await open("/app/c/one");
		await setHidden(true);
		await setHidden(false);
		hidden = true;
		await publish({ conversations: [conv("one", { newReply: 3 })] });
		expect(reads).toEqual([]);
		await setHidden(true);
		expect(markOf("one")).toBe("new");
		await setHidden(false);
		expect(reads.map((read) => read.body)).toEqual([{ seq: 3 }]);
		expect(markOf("one")).toBeNull();
	});

	test("T17: a failed mark is tried again on a list change, not in a loop", async () => {
		conversations = [conv("one", { newReply: 3 })];
		await open("/app/c/one");
		await reads[0]!.settle(false);
		await quiet();
		expect(reads).toHaveLength(1);
		await publish();
		expect(reads.map((read) => read.body)).toEqual([{ seq: 3 }, { seq: 3 }]);
	});

	test("T17: a failed mark is tried again when the tab is visible again", async () => {
		conversations = [conv("one", { newReply: 3 })];
		await open("/app/c/one");
		await reads[0]!.settle(false);
		await setHidden(true);
		expect(reads).toHaveLength(1);
		await setHidden(false);
		expect(reads.length).toBeGreaterThan(1);
	});

	test("T17: a failed mark is tried again when the live feed is back", async () => {
		conversations = [conv("one", { newReply: 3 })];
		await open("/app/c/one");
		await reads[0]!.settle(false);
		await quiet();
		expect(reads).toHaveLength(1);
		const gets = listGets;
		const lost = goblinLive.feed;
		await act(async () => lost?.close());
		await waitFor(() => goblinLive.feed !== lost, "the reconnect");
		await quiet();
		expect(listGets).toBe(gets);
		expect(reads.length).toBeGreaterThan(1);
	});

	test("T18: a chat on screen shows no new reply; the context window page does not mark read", async () => {
		conversations = [conv("one")];
		await open("/app/c/one");
		await publish({ conversations: [conv("one", { newReply: 4 })] });
		expect(markOf("one")).toBeNull();
		expect(reads).toHaveLength(1);
		await goTo("/app/c/one/window");
		await publish({ conversations: [conv("one", { newReply: 6 })] });
		expect(markOf("one")).toBe("new");
		expect(reads).toHaveLength(1);
	});

	test("T18 and T19: the Rolling row opens the roll with the mark and marks that roll read", async () => {
		chain = [conv("newest"), conv("older", { newReply: 9 })];
		conversations = [conv("one")];
		await open("/app/c/one");
		expect(container.querySelector(".rolling-row")?.getAttribute("data-mark")).toBe("new");
		await click(".rolling-row a");
		expect(win.location.pathname).toBe("/app/rolling");
		expect(messageGets.at(-1)).toBe("older");
		expect(reads.map(({ id, body }) => ({ id, body }))).toEqual([
			{ id: "older", body: { seq: 9 } },
		]);
		expect(container.querySelector(".rolling-row")?.hasAttribute("data-mark")).toBe(false);
	});

	test("T19: the Rolling row works on the Rolling page, and opens the newest roll without a mark", async () => {
		chain = [conv("newest"), conv("older")];
		await open("/app/rolling");
		expect(messageGets.at(-1)).toBe("newest");
		await publish({ chain: [conv("newest"), conv("older", { newReply: 9 })] });
		await click(".rolling-row a");
		expect(messageGets.at(-1)).toBe("older");
		await publish({ chain: [conv("newest"), conv("older")] });
		await click(".rolling-row a");
		expect(messageGets.at(-1)).toBe("newest");
	});

	for (const width of ["desktop", "phone"] as const) {
		test(`T20: ${width} order is Little Goblin then Active`, async () => {
			phone = width === "phone";
			chain = [conv("newest", { preview: "**bold** words" })];
			conversations = [
				conv("plain"),
				conv("kid", { parentId: "app/plain" }),
				conv("pinned", { pinnedAt: "2026-11-02T00:00:00Z" }),
			];
			attention = [approval];
			await open("/app/");
			expect(container.querySelector('.rail-top button[aria-label="Settings"]')).not.toBeNull();
			expect(container.querySelector('[aria-label="New side chat"]')).not.toBeNull();
			expect(list()).toEqual([
				...(phone ? ["Little Goblin"] : ["Main chat", "# Side chats"]),
				"# Bots",
				"# Active",
				"Review program",
			]);
			const rolling = container.querySelector(".rolling-row")!;
			expect(rolling.querySelector(".rolling-avatar img")).not.toBeNull();
			expect(rolling.querySelector(".conv-preview")?.textContent).toBe("bold words");
			expect(container.querySelector(".needs-banner")).toBeNull();
		});
	}

	test("T21: subagents stay out of the chat list while their parent shows work", async () => {
		conversations = [
			conv("one"),
			conv("child1", { parentId: "app/one", busy: true }),
			conv("child2", { parentId: "app/one" }),
		];
		await open("/app/");
		expect(container.querySelector(".rolling-row")?.getAttribute("data-mark")).toBe("working");
		expect(container.querySelector(".home-kids")).toBeNull();
		expect(container.querySelector('a[href="/app/c/child1"]')).toBeNull();
		expect(container.querySelector('a[href="/app/c/child2"]')).toBeNull();
	});

	test("T-D1: opening a side chat opens its list, then a manual fold stays closed", async () => {
		conversations = [conv("side")];
		await open("/app/c/side");
		const disclosure = container.querySelector<HTMLButtonElement>('[aria-label="Side chats"]')!;
		expect(disclosure.getAttribute("aria-expanded")).toBe("true");
		expect(container.querySelector(".side-chat[data-flip='app/side']")).not.toBeNull();
		await click('[aria-label="Side chats"]');
		expect(disclosure.getAttribute("aria-expanded")).toBe("false");
		await publish();
		expect(container.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded")).toBe("false");
	});

	test("T-D3: a folded row with a side chat's mark opens that side chat", async () => {
		chain = [conv("newest")];
		conversations = [conv("trip", { title: "Trip plans", newReply: 2 })];
		await open("/app/");
		const row = container.querySelector(".rolling-row")!;
		expect(row.getAttribute("data-mark")).toBe("new");
		expect(row.querySelector(".conv-preview")?.textContent).toBe("New reply in Trip plans");
		await click(".rolling-row a");
		expect(win.location.pathname).toBe("/app/c/trip");
		expect(container.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded")).toBe("true");
	});

	test("T-D2: a bot chat folds the side chats, and the next side chat opens them", async () => {
		conversations = [conv("side"), conv("other"), conv("work")];
		bots = [{ id: "work-bot", name: "Work", instructions: "", folder: null, model: null, thinking: null, mainConversationId: "app/work", sideConversationIds: [], canMoveBack: false }];
		await open("/app/c/side");
		const expanded = () => container.querySelector('[aria-label="Side chats"]')?.getAttribute("aria-expanded");
		expect(expanded()).toBe("true");
		await goTo("/app/c/work");
		expect(win.location.pathname).toBe("/app/c/work");
		expect(expanded()).toBe("false");
		expect(container.querySelector(".side-chat[data-flip]")).toBeNull();
		await goTo("/app/c/other");
		expect(expanded()).toBe("true");
	});

	test("T23: the face is in the desktop chat header and closes and opens the panel", async () => {
		conversations = [conv("one")];
		await open("/app/c/one");
		expect(container.querySelector("aside.goblin-column")).not.toBeNull();
		await click("main > header .goblin-panel-toggle");
		expect(container.querySelector("aside.goblin-column")).toBeNull();
		await click("main > header .goblin-panel-toggle");
		expect(container.querySelector("aside.goblin-column")).not.toBeNull();
	});

	for (const [surface, path, face] of [
		["chats bar", "/app/", ".chatlist-bar .goblin-panel-toggle"],
		["chat header", "/app/c/one", "main > header .goblin-panel-toggle"],
		["Rolling header", "/app/rolling", "main > header .goblin-panel-toggle"],
	] as const) {
		test(`T23: on a phone the face in the ${surface} opens the sheet`, async () => {
			phone = true;
			chain = [conv("newest")];
			conversations = [conv("one")];
			await open("/app/c/one");
			if (path !== "/app/c/one") await goTo(path);
			expect(container.querySelector('[role="dialog"]')).toBeNull();
			await click(face);
			expect(container.querySelector('[role="dialog"] .goblin-panel-sheet')).not.toBeNull();
		});
	}

	test("T24: the face counts Telegram work and what needs the operator", async () => {
		conversations = [conv("one")];
		otherBusy = 2;
		attention = [approval];
		await open("/app/c/one");
		const face = container.querySelector("main > header .goblin-panel-toggle");
		expect(face?.getAttribute("aria-label")).toBe("Little Goblin, 2 jobs, 1 needs you");
		expect(container.querySelector(".goblin-column .goblin-avatar")?.hasAttribute("data-working")).toBe(true);
		expect(face?.textContent).toBe("1");
		await click("main > header .goblin-panel-toggle");
		expect(container.querySelector("main > header .goblin-panel-toggle .goblin-avatar")?.hasAttribute("data-working")).toBe(true);
	});

	test("T32: a token that dies while the list is on screen shows the way back in", async () => {
		conversations = [conv("one", { newReply: 2 })];
		win.sessionStorage.setItem("goblin.appToken", "old-token");
		await open("/app/");
		tokenDead = true;
		await publish();
		expect(container.querySelector(".gate")?.textContent).toContain("The stored token stopped working.");
		await click(".gate button");
		expect(container.querySelector(".gate input")).not.toBeNull();
		expect(win.sessionStorage.getItem("goblin.appToken")).toBeNull();
	});

	test("T25: an approval without a chat is a row that opens its page and posts nothing", async () => {
		phone = true;
		attention = [approval];
		conversations = [conv("one")];
		await open("/app/c/one");
		await goTo("/app/");
		await click('.conv[data-mark="needs"] a[href="/app/programs"]');
		expect(win.location.pathname).toBe("/app/programs");
		expect(posts).toEqual([]);
	});

	for (const width of ["desktop", "phone"] as const) {
		test(`T29: on a ${width} the app opens in the newest roll; the lists are one step away`, async () => {
			phone = width === "phone";
			chain = [conv("newest"), conv("older")];
			conversations = [conv("one")];
			await open("/app/", null);
			expect(win.location.pathname).toBe("/app/rolling");
			expect([...new Set(messageGets)]).toEqual(["newest"]);
			expect(container.querySelector("main > header .header-title")?.textContent).toBe("Little Goblin");
			if (phone) {
				expect(container.querySelector(".chatlist-screen")).toBeNull();
				await click(".mobile-back");
				expect(win.location.pathname).toBe("/app/");
				expect(container.querySelector(".chatlist-screen")).not.toBeNull();
			}
			expect(list().slice(0, phone ? 2 : 3)).toEqual(phone ? ["Little Goblin", "one"] : ["Main chat", "# Side chats", "one"]);
		});
	}

	test("T30: the app opens in the Rolling chat before the first roll exists", async () => {
		await open("/app/", null);
		expect(win.location.pathname).toBe("/app/rolling");
		expect(container.querySelector("main")?.textContent).toContain("your chat with Little Goblin starts here");
		expect(container.querySelector("main")?.textContent).not.toContain("Rolling chat");
	});

	test("T33: the second sidebar proposal opens the Skills page scrolled to that proposal", async () => {
		const skillItem = (name: string, createdAt: string): AppAttentionItem => ({
			id: `skill-proposal:${name}`,
			kind: "skill-proposal",
			title: `New skill — ${name}`,
			detail: "1 file — review, then install or discard",
			createdAt,
			conversationId: null,
			target: { kind: "page", page: "skills", skill: name },
		});
		attention = [skillItem("alpha", "2026-11-01T00:00:00Z"), skillItem("beta", "2026-11-02T00:00:00Z")];
		const proposalFor = (name: string) => ({
			name,
			files: ["SKILL.md"],
			sizeBytes: 10,
			updatedAt: "2026-11-01T00:00:00Z",
			truncated: false,
			description: `${name} description`,
			diff: { kind: "new", files: [], unchanged: [] },
			unreadable: null,
		});
		skillsProposed = [proposalFor("alpha"), proposalFor("beta")];
		const scrolled: Element[] = [];
		const proto = win.HTMLElement.prototype as unknown as { scrollIntoView?: (options?: unknown) => void };
		const originalScroll = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
		proto.scrollIntoView = function (this: Element) {
			scrolled.push(this);
		};
		try {
			await open("/app/");
			const rows = [...container.querySelectorAll('.rail-body a[href="/app/skills"]')];
			expect(rows.map((r) => r.textContent)).toEqual([
				expect.stringContaining("beta"),
				expect.stringContaining("alpha"),
			]);
			scrolled.length = 0;
			await act(async () => {
				rows[1]!.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			await waitFor(() => win.location.pathname === "/app/skills" && container.querySelector(".skill-proposal") !== null, "the Skills page");
			await quiet();
			const alphaCard = [...container.querySelectorAll(".skill-proposal")].find(
				(c) => c.querySelector(".op-item-title")?.textContent === "alpha",
			)!;
			expect(alphaCard).toBeDefined();
			expect(scrolled).toContain(alphaCard);
			expect(scrolled.at(-1)).toBe(alphaCard);

			await goTo("/app/");
			scrolled.length = 0;
			await goTo("/app/skills");
			expect(win.location.pathname).toBe("/app/skills");
			expect(container.querySelector(".skill-proposal")).not.toBeNull();
			expect(scrolled).toEqual([]);
		} finally {
			if (originalScroll === undefined) Reflect.deleteProperty(proto, "scrollIntoView");
			else Object.defineProperty(proto, "scrollIntoView", originalScroll);
		}
	});

	test("T31: a link to a chat opens that chat, and a reload of the list stays on the list", async () => {
		phone = true;
		chain = [conv("newest")];
		conversations = [conv("one")];
		await open("/app/c/one", null);
		expect(win.location.pathname).toBe("/app/c/one");
		expect([...new Set(messageGets)]).toEqual(["one"]);
		await click(".mobile-back");
		expect(win.location.pathname).toBe("/app/");
		await act(async () => root?.unmount());
		goblinLive.feed = null;
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => goblinLive.feed !== null, "the reload");
		await quiet();
		expect(win.location.pathname).toBe("/app/");
		expect(container.querySelector(".chatlist-screen")).not.toBeNull();
	});

	test("the token screen says a token was rejected only when goblin rejected it", async () => {
		let answer: () => Response = () => Response.json({ error: "unauthorized" }, { status: 401 });
		globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
		win.history.replaceState(LIST_ENTRY, "", "/app/");
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		await waitFor(() => container.querySelector(".gate input") !== null, "the token box");
		expect(container.querySelector('.gate [role="alert"]')).toBeNull();
		const input = container.querySelector<HTMLInputElement>(".gate input")!;
		await act(async () => {
			input.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "a-token");
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "n" }) as unknown as Event);
		});
		const said = async () => {
			await act(async () => {
				container.querySelector("form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			await quiet();
			return container.querySelector('.gate [role="alert"]')?.textContent;
		};
		expect(await said()).toBe("That token wasn't accepted.");
		answer = () => { throw new TypeError("Failed to fetch"); };
		expect(await said()).toBe("Couldn't reach goblin, so the token wasn't checked. Check the connection, then try again.");
		answer = () => Response.json({ error: "boom" }, { status: 500 });
		expect(await said()).toBe("Goblin had a problem (error 500), so the token wasn't checked. Check its log.");
	});

	test("an unanswered first load offers a retry, not only a token box", async () => {
		const answer = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		win.history.replaceState(LIST_ENTRY, "", "/app/");
		root = createRoot(container);
		await act(async () => root?.render(<App />));
		const retry = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again");
		await waitFor(() => retry() !== undefined, "the retry button");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Can't reach goblin");
		globalThis.fetch = answer;
		await act(async () => retry()?.click());
		await waitFor(() => container.querySelector(".rail-body, .chatlist-screen") !== null, "the app");
	});

	const buttonNamed = async (selector: string, text: string) => {
		const element = [...container.querySelectorAll(selector)].find((item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === text);
		if (element === undefined) throw new Error(`no "${text}" at ${selector}`);
		await act(async () => {
			element.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await quiet();
	};
	const holdRequest = (method: string, path: string) => {
		const gate = Promise.withResolvers<Response>();
		intercept = (m, p) => m === method && p === path ? gate.promise : null;
		return async (response: Response) => {
			await act(async () => gate.resolve(response));
			await quiet();
		};
	};
	const headerTitle = () => container.querySelector("main > header .header-title")?.textContent;

	test("a link to a chat that answers late leaves the page you moved to alone", async () => {
		const answer = holdRequest("GET", "/api/app/conversations/ghost");
		await open("/app/c/ghost");
		await goTo("/app/archive");
		await answer(Response.json({ id: "app/ghost", title: "Ghost" }));
		expect(win.location.pathname).toBe("/app/archive");
		expect(headerTitle()).toBe("Archive");
	});

	test("a link that fails to load keeps its address so a reload tries again", async () => {
		intercept = (_method, path) =>
			path === "/api/app/conversations/ghost" ? Response.json({ error: "boom" }, { status: 500 }) : null;
		await open("/app/c/ghost");
		expect(win.location.pathname).toBe("/app/c/ghost");
	});

	test("a delete that fails brings the chat back and says so", async () => {
		conversations = [conv("one", { archivedAt: "2026-11-01T00:00:00Z" })];
		intercept = (method) => method === "DELETE" ? Response.json({ error: "database busy" }, { status: 500 }) : null;
		await open("/app/archive");
		await click('main [aria-label="Delete one"]');
		await click(".confirm-ok");
		await click(".undo-close");
		expect(container.querySelector('main [aria-label="Delete one"]')).not.toBeNull();
		expect(container.querySelector('.app-rail [role="alert"]')?.textContent).toContain('Couldn\'t delete "one"');
	});

	test("the Archive page lists the last archived chat first", async () => {
		conversations = [
			conv("one", { archivedAt: "2026-11-01T00:00:00Z" }),
			conv("two", { archivedAt: "2026-11-05T00:00:00Z" }),
			conv("three", { archivedAt: "2026-11-03T00:00:00Z" }),
		];
		await open("/app/archive");
		expect([...container.querySelectorAll("main .archive-table a.dt-main")].map((link) => link.getAttribute("href")))
			.toEqual(["/app/c/two", "/app/c/three", "/app/c/one"]);
	});

	test("an archived chat offers no note pins", async () => {
		conversations = [conv("live"), conv("old", { archivedAt: "2026-11-01T00:00:00Z" })];
		await open("/app/c/live");
		const addItems = async () => {
			await click('form.composer button[aria-label="Add"]');
			const items = [...win.document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
			await click('form.composer button[aria-label="Add"]');
			return items;
		};
		expect(await addItems()).toContain("Notes");
		await goTo("/app/c/old");
		expect(container.querySelector('form.composer [aria-label="Notes"]')).toBeNull();
		if (container.querySelector("form.composer") !== null) expect(await addItems()).not.toContain("Notes");
	});

	test("the panel shows each bot its own reminders", async () => {
		conversations = [conv("workshop"), conv("plain")];
		bots = [workshopBot({ mainConversationId: "app/workshop" })];
		const reminder = (id: number, text: string, conversationId: string) => ({
			id, kind: "once", text, conversationId, at: "2099-01-02T08:00:00.000Z",
			cron: null, until: null, everyDays: null, everyWeeks: null,
		});
		intercept = (_method, path) => path === "/api/app/reminders"
			? Response.json({
				reminders: [
					reminder(1, "Bot reminder", "app/workshop"),
					reminder(2, "Plain reminder", "app/plain"),
				],
				serverTimeZone: "UTC",
			})
			: null;
		const panel = async (tab: string) => {
			await buttonNamed(".goblin-column [role=tab]", tab);
			return container.querySelector(".goblin-column")?.textContent ?? "";
		};
		await open("/app/c/plain");
		expect(await panel("Activity")).toContain("Plain reminder");
		expect(await panel("Activity")).not.toContain("Bot reminder");
		await goTo("/app/c/workshop");
		expect(await panel("Activity")).toContain("Bot reminder");
		expect(await panel("Activity")).not.toContain("Plain reminder");
	});

	test("the panel shows each bot its own notes and programs", async () => {
		conversations = [conv("workshop"), conv("plain")];
		bots = [workshopBot()];
		const note = (id: string, title: string, botId: string | null) => ({
			id, title, botId, projectId: null, rev: 1, stateRev: 1, pinnedAt: null, archivedAt: null,
			updatedAt: "2026-11-01T00:00:00Z", preview: "",
		});
		const program = (id: number, name: string, target: string) => ({
			id, name, target, charter: "", cron: null, maxLatenessMinutes: null, hasHook: false,
			mailFilter: null, enabled: true, lastRun: null, nextRun: null, lastSkippedAt: null, lastSkipReason: null,
		});
		intercept = (_method, path) => {
			if (path === "/api/app/notes") {
				return Response.json({ truncated: false, notes: [note("n-shared", "Shared note", null), note("n-bot", "Bot note", "bot-1")] });
			}
			if (path === "/api/app/programs") {
				return Response.json({ programs: [program(1, "Bot run", "app/workshop"), program(2, "Plain run", "app/plain")] });
			}
			return null;
		};
		const panel = async (tab: string) => {
			await buttonNamed(".goblin-column [role=tab]", tab);
			return container.querySelector(".goblin-column")?.textContent ?? "";
		};
		await open("/app/c/plain");
		expect(await panel("Library")).toContain("Shared note");
		expect(await panel("Library")).not.toContain("Bot note");
		expect(await panel("Activity")).toContain("Plain run");
		expect(await panel("Activity")).not.toContain("Bot run");
		await goTo("/app/c/workshop");
		expect(await panel("Library")).toContain("Bot note");
		expect(await panel("Activity")).toContain("Bot run");
		expect(await panel("Activity")).not.toContain("Plain run");
	});

	const contextWithTurns = {
		model: "codex/gpt-5", input: null, output: null, cacheRead: null, cacheWrite: null, cacheHitRate: null,
		avgCacheHitRate: null, limit: null, pct: null, modelLimit: null, turns: 1, segments: null,
	};
	const idleChat = (path: string) => {
		if (path.endsWith("/context")) return Response.json(contextWithTurns);
		if (path.endsWith("/messages")) {
			return Response.json({
				messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
				start: 0, olderCursor: null, ratings: [], rateableMessageIds: [], compactions: [],
			});
		}
		if (!path.endsWith("/events")) return null;
		return new Response('data: {"type":"state","live":false}\n\n', { headers: { "content-type": "text/event-stream" } });
	};
	const openContextMenu = async () => {
		await waitFor(() => container.querySelector(".ctx-gauge > .ctx-btn") !== null, "the context gauge");
		await click(".ctx-gauge > .ctx-btn");
	};
	const newConversationButton = () =>
		[...container.querySelectorAll<HTMLButtonElement>(".ctx-act")].find((b) => b.textContent === "New conversation");

	test("a bot chat that still works offers no new conversation", async () => {
		conversations = [conv("workshop", { busy: true })];
		bots = [workshopBot()];
		intercept = (_method, path) => idleChat(path);
		await open("/app/c/workshop");
		await openContextMenu();
		expect(newConversationButton()?.disabled).toBe(true);
		await publish({ conversations: [conv("workshop")] });
		expect(newConversationButton()?.disabled).toBe(false);
	});

	test("a bot's new conversation that answers late does not pull you back", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot()];
		const roll = Promise.withResolvers<Response>();
		intercept = (_method, path) => path === "/api/app/bots/bot-1/roll" ? roll.promise : idleChat(path);
		await open("/app/c/workshop");
		await openContextMenu();
		await buttonNamed(".ctx-act", "New conversation");
		expect(posts).toContain("/api/app/bots/bot-1/roll");
		await goTo("/app/archive");
		await act(async () => roll.resolve(Response.json({ conversationId: "app/fresh", rolled: true })));
		await quiet();
		expect(win.location.pathname).toBe("/app/archive");
		expect(headerTitle()).toBe("Archive");
	});

	test("moving a bot back that answers late does not pull you from where you went", async () => {
		conversations = [conv("workshop")];
		bots = [workshopBot({ canMoveBack: true })];
		const moved = Promise.withResolvers<Response>();
		intercept = (_method, path) => path === "/api/app/bots/bot-1/move-back" ? moved.promise : null;
		await open("/app/b/bot-1");
		await click(".bot-settings .danger");
		await click(".confirm-ok");
		expect(posts).toContain("/api/app/bots/bot-1/move-back");
		await goTo("/app/archive");
		await act(async () => moved.resolve(Response.json({ conversationId: "app/workshop" })));
		await quiet();
		expect(win.location.pathname).toBe("/app/archive");
	});

	test("a bot request typed while the last one sends is not cleared", async () => {
		const accepted = Promise.withResolvers<Response>();
		botRequestResponse = accepted.promise;
		await open("/app/");
		const input = () => container.querySelector<HTMLInputElement>(".bot-ask-box input");
		await click('.rail-bots-label [aria-label="New bot"]');
		await typeInto(".bot-ask-box input", win.HTMLInputElement.prototype, "Keep stock");
		await click('.bot-ask-box button[type="submit"]');
		await click('.bot-ask-cancel');
		await click('.rail-bots-label [aria-label="New bot"]');
		await typeInto(".bot-ask-box input", win.HTMLInputElement.prototype, "Keep bees");
		await act(async () => accepted.resolve(Response.json({ submitted: true, conversationId: "app/main", rolled: false }, { status: 202 })));
		await quiet();
		if (input() === null) await click('.rail-bots-label [aria-label="New bot"]');
		expect(input()?.value).toBe("Keep bees");
	});

	test("Little Goblin opens on the latest conversation after you leave an earlier one", async () => {
		chain = [conv("newest"), conv("older")];
		await open("/app/rolling");
		await buttonNamed(".rolling-history-bar button", "↑ Previous conversation");
		expect(container.querySelector(".rolling-history-bar")?.textContent).toContain("Back to latest");
		await goTo("/app/archive");
		await goTo("/app/rolling");
		expect(container.querySelector(".rolling-history-bar")?.textContent).not.toContain("Back to latest");
	});

	test("on a phone, picking a chat in the Goblin sheet closes the sheet", async () => {
		phone = true;
		conversations = [conv("one"), conv("helper", { parentId: "app/one", busy: true, title: "Helper job" })];
		await open("/app/c/one");
		await click("main > header .goblin-panel-toggle");
		const row = [...container.querySelectorAll('[role="dialog"] .goblin-panel-rows button')]
			.find((item) => item.textContent?.includes("Helper job"));
		await act(async () => {
			row?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await quiet();
		expect(win.location.pathname).toBe("/app/c/helper");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	});
});
