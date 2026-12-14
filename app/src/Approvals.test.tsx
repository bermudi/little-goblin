// Approval decisions: a granted hook URL is revealed once and never
// refetchable, so the refresh that drops the settled card must wait for
// the operator's dismiss — a card that unmounts on the response takes
// the only copy of the URL with it. happy-dom mount, fetch faked at
// globalThis.fetch.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { withLive } from "./testkit.ts";
import { tzAbbrev } from "../../src/cron-words.ts";
import type { AppProgramProposal } from "../../src/http/app-wire.ts";
import type { AppActionRequest } from "../../src/http/app-wire.ts";
import { ApprovalCard, ApprovalsPanel, useApprovals } from "./Approvals.tsx";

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
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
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

test("a granted hook URL stays on screen until the operator dismisses it", async () => {
	let lists = 0;
	let decided = false;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/approvals") {
				lists++;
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
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<Page />)));
	const approve = cardButton("Approve");
	expect(approve).toBeDefined();
	await act(async () => approve?.click());
	// The settle is in, but the card holds: the reveal is the only copy
	// of the URL, so the refetch that would drop the row waits — the
	// panel still reads from the pre-decision list.
	expect(container.querySelector(".secret-reveal pre")?.textContent).toBe(
		"https://goblin.example/hooks/once",
	);
	expect(container.querySelector(".approval-card")).not.toBeNull();
	expect(lists).toBe(1);
	// A settled card's decide buttons are dead — a second click would
	// fire the deferred refresh and take the URL with it.
	expect(cardButton("Approve")?.hasAttribute("disabled")).toBe(true);
	const done = cardButton("Done");
	expect(done).toBeDefined();
	await act(async () => done?.click());
	expect(lists).toBe(2);
	expect(container.querySelector(".approval-card")).toBeNull();
	expect(container.textContent).toContain("No pending approvals.");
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
	expect(posted).toEqual({ action: "approve" });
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
	expect(posted).toEqual({ action: "decline" });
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
