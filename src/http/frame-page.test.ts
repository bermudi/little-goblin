import { describe, expect, test } from "bun:test";
import { FRAME_POLICY } from "../frame-policy.ts";
import { framePage } from "./frame-page.ts";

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
