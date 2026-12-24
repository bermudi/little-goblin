import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import { makeBrowserSignins } from "../../../src/browser-signins.ts";
import type { Conversation } from "../../../src/conversation-read.ts";
import type { AppDesktopView } from "../../../src/http/app-wire.ts";
import type { TaskPass } from "../../../src/task-pass.ts";
import { DesktopPane, DesktopPaneProvider, useDesktopPaneState, type PaneTarget } from "../DesktopPane.tsx";
import { desktopNeedsPolling } from "../desktopLive.ts";
import { LiveStore } from "../live.ts";
import { LiveProvider } from "../useLive.tsx";
import { computerSpawnOf } from "./DesktopCard.tsx";
import { MessageParts } from "./MessageParts.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let oldFetch: typeof fetch | undefined;
let installed: [string, PropertyDescriptor | undefined][] = [];

const CHILD = "app/agent-01";

function spawnPart(
	input: Record<string, unknown>,
	output: unknown,
	callId = "spawn-call",
): UIMessage["parts"][number] {
	return {
		type: "tool-agent",
		toolCallId: callId,
		state: output === undefined ? "input-available" : "output-available",
		input: { action: "spawn", task: "Buy the shoes", ...input },
		output,
	} as unknown as UIMessage["parts"][number];
}

function view(over: Partial<AppDesktopView>): AppDesktopView {
	return { name: "shop", controller: null, child: { id: CHILD, status: "done" }, ...over };
}

interface Call {
	method: string;
	url: string;
	body: string;
}

function serve(handler: (call: Call) => Response | Promise<Response>, attention: unknown[] = [], updates: unknown[] = []): Call[] {
	const calls: Call[] = [];
	oldFetch ??= globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const call = { method: init?.method ?? "GET", url: String(input), body: String(init?.body ?? "") };
		calls.push(call);
		if (call.url.startsWith("/api/app/attention")) return Response.json({ items: attention, unavailable: [] });
		if (call.url === "/api/app/browser-signins") return Response.json({ updates });
		return handler(call);
	}) as unknown as typeof fetch;
	return calls;
}

async function mount(node: ReactNode, store = new LiveStore(null)) {
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["HTMLElement", win.HTMLElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLButtonElement", win.HTMLButtonElement],
		["HTMLSelectElement", win.HTMLSelectElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLFormElement", win.HTMLFormElement],
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
	await act(async () => root?.render(<LiveProvider store={store}>{node}</LiveProvider>));
}

async function settle(until: () => boolean) {
	for (let i = 0; i < 50 && !until(); i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	if (win !== undefined) await win.happyDOM.close();
	if (oldFetch !== undefined) globalThis.fetch = oldFetch;
	oldFetch = undefined;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	installed = [];
});

test("only a computer spawn that did not fail names a desktop", () => {
	expect(computerSpawnOf({ action: "spawn", type: "computer", desktop: "shop" }, { id: CHILD })).toEqual({
		desktop: "shop",
		child: CHILD,
	});
	expect(computerSpawnOf({ action: "spawn", type: "computer", desktop: "shop" }, undefined)).toEqual({
		desktop: "shop",
		child: null,
	});
	expect(
		computerSpawnOf({ action: "spawn", type: "computer", desktop: "shop" }, { id: CHILD, error: "desktop busy" }),
	).toBeNull();
	expect(computerSpawnOf({ action: "spawn", type: "general" }, { id: CHILD })).toBeNull();
	expect(computerSpawnOf({ action: "send", id: CHILD, text: "go on" }, { id: CHILD })).toBeNull();
});

test("a finished computer child shows a Browser card outside the fold, and Open preview opens the pane", async () => {
	const calls = serve(() => Response.json(view({})));
	const opened: PaneTarget[] = [];
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: (target) => opened.push(target) }}>
			<MessageParts parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]} onAction={() => {}} busy={false} />
		</DesktopPaneProvider>,
	);
	await settle(() => container.textContent?.includes("Finished") === true);
	const card = container.querySelector(".desktop-card");
	expect(card).not.toBeNull();
	expect(card?.closest(".worked")).toBeNull();
	expect(card?.textContent).toContain("Browser");
	expect(card?.textContent).toContain("Finished");
	expect(container.querySelector(".desktop-card-screen")).toBeNull();
	expect(calls.map((call) => call.url)).toContain(`/api/app/desktops/shop?child=${encodeURIComponent(CHILD)}`);
	await act(async () => container.querySelector<HTMLButtonElement>(".desktop-card-open")!.click());
	expect(opened).toEqual([{ origin: "spawn-call", desktop: "shop", child: CHILD }]);
});

test("a foreground computer spawn still shows the private sign-in card for its desktop", async () => {
	const update = (desktop: string, child: string) => ({
		parentConversationId: "app/chat-1017",
		desktop,
		childConversationId: child,
		state: "open",
		version: "v1",
	});
	const calls = serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return Response.json({
				id: "card-1",
				state: "open",
				stage: "password",
				pageOrigin: "https://shop.test",
				actionOrigin: "https://shop.test",
				candidates: [],
				reason: null,
				saved: null,
			});
		}
		return Response.json(view({ child: null }));
	}, [], [update("other", "app/agent-other"), update("shop", CHILD)]);
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts
				parts={[spawnPart({ type: "computer", desktop: "shop", background: false }, undefined)]}
				conversationId="app/chat-1017"
				onAction={() => {}}
				busy={false}
			/>
		</DesktopPaneProvider>,
	);
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	expect(container.querySelector(".browser-signin-card")?.textContent).toContain("https://shop.test");
	const reads = calls.filter((call) => call.url.startsWith("/api/app/browser-signins/")).map((call) => call.url);
	expect(new Set(reads)).toEqual(new Set(["/api/app/browser-signins/agent-01?conversationId=app%2Fchat-1017"]));
});

test("a foreground computer spawn shows a terminal sign-in result from the live update", async () => {
	const calls = serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return Response.json({
				id: "card-1",
				state: "submitted",
				stage: "password",
				pageOrigin: "https://shop.test",
				actionOrigin: "https://shop.test",
				candidates: [],
				reason: null,
				saved: "saved",
			});
		}
		return Response.json(view({ child: null }));
	}, [], [{
		parentConversationId: "app/chat-1017",
		desktop: "shop",
		childConversationId: CHILD,
		state: "submitted",
		version: "v1",
	}]);
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts
				parts={[spawnPart({ type: "computer", desktop: "shop", background: false }, undefined)]}
				conversationId="app/chat-1017"
				onAction={() => {}}
				busy={false}
			/>
		</DesktopPaneProvider>,
	);
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saved to Proton Pass.");
	expect(calls.some((call) => call.url === "/api/app/browser-signins")).toBe(true);
});

test("a handover update reaches the private sign-in card with its reason", async () => {
	serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return Response.json({
				id: "card-1",
				state: "handover",
				stage: "password",
				pageOrigin: "https://shop.test",
				actionOrigin: "https://shop.test",
				candidates: [],
				reason: "saved logins could not be listed",
				saved: null,
			});
		}
		return Response.json(view({ child: null }));
	}, [], [{
		parentConversationId: "app/chat-1017",
		desktop: "shop",
		childConversationId: CHILD,
		state: "handover",
		version: "v1",
	}]);
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts
				parts={[spawnPart({ type: "computer", desktop: "shop", background: false }, undefined)]}
				conversationId="app/chat-1017"
				onAction={() => {}}
				busy={false}
			/>
		</DesktopPaneProvider>,
	);
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	expect(container.querySelector(".browser-signin-card")?.textContent).toContain("Sign-in stopped: saved logins could not be listed.");
});

test("a general spawn and a failed computer spawn get no card", async () => {
	serve(() => Response.json(view({})));
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts
				parts={[
					spawnPart({ type: "general" }, { id: CHILD }),
					spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD, error: "desktop busy" }, "failed-call"),
				]}
				onAction={() => {}}
				busy={false}
			/>
		</DesktopPaneProvider>,
	);
	expect(container.querySelector(".desktop-card")).toBeNull();
});

test("a waiting child shows Waiting for you with a live picture, and a refused ticket offers Reconnect", async () => {
	const calls = serve((call) =>
		call.url.endsWith("/ticket")
			? Response.json({ error: "Take control of the desktop first." }, { status: 409 })
			: Response.json(view({ child: { id: CHILD, status: "needs-input" } })),
	);
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]} onAction={() => {}} busy={false} />
		</DesktopPaneProvider>,
	);
	await settle(() => container.textContent?.includes("Reconnect") === true);
	expect(container.querySelector(".desktop-card")?.getAttribute("data-tone")).toBe("waiting");
	expect(container.textContent).toContain("Waiting for you");
	expect(container.querySelector(".desktop-card-screen")?.textContent).toContain("Take control of the desktop first.");
	expect(calls.find((call) => call.url.endsWith("/ticket"))?.body).toBe('{"mode":"view"}');
});

test("the card leaves the live picture to the pane while the pane shows its desktop", async () => {
	serve(() => Response.json(view({ child: { id: CHILD, status: "running" } })));
	await mount(
		<DesktopPaneProvider value={{ current: { origin: "spawn-call", desktop: "shop", child: CHILD }, revision: 0, changed: () => {}, open: () => {} }}>
			<MessageParts parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]} onAction={() => {}} busy={false} />
		</DesktopPaneProvider>,
	);
	await settle(() => container.textContent?.includes("Working") === true);
	expect(container.querySelector(".desktop-card-screen")).toBeNull();
	expect(container.textContent).toContain("Showing in the side view.");
});

test("the pane takes control, then hands back with the child named", async () => {
	let current = view({ child: { id: CHILD, status: "needs-input" } });
	const calls = serve((call) => {
		if (call.url.endsWith("/ticket")) return Response.json({ error: "no live view" }, { status: 503 });
		if (call.url.endsWith("/control")) {
			const action = (JSON.parse(call.body) as { action: string }).action;
			current = { ...current, controller: action === "take" ? "operator" : null };
		}
		return Response.json(current);
	});
	await mount(
		<DesktopPane target={{ desktop: "shop", child: CHILD }} token={null} variant="column" onClose={() => {}} />,
	);
	await settle(() => container.textContent?.includes("Action required") === true);
	expect(container.textContent).toContain("Waiting for you · shop");
	expect(container.querySelector(".desktop-stop")).toBeNull();
	const take = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
		b.textContent?.includes("Take control of the browser"),
	)!;
	await act(async () => take.click());
	await settle(() => container.textContent?.includes("You have control") === true);
	expect(container.textContent).toContain("Goblin waits until you hand it back.");
	expect(container.querySelector(".desktop-pane-screen")?.getAttribute("data-mode")).toBe("control");
	const back = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
		b.textContent?.includes("Done, hand back"),
	)!;
	await act(async () => back.click());
	await settle(() => container.textContent?.includes("Action required") === true);
	const control = calls.filter((call) => call.url.endsWith("/control")).map((call) => call.body);
	expect(control).toEqual(['{"action":"take"}', `{"action":"return","child":"${CHILD}"}`]);
	expect(calls.filter((call) => call.url.endsWith("/ticket")).map((call) => call.body)).toContain('{"mode":"control"}');
});

test("Stop shows only while the child runs and stops the child's conversation", async () => {
	const calls = serve((call) => {
		if (call.url.endsWith("/stop")) return Response.json({ stopped: true, settled: true, notSent: [] });
		if (call.url.endsWith("/ticket")) return Response.json({ error: "no live view" }, { status: 503 });
		return Response.json(view({ controller: "agent", child: { id: CHILD, status: "running" } }));
	});
	await mount(
		<DesktopPane target={{ desktop: "shop", child: CHILD }} token={null} variant="column" onClose={() => {}} />,
	);
	await settle(() => container.querySelector(".desktop-stop") !== null);
	expect(container.textContent).toContain("Goblin is using the browser · shop");
	await act(async () => container.querySelector<HTMLButtonElement>(".desktop-stop")!.click());
	expect(calls.some((call) => call.method === "POST" && call.url.endsWith("/api/app/conversations/agent-01/stop"))).toBe(true);
});

test("a card keeps polling while the operator holds the desktop, even after its child finished", () => {
	expect(desktopNeedsPolling(view({ controller: "operator" }))).toBe(true);
	expect(desktopNeedsPolling(view({ controller: null }))).toBe(false);
	expect(desktopNeedsPolling(view({ controller: "agent" }))).toBe(false);
	expect(desktopNeedsPolling(view({ child: { id: CHILD, status: "needs-input" } }))).toBe(true);
	expect(desktopNeedsPolling(view({ controller: "agent", child: null }))).toBe(true);
	expect(desktopNeedsPolling(view({ child: { id: CHILD, status: "queued" } }))).toBe(true);
});

function PaneHarness({ children }: { children: ReactNode }) {
	const [revision, setRevision] = useState(0);
	return (
		<DesktopPaneProvider
			value={{ current: null, revision, open: () => {}, changed: () => setRevision((n) => n + 1) }}
		>
			{children}
		</DesktopPaneProvider>
	);
}

test("handing back from the pane moves a finished child's card off You have control", async () => {
	let current = view({ controller: "operator" });
	serve((call) => {
		if (call.url.endsWith("/ticket")) return Response.json({ error: "no live view" }, { status: 503 });
		if (call.url.endsWith("/control")) current = { ...current, controller: null };
		return Response.json(current);
	});
	await mount(
		<PaneHarness>
			<MessageParts parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]} onAction={() => {}} busy={false} />
			<DesktopPane target={{ desktop: "shop", child: CHILD }} token={null} variant="column" onClose={() => {}} />
		</PaneHarness>,
	);
	const card = () => container.querySelector(".desktop-card")?.textContent ?? "";
	await settle(() => card().includes("You have control"));
	expect(card()).toContain("You have control");
	const back = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
		b.textContent?.includes("Done, hand back"),
	)!;
	await act(async () => back.click());
	await settle(() => card().includes("Finished"));
	expect(card()).toContain("Finished");
});

function OpenPaneHarness({ children, seen }: { children: ReactNode; seen: (target: PaneTarget | null) => void }) {
	const [current, setCurrent] = useState<PaneTarget | null>(null);
	seen(current);
	return (
		<DesktopPaneProvider value={{ current, revision: 0, open: setCurrent, changed: () => {} }}>
			{children}
		</DesktopPaneProvider>
	);
}

test("a pane opened while the spawn was pending picks up the child once the spawn returns", async () => {
	serve(() => Response.json(view({ controller: "agent", child: null })));
	const pane: { current: PaneTarget | null } = { current: null };
	const seen = (target: PaneTarget | null) => {
		pane.current = target;
	};
	const older = spawnPart({ type: "computer", desktop: "shop" }, { id: "app/agent-old" }, "older-call");
	const chat = (pending: boolean) => (
		<OpenPaneHarness seen={seen}>
			<MessageParts
				parts={[older, spawnPart({ type: "computer", desktop: "shop" }, pending ? undefined : { id: CHILD })]}
				onAction={() => {}}
				busy={false}
			/>
		</OpenPaneHarness>
	);
	await mount(chat(true));
	const opens = container.querySelectorAll<HTMLButtonElement>(".desktop-card-open");
	expect(opens).toHaveLength(2);
	await act(async () => opens[1]!.click());
	expect(pane.current).toEqual({ origin: "spawn-call", desktop: "shop", child: null });

	await act(async () => root?.render(<LiveProvider store={new LiveStore(null)}>{chat(false)}</LiveProvider>));
	await settle(() => pane.current?.child === CHILD);
	expect(pane.current).toEqual({ origin: "spawn-call", desktop: "shop", child: CHILD });
});

test("a finished card refetches when Goblin's activity moves, so a resumed child shows as working", async () => {
	let status: "done" | "running" = "done";
	let feed: ReadableStreamDefaultController<Uint8Array> | null = null;
	const encoder = new TextEncoder();
	const calls = serve((call) => {
		if (call.url.includes("/api/app/live")) {
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						feed = controller;
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		if (call.url.endsWith("/ticket")) return Response.json({ error: "no live view" }, { status: 503 });
		if (call.url.includes("/api/app/desktops/")) return Response.json(view({ child: { id: CHILD, status } }));
		return Response.json({});
	});
	const announce = async (version: string) => {
		await settle(() => feed !== null);
		await act(async () => {
			feed!.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "versions", versions: { activity: version } })}\n\n`));
		});
	};
	const store = new LiveStore(null);
	await mount(
		<DesktopPaneProvider value={{ current: null, revision: 0, open: () => {}, changed: () => {} }}>
			<MessageParts parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]} onAction={() => {}} busy={false} />
		</DesktopPaneProvider>,
		store,
	);
	const stop = store.start();
	try {
		await announce("a1");
		await settle(() => container.querySelector(".desktop-card")?.textContent?.includes("Finished") === true);
		const before = calls.filter((call) => call.url.includes("/api/app/desktops/shop?")).length;

		status = "running";
		await announce("a2");
		await settle(() => container.querySelector(".desktop-card")?.textContent?.includes("Working") === true);
		expect(container.querySelector(".desktop-card")?.textContent).toContain("Working");
		expect(calls.filter((call) => call.url.includes("/api/app/desktops/shop?")).length).toBeGreaterThan(before);
	} finally {
		stop();
	}
});

test("leaving the view hands the shown desktop back, like Done", async () => {
	const calls = serve(() => Response.json(view({})));
	const handle: { show: ((next: PaneTarget | null) => void) | null; revision: number } = { show: null, revision: 0 };
	function Host() {
		const { control, show } = useDesktopPaneState(null);
		handle.show = show;
		handle.revision = control.revision;
		return null;
	}
	await mount(<Host />);
	const returns = () =>
		calls.filter((call) => call.url.endsWith("/control")).map((call) => `${call.url.split("/")[4]} ${call.body}`);

	await act(async () => handle.show!({ origin: "a", desktop: "shop", child: CHILD }));
	await act(async () => handle.show!({ origin: "b", desktop: "shop", child: null }));
	expect(returns()).toEqual([]);

	await act(async () => handle.show!({ origin: "c", desktop: "lab", child: null }));
	await act(async () => handle.show!(null));
	await settle(() => handle.revision >= 2);
	expect(returns()).toEqual(['shop {"action":"return"}', 'lab {"action":"return"}']);

	await act(async () => handle.show!({ origin: "a", desktop: "shop", child: CHILD }));
	await act(async () => handle.show!(null));
	await settle(() => returns().length === 3);
	expect(returns().at(-1)).toBe(`shop {"action":"return","child":"${CHILD}"}`);
});


function signinParent(): Conversation {
	return {
		id: "app/chat-1017",
		chatId: 0,
		threadId: null,
		title: null,
		titleImplicit: false,
		model: null,
		thinking: null,
		voice: false,
		memoryExcluded: false,
		memoryExcludedByProject: false,
		persona: "personal",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		agentType: null,
		programRunId: null,
		epoch: 0,
		createdAt: "2026-12-14T00:00:00.000Z",
	};
}

function signinReply(service: ReturnType<typeof makeBrowserSignins>, url: URL): Response {
	const childId = `app/${decodeURIComponent(url.pathname.split("/")[4] ?? "")}`;
	const card = service.getForChild(url.searchParams.get("conversationId") ?? "", childId);
	return card === null
		? Response.json({ error: "Sign-in request not found." }, { status: 404 })
		: Response.json(card, { headers: { "cache-control": "no-store" } });
}

function settledSignin(over: { state: string; reason?: string | null; saved?: "saved" | "failed" | null }) {
	const db = new Database(":memory:");
	const service = makeBrowserSignins({
		store: { db, get: (id) => id === "app/chat-1017" ? signinParent() : null },
		children: {
			get: (id) => id === CHILD
				? { parentConversationId: "app/chat-1017", type: "computer", status: "done", desktop: "shop" }
				: null,
		},
		desktops: { get: () => null },
		pass: {} as unknown as TaskPass,
		shareId: () => undefined,
		now: () => new Date("2026-12-14T00:00:00.000Z"),
	});
	db.run(`INSERT INTO browser_signin_requests
		(id, parent_conversation_id, child_conversation_id, desktop, container, boot_gen,
		target_id, session_id, frame_id, loader_id, document_url, action_url,
		username_field, password_field, successful_fields_json, candidates_json,
		state, reason, saved, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
		"39bd4b60-0a0e-4a8e-96a9-a6fa10e72516",
		"app/chat-1017",
		CHILD,
		"shop",
		"desk-container",
		"boot-1",
		"target-1",
		"session-1",
		"frame-1",
		"loader-1",
		"https://shop.test/login",
		"https://shop.test/auth",
		"user",
		"password",
		"[]",
		"[]",
		over.state,
		over.reason ?? null,
		over.saved ?? null,
		"2026-12-14T00:00:00.000Z",
	]);
	return { service, db };
}

test("a child that settled before its first card fetch still shows the handover reason", async () => {
	const { service, db } = settledSignin({ state: "handover", reason: "saved logins could not be listed" });
	try {
		serve((call) => {
			if (call.url.startsWith("/api/app/browser-signins/")) {
				return signinReply(service, new URL(call.url, "http://goblin.test"));
			}
			return Response.json(view({ child: { id: CHILD, status: "done" } }));
		}, [], service.updates());
		await mount(
			<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
				<MessageParts
					parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]}
					conversationId="app/chat-1017"
					onAction={() => {}}
					busy={false}
				/>
			</DesktopPaneProvider>,
		);
		await settle(() => container.querySelector(".browser-signin-card") !== null);
		const text = container.querySelector(".browser-signin-card")?.textContent;
		expect(text).toContain("Sign-in stopped: saved logins could not be listed.");
		expect(container.querySelector(".browser-signin-form")).toBeNull();
	} finally {
		db.close();
	}
});

test("a settled submitted and saved card stays in the chat", async () => {
	const { service, db } = settledSignin({ state: "submitted", saved: "saved" });
	try {
		serve((call) => {
			if (call.url.startsWith("/api/app/browser-signins/")) {
				return signinReply(service, new URL(call.url, "http://goblin.test"));
			}
			return Response.json(view({ child: { id: CHILD, status: "done" } }));
		}, [], service.updates());
		await mount(
			<DesktopPaneProvider value={{ current: null, revision: 0, changed: () => {}, open: () => {} }}>
				<MessageParts
					parts={[spawnPart({ type: "computer", desktop: "shop" }, { id: CHILD })]}
					conversationId="app/chat-1017"
					onAction={() => {}}
					busy={false}
				/>
			</DesktopPaneProvider>,
		);
		await settle(() => container.querySelector(".browser-signin-card") !== null);
		const text = container.querySelector(".browser-signin-card")?.textContent;
		expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
		expect(text).toContain("Saved to Proton Pass.");
		expect(container.querySelector(".browser-signin-form")).toBeNull();
	} finally {
		db.close();
	}
});

test("a refused Take control says why, and the next try starts clean", async () => {
	let refuse = true;
	serve((call) => {
		if (call.url.endsWith("/ticket")) return Response.json({ error: "no live view" }, { status: 503 });
		if (call.url.endsWith("/control") && refuse) return Response.json({ error: "Someone else holds this desktop." }, { status: 409 });
		return Response.json(view({ controller: call.url.endsWith("/control") ? "operator" : "agent", child: { id: CHILD, status: "running" } }));
	});
	await mount(<DesktopPane target={{ desktop: "shop", child: CHILD }} token={null} variant="column" onClose={() => {}} />);
	const take = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Take control of the browser"));
	await settle(() => take()?.disabled === false);
	await act(async () => take()?.click());
	await settle(() => container.querySelector(".desktop-pane-error") !== null);
	expect(container.querySelector(".desktop-pane-error")?.textContent).toContain("Someone else holds this desktop.");
	refuse = false;
	await act(async () => take()?.click());
	await settle(() => container.querySelector(".desktop-pane-error") === null);
	expect(container.querySelector(".desktop-pane-error")).toBeNull();
});

test("a desktop that cannot be read says why and offers no Take control", async () => {
	serve((call) => call.url.endsWith("/ticket")
		? Response.json({ error: "no live view" }, { status: 503 })
		: Response.json({ error: "No such desktop." }, { status: 404 }));
	await mount(<DesktopPane target={{ desktop: "shop", child: null }} token={null} variant="column" onClose={() => {}} />);
	await settle(() => container.querySelector(".desktop-pane-error") !== null);
	expect(container.querySelector(".desktop-pane-error")?.textContent).toContain("No such desktop.");
	expect([...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Take control"))?.disabled).toBe(true);
});
