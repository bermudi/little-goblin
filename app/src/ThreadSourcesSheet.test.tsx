import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { ThreadSourcesSheet } from "./ThreadSourcesSheet.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

// Mounted like MemoryView's tests: fetch faked at globalThis.fetch,
// happy-dom, click-driven. The sheet is the thread panel's whole
// surface — skills (read-only) + retained exchanges (detail + forget).
describe("ThreadSourcesSheet", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	const realFetch = globalThis.fetch;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const json = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	const SKILLS = {
		items: [
			{
				skill: "open-source-check",
				state: "installed",
				pending: false,
				fingerprint: null,
				kind: "reviewer",
				firstAt: "2026-10-16T00:43:45.790Z",
				lastAt: "2026-10-16T00:43:45.790Z",
			},
			{
				skill: "weather",
				state: "proposed",
				pending: true,
				fingerprint: "shown-draft",
				kind: "reviewer",
				firstAt: "2026-10-06T03:48:37.698Z",
				lastAt: "2026-10-06T03:48:37.698Z",
			},
		],
	};
	const DOC = {
		id: "exchange/app/1/2/23273113-2d99-4132-b8e8-3c9c8a1126f8",
		createdAt: "2026-10-01T00:00:00Z",
		updatedAt: null,
		textLength: 42,
		factCount: 2,
		conversationId: "app/1",
	};
	const DETAIL = {
		document: DOC,
		originalText: "the exchange text",
		facts: [],
		factsTotal: 0,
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
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		installGlobal("Event", win.Event);
		installGlobal("CustomEvent", win.CustomEvent);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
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

	const opened: string[] = [];
	const mount = () => {
		opened.length = 0;
		root = createRoot(container);
		act(() => {
			root?.render(
				<ThreadSourcesSheet
					token={null}
					conversationId="app/1"
					title="weather app"
					onClose={() => {}}
					onOpenDraft={(name) => opened.push(name)}
				/>,
			);
		});
	};
	const flush = () =>
		act(async () => {
			await new Promise((r) => setTimeout(r, 20));
		});
	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			(el as HTMLElement).click();
		});
	};
	// The forget asks are sheets in the app chrome — answering is a
	// click on the sheet's confirm button, like the operator's.
	const approveForget = async () => {
		await click(container.querySelector(".confirm-ok"));
	};
	const btn = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label);

	test("loads skills and this thread's exchanges, filters by conversation, opens detail, forgets", async () => {
		const seen: { method: string; path: string }[] = [];
		let deleted = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({ method: init?.method ?? "GET", path: url.pathname + url.search });
			if (url.pathname === "/api/app/skills/from") {
				expect(url.searchParams.get("conversation")).toBe("app/1");
				return Promise.resolve(json(SKILLS));
			}
			if (url.pathname === "/api/app/memory/documents") {
				expect(url.searchParams.get("conversation")).toBe("app/1");
				if (deleted) return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			}
			if (url.pathname === `/api/app/memory/documents/${encodeURIComponent(DOC.id)}`) {
				if (init?.method === "DELETE") {
					deleted = true;
					return Promise.resolve(json({ ok: true, cancelled: 0, redacted: 0 }));
				}
				return Promise.resolve(json(DETAIL));
			}
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();

		// Skills: state words, and the proposed row carries the decide
		// affordance — installed rows don't.
		const skillRows = [...container.querySelectorAll(".skill-row")];
		expect(skillRows.map((r) => r.textContent)).toEqual([
			expect.stringContaining("open-source-check"),
			expect.stringContaining("weather"),
		]);
		const proposed = skillRows.find((r) => r.textContent?.includes("weather"))!;
		const installed = skillRows.find((r) => r.textContent?.includes("open-source-check"))!;
		expect(installed.querySelector("button")).toBeNull();
		expect([...proposed.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Discard"]);
		expect(proposed.querySelector("a")?.textContent).toBe("Review");
		expect(installed.querySelector("a")).toBeNull();

		// Exchanges: this conversation's documents. The row reads as a
		// human label — the raw id (thread + message uuid) stays in the
		// detail sheet, not the list.
		const docRow = container.querySelector(".doc-row");
		expect(docRow?.textContent).toContain("Exchange 2");
		expect(docRow?.textContent).not.toContain("exchange/app/1/2");
		expect(docRow?.textContent).toContain("42 chars · 2 facts");

		// Detail, then forget — the shared sheet flow.
		await click(docRow);
		await flush();
		expect(container.textContent).toContain("the exchange text");

		const forget = [...container.querySelectorAll("button")].find(
			(b) => b.textContent === "Forget this exchange",
		);
		await click(forget);
		await approveForget();
		await flush();
		// The delete rode the doc's own endpoint; the list reload comes
		// back empty.
		expect(seen.some((s) => s.method === "DELETE")).toBe(true);
		expect(container.textContent).toContain("Nothing retained.");
	});

	test("a forget still running or failed for one exchange does not mark the next one opened", async () => {
		const other = { ...DOC, id: "exchange/app/1/3/00000000-0000-4000-8000-000000000003" };
		const held = Promise.withResolvers<Response>();
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC, other], total: 2, limit: 20, offset: 0 }));
			if (init?.method === "DELETE") return held.promise;
			const doc = url.pathname.endsWith(encodeURIComponent(other.id)) ? other : DOC;
			return Promise.resolve(json({ ...DETAIL, document: doc }));
		}) as typeof fetch;

		mount();
		await flush();
		const rows = () => [...container.querySelectorAll(".doc-row")];
		const forget = () => container.querySelector<HTMLButtonElement>("button.danger");
		await click(rows()[0]);
		await flush();
		await click(forget());
		await approveForget();
		expect(forget()?.textContent).toBe("Forgetting…");
		await click(btn("‹ From this thread"));
		await click(rows()[1]);
		await flush();
		expect(forget()?.textContent).toBe("Forget this exchange");
		expect(forget()?.disabled).toBe(false);

		held.resolve(json({ error: "memory is down" }, 500));
		await flush();
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await click(btn("‹ From this thread"));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("memory is down");
	});

	test("a proposed row links to the draft and installs nothing from the sheet", async () => {
		const posted: string[] = [];
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			if ((init?.method ?? "GET") !== "GET") posted.push(url.pathname);
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Review");
		expect(link?.getAttribute("href")).toBe("/app/skills");
		await click(link);
		expect(opened).toEqual(["weather"]);
		expect(posted).toEqual([]);
		expect(btn("Install")).toBeUndefined();
	});

	test("a proposed row's discard posts skills/decide and the list re-reads", async () => {
		const seen: { method: string; path: string; body?: string }[] = [];
		let decided = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({
				method: init?.method ?? "GET",
				path: url.pathname + url.search,
				...(typeof init?.body === "string" ? { body: init.body } : {}),
			});
			if (url.pathname === "/api/app/skills/from") {
				const items = decided
					? SKILLS.items.map((s) =>
							s.skill === "weather" ? { ...s, state: "gone", pending: false } : s,
						)
					: SKILLS.items;
				return Promise.resolve(json({ items }));
			}
			if (url.pathname === "/api/app/skills/decide") {
				decided = true;
				return Promise.resolve(
					json({ ok: true, skill: "weather", action: "discard", replaced: false, state: "gone" }),
				);
			}
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		const proposed = [...container.querySelectorAll(".skill-row")].find((r) =>
			r.textContent?.includes("weather"),
		);
		const discard = [...proposed!.querySelectorAll("button")].find(
			(b) => b.textContent === "Discard",
		);
		await click(discard);
		await flush();
		const post = seen.find((s) => s.path === "/api/app/skills/decide");
		expect(post?.method).toBe("POST");
		expect(JSON.parse(post!.body!)).toEqual({
			name: "weather",
			action: "discard",
			fingerprint: "shown-draft",
		});
		// The row re-read — the state chip now says gone and the buttons left.
		expect(proposed!.textContent).toContain("gone");
		expect([...proposed!.querySelectorAll("button")]).toHaveLength(0);
	});

	test("an installed skill with a parked update proposal still carries the decide row", async () => {
		let decided = false;
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from")
				return Promise.resolve(
					json({
						items: [
							{
								skill: "demo",
								state: "installed",
								pending: !decided,
								kind: "reviewer",
								firstAt: "2026-10-20T00:00:00Z",
								lastAt: "2026-10-20T00:00:00Z",
							},
						],
					}),
				);
			if (url.pathname === "/api/app/skills/decide") {
				decided = true;
				return Promise.resolve(
					json({ ok: true, skill: "demo", action: "discard", replaced: false, state: "gone" }),
				);
			}
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		const row = [...container.querySelectorAll(".skill-row")].find((r) =>
			r.textContent?.includes("demo"),
		)!;
		// Live state stays "installed"; the pending proposal surfaces as
		// its own chip plus the decide buttons, labeled as an update so
		// "discard" can't read as removing the installed copy.
		expect(row.textContent).toContain("installed");
		expect(row.textContent).toContain("update pending");
		expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Discard update"]);
		expect(row.querySelector("a")?.textContent).toBe("Review update");
		// Discarding the update leaves the row installed — the decide
		// buttons go away with the pending flag, the skill doesn't.
		const discard = [...row.querySelectorAll("button")].find(
			(b) => b.textContent === "Discard update",
		);
		await click(discard);
		await flush();
		expect(row.textContent).toContain("installed");
		expect(row.textContent).not.toContain("update pending");
		expect([...row.querySelectorAll("button")]).toHaveLength(0);
	});

	test("both sections surface their own errors without hiding the other", async () => {
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from")
				return Promise.resolve(json({ error: "skill provenance unavailable" }, 503));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		const text = container.textContent ?? "";
		expect(text).toContain("Skill provenance unavailable");
		expect(text).toContain("Exchange 2");
	});

	test("a section that failed to load offers Try again", async () => {
		let down = true;
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from")
				return Promise.resolve(down ? json({ error: "skill provenance unavailable" }, 503) : json({ items: [] }));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		expect(container.textContent).toContain("Couldn't load the skills from this thread.");
		down = false;
		const retry = [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again");
		await act(async () => (retry as HTMLElement).click());
		await flush();
		expect(container.textContent).toContain("No skills generated from this conversation.");
		expect(container.textContent).not.toContain("Couldn't load the skills");
	});

	test("a failed page of exchanges is asked for again; a failed first page is not called empty", async () => {
		const offsets: (string | null)[] = [];
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json({ items: [] }));
			if (url.pathname === "/api/app/memory/status") return Promise.resolve(json({ state: "healthy" }));
			offsets.push(url.searchParams.get("offset"));
			if (offsets.length % 2 === 1) return Promise.resolve(json({ error: "memory is down" }, 503));
			const doc = { ...DOC, id: `${DOC.id}-${offsets.length}` };
			return Promise.resolve(json({ items: [doc], total: 2, limit: 20, offset: 0 }));
		}) as typeof fetch;
		mount();
		await flush();
		expect(container.textContent).toContain("Couldn't load the retained exchanges.");
		expect(container.textContent).not.toContain("Nothing retained.");
		for (const label of ["Try again", "Load more", "Try again"]) {
			await click(btn(label));
			await flush();
		}
		expect(offsets.map(Number)).toEqual([0, 0, 1, 1]);
		expect(btn("Load more")).toBeUndefined();
	});

	test("memory switched off is said plainly, with no retry and no forget that cannot work", async () => {
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json({ items: [] }));
			if (url.pathname === "/api/app/memory/status") return Promise.resolve(json({ state: "disabled" }));
			return Promise.resolve(json({ error: "memory is not configured" }, 503));
		}) as typeof fetch;

		mount();
		await flush();
		expect(container.textContent).toContain("Memory is off.");
		expect(container.textContent).not.toContain("Couldn't load");
		expect(container.textContent).not.toContain("Nothing retained.");
		expect(btn("Try again")).toBeUndefined();
		expect(btn("Forget memories")?.disabled).toBe(true);
		expect(btn("Forget everything")?.disabled).toBe(true);
		expect(btn("Forget skills")?.disabled).toBe(false);
	});

	test("empty sections say so — absence of provenance is not an error", async () => {
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json({ items: [] }));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		const text = container.textContent ?? "";
		expect(text).toContain("No skills generated from this conversation.");
		expect(text).toContain("Nothing retained.");
	});

	// The sheet's floor: the bulk-forget row. The three buttons ride
	// the thread-scoped forget endpoints — the emptied sections are the
	// feedback, a refusal is a line, and empty threads forget zero
	// items as a plain success.
	test("Forget memories posts the thread conversation and reloads the exchange list", async () => {
		const seen: { method: string; path: string; body?: string }[] = [];
		let forgotten = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({
				method: init?.method ?? "GET",
				path: url.pathname + url.search,
				...(typeof init?.body === "string" ? { body: init.body } : {}),
			});
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents") {
				if (forgotten) return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			}
			if (url.pathname === "/api/app/memory/forget-thread") {
				forgotten = true;
				return Promise.resolve(json({ ok: true, forgotten: 1, failed: [], remaining: 0 }));
			}
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget memories"));
		await approveForget();
		await flush();
		const post = seen.find((s) => s.path === "/api/app/memory/forget-thread");
		expect(post?.method).toBe("POST");
		expect(JSON.parse(post!.body!)).toEqual({ conversation: "app/1" });
		// The exchange list re-read and emptied — the feedback. Skills
		// were not part of the action and did not re-fetch.
		expect(container.textContent).toContain("Nothing retained.");
		expect(seen.filter((s) => s.path.startsWith("/api/app/skills/from"))).toHaveLength(1);
	});

	test("a failed Forget memories shows the server's reason, once, instead of advising a retry", async () => {
		const reason = "memory failed: Hindsight auth failure (HTTP 401) — retrying won't help; check memory's key, address and log";
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			if (url.pathname === "/api/app/memory/forget-thread")
				return Promise.resolve(json({ ok: true, forgotten: 0, failed: [{ id: "a", error: reason }, { id: "b", error: reason }], remaining: 2 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget memories"));
		await approveForget();
		await flush();
		expect(container.querySelector("p.error")?.textContent).toBe(`Forgot 0; 2 failed: ${reason}`);
	});

	test("Forget skills posts the conversation and the provenance list re-reads", async () => {
		const seen: { method: string; path: string; body?: string }[] = [];
		let forgotten = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({
				method: init?.method ?? "GET",
				path: url.pathname + url.search,
				...(typeof init?.body === "string" ? { body: init.body } : {}),
			});
			if (url.pathname === "/api/app/skills/from") {
				if (forgotten) return Promise.resolve(json({ items: [] }));
				return Promise.resolve(json(SKILLS));
			}
			if (url.pathname === "/api/app/skills/forget-thread") {
				forgotten = true;
				return Promise.resolve(json({ ok: true, removed: 2 }));
			}
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget skills"));
		await approveForget();
		await flush();
		const post = seen.find((s) => s.path === "/api/app/skills/forget-thread");
		expect(post?.method).toBe("POST");
		expect(JSON.parse(post!.body!)).toEqual({ conversation: "app/1" });
		// The provenance re-read — no skills generated here anymore. The
		// memory list was not part of the action and did not re-fetch.
		expect(container.textContent).toContain("No skills generated from this conversation.");
		expect(seen.filter((s) => s.path.startsWith("/api/app/memory/documents"))).toHaveLength(1);
	});

	test("cancelling the confirm sends nothing", async () => {
		const seen: { method: string; path: string }[] = [];
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({ method: init?.method ?? "GET", path: url.pathname + url.search });
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget memories"));
		await click(container.querySelector(".confirm-cancel"));
		await click(btn("Forget skills"));
		await click(container.querySelector(".confirm-cancel"));
		await click(btn("Forget everything"));
		await click(container.querySelector(".confirm-cancel"));
		await flush();
		expect(seen.filter((s) => s.path.endsWith("/forget-thread"))).toHaveLength(0);
		// Nothing re-fetched either — each list still has its one read.
		expect(seen.filter((s) => s.path.startsWith("/api/app/skills/from"))).toHaveLength(1);
		expect(seen.filter((s) => s.path.startsWith("/api/app/memory/documents"))).toHaveLength(1);
	});

	test("a partial memory refusal still reloads and says what's left", async () => {
		let forgot = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				// The refused document survives the reload.
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			if (url.pathname === "/api/app/memory/forget-thread") {
				forgot = true;
				return Promise.resolve(
					json({
						ok: true,
						forgotten: 2,
						failed: [
							{
								id: DOC.id,
								error: "memory for that document is still processing remotely — retry in a minute",
							},
						],
						remaining: 1,
					}),
				);
			}
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget memories"));
		await approveForget();
		await flush();
		expect(forgot).toBe(true);
		expect(container.textContent).toContain("Forgot 2; 1 failed: memory for that document is still processing remotely — retry in a minute");
		// The refused document is still listed after the reload.
		expect(container.textContent).toContain("Exchange 2");
	});

	test("Forget everything posts memories then skills, in order, and reloads both lists", async () => {
		const seen: { method: string; path: string; body?: string }[] = [];
		const order: string[] = [];
		let forgotMemories = false;
		let forgotSkills = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			seen.push({
				method: init?.method ?? "GET",
				path: url.pathname + url.search,
				...(typeof init?.body === "string" ? { body: init.body } : {}),
			});
			if (url.pathname === "/api/app/skills/from") {
				if (forgotSkills) return Promise.resolve(json({ items: [] }));
				return Promise.resolve(json(SKILLS));
			}
			if (url.pathname === "/api/app/memory/documents") {
				if (forgotMemories)
					return Promise.resolve(json({ items: [], total: 0, limit: 20, offset: 0 }));
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			}
			if (url.pathname === "/api/app/memory/forget-thread") {
				order.push("memories");
				forgotMemories = true;
				return Promise.resolve(json({ ok: true, forgotten: 1, failed: [], remaining: 0 }));
			}
			if (url.pathname === "/api/app/skills/forget-thread") {
				order.push("skills");
				forgotSkills = true;
				return Promise.resolve(json({ ok: true, removed: 2 }));
			}
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget everything"));
		await approveForget();
		await flush();
		expect(order).toEqual(["memories", "skills"]);
		const memPost = seen.find((s) => s.path === "/api/app/memory/forget-thread");
		const skillPost = seen.find((s) => s.path === "/api/app/skills/forget-thread");
		expect(JSON.parse(memPost!.body!)).toEqual({ conversation: "app/1" });
		expect(JSON.parse(skillPost!.body!)).toEqual({ conversation: "app/1" });
		// Both lists re-read and emptied.
		expect(seen.filter((s) => s.path.startsWith("/api/app/skills/from"))).toHaveLength(2);
		expect(seen.filter((s) => s.path.startsWith("/api/app/memory/documents"))).toHaveLength(2);
		expect(container.textContent).toContain("No skills generated from this conversation.");
		expect(container.textContent).toContain("Nothing retained.");
	});

	test("Forget everything re-reads the exchanges it forgot even when the skills half fails", async () => {
		let forgotMemories = false;
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(
					json(forgotMemories ? { items: [], total: 0, limit: 20, offset: 0 } : { items: [DOC], total: 1, limit: 20, offset: 0 }),
				);
			if (url.pathname === "/api/app/memory/forget-thread") {
				forgotMemories = true;
				return Promise.resolve(json({ ok: true, forgotten: 1, failed: [], remaining: 0 }));
			}
			if (url.pathname === "/api/app/skills/forget-thread")
				return Promise.resolve(json({ error: "skill records are busy" }, 500));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget everything"));
		await approveForget();
		await flush();
		expect(container.textContent).toContain("skill records are busy");
		expect(container.textContent).toContain("Nothing retained.");
	});

	test("all three bulk buttons disable while a forget is in flight", async () => {
		let release: ((r: Response) => void) | null = null;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "https://x");
			if (url.pathname === "/api/app/skills/from") return Promise.resolve(json(SKILLS));
			if (url.pathname === "/api/app/memory/documents")
				return Promise.resolve(json({ items: [DOC], total: 1, limit: 20, offset: 0 }));
			if (url.pathname === "/api/app/memory/forget-thread")
				return new Promise<Response>((res) => {
					release = (r: Response) => res(r);
				});
			if (url.pathname === "/api/app/skills/forget-thread")
				return Promise.resolve(json({ ok: true, removed: 2 }));
			return Promise.resolve(json({ error: "unexpected" }, 500));
		}) as typeof fetch;

		mount();
		await flush();
		await click(btn("Forget everything"));
		await approveForget();
		// The held-open POST fences the whole row: the active button
		// wears its busy word, all three go disabled.
		const inFlight = [...container.querySelectorAll(".thread-forget button")];
		expect(inFlight.map((b) => b.textContent)).toEqual([
			"Forget memories",
			"Forget skills",
			"Forgetting…",
		]);
		expect(inFlight.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
		await act(async () => {
			release!(json({ ok: true, forgotten: 1, failed: [], remaining: 0 }));
		});
		await flush();
		const settled = [...container.querySelectorAll(".thread-forget button")];
		expect(settled.map((b) => b.textContent)).toEqual([
			"Forget memories",
			"Forget skills",
			"Forget everything",
		]);
		expect(settled.every((b) => (b as HTMLButtonElement).disabled)).toBe(false);
	});
});
