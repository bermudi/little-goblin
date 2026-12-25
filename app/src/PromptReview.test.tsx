import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppPromptInputsResponse } from "../../src/http/app-wire.ts";
import { PromptReview } from "./PromptReview.tsx";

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
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
		["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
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

const input = (text: string): AppPromptInputsResponse => ({
	inputs: [{
		key: "/workspace/USER.md",
		label: "USER.md",
		group: "Goblin",
		text,
		sha256: text === "version 1" ? "1".repeat(64) : "2".repeat(64),
		trust: text === "version 1" ? "untrusted" : "trusted",
		origins: ["unknown"],
	}],
	allTrusted: text !== "version 1",
});

test("trust posts the shown key and hash, then refreshes the list", async () => {
	const calls: Array<{ path: string; init?: RequestInit }> = [];
	globalThis.fetch = Object.assign(async (request: string | URL | Request, init?: RequestInit) => {
		const path = new URL(request instanceof Request ? request.url : String(request), "http://localhost").pathname;
		calls.push({ path, ...(init === undefined ? {} : { init }) });
		return path === "/api/app/prompt-inputs/trust"
			? Response.json({ status: "trusted" })
			: Response.json(input(calls.filter((call) => call.path === "/api/app/prompt-inputs").length === 1 ? "version 1" : "version 2"));
	}, { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	const button = [...container.querySelectorAll("button")].find((node) => node.textContent === "Trust this version");
	expect(button).toBeDefined();
	await act(async () => button?.click());
	const post = calls.find((call) => call.path === "/api/app/prompt-inputs/trust")!;
	expect(post.init?.method).toBe("POST");
	expect(JSON.parse(String(post.init?.body))).toEqual({ key: "/workspace/USER.md", sha256: "1".repeat(64) });
	expect(calls.filter((call) => call.path === "/api/app/prompt-inputs")).toHaveLength(2);
	expect(container.textContent).toContain("Trusted");
});

test("a stale trust response shows the changed-file message and refreshes the text", async () => {
	let gets = 0;
	globalThis.fetch = Object.assign(async (request: string | URL | Request) => {
		const path = new URL(request instanceof Request ? request.url : String(request), "http://localhost").pathname;
		if (path === "/api/app/prompt-inputs/trust") {
			return Response.json({ error: "changed" }, { status: 409 });
		}
		gets++;
		return Response.json(input(gets === 1 ? "version 1" : "version 2"));
	}, { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	const button = [...container.querySelectorAll("button")].find((node) => node.textContent === "Trust this version");
	await act(async () => button?.click());
	expect(container.textContent).toContain("This file changed since you opened it. Review the new version.");
	const disclosure = [...container.querySelectorAll("button")].find((node) => node.textContent === "Show exact text");
	const names = [...container.querySelectorAll("button")].filter((node) => node.textContent === "Show exact text").map((node) => node.getAttribute("aria-label"));
	expect(new Set(names).size).toBe(names.length);
	expect(names.every((name) => name?.startsWith("Show exact text of ") === true)).toBe(true);
	await act(async () => disclosure?.click());
	expect(container.querySelector("pre")?.textContent).toBe("version 2");
	expect(gets).toBe(2);
});

test("Agent types keeps an accessible section name", async () => {
	globalThis.fetch = Object.assign(async () => Response.json({
		inputs: [{
			key: "/agents/custom.md",
			label: "custom agent type",
			group: "Agent types",
			text: "prompt",
			sha256: "a".repeat(64),
			trust: "untrusted",
			origins: ["unknown"],
		}],
		allTrusted: false,
	}), { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	const section = container.querySelector("section[aria-labelledby]");
	expect(section).toBeDefined();
	const headingId = section?.getAttribute("aria-labelledby");
	expect(headingId).toBeTruthy();
	expect(win.document.getElementById(headingId!)?.textContent).toBe("Agent types");
});

test("a failed refresh after a conflict keeps the refresh error", async () => {
	let gets = 0;
	globalThis.fetch = Object.assign(async (request: string | URL | Request) => {
		const path = new URL(request instanceof Request ? request.url : String(request), "http://localhost").pathname;
		if (path === "/api/app/prompt-inputs/trust") return Response.json({ error: "changed" }, { status: 409 });
		gets++;
		return gets === 1
			? Response.json(input("version 1"))
			: Response.json({ error: "offline" }, { status: 500 });
	}, { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	const button = [...container.querySelectorAll("button")].find((node) => node.textContent === "Trust this version");
	await act(async () => button?.click());
	expect(container.textContent).toContain("This file changed since you opened it. Review the new version.");
	expect(container.textContent).toContain("offline");
});

test.each([404, 410, 422])("a stale trust refusal with status %i refreshes and keeps retry visible", async (status) => {
	let gets = 0;
	globalThis.fetch = Object.assign(async (request: string | URL | Request) => {
		const path = new URL(request instanceof Request ? request.url : String(request), "http://localhost").pathname;
		if (path === "/api/app/prompt-inputs/trust") {
			return Response.json({ error: "refused" }, { status });
		}
		gets++;
		return Response.json(input(gets === 1 ? "version 1" : "version 2"));
	}, { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	const trustButton = [...container.querySelectorAll("button")].find((node) => node.textContent === "Trust this version");
	await act(async () => trustButton?.click());
	expect(gets).toBe(2);
	expect(container.textContent).toContain(status === 422 ? "can't be trusted right now" : "no longer available");
	const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again");
	expect(retry).toBeDefined();
	await act(async () => retry?.click());
	expect(gets).toBe(3);
});

const item = (label: string, extra: Partial<AppPromptInputsResponse["inputs"][number]> = {}) => ({
	key: `/workspace/${label}`, label, group: "Goblin", text: "body", sha256: "a".repeat(64),
	trust: "untrusted" as const, origins: ["unknown" as const], ...extra,
});
const buttons = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === label);

test("only untrusted files that can be read are offered for trust, and only untrusted ones are counted", async () => {
	const counts: number[] = [];
	globalThis.fetch = Object.assign(async () => Response.json({
		inputs: [item("DONE.md", { trust: "trusted" }), item("NEW.md"), item("BROKEN.md", { text: null, sha256: null })],
		allTrusted: false,
	}), { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} onCountChange={(count) => counts.push(count)} />));
	expect(counts).toEqual([2]);
	expect(container.querySelector(".prompt-review-count")?.textContent).toBe("2 inputs not trusted");
	const offered = [...container.querySelectorAll(".prompt-review-item")]
		.filter((node) => node.textContent?.includes("Trust this version"))
		.map((node) => node.querySelector("h4")?.textContent);
	expect(offered).toEqual(["NEW.md"]);
	expect(container.querySelectorAll(".prompt-review-item")[2]?.textContent).toContain("Can't read this file");
});

test("one trust runs at a time, and a failed one says why and can be tried again", async () => {
	const posts: unknown[] = [];
	const gate = Promise.withResolvers<Response>();
	globalThis.fetch = Object.assign(async (request: string | URL | Request, init?: RequestInit) => {
		const path = new URL(request instanceof Request ? request.url : String(request), "http://localhost").pathname;
		if (path !== "/api/app/prompt-inputs/trust") return Response.json({ inputs: [item("A.md"), item("B.md")], allTrusted: false });
		posts.push(JSON.parse(String(init?.body)));
		return gate.promise;
	}, { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	await act(async () => buttons("Trust this version")[0]?.click());
	const other = buttons("Trust this version")[0]!;
	expect(other.disabled).toBe(true);
	await act(async () => other.click());
	expect(posts).toHaveLength(1);
	await act(async () => gate.resolve(Response.json({ error: "disk full" }, { status: 500 })));
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("disk full");
	expect(buttons("Trust this version").map((b) => b.disabled)).toEqual([false, false]);
});

test("a list that cannot load says why and loads on Try again", async () => {
	let fail = true;
	globalThis.fetch = Object.assign(async () => fail
		? Response.json({ error: "offline" }, { status: 500 })
		: Response.json({ inputs: [item("A.md")], allTrusted: false }), { preconnect: realFetch.preconnect });
	root = createRoot(container);
	await act(async () => root?.render(<PromptReview token={null} />));
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
	expect(container.querySelector(".prompt-review-count") === null).toBe(true);
	fail = false;
	await act(async () => buttons("Try again")[0]?.click());
	expect(container.querySelector('[role="alert"]') === null).toBe(true);
	expect(container.querySelector("h4")?.textContent).toBe("A.md");
});
