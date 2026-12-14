import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BrowserChannel, armRequestBound, decideRequest, fillAndSubmit, type BoundRequest, type BrowserTransport, type FormBinding } from "./browser-channel.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { z } from "zod";

const base = { method: "GET", url: "https://site.test/login", resourceType: "Document", frame: "top" as const } as const;
const requestSchema = z.object({
	id: z.number(),
	method: z.string(),
	params: z.record(z.string(), z.unknown()),
	sessionId: z.string().optional(),
});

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
			{ name: "subframe", req: { ...base, frame: "any" }, bound: [{ ...base, frame: "top" }], allow: false },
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
		for (const item of cases) expect(decideRequest(item.req, item.bound).allow, item.name).toBe(item.allow);
	});
});

function fakeTransport(reply: (request: z.infer<typeof requestSchema>) => unknown = () => ({})): BrowserTransport & {
	emit(value: unknown): void;
	sent: Array<z.infer<typeof requestSchema>>;
	closeOutput(): void;
} {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const sent: Array<z.infer<typeof requestSchema>> = [];
	const stdout = new ReadableStream<Uint8Array>({
		start(value) { controller = value; },
	});
	const emit = (value: unknown): void => {
		controller?.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\0`));
	};
	return {
		stdout,
		sent,
		emit,
		closeOutput() { controller?.close(); },
		write(data) {
			const decoded = new TextDecoder().decode(data).replace(/\0$/, "");
			const request = requestSchema.parse(JSON.parse(decoded));
			sent.push(request);
			queueMicrotask(() => {
				const result = reply(request);
				const failure = z.object({ __error: z.string() }).safeParse(result);
				if (failure.success) emit({ id: request.id, error: { code: -32000, message: failure.data.__error } });
				else emit({ id: request.id, result });
			});
			return true;
		},
		close() { controller?.close(); },
		exited: new Promise(() => {}),
	};
}

const domReply = (request: z.infer<typeof requestSchema>): unknown => {
	if (request.method === "DOM.getDocument") return { root: { nodeId: 1, nodeName: "#document" } };
	if (request.method === "DOM.querySelectorAll") {
		const selector = request.params["selector"];
		if (selector === "form") return { nodeIds: [2] };
		if (selector === "fieldset[disabled]") return { nodeIds: [] };
		if (selector === "input, textarea, select, button") return { nodeIds: [3, 4, 5] };
		return { nodeIds: [] };
	}
	if (request.method === "DOM.describeNode") {
		const nodeId = request.params["nodeId"];
		if (nodeId === 2) return { node: { nodeId: 2, nodeName: "FORM", localName: "form", attributes: ["method", "post", "action", "/auth"] } };
		if (nodeId === 3) return { node: { nodeId: 3, nodeName: "INPUT", localName: "input", attributes: ["name", "user", "type", "text"] } };
		if (nodeId === 4) return { node: { nodeId: 4, nodeName: "INPUT", localName: "input", attributes: ["name", "password", "type", "password"] } };
		if (nodeId === 5) return { node: { nodeId: 5, nodeName: "BUTTON", localName: "button", attributes: ["id", "submit", "type", "submit"] } };
	}
	if (request.method === "DOM.getBoxModel") return { model: { content: [1, 2, 11, 2, 11, 12, 1, 12] } };
	return {};
};

function bindingFor(requestBound: ReturnType<typeof armRequestBound>): FormBinding {
	return {
		documentUrl: "https://site.test/login",
		actionUrl: "https://site.test/auth",
		usernameField: "user",
		passwordField: "password",
		successfulFields: ["user", "password"],
		requestBound,
	};
}

describe("BrowserChannel", () => {
	test("frames NUL-terminated messages and resolves responses", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		expect(await channel.send("Runtime.enable")).toEqual({});
		expect(peer.sent[0]?.method).toBe("Runtime.enable");
		channel.close();
	});

	test("disables page scripts before resume and fails closed on worker attachment", async () => {
		const peer = fakeTransport((request) => request.method === "Page.getFrameTree"
			? { frameTree: { frame: { id: "top-frame" } } }
			: {});
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, [base], (event) => takeovers.push(event));
		await Bun.sleep(0);
		peer.emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "page-session", targetInfo: { type: "page", targetId: "page-target", url: base.url } },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		const pageCommands = peer.sent.map((request) => request.method);
		const disableIndex = pageCommands.indexOf("Emulation.setScriptExecutionDisabled");
		const resumeIndex = pageCommands.indexOf("Runtime.runIfWaitingForDebugger");
		expect(disableIndex).toBeGreaterThan(-1);
		expect(resumeIndex).toBeGreaterThan(disableIndex);
		expect(peer.sent.find((request) => request.method === "Emulation.setScriptExecutionDisabled")?.params).toEqual({ value: true });
		peer.emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "worker-session", targetInfo: { type: "service_worker", targetId: "worker-target", url: "https://site.test/sw.js" } },
		});
		await Bun.sleep(0);
		expect(takeovers).toContainEqual({
			origin: "https://site.test",
			method: "",
			resourceType: "service_worker",
			reason: "worker target attached while JavaScript is disabled",
		});
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "page-session",
			params: {
				requestId: "blocked",
				request: { url: "https://site.test/login", method: "GET" },
				resourceType: "Document",
				frameId: "top-frame",
			},
		});
		await Bun.sleep(0);
		expect(peer.sent.find((request) => request.method === "Fetch.failRequest")?.params).toEqual({
			requestId: "blocked",
			errorReason: "BlockedByClient",
		});
		guard.close();
		channel.close();
	});

	test("fails closed on each worker type and channel drop", async () => {
		for (const type of ["worker", "service_worker", "shared_worker"]) {
			const peer = fakeTransport();
			const channel = new BrowserChannel(peer);
			const takeovers: unknown[] = [];
			const guard = armRequestBound(channel, [base], (event) => takeovers.push(event));
			peer.emit({
				method: "Target.attachedToTarget",
				params: { sessionId: `${type}-session`, targetInfo: { type, targetId: `${type}-target`, url: "https://site.test/worker.js" } },
			});
			await Bun.sleep(0);
			expect(takeovers).toContainEqual({
				origin: "https://site.test",
				method: "",
				resourceType: type,
				reason: "worker target attached while JavaScript is disabled",
			});
			guard.close();
			channel.close();
		}
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, [base], (event) => takeovers.push(event));
		await Bun.sleep(0);
		peer.closeOutput();
		await Bun.sleep(0);
		expect(takeovers).toContainEqual({
			origin: "unknown",
			method: "",
			resourceType: "",
			reason: "browser channel dropped",
		});
		guard.close();
		channel.close();
	});

	test("allows exact matching form POST and never logs or throws supplied values", async () => {
		const values = { username: "fake-secret-user", password: "fake-secret-pass" };
		const encoded = "user=fake-secret-user&password=fake-secret-pass";
		const bodySha256 = createHash("sha256").update(encoded).digest("hex");
		const peer = fakeTransport(domReply);
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = armRequestBound(channel, [], (event) => takeovers.push(event));
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), values);
		expect(result).toEqual({ status: "submitted", bodySha256 });
		expect(peer.sent.filter((request) => request.method === "Input.insertText").map((request) => request.params["text"])).toEqual([
			values.username,
			values.password,
		]);
		expect(requestBound).toBeDefined();
		expect(takeovers).toEqual([]);
		requestBound.close();
		channel.close();
	});

	test("scrubs credential-bearing protocol errors from logs and thrown errors", async () => {
		const values = { username: "private-user-value", password: "private-password-value" };
		let output = "";
		setLogFile("/dev/null");
		setLogWriter((_path, line) => { output += line; });
		try {
			const peer = fakeTransport((request) => {
				if (request.method === "Input.insertText") {
					return { __error: `protocol rejected ${values.username} ${values.password}` };
				}
				return domReply(request);
			});
			const channel = new BrowserChannel(peer);
			const requestBound = armRequestBound(channel, [], () => {});
			let thrown = "";
			try {
				await fillAndSubmit(channel, "page-session", bindingFor(requestBound), values);
			} catch (error) {
				thrown = error instanceof Error ? error.message : String(error);
			}
			expect(thrown).toBe("browser form operation failed");
			expect(output).not.toContain(values.username);
			expect(output).not.toContain(values.password);
			expect(thrown).not.toContain(values.username);
			expect(thrown).not.toContain(values.password);
			requestBound.close();
			channel.close();
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
	});
});
