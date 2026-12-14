import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BrowserChannel, armRequestBound, decideRequest, fillAndSubmit, fillAndSubmitOneField, reviewForm, type BoundRequest, type BrowserTransport, type FormBinding, type OneFieldFormBinding } from "./browser-channel.ts";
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

function fakeTransport(
	reply: (request: z.infer<typeof requestSchema>) => unknown = () => ({}),
	onWrite?: (request: z.infer<typeof requestSchema>, emit: (value: unknown) => void) => void,
): BrowserTransport & {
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
			onWrite?.(request, emit);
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

type FormFixture = {
	currentUrl?: string;
	frameUrl?: string;
	actionUrl?: string;
	loaderId?: string;
	formAttributes?: string[];
	usernameAttributes?: string[];
	submitterAttributes?: string[];
	externalControl?: boolean;
	hasBase?: boolean;
	hasSelect?: boolean;
	denyAfterFirstInsert?: boolean;
	duplicatePosts?: boolean;
	navigateOnSecondInsert?: string;
	submitOutcome?: "allow" | "deny" | "none";
	insertError?: string;
	singleField?: boolean;
};

function formTransport(fixture: FormFixture = {}): ReturnType<typeof fakeTransport> {
	let currentUrl = fixture.currentUrl ?? "https://site.test/login";
	let insertCount = 0;
	const reply = (request: z.infer<typeof requestSchema>): unknown => {
		if (request.method === "Input.insertText" && fixture.insertError) return { __error: fixture.insertError };
		if (request.method === "Page.getFrameTree") {
			return { frameTree: { frame: { id: "top-frame", loaderId: fixture.loaderId ?? "loader-1", url: fixture.frameUrl ?? currentUrl } } };
		}
		if (request.method === "DOM.getDocument") return { root: { nodeId: 1, nodeName: "#document", documentURL: currentUrl } };
		if (request.method === "DOM.querySelectorAll") {
			const selector = request.params["selector"];
			if (selector === "form") return { nodeIds: [2] };
			if (selector === "base") return { nodeIds: fixture.hasBase ? [7] : [] };
			if (selector === "select") return { nodeIds: fixture.hasSelect ? [8] : [] };
			if (selector === "fieldset[disabled]") return { nodeIds: [] };
			if (selector === "input, textarea, select, button") return { nodeIds: fixture.singleField ? [3, 5] : [3, 4, 5] };
			if (selector === "input[form], textarea[form], select[form], button[form]") return { nodeIds: fixture.externalControl ? [6] : [] };
			return { nodeIds: [] };
		}
		if (request.method === "DOM.describeNode") {
			const backendNodeId = request.params["backendNodeId"];
			const nodeId = request.params["nodeId"] ?? (
				backendNodeId === 102 ? 2
					: backendNodeId === 103 ? 3
						: backendNodeId === 104 ? 4
							: backendNodeId === 105 ? 5 : undefined
			);
			if (nodeId === 2) {
				return {
					node: {
						nodeId: 2,
						backendNodeId: 102,
						nodeName: "FORM",
						localName: "form",
						attributes: ["id", "login", "method", "post", "action", fixture.actionUrl ?? "/auth", ...(fixture.formAttributes ?? [])],
					},
				};
			}
			if (nodeId === 3) {
				return {
					node: {
						nodeId: 3, backendNodeId: 103,
						nodeName: "INPUT",
						localName: "input",
						attributes: fixture.singleField
							? ["name", "code", "type", "tel"]
							: ["name", "user", "type", "text", ...(fixture.usernameAttributes ?? [])],
					},
				};
			}
			if (nodeId === 4) return { node: { nodeId: 4, backendNodeId: 104, nodeName: "INPUT", localName: "input", attributes: ["name", "password", "type", "password"] } };
			if (nodeId === 5) {
				return {
					node: {
						nodeId: 5,
						backendNodeId: 105,
						nodeName: "BUTTON",
						localName: "button",
						attributes: ["id", "submit", "type", "submit", ...(fixture.submitterAttributes ?? [])],
					},
				};
			}
			if (nodeId === 6) {
				return { node: { nodeId: 6, nodeName: "INPUT", localName: "input", attributes: ["name", "outside", "type", "hidden", "form", "login"] } };
			}
		}
		if (request.method === "DOM.getBoxModel") return { model: { content: [1, 2, 11, 2, 11, 12, 1, 12] } };
		return {};
	};
	return fakeTransport(reply, (request, emit) => {
		if (request.method === "Input.insertText") {
			insertCount += 1;
			if (insertCount === 1 && fixture.denyAfterFirstInsert) {
				emit({
					method: "Fetch.requestPaused",
					sessionId: "page-session",
					params: {
						requestId: "unexpected",
						request: { url: "https://other.test/steal", method: "GET" },
						resourceType: "Document",
						frameId: "top-frame",
					},
				});
			}
			if (insertCount === 2 && fixture.navigateOnSecondInsert) currentUrl = fixture.navigateOnSecondInsert;
		}
		if (request.method === "Input.dispatchMouseEvent" &&
			request.params["type"] === "mouseReleased" &&
			fixture.submitOutcome !== undefined &&
			fixture.submitOutcome !== "none") {
			const allowed = fixture.submitOutcome === "allow";
			const paused = {
				method: "Fetch.requestPaused",
				sessionId: "page-session",
				params: {
					requestId: "form-post",
					request: {
						url: allowed ? "https://site.test/auth" : "https://other.test/auth",
						method: "POST",
						postData: fixture.singleField ? "code=123456" : "user=fake-secret-user&password=fake-secret-pass",
					},
					resourceType: "Document",
					frameId: "top-frame",
				},
			};
			emit(paused);
			if (fixture.duplicatePosts) emit(paused);
		}
	});
}

async function armFormPage(
	channel: BrowserChannel,
	peer: ReturnType<typeof fakeTransport>,
	takeovers: unknown[],
	targetType = "page",
): Promise<ReturnType<typeof armRequestBound>> {
	const requestBound = armRequestBound(channel, [], (event) => takeovers.push(event));
	for (let attempt = 0; attempt < 20 && !peer.sent.some((request) => request.method === "Target.setAutoAttach"); attempt += 1) {
		await Bun.sleep(0);
	}
	peer.emit({
		method: "Target.attachedToTarget",
		params: { sessionId: "page-session", targetInfo: { type: targetType, targetId: "form-target", url: "https://site.test/login" } },
	});
	for (let attempt = 0; attempt < 30 && !peer.sent.some((request) => request.method === "Runtime.runIfWaitingForDebugger"); attempt += 1) {
		await Bun.sleep(0);
	}
	return requestBound;
}

function bindingFor(
	requestBound: ReturnType<typeof armRequestBound>,
	overrides: Partial<Omit<FormBinding, "requestBound">> = {},
): FormBinding {
	return {
		sessionId: "page-session",
		frameId: "top-frame",
		loaderId: "loader-1",
		formBackendNodeId: 102,
		usernameBackendNodeId: 103,
		passwordBackendNodeId: 104,
		submitterBackendNodeId: 105,
		documentUrl: "https://site.test/login",
		actionUrl: "https://site.test/auth",
		usernameField: "user",
		passwordField: "password",
		successfulFields: ["user", "password"],
		requestBound,
		...overrides,
	};
}

function oneFieldBindingFor(requestBound: ReturnType<typeof armRequestBound>): OneFieldFormBinding {
	return {
		sessionId: "page-session",
		frameId: "top-frame",
		loaderId: "loader-1",
		formBackendNodeId: 102,
		fieldBackendNodeId: 103,
		submitterBackendNodeId: 105,
		documentUrl: "https://site.test/login",
		actionUrl: "https://site.test/auth",
		fieldName: "code",
		successfulFields: ["code"],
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

	test("fails closed when a CDP message exceeds 32 MiB", async () => {
		const oversized = new Uint8Array(32 * 1024 * 1024 + 1).fill(65);
		oversized[oversized.length - 1] = 0;
		const stdout = new ReadableStream<Uint8Array>({
			start(controller) { controller.enqueue(oversized); },
		});
		const channel = new BrowserChannel({
			stdout,
			write() { return true; },
			close() {},
			exited: new Promise(() => {}),
		});
		await Bun.sleep(0);
		await expect(channel.send("Runtime.enable")).rejects.toThrow("browser channel is closed");
	});

	test("disables page scripts before resume and fails closed on worker attachment", async () => {
		const peer = fakeTransport((request) => request.method === "Page.getFrameTree"
			? { frameTree: { frame: { id: "top-frame", loaderId: "loader-1", url: base.url } } }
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

	test("fails requests from a CDP session not armed by the current controller", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, [base], (event) => takeovers.push(event), [{
			sessionId: "current-controller-session",
			targetType: "page",
			topFrameId: "top-frame",
		}]);
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "previous-controller-session",
			params: {
				requestId: "old-session-request",
				request: { url: base.url, method: "GET" },
				resourceType: "Document",
				frameId: "top-frame",
			},
		});
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest").map((request) => request.params)).toEqual([
			{ requestId: "old-session-request", errorReason: "BlockedByClient" },
		]);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(0);
		expect(takeovers).toContainEqual({
			origin: "https://site.test",
			method: "GET",
			resourceType: "Document",
			reason: "browser channel is unarmed",
		});
		guard.close();
		channel.close();
	});

	test("allows exact matching form POST and never logs or throws supplied values", async () => {
		const values = { username: "fake-secret-user", password: "fake-secret-pass" };
		const encoded = "user=fake-secret-user&password=fake-secret-pass";
		const bodySha256 = createHash("sha256").update(encoded).digest("hex");
		const peer = formTransport({ submitOutcome: "allow" });
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = await armFormPage(channel, peer, takeovers);
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), values);
		expect(result).toEqual({ status: "submitted", bodySha256 });
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(peer.sent.filter((request) => request.method === "Input.insertText").map((request) => request.params["text"])).toEqual([
			values.username,
			values.password,
		]);
		expect(takeovers).toEqual([]);
		requestBound.close();
		channel.close();
	});

	test("fills a one-time-code field through the same exact-request checks", async () => {
		const body = "code=123456";
		const bodySha256 = createHash("sha256").update(body).digest("hex");
		const peer = formTransport({ singleField: true, submitOutcome: "allow" });
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = await armFormPage(channel, peer, takeovers);
		const result = await fillAndSubmitOneField(channel, "page-session", oneFieldBindingFor(requestBound), "123456");
		expect(result).toEqual({ status: "submitted", bodySha256 });
		expect(peer.sent.filter((request) => request.method === "Input.insertText").map((request) => request.params["text"])).toEqual(["123456"]);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		requestBound.close();
		channel.close();
	});

	test("consumes matching POST authorization before acknowledging either request", async () => {
		const peer = formTransport({ submitOutcome: "allow", duplicatePosts: true });
		const channel = new BrowserChannel(peer);
		const requestBound = await armFormPage(channel, peer, []);
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
			username: "fake-secret-user",
			password: "fake-secret-pass",
		});
		expect(result.status).toBe("handover");
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(1);
		requestBound.close();
		channel.close();
	});

	test("a denied request between credential inserts prevents the password insert", async () => {
		const peer = formTransport({ denyAfterFirstInsert: true });
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = await armFormPage(channel, peer, takeovers);
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
			username: "fake-secret-user",
			password: "fake-secret-pass",
		});
		expect(result.status).toBe("handover");
		expect(peer.sent.filter((request) => request.method === "Input.insertText").map((request) => request.params["text"])).toEqual(["fake-secret-user"]);
		expect(takeovers).toHaveLength(1);
		requestBound.close();
		channel.close();
	});

	test("hands over before filling for base elements and select controls", async () => {
		for (const fixture of [{ hasBase: true }, { hasSelect: true }]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const requestBound = await armFormPage(channel, peer, []);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status).toBe("handover");
			expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
			requestBound.close();
			channel.close();
		}
	});

	test("rejects non-loopback HTTP document and action URLs before reading or filling", async () => {
		const cases = [
			{
				fixture: { currentUrl: "http://insecure.test/login", frameUrl: "http://insecure.test/login", actionUrl: "/auth" },
				binding: { documentUrl: "http://insecure.test/login", actionUrl: "http://insecure.test/auth" },
			},
			{
				fixture: {},
				binding: { documentUrl: "https://site.test/login", actionUrl: "http://insecure.test/auth" },
			},
		];
		for (const item of cases) {
			const peer = formTransport(item.fixture);
			const channel = new BrowserChannel(peer);
			const requestBound = await armFormPage(channel, peer, []);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound, item.binding), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status).toBe("handover");
			expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
			requestBound.close();
			channel.close();
		}
	});

	test("hands over before reading a form on a wrong or non-top-level page", async () => {
		for (const fixture of [
			{ currentUrl: "https://other.test/login" },
			{ currentUrl: "https://site.test/login", frameUrl: "https://other.test/login" },
		]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const takeovers: unknown[] = [];
			const requestBound = await armFormPage(channel, peer, takeovers);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status).toBe("handover");
			expect(peer.sent.some((request) => request.method === "DOM.querySelectorAll")).toBe(false);
			expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
			requestBound.close();
			channel.close();
		}
		const peer = formTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = await armFormPage(channel, peer, takeovers, "iframe");
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
			username: "fake-secret-user",
			password: "fake-secret-pass",
		});
		expect(result.status).toBe("handover");
		expect(peer.sent.some((request) => request.method === "DOM.querySelectorAll")).toBe(false);
		expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
		requestBound.close();
		channel.close();
	});

	test("reviewed loader and backend-node identities reject a same-URL replacement", async () => {
		const fixture: FormFixture = {};
		const peer = formTransport(fixture);
		const channel = new BrowserChannel(peer);
		const requestBound = await armFormPage(channel, peer, []);
		const reviewed = await reviewForm(channel, "page-session", {
			documentUrl: "https://site.test/login",
			actionUrl: "https://site.test/auth",
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password"],
			requestBound,
		});
		expect(reviewed.status).toBe("reviewed");
		if (reviewed.status !== "reviewed") throw new Error("review failed");
		fixture.loaderId = "replacement-loader";
		const result = await fillAndSubmit(channel, "page-session", reviewed.binding, {
			username: "fake-secret-user",
			password: "fake-secret-pass",
		});
		expect(result.status).toBe("handover");
		expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
		requestBound.close();
		channel.close();
	});

	test("hands over before filling when the submitter overrides the form", async () => {
		for (const name of ["formaction", "formmethod", "formenctype", "formtarget"]) {
			const peer = formTransport({ submitterAttributes: [name, name === "formmethod" ? "get" : "/override"] });
			const channel = new BrowserChannel(peer);
			const takeovers: unknown[] = [];
			const requestBound = await armFormPage(channel, peer, takeovers);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status, name).toBe("handover");
			expect(peer.sent.some((request) => request.method === "Input.insertText"), name).toBe(false);
			expect(peer.sent.some((request) => request.method === "Input.dispatchMouseEvent"), name).toBe(false);
			requestBound.close();
			channel.close();
		}
	});

	test("hands over before filling when controls override their form owner", async () => {
		for (const fixture of [
			{ usernameAttributes: ["form", "login"] },
			{ externalControl: true },
		]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const takeovers: unknown[] = [];
			const requestBound = await armFormPage(channel, peer, takeovers);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status).toBe("handover");
			expect(peer.sent.some((request) => request.method === "Input.insertText")).toBe(false);
			expect(peer.sent.some((request) => request.method === "Input.dispatchMouseEvent")).toBe(false);
			requestBound.close();
			channel.close();
		}
	});

	test("hands over if the page changes after review and before the click", async () => {
		const peer = formTransport({ navigateOnSecondInsert: "https://site.test/after-review" });
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const requestBound = await armFormPage(channel, peer, takeovers);
		const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
			username: "fake-secret-user",
			password: "fake-secret-pass",
		});
		expect(result.status).toBe("handover");
		expect(peer.sent.filter((request) => request.method === "Input.dispatchMouseEvent")).toHaveLength(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(0);
		requestBound.close();
		channel.close();
	});

	test("does not report submitted when a POST is denied or no decision arrives", async () => {
		for (const submitOutcome of ["deny", "none"] as const) {
			const peer = formTransport({ submitOutcome });
			const channel = new BrowserChannel(peer);
			const takeovers: unknown[] = [];
			const requestBound = await armFormPage(channel, peer, takeovers);
			const result = await fillAndSubmit(channel, "page-session", bindingFor(requestBound), {
				username: "fake-secret-user",
				password: "fake-secret-pass",
			});
			expect(result.status, submitOutcome).toBe("handover");
			expect(requestBound.isTopLevelPage("page-session"), submitOutcome).toBe(false);
			expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest"), submitOutcome).toHaveLength(0);
			requestBound.close();
			channel.close();
		}
	});

	test("scrubs credential-bearing protocol errors from logs and thrown errors", async () => {
		const values = { username: "private-user-value", password: "private-password-value" };
		let output = "";
		setLogFile("/dev/null");
		setLogWriter((_path, line) => { output += line; });
		try {
			const peer = formTransport({ insertError: `protocol rejected ${values.username} ${values.password}` });
			const channel = new BrowserChannel(peer);
			const requestBound = await armFormPage(channel, peer, []);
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
