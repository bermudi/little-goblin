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
let releaseHold: () => void = () => {};
let clipboardWrites: string[] = [];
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
	releaseHold = () => {};
	clipboardWrites = [];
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
			if (holdList !== null) return holdList.then(() => json(failList ? { error: "nope" } : handsState, failList ? 500 : 200));
			if (failList) return Promise.resolve(json({ error: "nope" }, 500));
			return Promise.resolve(json(handsState));
		}
		if (url === "/api/app/hands/code" && method === "POST") {
			codeCalls += 1;
			if (failCode) return Promise.resolve(json({ error: "code failed" }, 500));
			return Promise.resolve(
				json({
					command: "irm 'https://goblin.example/hand/install/CODE12345678901234' | iex",
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
				}),
			);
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

const waitFor = async (pred: () => boolean, label: string, tries = 120) => {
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
				{ id: "h1", name: "desk", os: "windows", online: true, user: "op" },
				{ id: "h2", name: "laptop", os: "windows", online: false, user: null },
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
		expect(container.textContent).toMatch(/Expires in \d+:\d{2}/);
		await click(buttonByText("Copy"));
		expect(clipboardWrites).toEqual([
			"irm 'https://goblin.example/hand/install/CODE12345678901234' | iex",
		]);
		expect(buttonByText("Copied")).toBeTruthy();
		await click(buttonByText("Close"));
		expect(container.textContent).not.toContain("irm 'https://goblin.example");
	});

	test("load failure offers retry and then shows the list", async () => {
		failList = true;
		await mount();
		await waitFor(() => container.textContent?.includes("Couldn't load computers") === true, "error");
		failList = false;
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op" }],
		};
		await click(buttonByText("Try again"));
		await waitFor(() => container.textContent?.includes("desk") === true, "list after retry");
	});

	test("remove asks for confirmation and only deletes after yes", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op" }],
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

	test("a new computer appears while the panel is open, polling stops when it closes", async () => {
		handsState = {
			configured: true,
			hands: [{ id: "h1", name: "desk", os: "windows", online: true, user: "op" }],
		};
		await mount();
		await waitFor(() => container.textContent?.includes("desk") === true, "list");
		await click(buttonByText("Add a computer"));
		await waitFor(() => container.textContent?.includes("irm 'https://goblin.example") === true, "panel");
		const before = listCalls;
		handsState = {
			configured: true,
			hands: [
				{ id: "h1", name: "desk", os: "windows", online: true, user: "op" },
				{ id: "h2", name: "newpc", os: "windows", online: true, user: "op2" },
			],
		};
		await waitFor(() => container.textContent?.includes("newpc") === true, "new hand appears", 150);
		expect(listCalls).toBeGreaterThan(before);
		await click(buttonByText("Close"));
		const afterClose = listCalls;
		await settle(1200);
		expect(listCalls).toBe(afterClose);
	}, 10_000);
});
