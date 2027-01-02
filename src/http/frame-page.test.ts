import { describe, expect, test } from "bun:test";
import { FRAME_PATH, FRAME_POLICY } from "../frame-policy.ts";
import { framePage, frameTabPage } from "./frame-page.ts";

const UNAVAILABLE = "This page is no longer available. Open it again from Goblin.";

describe("framePage", () => {
	test("serves the frame document with the isolation headers", async () => {
		const res = framePage();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(res.headers.get("content-security-policy")).toBe(`${FRAME_POLICY}; sandbox allow-scripts`);
		expect(res.headers.get("content-security-policy")).not.toContain("frame-ancestors");
		expect(res.headers.get("connection-allowlist")).toBe("(response-origin)");
		expect(res.headers.get("x-dns-prefetch-control")).toBe("off");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		const body = await res.text();
		expect(body.startsWith("<!doctype html><meta charset=\"utf-8\">")).toBe(true);
		expect(body).toContain("<style>:root{color-scheme:light dark}</style>");
		expect(body).toContain('parent.postMessage({goblinFrame:"ready"},"*")');
	});

	test("the handshake accepts one parent document and writes it", async () => {
		const body = await framePage().text();
		const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1];
		expect(script).toBeDefined();
		const parentPosts: unknown[][] = [];
		const parent = {
			postMessage(...args: unknown[]) {
				parentPosts.push(args);
			},
		};
		const writes: string[] = [];
		const doc = {
			open() {
				writes.push("open");
			},
			write(value: string) {
				writes.push(`write:${value}`);
			},
			close() {
				writes.push("close");
			},
		};
		let listener: ((e: unknown) => void) | undefined;
		new Function("parent", "addEventListener", "document", script!)(
			parent,
			(type: string, fn: (e: unknown) => void) => {
				expect(type).toBe("message");
				listener = fn;
			},
			doc,
		);
		expect(parentPosts).toEqual([[{ goblinFrame: "ready" }, "*"]]);
		expect(listener).toBeDefined();

		listener!({ source: {}, data: { goblinDocument: "<p>wrong source</p>" } });
		listener!({ source: parent, data: { goblinDocument: 42 } });
		listener!({ source: parent, data: null });
		expect(writes).toEqual([]);

		listener!({ source: parent, data: { goblinDocument: "<p>hi</p>" } });
		expect(writes).toEqual(["open", "write:<p>hi</p>", "close"]);
	});
});

type TabFrame = {
	tagName: string;
	attrs: Record<string, string>;
	contentWindow: { postMessage: (...args: unknown[]) => void };
	setAttribute(name: string, value: string): void;
};

type TabDocument = {
	title: string;
	body: { textContent: string; appendChild(frame: TabFrame): void };
	createElement(tag: string): TabFrame;
};

async function tabScript(): Promise<string> {
	const body = await frameTabPage().text();
	const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1];
	if (script === undefined) throw new Error("frame-tab script missing");
	return script;
}

function tabEnv(
	script: string,
	options: {
		hash?: string;
		origin?: string;
		fetch: (url: string) => Promise<unknown>;
	},
) {
	const posted: unknown[][] = [];
	const frames: TabFrame[] = [];
	const fetched: string[] = [];
	const doc: TabDocument = {
		title: "",
		body: {
			textContent: "",
			appendChild(frame) {
				frames.push(frame);
			},
		},
		createElement(tag) {
			const attrs: Record<string, string> = {};
			const frame: TabFrame = {
				tagName: tag,
				attrs,
				contentWindow: { postMessage: (...args: unknown[]) => posted.push(args) },
				setAttribute(name, value) {
					attrs[name] = value;
				},
			};
			return frame;
		},
	};
	const location = {
		hash: options.hash ?? "#blob:https://goblin.test/item",
		origin: options.origin ?? "https://goblin.test",
	};
	let listener: ((e: { source?: unknown; data?: unknown }) => void) | undefined;
	new Function("location", "document", "fetch", "addEventListener", script)(
		location,
		doc,
		(url: string) => {
			fetched.push(url);
			return options.fetch(url);
		},
		(type: string, fn: (e: { source?: unknown; data?: unknown }) => void) => {
			if (type === "message") listener = fn;
		},
	);
	return {
		posted,
		frames,
		fetched,
		doc,
		listener: () => listener,
	};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("frameTabPage", () => {
	test("serves the fixed page with its own headers", async () => {
		const res = frameTabPage();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(res.headers.get("content-security-policy")).toBe(
			"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src blob:; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'",
		);
		expect(res.headers.get("content-security-policy")).not.toContain("sandbox");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("connection-allowlist")).toBeNull();
		const body = await res.text();
		expect(body).toContain(
			"html,body{margin:0;height:100%;background:#fff}iframe{display:block;border:0;width:100%;height:100%}",
		);
		expect(body).toContain('f.setAttribute("sandbox","allow-scripts")');
		expect(body).toContain(`f.setAttribute("src","${FRAME_PATH}")`);
		expect(body).not.toContain("<iframe");
		expect(body).not.toContain("<title>");
		expect(body).not.toContain("innerHTML");
		expect(body.indexOf('addEventListener("message"')).toBeLessThan(
			body.indexOf('createElement("iframe")'),
		);
		expect(await frameTabPage().text()).toBe(body);
	});

	test("rejects a non-blob or foreign-origin blob hash without fetching", async () => {
		const script = await tabScript();
		let fetched = 0;
		const fetch = () => {
			fetched++;
			return Promise.resolve({ ok: true, json: async () => ({ title: "T", document: "d" }) });
		};
		for (const hash of [
			"#https://evil.test/page",
			"#blob:https://evil.test/item",
			"#blob:https://goblin.test.evil.test/item",
			"",
		]) {
			const env = tabEnv(script, { hash, fetch });
			expect(env.fetched).toEqual([]);
			expect(env.frames).toHaveLength(0);
			expect(env.doc.body.textContent).toBe(UNAVAILABLE);
			expect(env.doc.title).toBe("");
			expect(env.posted).toEqual([]);
		}
		expect(fetched).toBe(0);
	});

	test("ready before text sends the document once text arrives", async () => {
		const script = await tabScript();
		let resolveFetch!: (value: unknown) => void;
		const env = tabEnv(script, {
			fetch: () =>
				new Promise((resolve) => {
					resolveFetch = resolve;
				}),
		});
		const frame = env.frames[0]!;
		expect(frame.attrs.sandbox).toBe("allow-scripts");
		expect(frame.attrs.src).toBe(FRAME_PATH);
		expect(env.fetched).toEqual(["blob:https://goblin.test/item"]);
		const listener = env.listener();
		expect(listener).toBeDefined();
		listener!({ source: frame.contentWindow, data: { goblinFrame: "ready" } });
		expect(env.posted).toEqual([]);
		resolveFetch({
			ok: true,
			json: async () => ({ title: "Doc title", document: "<p>hello</p>" }),
		});
		await tick();
		expect(env.doc.title).toBe("Doc title");
		expect(env.posted).toEqual([[{ goblinDocument: "<p>hello</p>" }, "*"]]);
	});

	test("text before ready answers each ready from the frame's own window", async () => {
		const script = await tabScript();
		const env = tabEnv(script, {
			fetch: async () => ({
				ok: true,
				json: async () => ({ title: "Doc title", document: "<p>hello</p>" }),
			}),
		});
		await tick();
		const frame = env.frames[0]!;
		expect(env.doc.title).toBe("Doc title");
		expect(env.posted).toEqual([]);
		const listener = env.listener();
		expect(listener).toBeDefined();
		listener!({ source: {}, data: { goblinFrame: "ready" } });
		listener!({ source: frame.contentWindow, data: { other: true } });
		expect(env.posted).toEqual([]);
		listener!({ source: frame.contentWindow, data: { goblinFrame: "ready" } });
		expect(env.posted).toEqual([[{ goblinDocument: "<p>hello</p>" }, "*"]]);
		listener!({ source: frame.contentWindow, data: { goblinFrame: "ready" } });
		expect(env.posted).toEqual([
			[{ goblinDocument: "<p>hello</p>" }, "*"],
			[{ goblinDocument: "<p>hello</p>" }, "*"],
		]);
	});

	test("shows the message on fetch or parse failure", async () => {
		const script = await tabScript();
		const failures = [
			() => Promise.reject(new Error("missing")),
			async () => ({ ok: false, json: async () => ({ title: "T", document: "d" }) }),
			async () => ({
				ok: true,
				json: async () => {
					throw new Error("bad json");
				},
			}),
			async () => ({ ok: true, json: async () => ({ title: "T", document: 1 }) }),
		];
		for (const fetch of failures) {
			const env = tabEnv(script, { fetch });
			await tick();
			expect(env.doc.body.textContent).toBe(UNAVAILABLE);
			expect(env.doc.title).toBe("");
			expect(env.posted).toEqual([]);
		}
	});
});
