import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BrowserChannel, armRequestBound, decideRequest, type BoundRequest, type BrowserTransport } from "./browser-channel.ts";

const base = { method: "GET", url: "https://site.test/login", resourceType: "Document", frame: "top" as const } as const;

describe("decideRequest", () => {
	test("allows only exact code-selected requests", () => {
		const cases: Array<{ name: string; req: Parameters<typeof decideRequest>[0]; bound: BoundRequest[]; allow: boolean }> = [
			{ name: "exact top document", req: base, bound: [base], allow: true },
			{ name: "exact HEAD", req: { ...base, method: "HEAD" }, bound: [{ ...base, method: "HEAD" }], allow: true },
			{ name: "exact any-frame request", req: { ...base, frame: "any" }, bound: [{ ...base, frame: "any" }], allow: true },
			{ name: "exact POST body hash", req: { ...base, method: "POST", postData: "u=x&p=y" }, bound: [{ ...base, method: "POST", body: { sha256: createHash("sha256").update("u=x&p=y").digest("hex") } }], allow: true },
			{ name: "GET with body", req: { ...base, postData: "hidden=1" }, bound: [base], allow: false },
			{ name: "URL query differs", req: { ...base, url: `${base.url}?x=1` }, bound: [base], allow: false },
			{ name: "same-origin state-changing GET", req: { ...base, url: "https://site.test/account/delete?x=1", resourceType: "Image" }, bound: [base], allow: false },
			{ name: "wrong resource type", req: { ...base, resourceType: "Script" }, bound: [base], allow: false },
			{ name: "subframe", req: { ...base, frame: "any" as const }, bound: [{ ...base, frame: "top" as const }], allow: false },
			{ name: "POST without body hash", req: { ...base, method: "POST", postData: "u=x" }, bound: [{ ...base, method: "POST" }], allow: false },
			{ name: "POST body differs", req: { ...base, method: "POST", postData: "u=x" }, bound: [{ ...base, method: "POST", body: { sha256: "0".repeat(64) } }], allow: false },
			{ name: "other origin", req: { ...base, url: "https://other.test/login" }, bound: [base], allow: false },
			{ name: "XHR", req: { ...base, resourceType: "XHR" }, bound: [base], allow: false },
			{ name: "Fetch", req: { ...base, resourceType: "Fetch" }, bound: [base], allow: false },
			{ name: "Ping", req: { ...base, resourceType: "Ping" }, bound: [base], allow: false },
			{ name: "EventSource", req: { ...base, resourceType: "EventSource" }, bound: [base], allow: false },
			{ name: "WebSocket", req: { ...base, resourceType: "WebSocket" }, bound: [base], allow: false },
			{ name: "Prefetch", req: { ...base, resourceType: "Prefetch" }, bound: [base], allow: false },
			{ name: "Other", req: { ...base, resourceType: "Other" }, bound: [base], allow: false },
			...(["Stylesheet", "Image", "Font", "Script", "Media"] as const).map((resourceType) => ({
				name: `exact ${resourceType} request`,
				req: { ...base, resourceType },
				bound: [{ ...base, resourceType }],
				allow: true,
			})),
		];
		for (const c of cases) {
			expect(decideRequest(c.req, c.bound).allow, c.name).toBe(c.allow);
		}
	});
});

function fakeTransport(): BrowserTransport & { emit(value: unknown): void; emitSplit(value: unknown): void; sent: string[] } {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const sent: string[] = [];
	let end!: () => void;
	const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; end = () => c.close(); } });
	return {
		stdout,
		sent,
		emit(value) { controller.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\0`)); },
		emitSplit(value) {
			const data = new TextEncoder().encode(`${JSON.stringify(value)}\0`);
			const split = Math.floor(data.length / 2);
			controller.enqueue(data.slice(0, split));
			controller.enqueue(data.slice(split));
		},
		write(data) { sent.push(new TextDecoder().decode(data).replace(/\0$/, "")); return true; },
		close: end,
		exited: new Promise(() => {}),
	};
}

describe("BrowserChannel", () => {
	test("frames NUL-terminated messages and resolves responses", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const result = channel.send("Runtime.evaluate", { expression: "1" });
		const request = JSON.parse(peer.sent[0]!);
		peer.emitSplit({ id: request.id, result: { value: 1 } });
		expect(await result).toEqual({ value: 1 });
		channel.close();
	});

	test("arms targets, fails denied requests, and emits takeover on disconnect", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const controller = armRequestBound(channel, [base], (event) => takeovers.push(event));
		await Bun.sleep(0);
		peer.emit({ id: 1, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 2, result: {} });
		peer.emit({ method: "Target.attachedToTarget", params: { sessionId: "s1", targetInfo: { type: "page", url: "https://site.test/" } } });
		await Bun.sleep(0);
		peer.emit({ id: 3, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 4, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 5, result: { frameTree: { frame: { id: "f" } } } });
		await Bun.sleep(0);
		peer.emit({ id: 6, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 7, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 8, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 9, result: {} });
		await Bun.sleep(0);
		peer.emit({ id: 10, result: {} });
		await Bun.sleep(0);
		peer.emit({ method: "Fetch.requestPaused", sessionId: "s1", params: { requestId: "r1", request: base, resourceType: "Document", frameId: "f" } });
		await Bun.sleep(0);
		expect(peer.sent.some((raw) => JSON.parse(raw).method === "Fetch.continueRequest"), JSON.stringify({ sent: peer.sent.map((raw) => JSON.parse(raw)), takeovers })).toBe(true);
		peer.emit({ id: 11, result: {} });
		await Bun.sleep(0);
		peer.emit({ method: "Fetch.requestPaused", sessionId: "s1", params: { requestId: "r2", request: base, resourceType: "Document", frameId: "child" } });
		await Bun.sleep(0);
		expect(peer.sent.some((raw) => JSON.parse(raw).method === "Fetch.failRequest")).toBe(true);
		peer.emit({ id: 12, result: {} });
		controller.close();
		peer.close();
		await Bun.sleep(0);
		expect(takeovers.length).toBeGreaterThan(0);
		channel.close();
	});
});
