import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { WindowView } from "./WindowView.tsx";
import { LiveProvider } from "./useLive.tsx";
import { LiveStore } from "./live.ts";
import type { AppContextView, AppWindowView } from "../../src/http/app-wire.ts";

// Mounted like MemoryView's tests: the network is faked at
// globalThis.fetch, the DOM is happy-dom, and the test drives clicks.
describe("WindowView", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	// The fixture owns the globals it installs for one test: capture each
	// prior descriptor at install time so afterEach can restore it (deleting
	// only properties that were previously absent).
	let installed: { name: string; prev: PropertyDescriptor | undefined }[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		installed.push({ name, prev: Reflect.getOwnPropertyDescriptor(globalThis, name) });
		Reflect.set(globalThis, name, value);
	};

	const json = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	const VIEW: AppWindowView = {
		model: "zai/glm-5.3-flash",
		capturedAt: "2026-10-22T10:00:00.000Z",
		capturedModel: "zai/glm-5.3-flash",
		steps: 2,
		segments: {
			identity: 900,
			environment: 300,
			project: 0,
			agentsMd: 0,
			userMd: 0,
			skills: 100,
			toolDefs: 400,
			history: 2000,
			toolResults: 500,
		},
		system: "You are goblin.\n\n## environment\n\n- tools: bash",
		tools: [
			{ name: "bash", description: "run a command", parameters: { type: "object" } },
			{ name: "note", description: null, parameters: null },
		],
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "what changed in the repo today?" }],
			},
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "the operator wants the diff" },
					{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "git log" } },
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "bash",
						output: { type: "text", value: "commit abc123 — fix the gauge" },
					},
				],
			},
			{
				role: "user",
				content: [
					{ type: "text", text: "and the image?" },
					{ type: "image", image: { omitted: "bytes", count: 1234 }, mediaType: "image/png" },
				],
			},
		],
		calls: [
			{
				callId: "call-1",
				purpose: null,
				model: "zai/glm-5.3-flash",
				startedMs: 1761100000000,
				finishedMs: 1761100002000,
				status: "completed",
				inputTokens: 3100,
				outputTokens: 210,
				cacheRead: 2900,
				cacheWrite: null,
				prefixRelation: "append",
				sharedMessages: 4,
			},
		],
		toolRuns: [
			{
				toolCallId: "tool-1",
				runId: "run-1",
				name: "bash",
				state: "completed",
				beganMs: 1761100001000,
				settledMs: 1761100001500,
				modelCallId: "call-1",
			},
		],
		callCount: 1,
		toolRunCount: 1,
		runs: [
			{
				runId: "run-1",
				startedMs: 1761099999000,
				finishedMs: 1761100003000,
				status: "completed",
				resumedFrom: null,
			},
		],
		nowMs: 1761100004000,
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		installGlobal("localStorage", win.localStorage);
		installGlobal("Event", win.Event);
		installGlobal("MouseEvent", win.MouseEvent);
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		installGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
		for (const { name, prev } of installed) {
			if (prev === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, prev);
		}
		installed = [];
	});

	const CTX: AppContextView = {
		model: "zai/glm-5.3-flash",
		input: 3100,
		output: 210,
		cacheRead: 2900,
		cacheWrite: null,
		estimated: false,
		cacheHitRate: 2900 / 3100,
		avgCacheHitRate: null,
		limit: 10000,
		pct: 31,
		modelLimit: null,
		turns: 1,
		segments: [{ key: "history", tokens: 1700 }],
	};

	const mount = (over: Partial<AppWindowView> = {}, ctx: Partial<AppContextView> | null = {}) => {
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const path = new URL(url, "http://localhost").pathname;
			if (path === "/api/app/conversations/one/window")
				return Promise.resolve(json({ ...VIEW, ...over }));
			if (path === "/api/app/conversations/one/context")
				return Promise.resolve(
					ctx === null ? json({ error: "down" }, 500) : json({ ...CTX, ...ctx }),
				);
			return Promise.resolve(json({ error: "unmapped" }, 404));
		}) as typeof fetch;
		const onBack = (): boolean => {
			wentBack = true;
			return true;
		};
		let wentBack = false;
		root = createRoot(container);
		act(() => {
			root?.render(
				<WindowView token={null} conversationId="app/one" title="Demo" onBack={onBack} />,
			);
		});
		return {
			backCalled: () => wentBack,
			click: async (el: Element | null | undefined) => {
				expect(el).toBeTruthy();
				await act(async () => {
					(el as HTMLElement).click();
				});
			},
		};
	};

	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label);
	const expectNoModelCallsFold = () => {
		const summaries = [...container.querySelectorAll("details.win-fold summary")];
		expect(summaries.some((summary) => summary.textContent?.includes("Model calls"))).toBe(false);
	};

	test("a failed refresh keeps the captured window and offers Try again", async () => {
		const page = mount();
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		const served = globalThis.fetch;
		globalThis.fetch = (() => Promise.resolve(json({ error: "database busy" }, 500))) as unknown as typeof fetch;
		await page.click(button("Refresh"));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(container.textContent).toContain("Couldn't load the context window. Database busy");
		expect(button("Refresh")).toBeDefined();
		expect(container.textContent).toContain("glm-5.3-flash");
		globalThis.fetch = served;
		await page.click(button("Try again"));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(container.textContent).not.toContain("Couldn't load");
	});

	test("renders the captured window and defaults to raw parts", async () => {
		mount();
		await act(async () => {});
		const text = container.textContent ?? "";
		expect(text).toContain("You are goblin.");
		expect(text).toContain("bash");
		// Roles render with the counts; four messages captured.
		expect(container.querySelectorAll(".win-msg").length).toBe(4);
		// Media bytes render as counts, never as an image.
		expect(text).toContain("image/png");
		expect(text).toContain("bytes omitted");
		expect(container.querySelectorAll("img").length).toBe(0);
		expect(text).toContain("Raw parts");
		expect(container.querySelector(".win-traj")).toBeNull();
		expectNoModelCallsFold();
		// The breakdown table names the biggest slice first.
		const rows = [...container.querySelectorAll(".win-break tbody tr")].map(
			(r) => r.firstElementChild?.textContent,
		);
		expect(rows[0]).toBe("history");
		expect(text).toContain("3,700 chars serialized");
		expect(text).toContain("500 of the history are tool calls and results");
	});

	test("keeps the space breakdown inside the Window panel before Raw parts", async () => {
		mount();
		await act(async () => {});
		const panel = container.querySelector('[data-slot="tabs-panel"]');
		const headings = [...(panel?.querySelectorAll("h3") ?? [])];
		expect(headings.find((heading) => heading.textContent === "What takes the space")).toBeDefined();
		expect(headings.findIndex((heading) => heading.textContent === "What takes the space")).toBeLessThan(
			headings.findIndex((heading) => heading.textContent === "Raw parts"),
		);
	});

	test("shows the space breakdown only in the Window tab", async () => {
		const h = mount();
		await act(async () => {});
		await h.click(button("Trajectory"));
		const panel = container.querySelector('[data-slot="tabs-panel"]');
		expect(container.textContent).not.toContain("What takes the space");
		expect(container.querySelector(".win-break")).toBeNull();
		expect(panel?.textContent).toContain("Model calls over time");
		expect([...container.querySelectorAll(".sumtile")].length).toBeGreaterThan(0);
		expect([...container.querySelectorAll(".sumtile")].every((tile) => !panel?.contains(tile))).toBe(
			true,
		);
		await h.click(button("Window"));
		const windowPanel = container.querySelector('[data-slot="tabs-panel"]');
		expect(windowPanel?.textContent).toContain("What takes the space");
	});

	test("adds the first-call item to the trajectory legend", async () => {
		const h = mount();
		await act(async () => {});
		await h.click(button("Trajectory"));
		expect(container.querySelector(".win-traj-legend")?.textContent).toContain("first call");
	});

	test("an estimate is marked in the tiles, the bar and the note", async () => {
		mount({}, { estimated: true, cacheHitRate: null, segments: null });
		await act(async () => {});
		const tiles = [...container.querySelectorAll(".sumtile")].map((e) => e.textContent);
		expect(tiles[0]).toBe("~3,100tokens, estimated of 10,000");
		expect(tiles[1]).toContain("~31%");
		expect(container.querySelector(".win-fill")?.getAttribute("aria-label")).toContain("an estimate");
		expect(container.textContent).toContain("not the size of the prompt below");
	});

	test("leads with used / limit and says when compaction happens", async () => {
		mount();
		await act(async () => {});
		expectNoModelCallsFold();
		const tiles = [...container.querySelectorAll(".sumtile")].map((e) => e.textContent);
		expect(tiles[0]).toContain("3,100");
		expect(tiles[0]).toContain("of 10,000");
		expect(container.textContent).toContain("compacts the history. 6,900 tokens of room remain");
		// The raw parts are folded; nothing scrolls inside the page.
		expect(container.querySelectorAll("details.win-fold[open]").length).toBe(0);
	});

	test("above the threshold the note says the history compacts", async () => {
		mount({}, { input: 10000, pct: 100, modelLimit: 20000 });
		await act(async () => {});
		expectNoModelCallsFold();
		expect(container.textContent).toContain("At or above the 10,000-token limit");
		expect(container.textContent).toContain("The model itself takes up to 20,000.");
	});

	test("without the context read the page still shows the capture", async () => {
		mount({}, null);
		await act(async () => {});
		expectNoModelCallsFold();
		const text = container.textContent ?? "";
		expect(text).toContain("3,700 chars serialized");
		expect(text).not.toContain("room remain");
		expect(text).toContain("Couldn't read the token count: down.");
		expect(text).not.toContain("No token count for this window");
	});

	test("a server crash on the context read is told with one full stop", async () => {
		const view = mount({}, null);
		await act(async () => {});
		const answer = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL) =>
			(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).endsWith("/context")
				? Promise.resolve(json({ error: "internal" }, 500))
				: answer(input)) as typeof fetch;
		await view.click([...container.querySelectorAll("button")].find((button) => button.textContent === "Refresh"));
		expect(container.textContent).toContain("Couldn't read the token count: Goblin couldn't do that (error 500). Try again. Press Refresh to try again.");
	});

	test("a null segments row keeps the no-window and no-model states working", async () => {
		const h = mount({
			capturedModel: null,
			segments: null,
			system: null,
			tools: null,
			messages: null,
		});
		await act(async () => {});
		expectNoModelCallsFold();
		const text = container.textContent ?? "";
		expect(text).not.toContain("chars serialized");
		await h.click(button("Trajectory"));
		expect(container.querySelectorAll(".win-table tbody tr")).toHaveLength(1);
	});

	test("role filters narrow the message list, raw JSON swaps the rendering", async () => {
		const h = mount();
		await act(async () => {});
		expectNoModelCallsFold();
		await h.click(button("you"));
		expect(container.querySelectorAll(".win-msg").length).toBe(2);
		// Cards keep their index in the captured window — the second "you"
		// message is #4 of the window, not #2 of the filtered subset.
		expect([...container.querySelectorAll(".win-idx")].map((e) => e.textContent)).toEqual([
			"#1",
			"#4",
		]);
		await h.click(button("tools"));
		expect(container.querySelectorAll(".win-msg").length).toBe(1);
		await h.click(button("all"));
		await h.click(button("raw JSON"));
		const text = container.textContent ?? "";
		expect(text).toContain('"toolCallId"');
	});

	test("the stale-model note appears when the captured model differs", async () => {
		mount({ model: "openai/gpt-6" });
		await act(async () => {});
		expectNoModelCallsFold();
		expect(container.textContent).toContain("now runs openai/gpt-6");
	});

	test("a conversation with no captured window says so and still lists calls", async () => {
		const h = mount({
			capturedAt: null,
			capturedModel: null,
			steps: null,
			segments: null,
			system: null,
			tools: null,
			messages: null,
		});
		await act(async () => {});
		const text = container.textContent ?? "";
		expect(text).not.toContain("No model call yet");
		expect(text).toContain("No captured prompt yet — the window is saved when a turn ends");
		expect(text).toContain("Model calls");
		expect(container.querySelectorAll(".win-table tbody tr")).toHaveLength(1);
		expectNoModelCallsFold();
		expect(container.textContent).not.toContain("No captured prompt yet.");
		await h.click(button("Window"));
		expect(container.querySelector('[data-slot="tabs-panel"]')?.textContent).toContain(
			"No captured prompt yet.",
		);
		expect(container.querySelectorAll("details.win-fold")).toHaveLength(0);
	});

	test("a conversation with no model call shows no tabs", async () => {
		mount({
			capturedAt: null,
			capturedModel: null,
			steps: null,
			segments: null,
			system: null,
			tools: null,
			messages: null,
			calls: [],
			callCount: 0,
			toolRuns: [],
			toolRunCount: 0,
			runs: [],
		});
		await act(async () => {});
		expect(container.textContent).toContain("No model call yet");
		expect(button("Trajectory")).toBeUndefined();
		expect(button("Window")).toBeUndefined();
	});

	test("Trajectory tab shows rows and the calls table", async () => {
		const h = mount();
		await act(async () => {});
		expectNoModelCallsFold();
		await h.click(button("Trajectory"));
		expect(container.querySelectorAll(".win-traj-row")).toHaveLength(1);
		expect(container.textContent).toContain("Model calls");
		expect(container.textContent).toContain("3,100");
		expect(container.textContent).toContain("append");
		await h.click(button("Window"));
		expect(container.querySelector(".win-traj")).toBeNull();
		expectNoModelCallsFold();
	});

	test("the Trajectory tab says when its list is cut", async () => {
		const cases: { over: Partial<AppWindowView>; note: string }[] = [
			{
				over: { callCount: VIEW.calls.length + 1140 },
				note: "Shows the newest 1 of 1,141 model calls.",
			},
			{
				over: { toolRunCount: VIEW.toolRuns.length + 812 },
				note: "Shows the newest 1 of 813 tools.",
			},
			{
				over: {
					callCount: VIEW.calls.length + 1140,
					toolRunCount: VIEW.toolRuns.length + 812,
				},
				note: "Shows the newest 1 of 1,141 model calls and the newest 1 of 813 tools.",
			},
		];
		for (const { over, note } of cases) {
			const h = mount(over);
			await act(async () => {});
			expect(container.querySelector(".win-traj-cut")).toBeNull();
			await h.click(button("Trajectory"));
			expect(container.querySelector(".win-traj-cut")?.textContent).toBe(note);
			await h.click(button("Window"));
			expect(container.querySelector(".win-traj-cut")).toBeNull();
			await act(async () => {
				root?.unmount();
				root = null;
			});
		}
	});

	test("the Trajectory tab shows no cut note when nothing is cut", async () => {
		const h = mount();
		await act(async () => {});
		await h.click(button("Trajectory"));
		expect(container.querySelector(".win-traj-cut")).toBeNull();
	});

	test("back returns to the conversation", async () => {
		const h = mount();
		await act(async () => {});
		expectNoModelCallsFold();
		const back = [...container.querySelectorAll(".ops-back button")].at(-1);
		await h.click(back);
		expect(h.backCalled()).toBe(true);
	});

	const tick = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

	test("a slow earlier read cannot replace what a later Refresh showed", async () => {
		const page = mount();
		await tick();
		const answers: ((value: Response) => void)[] = [];
		globalThis.fetch = ((input: RequestInfo | URL) =>
			String(input).endsWith("/window")
				? new Promise<Response>((resolve) => answers.push(resolve))
				: Promise.resolve(json(CTX))) as unknown as typeof fetch;
		await page.click(button("Refresh"));
		await page.click(button("Refresh"));
		await act(async () => answers[1]!(json({ ...VIEW, system: "newer prompt" })));
		await act(async () => answers[0]!(json({ ...VIEW, system: "older prompt" })));
		await tick();
		expect(container.textContent).toContain("newer prompt");
		expect(container.textContent).not.toContain("older prompt");
	});

	test("Refresh leaves you on the tab you picked", async () => {
		const page = mount({ capturedAt: null, messages: null, system: null, tools: null });
		await tick();
		const tab = (name: string) =>
			[...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent === name)!;
		expect(tab("Trajectory").getAttribute("aria-selected")).toBe("true");
		await page.click(tab("Window"));
		await page.click(button("Refresh"));
		await tick();
		expect(tab("Window").getAttribute("aria-selected")).toBe("true");
	});

	test("the message filter ignores case and says how many of all are shown", async () => {
		mount();
		await tick();
		const input = container.querySelector<HTMLInputElement>(".win-search")!;
		await act(async () => {
			input.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "COMMIT ABC123");
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "3" }) as unknown as Event);
		});
		expect([...container.querySelectorAll(".win-msg .win-idx")].map((el) => el.textContent)).toEqual(["#3"]);
		expect(container.textContent).toContain("1 of 4");
	});

	test("inline media shows as a size, never as its bytes", async () => {
		const data = "QUJD".repeat(400);
		mount({ messages: [{ role: "user", content: [{ type: "file", data, mediaType: "audio/ogg" }] }] });
		await tick();
		const chip = container.querySelector(".win-msg .chip")!;
		expect(chip.textContent).toContain("bytes omitted");
		expect(chip.textContent).toMatch(/1\.2 ?KB|1\.2 ?KiB/);
		expect(container.textContent).not.toContain("QUJDQUJD");
	});

	describe("following a running turn", () => {
		const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
		const mountLive = (start: { busy?: boolean; fail?: boolean } = {}) => {
			const state = { busy: false, windowUrls: [] as string[], fail: false, calls: VIEW.calls, ...start };
			globalThis.fetch = ((input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const u = new URL(url, "http://localhost");
				if (u.pathname === "/api/app/activity")
					return Promise.resolve(
						json({
							busy: state.busy ? [{ id: "app/one", title: null, parentId: null, rolling: false }] : [],
							otherBusy: 0,
							posts: [],
						}),
					);
				if (u.pathname === "/api/app/conversations/one/window") {
					state.windowUrls.push(u.search);
					if (state.fail) return Promise.resolve(json({ error: "database busy" }, 500));
					const light = u.searchParams.get("part") === "trajectory";
					return Promise.resolve(
						json(
							light
								? { ...VIEW, calls: state.calls, system: null, tools: null, messages: null, capturedAt: null }
								: { ...VIEW, calls: state.calls },
						),
					);
				}
				if (u.pathname === "/api/app/conversations/one/context") return Promise.resolve(json(CTX));
				return Promise.resolve(json({ error: "unmapped" }, 404));
			}) as typeof fetch;
			const store = new LiveStore(null);
			root = createRoot(container);
			act(() => {
				root?.render(
					<LiveProvider store={store}>
						<WindowView token={null} conversationId="app/one" title="Demo" onBack={() => {}} followMs={30} />
					</LiveProvider>,
				);
			});
			return { state, store };
		};

		test("re-reads only the trajectory while the turn runs and keeps what the reader opened", async () => {
			const h = mountLive();
			await wait(10);
			const fold = container.querySelector("details.win-fold") as HTMLDetailsElement;
			fold.open = true;
			const before = container.querySelectorAll("details.win-fold").length;
			h.state.busy = true;
			await act(async () => h.store.refresh("activity"));
			h.state.calls = [
				...VIEW.calls,
				{ ...VIEW.calls[0]!, callId: "call-2", startedMs: 1761100003000, finishedMs: null, status: "running" },
			];
			await wait(120);
			expect(h.state.windowUrls[0]).toBe("");
			expect(h.state.windowUrls.length).toBeGreaterThan(1);
			expect(h.state.windowUrls.slice(1).every((q) => q === "?part=trajectory")).toBe(true);
			expect(container.querySelectorAll("details.win-fold")).toHaveLength(before);
			expect(container.querySelector("details.win-fold")).toBe(fold);
			expect(fold.open).toBe(true);
			expect(container.textContent).toContain("You are goblin.");
			expect(container.textContent).toContain("A turn is running");
			await button("Trajectory")?.click();
			await wait(100);
			expect(container.querySelectorAll(".win-traj-row").length).toBeGreaterThan(0);
		});

		test("reads the whole window once more when the turn ends, then stops", async () => {
			const h = mountLive();
			await wait(10);
			h.state.busy = true;
			await act(async () => h.store.refresh("activity"));
			await wait(80);
			h.state.busy = false;
			await act(async () => h.store.refresh("activity"));
			await wait(20);
			const after = h.state.windowUrls.length;
			expect(h.state.windowUrls.at(-1)).toBe("");
			await wait(120);
			expect(h.state.windowUrls).toHaveLength(after);
		});

		test("reads nothing while the tab is hidden or another chat runs", async () => {
			const h = mountLive();
			await wait(10);
			Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => "hidden" });
			win.document.dispatchEvent(new win.Event("visibilitychange"));
			h.state.busy = true;
			await act(async () => h.store.refresh("activity"));
			await wait(120);
			expect(h.state.windowUrls).toHaveLength(1);
			Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => "visible" });
			await act(async () => {
				win.document.dispatchEvent(new win.Event("visibilitychange"));
			});
			await wait(60);
			expect(h.state.windowUrls.length).toBeGreaterThan(1);
		});

		test("a first read that failed is tried again in full while the turn runs", async () => {
			const h = mountLive({ fail: true });
			await wait(10);
			h.state.busy = true;
			await act(async () => h.store.refresh("activity"));
			await wait(80);
			expect(h.state.windowUrls.length).toBeGreaterThan(1);
			expect(h.state.windowUrls.every((q) => q === "")).toBe(true);
			expect(container.textContent).toContain("Database busy");
			h.state.fail = false;
			await wait(80);
			expect(container.textContent).toContain("You are goblin.");
			expect(container.textContent).not.toContain("Database busy");
		});

		test("reads the whole window once when the tab is shown again with no turn running", async () => {
			const h = mountLive();
			await wait(10);
			const show = (value: string) =>
				act(async () => {
					Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => value });
					win.document.dispatchEvent(new win.Event("visibilitychange"));
				});
			await show("hidden");
			await wait(60);
			expect(h.state.windowUrls).toHaveLength(1);
			await show("visible");
			await wait(80);
			expect(h.state.windowUrls).toEqual(["", ""]);
		});

		test("a read still in flight is not asked for again", async () => {
			const h = mountLive();
			await wait(10);
			const served = globalThis.fetch;
			let held = 0;
			globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
				if (!String(input).includes("/window")) return served(input, init);
				held++;
				return new Promise<Response>(() => {});
			}) as typeof fetch;
			h.state.busy = true;
			await act(async () => h.store.refresh("activity"));
			await wait(150);
			expect(held).toBe(1);
		});

		test("says how old the picture is when a read fails", async () => {
			const h = mountLive();
			await wait(10);
			h.state.busy = true;
			h.state.fail = true;
			await act(async () => h.store.refresh("activity"));
			await wait(80);
			expect(container.textContent).toContain("Couldn't load the context window. Database busy");
			expect(container.textContent).toMatch(/This picture is \d+ s old\./);
			expect(container.textContent).toContain("You are goblin.");
		});
	});
});
