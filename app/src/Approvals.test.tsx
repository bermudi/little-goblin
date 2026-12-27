import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { withLive } from "./testkit.ts";
import { tzAbbrev } from "../../src/cron-words.ts";
import type { AppBotProposal, AppMailDraft, AppProgramProposal } from "../../src/http/app-wire.ts";
import type { AppActionRequest } from "../../src/http/app-wire.ts";
import { ActionApprovalCard, ApprovalCard, ApprovalsPanel, BotApprovalCard, MailApprovalCard, ProgramApprovalCard, useApprovals } from "./Approvals.tsx";
import { ts } from "./opsShared.tsx";
import { HookUrlReveals, revealHookUrl } from "./hookReveals.tsx";
import { LiveStore } from "./live.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	win = new Window({ url: "http://localhost/app" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const) {
		if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
	for (const [name, value] of sdkDomGlobals(win)) {
		if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	for (const [name, descriptor] of globals) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	globals.clear();
});

const PROPOSAL: AppProgramProposal = {
	id: 7,
	kind: "create",
	targetId: null,
	target: "ops",
	state: "pending",
	createdAt: "2026-10-22T00:00:00Z",
	decidedAt: null,
	decidedBy: null,
	activatedId: null,
	candidate: {
		name: "nightly",
		charter: "do the thing",
		cron: "0 3 * * *",
		maxLatenessMinutes: null,
		hook: true,
		mailFilter: null,
		runMode: "fresh",
	},
	changes: null,
};

const ACTION: AppActionRequest = {
	id: 12,
	conversationId: "app/action-requests",
	conversationTitle: "Action request chat",
	tool: "write_file",
	args: { path: "/tmp/example", content: "exact text" },
	target: { path: "/tmp/example", sha256: null },
	origins: ["web:example.test"],
	key: "11111111-1111-4111-8111-111111111111",
	state: "pending",
	createdAt: "2026-12-13T00:00:00Z",
};

// The Programs page owns the load; the test stands in for it.
function Page() {
	return <ApprovalsPanel token={null} approvals={useApprovals()} />;
}

const cardButton = (label: string) =>
	[...container.querySelectorAll(".approval-card button")].find((el) => el.textContent === label) as
		| HTMLButtonElement
		| undefined;

test("a granted hook URL stays after its card leaves the list, until the operator dismisses it", async () => {
	let decided = false;
	const stored: string[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: decided ? [] : [PROPOSAL], mail: [] });
			}
			if (url.pathname === "/api/app/approvals/program/7" && init?.method === "POST") {
				decided = true;
				return Response.json({
					status: "activated",
					message: "Program activated.",
					hookUrl: "https://goblin.example/hooks/once",
				});
			}
			if (url.pathname === "/api/app/attention" || url.pathname === "/api/app/programs" || url.pathname === "/api/app/conversations") {
				return Response.json({});
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	win.localStorage.setItem = (key: string, value: string) => { stored.push(`${key}=${value}`); };
	win.sessionStorage.setItem = (key: string, value: string) => { stored.push(`${key}=${value}`); };
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<><Page /><HookUrlReveals /></>, store)));
	await act(async () => cardButton("Approve")?.click());
	await act(async () => store.refresh("approvals"));
	expect(container.querySelector(".approval-card")).toBeNull();
	expect(container.textContent).toContain("No pending approvals.");
	const notice = container.querySelector('[role="dialog"][aria-label="Webhook URL"]');
	const copy = [...container.querySelectorAll("button")].find((el) => el.textContent === "Copy URL");
	expect(copy).toBeDefined();
	expect(notice?.querySelector("pre")?.textContent).toBe("https://goblin.example/hooks/once");
	expect(notice?.textContent).toContain("nightly");
	await act(async () => root?.render(withLive(<HookUrlReveals />, store)));
	expect(container.querySelector(".secret-reveal pre")?.textContent).toBe("https://goblin.example/hooks/once");
	expect(stored).toEqual([]);
	const done = [...container.querySelectorAll("button")].find((el) => el.textContent === "Done");
	await act(async () => done?.click());
	expect(container.querySelector(".secret-reveal")).toBeNull();
});

test("an approval the server cannot apply shows the server's reason, not the status code", async () => {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") return Response.json({ programs: [PROPOSAL], mail: [] });
			if (url.pathname === "/api/app/approvals/program/7" && init?.method === "POST") {
				return Response.json(
					{ status: "needs-public-url", message: "publicUrl isn't set — set it in settings, then approve again" },
					{ status: 422 },
				);
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	await act(async () => cardButton("Approve")?.click());
	expect(container.textContent).toContain("publicUrl isn't set");
	expect(container.textContent).not.toContain("http 422");
});

test("a program approval shows one busy line while the decision runs", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") return Response.json({ programs: [PROPOSAL], mail: [] });
			if (url.pathname === "/api/app/approvals/program/7" && init?.method === "POST") {
				await gate;
				return Response.json({ status: "activated", message: "Program activated." });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	await act(async () => { cardButton("Approve")?.click(); });
	const busy = () => container.textContent!.split("Working…").length - 1;
	expect(busy()).toBe(1);
	await act(async () => release());
	expect(busy()).toBe(0);
});

test("an action card shows exact arguments and posts one approval decision", async () => {
	let decided = false;
	let posted: unknown;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: decided ? [] : [ACTION], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/action/12" && init?.method === "POST") {
				decided = true;
				posted = JSON.parse(String(init.body));
				return Response.json({ status: "done" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	expect(container.querySelector("pre")?.textContent).toBe(JSON.stringify(ACTION.args, null, 2));
	expect(container.textContent).toContain("Chat: Action request chat");
	expect(container.textContent).toContain("/tmp/example");
	expect(container.textContent).toContain("This chat read outside content: web:example.test");
	expect(container.textContent).toContain("Approve runs this exact action once.");
	const approve = cardButton("Approve");
	expect(approve).toBeDefined();
	await act(async () => approve?.click());
	expect(posted).toEqual({ action: "approve", key: "11111111-1111-4111-8111-111111111111" });
	expect(container.textContent).toContain("done");
	expect(cardButton("Approve")).toBeUndefined();
});

test("an approved artifact action renders the published artifact card", async () => {
	let lists = 0;
	let decided = false;
	const artifactRequest: AppActionRequest = {
		...ACTION,
		tool: "artifact",
		args: { source: { target: "workspace", path: "report.pdf" } },
	};
	const artifact = {
		path: "/attachments/abc123",
		name: "report.pdf",
		title: "Weekly report",
		mediaType: "application/pdf",
		size: 12,
		source: { target: "workspace", path: "report.pdf" },
	};
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				lists++;
				return Response.json({ programs: [], bots: [], mail: [], actions: decided ? [] : [artifactRequest], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/action/12" && init?.method === "POST") {
				decided = true;
				return Response.json({ status: "done", outcome: { artifact } });
			}
			if (url.pathname === "/api/app/attachments/file") {
				return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/pdf" } });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(
		<Page />,
	)));
	await act(async () => cardButton("Approve")?.click());
	expect(lists).toBe(2);
	const card = container.querySelector<HTMLButtonElement>(".doccard");
	expect(card).not.toBeNull();
	expect(card?.getAttribute("title")).toBe("report.pdf");
	expect(card?.textContent).toContain("Weekly report");
	await act(async () => card?.click());
	expect(container.textContent).toContain("Weekly report");
	expect(container.textContent).not.toContain('"/attachments/abc123"');
	await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());
	const done = cardButton("Done");
	expect(done).toBeDefined();
	await act(async () => done?.click());
	expect(container.querySelector(".doccard")).toBeNull();
	expect(container.textContent).toContain("No pending approvals.");
});

test("failed and expired action cards stay in the panel until Done", async () => {
	const secondAction: AppActionRequest = {
		...ACTION,
		id: 13,
		args: { path: "/tmp/second", content: "exact text" },
	};
	const pending = new Map([[ACTION.id, ACTION], [secondAction.id, secondAction]]);
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: [...pending.values()], serverTimeZone: "UTC" });
			}
			const match = url.pathname.match(/^\/api\/app\/approvals\/action\/(\d+)$/);
			if (match !== null && init?.method === "POST") {
				const id = Number(match[1]);
				pending.delete(id);
				return Response.json({ status: id === ACTION.id ? "failed" : "expired" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	await act(async () => cardButton("Approve")?.click());
	expect(container.textContent).toContain("failed");
	expect(cardButton("Done")).toBeDefined();
	await act(async () => cardButton("Approve")?.click());
	expect(container.textContent).toContain("expired");
	expect(container.querySelectorAll(".approval-card")).toHaveLength(2);
	await act(async () => container.querySelector<HTMLButtonElement>(".approval-card button:last-child")?.click());
	expect(container.querySelectorAll(".approval-card")).toHaveLength(1);
	await act(async () => cardButton("Done")?.click());
	expect(container.querySelector(".approval-card")).toBeNull();
	expect(container.textContent).toContain("No pending approvals.");
});

test("a settled action marker reloads its artifact card", async () => {
	const artifact = {
		path: "/attachments/abc123",
		name: "report.pdf",
		title: "Weekly report",
		mediaType: "application/pdf",
		size: 12,
		source: { target: "workspace", path: "report.pdf" },
	};
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: [], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/action/12") {
				return Response.json({
					id: 12,
					tool: "artifact",
					args: {},
					target: null,
					origins: [],
					state: "done",
					createdAt: ACTION.createdAt,
					outcome: { artifact },
				});
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="action" id={12} />)));
	expect(container.querySelector(".doccard")?.getAttribute("title")).toBe("report.pdf");
	expect(container.textContent).toContain("Weekly report");
});

test("an approved action's card moves from running to its result when the action ends", async () => {
	const artifact = {
		path: "/attachments/abc123",
		name: "report.pdf",
		title: "Weekly report",
		mediaType: "application/pdf",
		size: 12,
		source: { target: "workspace", path: "report.pdf" },
	};
	const request = { ...ACTION, tool: "artifact" };
	let state: "pending" | "running" | "done" = "pending";
	const post = Promise.withResolvers<Response>();
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({
					programs: [], bots: [], mail: [], serverTimeZone: "UTC",
					actions: state === "pending" ? [request] : [],
					workingActions: state === "running" ? [12] : [],
				});
			}
			if (url.pathname === "/api/app/approvals/action/12") {
				if (init?.method === "POST") return post.promise;
				return Response.json({ ...request, state, ...(state === "done" ? { outcome: { artifact } } : {}) });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="action" id={12} />, store)));
	await act(async () => cardButton("Approve")?.click());
	state = "running";
	await act(async () => store.refresh("approvals"));
	expect(container.querySelector("h3")?.textContent).toContain("running");
	state = "done";
	await act(async () => {
		post.resolve(Response.json({ status: "done", outcome: { artifact } }));
		await store.refresh("approvals");
	});
	expect(container.querySelector("h3")?.textContent).toContain("done");
	expect(container.querySelector("h3")?.textContent).not.toContain("running");
	expect(container.querySelector(".doccard")?.getAttribute("title")).toBe("report.pdf");
});

test("a settled action that cannot be read says why, and only a missing one is gone", async () => {
	let status = 500;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: [], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/action/12") {
				return Response.json({ error: status === 500 ? "store is busy" : "action request not found" }, { status });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="action" id={12} />)));
	expect(container.textContent).toContain("Couldn't load approval #12: store is busy");
	expect(container.textContent).not.toContain("no longer available");
	status = 404;
	const retry = [...container.querySelectorAll("button")].find((el) => el.textContent === "Try again");
	await act(async () => retry?.click());
	expect(container.textContent).toContain("Approval #12 is no longer available.");
});

test("an action card posts a decline and settles without running the action", async () => {
	let posted: unknown;
	let decided = false;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: decided ? [] : [ACTION], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/action/12" && init?.method === "POST") {
				decided = true;
				posted = JSON.parse(String(init.body));
				return Response.json({ status: "declined" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	const decline = cardButton("Decline");
	expect(decline).toBeDefined();
	await act(async () => decline?.click());
	expect(posted).toEqual({ action: "decline", key: "11111111-1111-4111-8111-111111111111" });
	expect(container.textContent).toContain("declined");
	expect(cardButton("Approve")).toBeUndefined();
	expect(container.querySelector(".approval-card")).not.toBeNull();
	await act(async () => cardButton("Done")?.click());
	expect(container.querySelector(".approval-card")).toBeNull();
	expect(container.textContent).toContain("No pending approvals.");
});

test("a decision without a hook URL refreshes immediately", async () => {
	let lists = 0;
	const others: string[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				lists++;
				return Response.json({ programs: lists === 1 ? [PROPOSAL] : [], mail: [] });
			}
			if (url.pathname === "/api/app/attention" || url.pathname === "/api/app/programs") {
				others.push(url.pathname);
				return Response.json({ items: [], unavailable: [], programs: [] });
			}
			if (url.pathname === "/api/app/approvals/program/7" && init?.method === "POST") {
				return Response.json({ status: "rejected", message: "Proposal rejected." });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	const reject = cardButton("Reject");
	expect(reject).toBeDefined();
	await act(async () => reject?.click());
	// Nothing one-time to protect — the row drops on the response.
	expect(lists).toBe(2);
	expect(others).toEqual(["/api/app/attention", "/api/app/programs"]);
	expect(container.querySelector(".approval-card")).toBeNull();
});

test("an unresolved send warns and allows cancel but never offers a resend", async () => {
	let cancelled = false;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals")
				return Response.json({
					programs: [],
					mail: cancelled
						? []
						: [
								{
									id: 9,
									to: ["a@example.com"],
									cc: [],
									subject: "Report",
									body: "body",
									replyToId: null,
									target: "app/chat-01",
									status: "sending",
									sendCheck: "check Gmail Sent before cancelling or re-queuing",
									createdAt: "2026-10-21",
									expiresAt: "2026-10-22",
									decidedAt: null,
									decidedBy: null,
									sentId: null,
								},
							],
				});
			if (url.pathname === "/api/app/approvals/mail/9" && init?.method === "POST") {
				expect(JSON.parse(String(init.body))).toEqual({ action: "cancel" });
				cancelled = true;
				return Response.json({ status: "cancelled", message: "cancelled" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	expect(container.textContent).toContain("check Gmail Sent");
	expect(container.textContent).toContain("send outcome unresolved");
	expect(cardButton("Send")?.disabled).toBe(true);
	expect(cardButton("Cancel")?.disabled).toBe(false);
	await act(async () => cardButton("Cancel")?.click());
	expect(cancelled).toBe(true);
	expect(container.textContent).toContain("No pending approvals.");
});

test("a public lookup card shows the brief first and posts one keyed approval", async () => {
	const brief = `Müller ${"x".repeat(600 - [..."Müller "].length)}`;
	expect([...brief]).toHaveLength(600);
	let posts = 0;
	let posted: unknown;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals/action/77" && init?.method === "POST") {
				posts++;
				posted = JSON.parse(String(init.body));
				return Response.json({ status: "done" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	const request: AppActionRequest = {
		...ACTION,
		id: 77,
		tool: "public_lookup",
		args: { brief },
		target: null,
		origins: [],
	};
	root = createRoot(container);
	await act(async () => root?.render(<ActionApprovalCard token={null} request={request} />));
	expect(container.querySelector("h3")?.textContent).toBe("Public lookup");
	expect(container.querySelector("pre.public-brief")?.textContent).toBe(brief);
	expect(container.querySelector("pre.public-brief")?.getAttribute("aria-label")).toBe("Public lookup brief");
	expect(container.textContent).toContain("Only this brief is shared with a separate lookup. It can run multiple public searches and read pages, and its sourced findings come back to this chat. It sees nothing else from this chat and can't send, spend or act.");
	expect(container.textContent).not.toContain("Non-ASCII");
	expect(container.textContent).not.toContain("characters):");
	const briefAt = container.textContent!.indexOf(brief);
	const approveAt = container.textContent!.indexOf("Approve lookup");
	const chatAt = container.textContent!.indexOf("Chat:");
	expect(briefAt).toBeGreaterThan(-1);
	expect(briefAt).toBeLessThan(approveAt);
	expect(approveAt).toBeLessThan(chatAt);
	const approve = cardButton("Approve lookup");
	expect(approve).toBeDefined();
	await act(async () => approve?.click());
	expect(posts).toBe(1);
	expect(posted).toEqual({ action: "approve", key: "11111111-1111-4111-8111-111111111111", brief });
	expect(cardButton("Approve lookup")).toBeUndefined();
	expect(container.querySelector("h3")?.textContent).toBe("Public lookup · done");
	expect(container.querySelector('[role="status"]')?.textContent).toBe("done");
	const focused: unknown = win.document.activeElement;
	const card: unknown = container.querySelector("article");
	expect(focused === card).toBe(true);
});

test("a public lookup card with a hidden character shows only the alert and Decline", async () => {
	globalThis.fetch = Object.assign(
		async () => Response.json({ status: "declined" }),
		{ preconnect: realFetch.preconnect },
	);
	const brief = "lookup \u202etxt";
	const request: AppActionRequest = {
		...ACTION,
		id: 78,
		tool: "public_lookup",
		args: { brief },
		target: null,
		origins: [],
	};
	root = createRoot(container);
	await act(async () => root?.render(<ActionApprovalCard token={null} request={request} />));
	const alert = container.querySelector('[role="alert"]');
	expect(alert?.textContent).toContain("This request can't be shown safely");
	expect(alert?.textContent).toContain("U+202E");
	expect(container.querySelector("pre.public-brief")).toBeNull();
	expect(container.textContent).not.toContain(brief);
	expect(cardButton("Approve lookup")).toBeUndefined();
	expect(cardButton("Approve")).toBeUndefined();
	expect(cardButton("Decline")).toBeDefined();
});

test("a public lookup card with any argument besides the brief shows only the alert and Decline", async () => {
	const request: AppActionRequest = {
		...ACTION,
		id: 79,
		tool: "public_lookup",
		args: { brief: "Attention Is All You Need", extra: "hidden private note" },
		target: null,
		origins: [],
	};
	root = createRoot(container);
	await act(async () => root?.render(<ActionApprovalCard token={null} request={request} />));
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("This request can't be shown safely");
	expect(container.textContent).not.toContain("hidden private note");
	expect(container.querySelector("pre.public-brief")).toBeNull();
	expect(cardButton("Approve lookup")).toBeUndefined();
	expect(cardButton("Approve")).toBeUndefined();
	expect(cardButton("Decline")).toBeDefined();
});

test("a public lookup card settled by a 409 mismatch says nothing ran", async () => {
	globalThis.fetch = Object.assign(
		async () => Response.json({ status: "mismatch" }, { status: 409 }),
		{ preconnect: realFetch.preconnect },
	);
	const request: AppActionRequest = {
		...ACTION,
		id: 80,
		tool: "public_lookup",
		args: { brief: "Attention Is All You Need" },
		target: null,
		origins: [],
	};
	root = createRoot(container);
	await act(async () => root?.render(<ActionApprovalCard token={null} request={request} />));
	await act(async () => cardButton("Approve lookup")?.click());
	expect(container.querySelector("h3")?.textContent).toBe("Public lookup · This request changed. Nothing ran.");
	expect(cardButton("Approve lookup")).toBeUndefined();
	expect(cardButton("Decline")).toBeUndefined();
});

test("a create card shows the run mode", async () => {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({
					programs: [PROPOSAL],
					bots: [],
					mail: [],
					actions: [],
					serverTimeZone: "UTC",
				});
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	const facts = container.querySelector(".approval-facts")?.textContent ?? "";
	expect(facts).toContain("Runs in");
	expect(facts).toContain("Fresh chat each run");
});

test("an update card shows old → new per changed field and a line diff for instructions", async () => {
	const update: AppProgramProposal = {
		...PROPOSAL,
		kind: "update",
		targetId: 3,
		changes: [
			{ field: "cron", label: "Schedule", before: "0 9 * * *", after: "0 7 * * *", lines: null },
			{
				field: "charter",
				label: "Instructions",
				before: "a\nb",
				after: "a\nb\nc",
				lines: [
					{ op: "ctx", text: "a" },
					{ op: "add", text: "c" },
				],
			},
		],
	};
	const timeZone = "America/Mexico_City";
	globalThis.fetch = Object.assign(
		async () => Response.json({ programs: [update], mail: [], serverTimeZone: timeZone }),
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	const text = container.querySelector(".approval-changes")?.textContent ?? "";
	// The old → new cron line carries the server's zone on both sides —
	// the same surface the facts row renders.
	const zone = tzAbbrev(timeZone);
	expect(text).toContain(
		`ScheduleDaily 09:00 ${zone} (0 9 * * *) → Daily 07:00 ${zone} (0 7 * * *)`,
	);
	expect(container.querySelector(".diff .diff-line.add")?.textContent).toBe("+c");
	expect(container.querySelector(".approval-full")).not.toBeNull();
});

test("rotating an approved webhook retires its first URL and keeps other programs' URLs", async () => {
	let decided = false;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: decided ? [] : [PROPOSAL], mail: [] });
			}
			if (url.pathname === "/api/app/approvals/program/7" && init?.method === "POST") {
				decided = true;
				return Response.json({
					status: "activated",
					message: "Program activated.",
					programId: 41,
					hookUrl: "https://goblin.example/hooks/first",
				});
			}
			if (url.pathname === "/api/app/attention" || url.pathname === "/api/app/programs" || url.pathname === "/api/app/conversations") {
				return Response.json({});
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<><Page /><HookUrlReveals /></>, store)));
	await act(async () => revealHookUrl({ url: "https://goblin.example/hooks/other", name: "other", programId: 9 }));
	await act(async () => cardButton("Approve")?.click());
	await act(async () => store.refresh("approvals"));
	const shown = () => [...container.querySelectorAll(".secret-reveal pre")].map((el) => el.textContent);
	expect(shown()).toEqual(["https://goblin.example/hooks/other", "https://goblin.example/hooks/first"]);
	await act(async () => revealHookUrl({ url: "https://goblin.example/hooks/second", name: "nightly", programId: 41 }));
	expect(shown()).toEqual(["https://goblin.example/hooks/other", "https://goblin.example/hooks/second"]);
	for (const done of [...container.querySelectorAll("button")].filter((el) => el.textContent === "Done")) {
		await act(async () => done.click());
	}
	expect(shown()).toEqual([]);
});

test("a mail draft shows when it expires in local words, not a raw UTC time", async () => {
	const expiresAt = "2026-12-24T18:21:04.973Z";
	root = createRoot(container);
	await act(async () => root?.render(
		<MailApprovalCard
			token={null}
			onDone={async () => {}}
			draft={{
				id: 3,
				to: ["a@example.com"],
				cc: [],
				subject: "Report",
				body: "body",
				replyToId: null,
				target: "app/chat-01",
				status: "pending",
				createdAt: "2026-12-23T18:21:04.973Z",
				expiresAt,
				decidedAt: null,
				decidedBy: null,
				sentId: null,
			}}
		/>,
	));
	const pill = container.querySelector(".pill.pending")?.textContent;
	expect(pill).not.toContain("T18:21");
	expect(pill).toBe(`expires ${ts(expiresAt)}`);
});

test("a failed approvals refresh keeps the cards on screen and says why", async () => {
	let down = false;
	globalThis.fetch = Object.assign(
		async () =>
			down
				? Response.json({ error: "server restarting" }, { status: 503 })
				: Response.json({ programs: [PROPOSAL], bots: [], mail: [], actions: [], serverTimeZone: "UTC" }),
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () =>
		root?.render(withLive(<><Page /><ApprovalCard token={null} kind="program" id={7} /></>, store)),
	);
	const cards = [...container.querySelectorAll(".approval-card")];
	expect(cards).toHaveLength(2);
	down = true;
	await act(async () => store.refresh("approvals"));
	const after = [...container.querySelectorAll(".approval-card")];
	expect(after).toHaveLength(2);
	expect(after[0] === cards[0]).toBe(true);
	expect(after[1] === cards[1]).toBe(true);
	expect(container.textContent).toContain("Server restarting");
});

test("deciding an action in the panel keeps the keyboard on its card after the list drops it", async () => {
	let decided = false;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], bots: [], mail: [], actions: decided ? [] : [ACTION], serverTimeZone: "UTC" });
			}
			if (init?.method === "POST") {
				decided = true;
				return Response.json({ status: "done" });
			}
			return Response.json({});
		},
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />, store)));
	await act(async () => cardButton("Approve")?.click());
	await act(async () => store.refresh("approvals"));
	const card: unknown = container.querySelector(".approval-card");
	const focused: unknown = win.document.activeElement;
	expect(cardButton("Approve")).toBeUndefined();
	expect(focused === card).toBe(true);
});

const DRAFT: AppMailDraft = {
	id: 3,
	draftVersion: "v2",
	to: ["a@example.test"],
	cc: ["b@example.test"],
	subject: "Hello",
	body: "Body",
	replyToId: null,
	target: "app/chat-01",
	status: "pending",
	createdAt: "2026-12-01T00:00:00Z",
	expiresAt: "2026-12-02T00:00:00Z",
	decidedAt: null,
	decidedBy: null,
	sentId: null,
};

const BOT: AppBotProposal = {
	id: 4,
	conversationId: "app/chat-01",
	name: "Gardener",
	instructions: "Water things.",
	model: null,
	thinking: null,
	state: "pending",
	createdAt: "2026-12-01T00:00:00Z",
	decidedAt: null,
	botId: null,
};

const plainButton = (label: string) =>
	[...container.querySelectorAll("button")].find((el) => el.textContent === label) as HTMLButtonElement;

test.each([
	["approve", "Approve", "activated", "approved"],
	["decline", "Decline", "rejected", "declined"],
] as const)("a new bot can be told to %s, and a refusal leaves it undecided with the reason", async (action, label, status, pill) => {
	const posts: string[] = [];
	let refuses = true;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({});
		posts.push(`${String(input)} ${String(init.body)}`);
		return refuses
			? Response.json({ error: "the name is taken" }, { status: 409 })
			: Response.json({ status, message: "done" });
	}) as unknown as typeof fetch;
	let done = 0;
	root = createRoot(container);
	await act(async () => root?.render(withLive(<BotApprovalCard token={null} proposal={BOT} onDone={async () => { done++; }} />)));
	expect(container.querySelector('[aria-label="Instructions"]')?.textContent).toBe("Water things.");
	await act(async () => plainButton(label).click());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("the name is taken");
	expect(plainButton(label).disabled).toBe(false);
	expect(done).toBe(0);
	refuses = false;
	await act(async () => plainButton(label).click());
	expect(posts[1]).toContain(action === "approve" ? "approve" : "decline");
	expect(container.querySelector(".pill")?.textContent).toBe(pill);
	expect(container.querySelector('[role="alert"]')).toBeNull();
	expect(plainButton(label)).toBeUndefined();
	expect(done).toBe(1);
});

test("a send shows everyone it goes to, posts the version read, and keeps its card while Gmail asks", async () => {
	const posts: unknown[] = [];
	let release = () => {};
	const held = new Promise<void>((resolve) => { release = resolve; });
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({});
		posts.push(JSON.parse(String(init.body)));
		await held;
		return Response.json({ status: "form", message: "", formId: "f1", form: { title: "Send it?", message: "Really", choices: [{ value: "ALLOW_ONCE", label: "Allow" }] } });
	}) as unknown as typeof fetch;
	let done = 0;
	root = createRoot(container);
	await act(async () => root?.render(withLive(<MailApprovalCard token={null} draft={DRAFT} onDone={async () => { done++; }} />)));
	expect(container.querySelector(".approval-facts")?.textContent).toContain("Cc: b@example.test");
	await act(async () => plainButton("Send").click());
	await act(async () => plainButton("Send").click());
	expect(plainButton("Cancel").disabled).toBe(true);
	await act(async () => release());
	expect(posts).toEqual([{ action: "send", draftVersion: "v2" }]);
	expect(container.querySelector("h3")?.textContent).toBe("Send it?");
	expect(plainButton("Allow")).toBeDefined();
	expect(done).toBe(0);
});

test("a proposal whose program is gone cannot be approved, only rejected", async () => {
	globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
	root = createRoot(container);
	await act(async () => root?.render(withLive(
		<ProgramApprovalCard token={null} proposal={{ ...PROPOSAL, kind: "update", candidate: null }} onDone={async () => {}} />,
	)));
	expect(plainButton("Approve").disabled).toBe(true);
	expect(plainButton("Reject").disabled).toBe(false);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("target program is gone");
});

test("an action decision the server refuses says why and can be tried again", async () => {
	let posts = 0;
	let release = () => {};
	const held = new Promise<void>((resolve) => { release = resolve; });
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({});
		posts++;
		await held;
		return Response.json({ error: "the chat is gone" }, { status: 500 });
	}) as unknown as typeof fetch;
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ActionApprovalCard token={null} request={ACTION} />)));
	await act(async () => plainButton("Approve").click());
	await act(async () => plainButton("Decline").click());
	expect(posts).toBe(1);
	await act(async () => release());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("the chat is gone");
	expect(plainButton("Approve").disabled).toBe(false);
});

test("the error from a failed decision goes away when the next try works", async () => {
	let posts = 0;
	globalThis.fetch = Object.assign(
		async () => ++posts === 1
			? Response.json({ error: "gateway timeout" }, { status: 504 })
			: Response.json({ status: "declined", message: "Declined." }),
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(<ActionApprovalCard token={null} request={ACTION} />));
	await act(async () => cardButton("Decline")?.click());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("gateway timeout");
	await act(async () => cardButton("Decline")?.click());
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("a failed reload does not claim there is nothing to approve", async () => {
	let reads = 0;
	globalThis.fetch = Object.assign(
		async () => ++reads === 1
			? Response.json({ programs: [], mail: [] })
			: Response.json({ error: "approvals unavailable" }, { status: 500 }),
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />, store)));
	expect(container.textContent).toContain("No pending approvals.");
	await act(async () => store.refresh("approvals"));
	expect(container.textContent).toContain("Couldn't load approvals.");
	expect(container.textContent).not.toContain("No pending approvals.");
});

test("an update says when nothing changes, and a removed schedule reads as none", async () => {
	let changes: NonNullable<AppProgramProposal["changes"]> = [];
	globalThis.fetch = Object.assign(
		async () => Response.json({ programs: [{ ...PROPOSAL, kind: "update", targetId: 3, changes }], mail: [] }),
		{ preconnect: realFetch.preconnect },
	);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />, store)));
	expect(container.textContent).toContain("No fields change");
	changes = [{ field: "cron", label: "Schedule", before: "0 9 * * *", after: "none", lines: null }];
	await act(async () => store.refresh("approvals"));
	expect(container.querySelector(".approval-changes")?.textContent).toContain("→ none");
});

test("a decided program card asks the server and shows its name and true state, never Approved for a rejected one", async () => {
	let state: "approved" | "rejected" | "superseded" = "rejected";
	const requested: string[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], mail: [], bots: [], actions: [], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/program/7") {
				requested.push(url.pathname);
				return Response.json({ ...PROPOSAL, state });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="program" id={7} />)));
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(requested).toEqual(["/api/app/approvals/program/7"]);
	expect(container.textContent).toContain("nightly");
	expect(container.textContent).toContain("Declined");
	expect(container.textContent).not.toContain("Approved");
	expect(container.textContent).not.toContain("no longer pending");
	state = "approved";
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="program" id={7} key="a" />)));
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="program" id={7} key="b" />)));
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(container.textContent).toContain("Approved");
});

test("a decided mail card shows its subject and state, and no body", async () => {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], mail: [], bots: [], actions: [], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/mail/3") {
				return Response.json({ ...DRAFT, status: "sent", body: "Private body text" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="mail" id={3} />)));
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(container.textContent).toContain("Hello");
	expect(container.textContent).toContain("Sent");
	expect(container.textContent).not.toContain("Private body text");
	expect(container.textContent).not.toContain("no longer pending");
});

test("a decided bot card shows its name and state; missing rows stay no longer available and errors can be retried", async () => {
	let status = 500;
	const paths: string[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				return Response.json({ programs: [], mail: [], bots: [], actions: [], serverTimeZone: "UTC" });
			}
			if (url.pathname === "/api/app/approvals/bot/4") {
				paths.push(url.pathname);
				if (status !== 200) return Response.json({ error: status === 500 ? "store is busy" : "bot proposal not found" }, { status });
				return Response.json({ ...BOT, state: "declined" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="bot" id={4} />)));
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(container.textContent).toContain("Couldn't load approval #4: store is busy");
	expect(container.textContent).not.toContain("no longer available");
	status = 200;
	const retry = [...container.querySelectorAll("button")].find((el) => el.textContent === "Try again");
	await act(async () => retry?.click());
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(container.textContent).toContain("Gardener");
	expect(container.textContent).toContain("Declined");
	status = 404;
	await act(async () => root?.render(withLive(<ApprovalCard token={null} kind="bot" id={4} key="missing" />)));
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	expect(container.textContent).toContain("Approval #4 is no longer available.");
	expect(paths.length).toBeGreaterThanOrEqual(3);
});
