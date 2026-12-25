import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { DelegationsView } from "./DelegationsView.tsx";
import type { OperatorDelegationItem } from "../../src/http/operator-wire.ts";
import { withLive } from "./testkit.ts";
import { LiveStore } from "./live.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("DelegationsView", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const item = (
		id: number,
		status: OperatorDelegationItem["status"],
		over: Partial<OperatorDelegationItem> = {},
	): OperatorDelegationItem => ({
		id,
		name: `job-${id}`,
		harness: "codex",
		status,
		target: null,
		task: `Line one of ${id}\nLine two of the brief`,
		cwd: "/work/demo",
		appConversation: null,
		chatId: 0,
		threadId: null,
		createdAt: new Date(Date.UTC(2026, 9, id)).toISOString(),
		promptedAt: new Date(Date.UTC(2026, 9, id)).toISOString(),
		finishedAt: null,
		...over,
	});

	const mount = async (rows: OperatorDelegationItem[], open?: (id: string) => void) => {
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const body = url.includes("/conversations")
				? { conversations: [], bots: [], rolling: { chain: [] } }
				: { delegations: rows };
			return Promise.resolve(
				new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
			);
		}) as unknown as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<DelegationsView token={null} onOpenConversation={open} />));
		});
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/delegations" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		for (const [k, v] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
		] as const) {
			Reflect.set(globalThis, k, v);
			installed.push(k);
		}
		for (const [k, v] of sdkDomGlobals(win)) {
			Reflect.set(globalThis, k, v);
			installed.push(k);
		}
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		globalThis.fetch = realFetch;
		for (const k of installed) Reflect.deleteProperty(globalThis, k);
	});

	test("an unconfigured service reads as off, not as a failure", async () => {
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: "delegation is not configured" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				}),
			)) as unknown as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<DelegationsView token={null} />));
		});
		expect(container.querySelector("h1")?.textContent).toBe("Delegation is off");
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});

	test("a stop with warnings keeps them on screen after the row moves", async () => {
		let rows = [item(4, "running")];
		globalThis.fetch = ((_input: string, init?: RequestInit) => {
			const post = init?.method === "POST";
			if (post) rows = [item(4, "stopped")];
			const body = post
				? { outcome: "stopped", delegation: rows[0], notes: ["agent may still be running on that host"] }
				: { delegations: rows };
			return Promise.resolve(
				new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
			);
		}) as unknown as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<DelegationsView token={null} />));
		});
		const click = async (el: Element | null | undefined) =>
			act(async () => el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event));
		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Stop"));
		await click(container.querySelector(".confirm-ok"));
		expect(container.querySelector(".deleg-stop-warn")?.textContent).toContain(
			"agent may still be running on that host",
		);
	});

	test("Stop asks first, posts the stop, then reloads the list (#414)", async () => {
		let rows = [item(3, "running")];
		const calls: string[] = [];
		globalThis.fetch = ((input: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			calls.push(`${method} ${input}`);
			if (method === "POST") rows = [item(3, "stopped")];
			const body = method === "POST" ? { outcome: "stopped", delegation: rows[0], notes: [] } : { delegations: rows };
			return Promise.resolve(
				new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
			);
		}) as unknown as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<DelegationsView token={null} />));
		});
		const stop = [...container.querySelectorAll("button")].find((b) => b.textContent === "Stop");
		await act(async () => stop?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event));
		expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
		await act(async () =>
			container
				.querySelector(".confirm-ok")
				?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event),
		);
		expect(calls).toContain("POST /api/app/delegations/3/stop");
		expect(calls).toContain("GET /api/app/attention");
		expect(container.querySelectorAll(".deleg-now").length).toBe(0);
		expect(container.textContent).toContain("stopped");
	});

	test("current work leads, old work is a table, brief shows one line", async () => {
		await mount([
			item(1, "done", { finishedAt: "2026-10-01T05:00:00.000Z" }),
			item(2, "needs_input", { appConversation: "c-1" }),
			item(3, "running"),
		]);
		const text = container.textContent ?? "";
		expect(text.indexOf("Current")).toBeLessThan(text.indexOf("Earlier"));
		expect(container.querySelectorAll(".deleg-now").length).toBe(2);
		expect(container.querySelectorAll(".dtable button.dt-row").length).toBe(1);
		expect(text).toContain("Line one of 1");
		expect(text).not.toContain("Line two");
	});

	test("needs-input panel answers in its conversation", async () => {
		const opened: string[] = [];
		await mount([item(2, "needs_input", { appConversation: "c-1" })], (id) => opened.push(id));
		const btn = [...container.querySelectorAll("button")].find(
			(b) => b.textContent === "Answer in conversation",
		);
		await act(async () => btn?.click());
		expect(opened).toEqual(["c-1"]);
	});

	test("a row opens its detail with the full brief; back returns", async () => {
		await mount([item(1, "done")]);
		await act(async () => (container.querySelector("button.dt-row") as HTMLElement).click());
		expect(container.querySelector(".prose")?.textContent).toContain("Line two of the brief");
		expect(container.querySelector(".dtable")).toBeNull();
		const back = [...container.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Delegations"),
		);
		expect(document.activeElement === back).toBe(true);
		await act(async () => back?.click());
		expect(container.querySelector(".dtable")).not.toBeNull();
		expect(document.activeElement?.matches("button.dt-row")).toBe(true);
	});

	test("a detail names the chat, not its raw id", async () => {
		await mount([item(1, "done", { target: "app/zz-raw-id" })]);
		await act(async () => (container.querySelector("button.dt-row") as HTMLElement).click());
		const facts = container.querySelector(".deleg-facts")!.textContent ?? "";
		expect(facts).toContain("Chat");
		expect(facts).not.toContain("app/zz-raw-id");
	});

	test("earlier rows page 15 at a time", async () => {
		await mount(Array.from({ length: 20 }, (_, i) => item(i + 1, "done")));
		expect(container.querySelectorAll(".dtable button.dt-row").length).toBe(15);
		const more = [...container.querySelectorAll("button")].find((b) =>
			b.textContent?.startsWith("Show"),
		);
		await act(async () => more?.click());
		expect(container.querySelectorAll(".dtable button.dt-row").length).toBe(20);
	});

	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const serve = (answer: (method: string) => Response | Promise<Response>) => {
		const posts: string[] = [];
		globalThis.fetch = ((input: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "POST") posts.push(String(input));
			return Promise.resolve(answer(method));
		}) as unknown as typeof fetch;
		return posts;
	};
	const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
	const press = async (el: Element | null | undefined) =>
		act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
		});
	const show = async (store?: LiveStore) => {
		root = createRoot(container);
		await act(async () => {
			root?.render(withLive(<DelegationsView token={null} />, store));
		});
	};

	test("Cancel on the stop question stops nothing", async () => {
		const posts = serve(() => json({ delegations: [item(3, "running")] }));
		await show();
		await press(button("Stop"));
		await press(container.querySelector(".confirm-cancel"));
		expect(posts).toEqual([]);
		expect(button("Stop")?.disabled).toBe(false);
	});

	test("a stop in flight cannot be sent again, and a refused one says why", async () => {
		let answer = (_: Response) => {};
		const posts = serve((method) =>
			method === "POST"
				? new Promise<Response>((resolve) => {
						answer = resolve;
					})
				: json({ delegations: [item(3, "running")] }),
		);
		await show();
		await press(button("Stop"));
		await press(container.querySelector(".confirm-ok"));
		expect(button("Stopping…")?.disabled).toBe(true);
		await press(button("Stopping…"));
		expect(container.querySelector(".confirm-ok")).toBeNull();
		await act(async () => answer(json({ error: "the terminal would not close" }, 409)));
		expect(posts).toHaveLength(1);
		expect(container.querySelector('.deleg-now [role="alert"]')?.textContent).toBe("the terminal would not close");
		expect(button("Stop")?.disabled).toBe(false);
	});

	test("stopping from a detail returns to the list", async () => {
		let rows = [item(3, "running")];
		serve((method) => {
			if (method !== "POST") return json({ delegations: rows });
			rows = [item(3, "stopped")];
			return json({ outcome: "stopped", delegation: rows[0], notes: [] });
		});
		await show();
		await press(button("Details"));
		await press(button("Stop"));
		await press(container.querySelector(".confirm-ok"));
		expect(container.querySelector(".deleg-detail")).toBeNull();
		expect(container.querySelector(".dtable")).not.toBeNull();
	});

	test("starting work is current, a Telegram question says where to answer, and a blank first line is skipped", async () => {
		await mount([item(1, "starting", { task: "\n\nFix the roof" }), item(2, "needs_input"), item(3, "failed", { appConversation: "c-3" })], () => {});
		const current = [...container.querySelectorAll(".deleg-now")].map((card) => card.textContent ?? "");
		expect(current).toHaveLength(2);
		expect(current[0]).toContain("Waiting for your answer in its Telegram chat.");
		expect(current[1]).toContain("Fix the roof");
		await press(container.querySelector("button.dt-row"));
		expect(container.querySelector(".deleg-detail")).not.toBeNull();
		expect(button("Stop")).toBeUndefined();
	});

	test("another server failure is not reported as delegation being off", async () => {
		serve(() => json({ error: "the store is busy" }, 503));
		await show();
		expect(container.textContent).not.toContain("Delegation is off");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("The store is busy");
	});

	test("a list that can no longer be refreshed says so, over the list and over a detail", async () => {
		let broken = false;
		serve(() => broken ? json({ error: "disk gone" }, 500) : json({ delegations: [item(1, "done")] }));
		const store = new LiveStore(null);
		await show(store);
		broken = true;
		await act(async () => store.refresh("delegations"));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disk gone");
		await press(container.querySelector("button.dt-row"));
		expect(container.querySelector(".deleg-detail")).not.toBeNull();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disk gone");
	});
});
