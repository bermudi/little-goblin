import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { MessageParts } from "./chat/MessageParts.tsx";
import { NoticeRegion } from "./notice.tsx";
import { downloadInApp } from "./download.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

const text = () => document.body.textContent ?? "";

describe("Download in the Android app", () => {
	let win: Window;
	let root: Root | null = null;
	const globals = new Map<string, PropertyDescriptor | undefined>();
	let written: Uint8Array[] = [];
	let calls: string[] = [];
	let failWrite: string | null = null;
	let fetches: { url: string; auth: string | null }[] = [];
	let body = new Uint8Array(0);
	let status = 200;

	const plugin = {
		begin: async ({ name }: { name: string }) => {
			calls.push(`begin ${name}`);
			return { id: "d1" };
		},
		write: async ({ base64 }: { id: string; base64: string }) => {
			if (failWrite !== null) throw new Error(failWrite);
			written.push(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
		},
		finish: async () => {
			calls.push("finish");
			return { name: "report (1).pdf" };
		},
		cancel: async () => {
			calls.push("cancel");
		},
	};

	beforeEach(() => {
		win = new Window({ url: "https://goblin.test/app/" });
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			...sdkDomGlobals(win),
			["IS_REACT_ACT_ENVIRONMENT", true],
			[
				"fetch",
				async (url: string, init?: RequestInit) => {
					fetches.push({ url, auth: new Headers(init?.headers).get("authorization") });
					return new Response(body, { status });
				},
			],
		] as const) {
			globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
		}
		written = [];
		calls = [];
		fetches = [];
		failWrite = null;
		status = 200;
		body = new Uint8Array(1_200_000).map((_, i) => i % 251);
	});

	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		await win.happyDOM.close();
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	const mount = async (node: ReactNode) => {
		const div = document.createElement("div");
		document.body.append(div);
		root = createRoot(div);
		await act(async () => root?.render(<>{node}<NoticeRegion /></>));
	};
	const settle = async () => {
		for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 1))));
	};
	const fileChip = (
		<MessageParts
			parts={[
				{ type: "data-attachment", data: { path: "/a/uuid-report.pdf", filename: "report.pdf", mediaType: "application/pdf", size: 1_200_000 } },
			]}
			onAction={() => {}}
			busy={false}
			token="secret-token"
		/>
	);
	const tapFile = async () => {
		const button = document.querySelector<HTMLElement>("button.attachment-name");
		if (button === null) throw new Error("no file button");
		await act(async () => button.click());
		await settle();
	};
	const inApp = (files: typeof plugin | undefined) => {
		Object.assign(win, { Capacitor: { Plugins: files === undefined ? {} : { GoblinFiles: files } } });
	};

	test("an attachment is handed to the phone in pieces and the saved name is said", async () => {
		inApp(plugin);
		await mount(fileChip);
		await tapFile();
		expect(calls).toEqual(["begin report.pdf", "finish"]);
		expect(written.length).toBeGreaterThan(1);
		expect(Math.max(...written.map((w) => w.length))).toBeLessThanOrEqual(512 * 1024);
		expect(Buffer.concat(written).equals(Buffer.from(body))).toBe(true);
		expect(fetches).toEqual([{ url: "/api/app/attachments/uuid-report.pdf", auth: "Bearer secret-token" }]);
		expect(text()).toContain("Saved report (1).pdf to Downloads");
	});

	test("a failed write removes the half file and says why", async () => {
		inApp(plugin);
		failWrite = "No space left on device";
		await mount(fileChip);
		await tapFile();
		expect(calls).toEqual(["begin report.pdf", "cancel"]);
		expect(text()).toContain("Couldn't save report.pdf: No space left on device");
	});

	test("a file the server refuses is never written, and the status is said", async () => {
		inApp(plugin);
		status = 404;
		await mount(fileChip);
		await tapFile();
		expect(calls).toEqual([]);
		expect(text()).toContain("Couldn't save report.pdf:");
		expect(text()).toContain("404");
	});

	test("an app build without the file bridge says to update it", async () => {
		inApp(undefined);
		await mount(fileChip);
		await tapFile();
		expect(text()).toContain("Couldn't save report.pdf: this version of the app can't save files. Install the newest app.");
	});

	test("bytes already on the page are handed over whole", async () => {
		inApp(plugin);
		await mount(null);
		await act(async () => void downloadInApp("big.bin", () => Promise.resolve(new Blob([body]))));
		await settle();
		expect(written.length).toBeGreaterThan(1);
		expect(Buffer.concat(written).equals(Buffer.from(body))).toBe(true);
	});

	test("two saves at once each say how they ended", async () => {
		inApp(plugin);
		await mount(null);
		await act(async () => {
			downloadInApp("first.txt", () => Promise.reject(new Error("gone")));
			downloadInApp("second.txt", () => Promise.reject(new Error("gone too")));
		});
		await settle();
		expect(text()).toContain("Couldn't save first.txt: gone");
		expect(text()).toContain("Couldn't save second.txt: gone too");
	});

	test("a browser keeps its own download", async () => {
		await mount(null);
		expect(downloadInApp("a.txt", () => Promise.resolve(new Blob(["a"])))).toBe(false);
	});
});
