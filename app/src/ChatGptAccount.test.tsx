import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ChatGptStatus } from "../../src/http/operator-wire.ts";
import { ChatGptAccount } from "./ChatGptAccount.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

// The card over a faked fetch: each test scripts the accounts/chatgpt
// responses; calls are recorded to assert DELETE on Cancel and the
// status transitions that drive onSignedIn.

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let statusQueue: ChatGptStatus[] = [];
let calls: { method: string; url: string }[] = [];
let signedInCalls = 0;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

const st = (over: Partial<ChatGptStatus>): ChatGptStatus => ({
	state: "signed-out",
	source: null,
	email: null,
	plan: null,
	pending: null,
	error: null,
	pinned: false,
	...over,
});

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/settings" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	statusQueue = [];
	calls = [];
	signedInCalls = 0;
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
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		calls.push({ method: init?.method ?? "GET", url });
		const next = statusQueue.length > 1 ? statusQueue.shift()! : statusQueue[0];
		if (next === undefined) return Promise.reject(new Error("no scripted status"));
		return Promise.resolve(
			new Response(JSON.stringify(next), {
				headers: { "content-type": "application/json" },
			}),
		);
	}) as typeof fetch;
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

const settle = async (ms = 30) => {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
};
const waitFor = async (pred: () => boolean, label: string) => {
	for (let i = 0; i < 200; i++) {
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
const mountCard = async () => {
	root = createRoot(container);
	await act(async () => {
		root?.render(<ChatGptAccount token={null} onSignedIn={() => signedInCalls++} />);
	});
	await waitFor(() => !container.textContent?.includes("Loading"), "card load");
};
const button = (text: string) =>
	[...container.querySelectorAll("button")].find((b) => b.textContent === text);

describe("ChatGptAccount", () => {
	test("signed-out shows the sign-in call to action", async () => {
		statusQueue = [st({})];
		await mountCard();
		expect(container.textContent).toContain("Not signed in.");
		expect(button("Sign in with ChatGPT")).toBeTruthy();
	});

	test("an error status renders the message", async () => {
		statusQueue = [st({ state: "error", error: "the auth file is unreadable" })];
		await mountCard();
		expect(container.textContent).toContain("the auth file is unreadable");
	});

	test("signed-in via goblin shows email, plan, and Sign out", async () => {
		statusQueue = [
			st({ state: "signed-in", source: "goblin", email: "op@example.test", plan: "pro" }),
		];
		await mountCard();
		expect(container.textContent).toContain("Signed in as op@example.test");
		expect(container.textContent).toContain("pro");
		expect(button("Sign out")).toBeTruthy();
	});

	test("signed-in via codex-cli explains the shared login", async () => {
		statusQueue = [st({ state: "signed-in", source: "codex-cli", email: "cli@example.test" })];
		await mountCard();
		expect(container.textContent).toContain("Using your Codex CLI login");
		expect(container.textContent).toContain("terminal's codex stays untouched");
		expect(button("Sign in with ChatGPT")).toBeTruthy();
	});

	test("a pinned auth file is read-only", async () => {
		statusQueue = [st({ state: "signed-in", source: "custom", pinned: true })];
		await mountCard();
		expect(container.textContent).toContain("auth file set in goblin.json5");
		expect(container.querySelector("button")).toBeNull();
	});

	test("pending shows the code, expiry, and Cancel hits DELETE", async () => {
		statusQueue = [
			st({
				state: "pending",
				pending: {
					userCode: "ABCD-EFGH",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
		];
		await mountCard();
		expect(container.textContent).toContain("ABCD-EFGH");
		expect(container.textContent).toContain("Expires in");
		await click(button("Cancel"));
		expect(calls.some((c) => c.method === "DELETE")).toBe(true);
	});

	test("a pending → signed-in transition fires onSignedIn once", async () => {
		// First response pending; every poll after resolves signed-in.
		statusQueue = [
			st({
				state: "pending",
				pending: {
					userCode: "WXYZ-1234",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
			st({ state: "signed-in", source: "goblin", email: "new@example.test" }),
		];
		await mountCard();
		// The 3s poll interval flips the state — the callback must fire
		// exactly once, then polling stops.
		await waitFor(() => signedInCalls === 1, "the signed-in callback");
		expect(container.textContent).toContain("Signed in as new@example.test");
	});

	test("parent rerenders with a fresh onSignedIn don't restart the poll", async () => {
		statusQueue = [
			st({
				state: "pending",
				pending: {
					userCode: "RTRY-9999",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
		];
		await mountCard();
		expect(container.textContent).toContain("RTRY-9999");
		const loadCalls = calls.filter((c) => c.method === "GET").length;
		// SettingsView rebuilds ctx — so this callback — on every render
		// (each keystroke, autosave, status refresh). The poll must not
		// refetch per render: a dep there also keeps clearing the 3s
		// interval, freezing the pairing countdown.
		for (let i = 0; i < 5; i++) {
			await act(async () => {
				root?.render(<ChatGptAccount token={null} onSignedIn={() => signedInCalls++} />);
			});
			await settle(50);
		}
		expect(calls.filter((c) => c.method === "GET").length).toBe(loadCalls);
	});

	test("a pending → signed-in+error transition shows the failure and never fires onSignedIn", async () => {
		// Fallback CLI creds report signed-in even though the requested
		// pairing failed — not a completion, and the error stays visible.
		statusQueue = [
			st({
				state: "pending",
				pending: {
					userCode: "WXYZ-1234",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
			st({
				state: "signed-in",
				source: "codex-cli",
				email: "cli@example.test",
				error: "device login request failed: HTTP 500",
			}),
		];
		await mountCard();
		await waitFor(() => container.textContent?.includes("HTTP 500") ?? false, "the failure line");
		expect(signedInCalls).toBe(0);
		expect(container.textContent).toContain("Using your Codex CLI login");
	});

	test("starting sign-in from signed-out starts polling without a parent rerender", async () => {
		statusQueue = [
			st({}),
			st({
				state: "pending",
				pending: {
					userCode: "WXYZ-1234",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
			st({ state: "signed-in", source: "goblin", email: "new@example.test" }),
		];
		await mountCard();
		await click(button("Sign in with ChatGPT"));
		expect(container.textContent).toContain("WXYZ-1234");
		await waitFor(() => signedInCalls === 1, "action-started login completion");
		expect(container.textContent).toContain("Signed in as new@example.test");
		const completedCalls = calls.length;
		await settle(3100);
		expect(calls).toHaveLength(completedCalls);
		expect(signedInCalls).toBe(1);
	}, 10_000);

	test("sign out POSTs logout and shows signed-out", async () => {
		statusQueue = [st({ state: "signed-in", source: "goblin", email: "op@example.test" }), st({})];
		await mountCard();
		await click(button("Sign out"));
		await click(container.querySelector(".confirm-ok"));
		expect(calls.some((c) => c.method === "POST" && c.url.includes("/logout"))).toBe(true);
		await waitFor(
			() => container.textContent?.includes("Not signed in") ?? false,
			"signed-out state",
		);
	});

	test("one missed poll stops being reported once the next one answers", async () => {
		statusQueue = [
			st({
				state: "pending",
				pending: {
					userCode: "MISS-0001",
					verificationUrl: "https://auth.openai.com/codex/device",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				},
			}),
		];
		const realInterval = globalThis.setInterval;
		let tick = () => {};
		globalThis.setInterval = ((run: () => void) => {
			tick = run;
			return 0;
		}) as unknown as typeof setInterval;
		try {
			await mountCard();
		} finally {
			globalThis.setInterval = realInterval;
		}
		const answering = globalThis.fetch;
		globalThis.fetch = (() => Promise.reject(new TypeError("network down"))) as unknown as typeof fetch;
		await act(async () => tick());
		await waitFor(() => container.textContent?.includes("Can't reach goblin") === true, "the missed poll");
		globalThis.fetch = answering;
		await act(async () => tick());
		await settle();
		expect(container.textContent).not.toContain("Can't reach goblin");
		expect(container.textContent).toContain("MISS-0001");
	});

	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const pairing = (expiresAt: string) =>
		st({ state: "pending", pending: { userCode: "PAIR-0001", verificationUrl: "https://auth.openai.com/codex/device", expiresAt } });

	test("opening the card already signed in does not report a new sign-in", async () => {
		statusQueue = [st({ state: "signed-in", source: "goblin", email: "op@example.test" })];
		await mountCard();
		expect(container.textContent).toContain("Signed in as op@example.test");
		expect(signedInCalls).toBe(0);
	});

	test("a failed read offers a retry that reads again", async () => {
		const answering = globalThis.fetch;
		globalThis.fetch = (() => Promise.reject(new TypeError("network down"))) as unknown as typeof fetch;
		root = createRoot(container);
		await act(async () => {
			root?.render(<ChatGptAccount token={null} />);
		});
		await settle();
		expect(container.textContent).not.toContain("Not signed in");
		statusQueue = [st({})];
		globalThis.fetch = answering;
		await click(button("Try again"));
		expect(container.textContent).toContain("Not signed in");
	});

	test("a sign-in in flight cannot be started again, and a refused one says why and can be retried", async () => {
		statusQueue = [st({})];
		await mountCard();
		const posts: ((response: Response) => void)[] = [];
		const answering = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			init?.method === "POST"
				? new Promise<Response>((resolve) => {
						posts.push(resolve);
					})
				: answering(input, init)) as typeof fetch;
		await click(button("Sign in with ChatGPT"));
		expect((button("Sign in with ChatGPT") as HTMLButtonElement).disabled).toBe(true);
		await click(button("Sign in with ChatGPT"));
		expect(posts).toHaveLength(1);
		await act(async () => posts[0]!(json({ error: "OpenAI refused the pairing" }, 502)));
		await settle();
		expect(container.querySelector(".err-inline")?.textContent).toBe("OpenAI refused the pairing");
		expect((button("Sign in with ChatGPT") as HTMLButtonElement).disabled).toBe(false);
	});

	test("Cancel on the sign-out question keeps the account signed in", async () => {
		statusQueue = [st({ state: "signed-in", source: "goblin", email: "op@example.test" })];
		await mountCard();
		await click(button("Sign out"));
		await click(container.querySelector(".confirm-cancel"));
		expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
		expect(container.textContent).toContain("Signed in as op@example.test");
	});

	test("the pairing code counts down in minutes and seconds, then says it has expired", async () => {
		const realNow = Date.now;
		Date.now = () => 1_000_000;
		try {
			statusQueue = [pairing(new Date(1_000_000 + 65_000).toISOString())];
			await mountCard();
			expect(container.textContent).toContain("Expires in 1:05");
			await act(async () => root?.unmount());
			statusQueue = [pairing(new Date(1_000_000 - 1000).toISOString())];
			await mountCard();
			expect(container.textContent).toContain("Pairing code expired");
			expect(container.textContent).not.toContain("Expires in");
		} finally {
			Date.now = realNow;
		}
	});
});
