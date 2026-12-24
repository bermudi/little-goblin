import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { AttentionView } from "./AttentionView.tsx";
import type {
	AppApprovalsResponse,
	AppAttentionResponse,
} from "../../src/http/app-wire.ts";
import type { MemoryStatusResponse, SkillsResponse } from "../../src/http/operator-wire.ts";
import { withLive } from "./testkit.ts";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/" });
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

type Seen = { method: string; path: string; body: unknown };

function stubFetch(routes: Record<string, unknown>, seen: Seen[] = []) {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const path = String(input);
			const method = init?.method ?? "GET";
			seen.push({
				method,
				path,
				body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			});
			if (method === "POST" && path === "/api/app/memory/blocked")
				return Response.json({ ok: true, action: "retry", affected: 3 });
			if (path in routes) {
				const route = routes[path];
				return route instanceof Response ? route : Response.json(route);
			}
			return Response.json({ error: "not stubbed" }, { status: 404 });
		},
		{ preconnect: realFetch.preconnect },
	);
	return seen;
}

async function mount(onPage: (p: string) => void = () => {}) {
	root = createRoot(container);
	await act(async () =>
		root?.render(withLive(<AttentionView token={null} onPage={onPage} onConversation={() => {}} />)),
	);
}

const noSkills: SkillsResponse = { skills: [], proposed: [] } as unknown as SkillsResponse;
const noApprovals: AppApprovalsResponse = { programs: [], bots: [], mail: [], actions: [], serverTimeZone: "UTC" };

test("Attention has no work feed", async () => {
	const seen = stubFetch({
		"/api/app/attention": { items: [], unavailable: [] } satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	expect(container.textContent).toContain("All clear");
	expect(container.querySelector('section[aria-label="Work in progress"]')).toBeNull();
	expect(seen.map((r) => r.path)).not.toContain("/api/app/responsibilities");
});

const memoryItem = (error: string, count: number): AppAttentionResponse["items"][number] => ({
	id: `memory-blocked:${error}`,
	kind: "memory-blocked",
	title: `Memory can't save ${count} exchanges`,
	detail: error,
	createdAt: "2026-10-01T00:00:00.000Z",
	conversationId: null,
	target: { kind: "page", page: "memory" },
	memory: {
		error,
		count,
		conversations: [
			{ conversationId: "app/a", name: "Garden notes", count },
			{ conversationId: null, name: null, count: 0 },
		],
		fix: "Update the key, restart memory, then try again.",
	},
});

test("each memory cause is one card with the real error, conversations by name and a fix", async () => {
	stubFetch({
		"/api/app/attention": {
			items: [memoryItem("HTTP 401", 3), memoryItem("HTTP 500", 1)],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	const text = container.textContent ?? "";
	expect(text).toContain("2 things are broken.");
	expect(container.querySelectorAll("article.attn-problem")).toHaveLength(2);
	expect(text).toContain("HTTP 401");
	expect(text).toContain("Garden notes");
	expect(text).toContain("Update the key, restart memory, then try again.");
	expect(text).toContain("If you wait:");
	expect(text).not.toContain("Nothing needs you.");
});

test("each section lists the newest first and undated items last", async () => {
	type Item = AppAttentionResponse["items"][number];
	const dated = (kind: Item["kind"], title: string, createdAt: string | null): Item => ({
		id: `${kind}:${title}`,
		kind,
		title,
		detail: title,
		createdAt,
		conversationId: null,
		target: { kind: "page", page: "skills" },
	});
	const kinds = ["skill-proposal", "ask"] as const;
	stubFetch({
		"/api/app/attention": {
			items: [
				...kinds.flatMap((kind) => [
					dated(kind, "undated", null),
					dated(kind, "ancient", "1960-01-01T00:00:00Z"),
					dated(kind, "oldest", "2026-11-01T00:00:00Z"),
					dated(kind, "newest", "2026-11-03T00:00:00Z"),
					dated(kind, "middle", "2026-11-02T00:00:00Z"),
				]),
				{ ...memoryItem("older cause", 1), createdAt: "2026-11-01T00:00:00Z" },
				{ ...memoryItem("newer cause", 1), createdAt: "2026-11-02T00:00:00Z" },
			],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	const texts = (section: string, selector: string) =>
		[...container.querySelectorAll(`section[aria-label="${section}"] ${selector}`)].map((el) => el.textContent);
	expect(texts("Your decisions", "h3")).toEqual(["newest", "middle", "oldest", "ancient", "undated"]);
	expect(texts("Needs you", "h3")).toEqual(["newest", "middle", "oldest", "ancient", "undated"]);
	expect(texts("Broken", ".attn-error")).toEqual(["newer cause", "older cause"]);
});

test("Try again retries only that cause; Drop them asks first", async () => {
	const seen = stubFetch({
		"/api/app/attention": {
			items: [memoryItem("HTTP 401", 3)],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
		"/api/app/memory/status": { retry: null },
	});
	let page = "";
	await mount((p) => {
		page = p;
	});
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label);
	await act(async () => button("Drop them")?.click());
	expect(container.textContent).toContain("Memory will never save them.");
	expect(seen.some((r) => r.method === "POST")).toBe(false);
	await act(async () => button("Keep them")?.click());
	await act(async () => button("Open the Memory page")?.click());
	expect(page).toBe("memory");
	await act(async () => button("Try again")?.click());
	const post = seen.find((r) => r.method === "POST");
	expect(post?.body).toEqual({ action: "retry", error: "HTTP 401" });
});

test("a failed retry status read is shown and clears when polling recovers", async () => {
	const recoveringStatus: MemoryStatusResponse = {
		state: "healthy",
		detail: "",
		deleting: 0,
		completed: 3,
		blocked: 0,
		dismissed: 0,
		queued: 2,
		lastRecallAt: null,
		lastRecallOk: true,
		topicNote: null,
		blockedDetail: [],
		lastSaveAt: null,
		blockedConversations: [],
		blockedCauses: [],
		outageSince: null,
		retry: {
			startedAt: "2026-11-18T00:00:00Z",
			done: 1,
			queued: 2,
			failed: 0,
			conversations: [
				{ conversationId: "app/a", name: "Garden notes", done: 1, queued: 2, failed: 0 },
			],
		},
	};
	const statuses: Response[] = [
		Response.json({ error: "service unavailable" }, { status: 503 }),
		Response.json(recoveringStatus),
	];
	const seen = stubFetch({
		"/api/app/attention": {
			items: [memoryItem("HTTP 401", 3)],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	let retryTick: (() => void) | null = null;
	globalThis.setInterval = ((handler: TimerHandler, delay?: number) => {
		if (delay === 2_000 && typeof handler === "function") retryTick = handler as () => void;
		return 1 as unknown as ReturnType<typeof setInterval>;
	}) as unknown as typeof setInterval;
	globalThis.clearInterval = (() => {}) as typeof clearInterval;
	const realFetchForStatus = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input) === "/api/app/memory/status") return statuses.shift()!;
			return realFetchForStatus(input, init);
		},
		{ preconnect: realFetch.preconnect },
	);
	try {
		await mount();
		await act(async () =>
			[...container.querySelectorAll("button")]
				.find((b) => b.textContent === "Try again")
				?.click(),
		);
		expect(container.textContent).toContain("service unavailable");
		expect(retryTick).not.toBeNull();
		await act(async () => retryTick?.());
		expect(container.textContent).toContain("Saving 3 retried exchanges");
		expect(container.textContent).toContain("Garden notes");
		expect(container.textContent).not.toContain("service unavailable");
		expect(seen.some((r) => r.path === "/api/app/attention")).toBe(true);
	} finally {
		await act(async () => root?.unmount());
		root = null;
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
	}
});

test("a program approval shows its changes open and approves from the card", async () => {
	const seen = stubFetch({
		"/api/app/attention": {
			items: [
				{
					id: "program-approval:7",
					kind: "program-approval",
					title: "Program update — garden-care",
					detail: "needs approval",
					createdAt: "2026-11-05T00:00:00.000Z",
					conversationId: null,
					target: { kind: "page", page: "programs" },
				},
			],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": {
			programs: [
				{
					id: 7,
					kind: "update",
					targetId: 2,
					target: "app/chat-01",
					state: "pending",
					createdAt: "2026-11-05T00:00:00.000Z",
					decidedAt: null,
					decidedBy: null,
					activatedId: null,
					candidate: {
						name: "garden-care",
						charter: "check frost",
						cron: "35 10 * * *",
						maxLatenessMinutes: 60,
						hook: false,
						mailFilter: null,
						runMode: "chat",
					},
					changes: [
						{
							field: "charter",
							label: "Instructions",
							before: "",
							after: "",
							lines: [
								{ op: "del", text: "check frost at nine" },
								{ op: "add", text: "check frost at ten" },
							],
						},
					],
				},
			],
			mail: [],
			bots: [],
			actions: [],
			serverTimeZone: "UTC",
		} satisfies AppApprovalsResponse,
		"/api/app/approvals/program/7": { status: "activated", message: "ok" },
	});
	await mount();
	const text = container.textContent ?? "";
	expect(text).toContain("1 decision waits for you.");
	expect(text).toContain("Your decisions");
	expect(text).toContain("check frost at ten");
	expect(text).toContain("Program “garden-care” — update");
	expect(text).not.toContain("Program proposal #7");
	expect(text).toContain("If you wait:");
	// The wait line reads inside the decision card, not under it.
	const card = container.querySelector(".approval-card");
	expect(card?.querySelector(".attn-wait")).not.toBeNull();
	const approve = [...container.querySelectorAll("button")].find(
		(b) => b.textContent === "Approve",
	);
	expect(approve).toBeTruthy();
	await act(async () => approve?.click());
	expect(seen.some((r) => r.method === "POST" && r.path.includes("/approvals/"))).toBe(true);
});

test("other items keep an Open action", async () => {
	stubFetch({
		"/api/app/attention": {
			items: [
				{
					id: "delegation-input:3",
					kind: "delegation-input",
					title: "Delegation needs input — worker",
					detail: "finish the report",
					createdAt: "2026-11-05T00:00:00.000Z",
					conversationId: "app/chat-01",
					target: { kind: "conversation", conversationId: "app/chat-01" },
				},
			],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	expect(container.textContent).toContain("1 item needs a look.");
	expect(
		[...container.querySelectorAll("button")].some((b) => b.textContent === "Open conversation"),
	).toBe(true);
});

test("sources that are off are named in plain words", async () => {
	stubFetch({
		"/api/app/attention": { items: [], unavailable: ["memory", "delegations"] } satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	expect(container.textContent).toContain("Turned off, so not checked: memory, delegations.");
});

test("a card's age counts minutes and uses the singular", async () => {
	const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
	const ask = (id: number, createdAt: string) => ({
		id: `ask:${id}`,
		kind: "ask" as const,
		title: `Asks: ${id}`,
		detail: "Waiting for your answer",
		createdAt,
		conversationId: "app/chat-01",
		target: { kind: "conversation" as const, conversationId: "app/chat-01" },
	});
	stubFetch({
		"/api/app/attention": {
			items: [ask(1, ago(5_000)), ask(2, ago(22 * 60_000 + 5_000)), ask(3, ago(3_600_000 + 5_000))],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
	});
	await mount();
	expect([...container.querySelectorAll(".attn-age")].map((e) => e.textContent)).toEqual([
		"just now",
		"22 minutes",
		"1 hour",
	]);
});

test("an exchange that fails again at once can be retried again", async () => {
	const seen = stubFetch({
		"/api/app/attention": {
			items: [memoryItem("HTTP 401", 3)],
			unavailable: [],
		} satisfies AppAttentionResponse,
		"/api/app/skills": noSkills,
		"/api/app/approvals": noApprovals,
		"/api/app/memory/status": { retry: null },
	});
	await mount();
	const retry = () =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === "Try again" || b.textContent === "Requeueing…")!;
	await act(async () => retry().click());
	await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	expect(retry().textContent).toBe("Try again");
	expect(retry().disabled).toBe(false);
	await act(async () => retry().click());
	expect(seen.filter((r) => r.method === "POST")).toHaveLength(2);
});
