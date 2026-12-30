import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppHandsResponse } from "../../src/http/app-wire.ts";
import { sdkDomGlobals } from "./sdkDom.ts";
import { SettingsComputers } from "./SettingsComputers.tsx";
import type { SettingsCtx } from "./settingsKit.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: string[] = [];
let handsState: AppHandsResponse;
let listCalls = 0;
let codeCalls = 0;
let deletes: string[] = [];
let failList = false;
let failCode = false;
let holdList: Promise<void> | null = null;
let holdCode: Promise<void> | null = null;
let releaseHold: () => void = () => {};
let clipboardWrites: string[] = [];
let stopCalls: string[] = [];
let codeTtlMs = 600_000;
let visibility: "visible" | "hidden" = "visible";
const realFetch = globalThis.fetch;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

beforeEach(() => {
	win = new Window({ url: "http://localhost/app/settings" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	installed = [];
	handsState = { configured: true, hands: [] };
	listCalls = 0;
	codeCalls = 0;
	deletes = [];
	failList = false;
	failCode = false;
	holdList = null;
	holdCode = null;
	releaseHold = () => {};
	clipboardWrites = [];
	stopCalls = [];
	codeTtlMs = 600_000;
	visibility = "visible";
	Object.defineProperty(win.document, "visibilityState", {
		get: () => visibility,
		configurable: true,
	});
	Object.defineProperty(win.navigator, "clipboard", {
		value: {
			writeText: (text: string) => {
				clipboardWrites.push(text);
				return Promise.resolve();
			},
		},
		configurable: true,
	});
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		...sdkDomGlobals(win),
	] as const) {
		installed.push(name);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? "GET";
		if (url === "/api/app/hands" && method === "GET") {
			listCalls += 1;
			if (holdList !== null)
				return holdList.then(() =>
					json(failList ? { error: "nope" } : handsState, failList ? 500 : 200),
				);
			if (failList) return Promise.resolve(json({ error: "nope" }, 500));
			return Promise.resolve(json(handsState));
		}
		if (url === "/api/app/hands/code" && method === "POST") {
			codeCalls += 1;
			if (holdCode !== null) {
				return holdCode.then(() =>
					json({ command: "late", expiresAt: new Date(Date.now() + codeTtlMs).toISOString(), pairingId: "late" }),
				);
			}
			if (failCode) return Promise.resolve(json({ error: "code failed" }, 500));
			return Promise.resolve(
				json({
					command: "irm 'https://goblin.example/hand/install/CODE12345678901234' | iex",
					expiresAt: new Date(Date.now() + codeTtlMs).toISOString(),
					pairingId: `pair-${codeCalls}`,
				}),
			);
		}
		if (url.startsWith("/api/app/hands/") && url.endsWith("/screen") && method === "POST") {
			const id = decodeURIComponent(url.slice("/api/app/hands/".length, -"/screen".length));
			const body = JSON.parse(init?.body as string) as { sessionId: string; action: string };
			stopCalls.push(`${id}:${body.sessionId}:${body.action}`);
			return Promise.resolve(json({ ok: true, state: body.action === "stop" ? "ended" : "active" }));
		}
		if (url.startsWith("/api/app/hands/") && method === "DELETE") {
			const id = decodeURIComponent(url.slice("/api/app/hands/".length));
			deletes.push(id);
			return Promise.resolve(json({ ok: true }));
		}
		return Promise.reject(new Error(`unexpected request: ${method} ${url}`));
	}) as typeof fetch;
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	globalThis.fetch = realFetch;
	for (const name of installed) Reflect.deleteProperty(globalThis, name);
	installed = [];
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	await win.happyDOM.close();
});

const settle = async (ms = 30) => {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
};

const waitFor = async (pred: () => boolean, label: string, tries = 200) => {
	for (let i = 0; i < tries; i++) {
		if (pred()) return;
		await settle();
	}
	throw new Error(`timed out waiting for ${label}`);
};

const click = async (el: Element | null | undefined) => {
	expect(el).toBeTruthy();
	await act(async () => {
		el?.dispatchEvent(
			new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
		);
	});
	await settle();
};

const setVisibility = async (next: "visible" | "hidden") => {
	visibility = next;
	await act(async () => {
		win.document.dispatchEvent(new win.Event("visibilitychange"));
	});
	await settle();
};

const mount = async () => {
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<SettingsComputers ctx={{ token: null } as unknown as SettingsCtx} />,
		);
	});
};

const buttonByText = (text: string) =>
	[...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

describe("SettingsComputers", () => {
	test("shows loading, then listed hands with status and Windows user", async () => {
		holdList = new Promise<void>((resolve) => {
			releaseHold = resolve;
		});
		handsState = {
			configured: true,
			hands: [
				{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null },
				{ id: "h2", name: "laptop", os: "windows", online: false, user: null, connectedAt: null, pairingId: null },
			],
		};
		await mount();
		expect(container.textContent).toContain("Loading computers…");
		releaseHold();
		await waitFor(() => container.textContent?.includes("desk") === true, "hands list");
		expect(container.textContent).toContain("Online");
		expect(container.textContent).toContain("Windows user op");
		expect(container.textContent).toContain("Offline");
		expect(container.textContent).toContain("Windows user unknown");
		expect(container.querySelector('[aria-label="Remove desk"]')).not.toBeNull();
	});

	test("unconfigured names the hands config block", async () => {
		handsState = { configured: false, hands: [] };
		await mount();
		await waitFor(() => container.textContent?.includes("hands") === true, "unconfigured text");
		expect(container.textContent).toContain("`hands` block in goblin.json5");
		expect(buttonByText("Add a computer")).toBeUndefined();
	});

	test("empty state and the add panel copy the command with time left", async () => {
		await mount();
		await waitFor(() => container.textContent?.includes("No computers yet.") === true, "empty");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "command");
		expect(codeCalls).toBe(1);
		expect(container.textContent).toContain(
			"Paste this line into PowerShell on the other computer. You do not need to run it as administrator.",
		);
		expect(container.textContent).toMatch(/Expires in \d+:\d{2}/);
		await click(buttonByText("Copy"));
		expect(clipboardWrites).toEqual([
			"irm 'https://goblin.example/hand/install/CODE12345678901234' | iex",
		]);
		expect(buttonByText("Copied")).toBeTruthy();
		await click(buttonByText("Close"));
		expect(container.textContent).not.toContain("irm 'https://goblin.example");
	});

	test("code expiry hides the command and Copy and offers New code", async () => {
		codeTtlMs = -1000;
		await mount();
		await waitFor(() => container.textContent?.includes("No computers yet.") === true, "empty");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("Code expired.") === true, "expired");
		expect(container.querySelector(".hand-command")).toBeNull();
		expect(buttonByText("Copy")).toBeUndefined();
		expect(buttonByText("New code")).toBeTruthy();
		codeTtlMs = 600_000;
		await click(buttonByText("New code"));
		await waitFor(() => container.querySelector(".hand-command") !== null, "new command");
		expect(codeCalls).toBe(2);
		expect(buttonByText("Copy")).toBeTruthy();
		expect(container.textContent).toContain("Expires in");
	});

	test("closing the panel drops a code that arrives later", async () => {
		codeTtlMs = -1000;
		await mount();
		await waitFor(() => container.textContent?.includes("No computers yet.") === true, "empty");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("Code expired.") === true, "expired");
		codeTtlMs = 600_000;
		let release = () => {};
		holdCode = new Promise<void>((resolve) => {
			release = resolve;
		});
		await click(buttonByText("New code"));
		await click(buttonByText("Close"));
		await act(async () => release());
		await settle();
		expect(codeCalls).toBe(2);
		expect(container.querySelector(".hand-panel")).toBeNull();
		expect(buttonByText("Add a computer")).toBeTruthy();
	});

	test("a failed refresh keeps the rows and says they may be old", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		failList = true;
		await waitFor(() => container.textContent?.includes("it may be old") === true, "stale warning", 400);
		expect(container.textContent).toContain("desk");
		failList = false;
		await click(buttonByText("Try again"));
		await waitFor(() => container.textContent?.includes("it may be old") !== true, "warning cleared");
	}, 20_000);

	test("load failure offers retry and then shows the list", async () => {
		failList = true;
		await mount();
		await waitFor(() => container.textContent?.includes("Couldn't load computers") === true, "error");
		failList = false;
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await click(buttonByText("Try again"));
		await waitFor(() => container.textContent?.includes("desk") === true, "list after retry");
	});

	test("remove asks for confirmation and only deletes after yes", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(container.querySelector('[aria-label="Remove desk"]'));
		expect(container.textContent).toContain("Remove desk from Goblin?");
		await click(container.querySelector(".confirm-cancel"));
		expect(deletes).toEqual([]);
		expect(container.textContent).toContain("desk");
		await click(container.querySelector('[aria-label="Remove desk"]'));
		await click(container.querySelector(".confirm-ok"));
		await waitFor(() => deletes.length === 1, "delete call");
		expect(deletes).toEqual(["h1"]);
		await waitFor(() => container.textContent?.includes("desk") !== true, "row removed");
	});

	test("a list asked for before the removal does not bring the row back", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		let release = () => {};
		holdList = new Promise((resolve) => {
			release = () => resolve();
		});
		const before = listCalls;
		await setVisibility("hidden");
		await setVisibility("visible");
		await waitFor(() => listCalls > before, "held poll");
		await click(container.querySelector('[aria-label="Remove desk"]'));
		await click(container.querySelector(".confirm-ok"));
		await waitFor(() => container.textContent?.includes("desk") !== true, "row removed");
		release();
		await settle(60);
		expect(container.textContent).not.toContain("desk");
	});

	test("a new computer appearing while the panel is open closes it and shows connected", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "panel");
		const before = listCalls;
		handsState = {
			configured: true,
			hands: [
				{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null },
				{ id: "h2", name: "newpc", os: "windows", online: true, user: "op2", connectedAt: "c2", pairingId: "pair-1" },
			],
		};
		await waitFor(() => container.textContent?.includes("newpc is connected.") === true, "connected", 150);
		expect(container.textContent).toContain("newpc");
		expect(container.textContent).not.toContain("irm 'https://goblin.example");
		expect(container.textContent).not.toContain("Expires in");
		expect(buttonByText("Copy")).toBeUndefined();
		expect(buttonByText("Add a computer")).toBeTruthy();
		expect(listCalls).toBeGreaterThan(before);
	}, 10_000);

	test("another computer that reconnects leaves the panel open", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: false, user: null, connectedAt: null, pairingId: "pair-0" }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "panel");
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: "pair-0" }],
		};
		await waitFor(() => container.textContent?.includes("Online") === true, "reconnected", 150);
		expect(container.textContent).toContain("irm 'https://goblin.example");
		expect(container.textContent).not.toContain("is connected.");
	}, 15_000);

	test("a re-paired hand that reconnects between polls closes the panel with connected", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "panel");
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c2", pairingId: "pair-1" }],
		};
		await waitFor(() => container.textContent?.includes("desk is connected.") === true, "re-paired connected", 150);
		expect(container.textContent).not.toContain("Expires in");
		expect(buttonByText("Copy")).toBeUndefined();
	}, 15_000);

	test("a hand using the screen shows Stop on its row", async () => {
		handsState = {
			configured: true,
			hands: [
				{
					id: "h1",
					name: "desk",
					os: "windows",
					online: true,
					user: "op",
					connectedAt: "c1",
					pairingId: null,
					screen: { sessionId: "s1", state: "active", cause: null },
				},
			],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("Goblin is using the screen") === true, "screen row");
		const stop = container.querySelector('[aria-label="Stop using the screen on desk"]');
		expect(stop).not.toBeNull();
		await click(stop);
		expect(stopCalls).toEqual(["h1:s1:stop"]);
		await waitFor(() => container.textContent?.includes("Goblin is using the screen") !== true, "screen cleared");
	});

	test("polls every 5s while visible, every 2s with the panel open, and pauses when hidden", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		const initial = listCalls;
		await settle(5300);
		expect(listCalls).toBe(initial + 1);
		await click(buttonByText("Add a computer"));
		const beforeOpen = listCalls;
		await settle(2300);
		expect(listCalls).toBe(beforeOpen + 1);
		await setVisibility("hidden");
		const beforeHidden = listCalls;
		await settle(5300);
		expect(listCalls).toBe(beforeHidden);
		await setVisibility("visible");
		expect(listCalls).toBe(beforeHidden + 1);
	}, 30_000);

	test("held poll request does not overlap the next interval", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op", connectedAt: "c1", pairingId: null }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "panel");
		const before = listCalls;
		let release = () => {};
		holdList = new Promise<void>((resolve) => {
			release = resolve;
		});
		await waitFor(() => listCalls === before + 1, "held poll started", 120);
		await settle(2300);
		expect(listCalls).toBe(before + 1);
		release();
		holdList = null;
		await waitFor(() => listCalls === before + 2, "next poll after release", 120);
	}, 15_000);
});
