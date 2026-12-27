import { describe, expect, test } from "bun:test";
import { BrowserChannel, armRequestBound, decideRequest, fillAndSubmit, fillAndSubmitOneField, launchBrowserTarget, reviewForm, reviewOneFieldForm, type BrowserTransport, type DocumentBound, type FormBinding } from "./browser-channel.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { z } from "zod";

const pageUrl = "https://site.test/login";
const origin = "https://site.test";
const pageRequest: { method: string; url: string; resourceType: string; frame: "top" | "any" } = { method: "GET", url: pageUrl, resourceType: "Document", frame: "top" };
const requestSchema = z.object({
	id: z.number(),
	method: z.string(),
	params: z.record(z.string(), z.unknown()),
	sessionId: z.string().optional(),
});

type Request = z.infer<typeof requestSchema>;

function fakeTransport(
	reply: (request: Request) => unknown = () => ({}),
	onWrite?: (request: Request, emit: (value: unknown) => void) => void,
): BrowserTransport & {
	emit(value: unknown): void;
	sent: Request[];
	closeOutput(): void;
} {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const sent: Request[] = [];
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
	baseURL?: string;
	loaderId?: string;
	formAction?: string;
	formTarget?: string;
	formMethod?: string;
	formEnctype?: string;
	submitterAction?: string;
	submitterTarget?: string;
	submitterMethod?: string;
	baseTarget?: string;
	hasSelect?: boolean;
	nativeGetBlocked?: boolean;
	submitMethod?: "GET" | "POST";
	submitUrl?: string;
	denyAfterFirstInsert?: boolean;
	changeActionAfterFirstInsert?: string;
	replacePasswordAfterReview?: boolean;
	changeTargetAfterSecondInsert?: string;
	stealFocusOnSelectAll?: number;
	stealFocusAfterFocusCheck?: number;
	stealFocusAfterLastInsertCheck?: number;
	stealFocusAfterInsert?: number;
	stealFocusOnGuardInstall?: number;
};

function formTransport(fixture: FormFixture = {}): ReturnType<typeof fakeTransport> & { fieldValues: Map<number, string> } {
	let insertCount = 0;
	let guardInstalled = false;
	let guardBlocked = false;
	let guardRemoved = false;
	let focusedNodeId: number | undefined;
	const fieldValues = new Map<number, string>();
	const nodeIdOf = (params: Record<string, unknown>): number | undefined => {
		const explicit = params["nodeId"];
		if (typeof explicit === "number") return explicit;
		const backend = params["backendNodeId"];
		return backend === 102 ? 2 : backend === 103 ? 3 : backend === 104 ? 4 : backend === 105 ? 5 : undefined;
	};
	const reply = (request: Request): unknown => {
		if (request.method === "DOM.resolveNode") {
			const nodeId = nodeIdOf(request.params);
			return { object: { objectId: `node-${nodeId ?? 0}` } };
		}
		if (request.method === "Runtime.callFunctionOn") {
			const declaration = String(request.params["functionDeclaration"] ?? "");
			const objectId = String(request.params["objectId"] ?? "");
			if (declaration.includes("execCommand")) {
				const nodeId = Number(objectId.replace("node-", ""));
				if (nodeId !== focusedNodeId) return { result: { value: false } };
				const args = request.params["arguments"];
				const first = Array.isArray(args) ? args[0] : undefined;
				const text = first !== null && typeof first === "object" && "value" in first ? String(first.value ?? "") : "";
				insertCount++;
				fieldValues.set(nodeId, text);
				if (insertCount === fixture.stealFocusAfterInsert) focusedNodeId = 9;
				if (insertCount === 1 && fixture.changeActionAfterFirstInsert !== undefined) {
					fixture.formAction = fixture.changeActionAfterFirstInsert;
				}
				return { result: { value: true } };
			}
			if (declaration.includes("dispatchEvent")) {
				const nodeId = Number(objectId.replace("node-", ""));
				if (Number.isInteger(nodeId)) fieldValues.set(nodeId, "");
				return { result: { value: true } };
			}
			if (declaration.includes("activeElement")) {
				const nodeId = Number(objectId.replace("node-", ""));
				const focused = nodeId === focusedNodeId;
				if (focused && fixture.stealFocusAfterFocusCheck !== undefined) focusedNodeId = fixture.stealFocusAfterFocusCheck;
				if (focused && insertCount === 2 && fixture.stealFocusAfterLastInsertCheck !== undefined) {
					focusedNodeId = fixture.stealFocusAfterLastInsertCheck;
					delete fixture.stealFocusAfterLastInsertCheck;
				}
				return { result: { value: focused } };
			}
			guardInstalled = true;
			if (fixture.stealFocusOnGuardInstall !== undefined) focusedNodeId = fixture.stealFocusOnGuardInstall;
			return { result: { value: true } };
		}
		if (request.method === "Runtime.evaluate") {
			const expression = String(request.params["expression"] ?? "");
			if (expression.includes("removeEventListener")) {
				guardRemoved = true;
				guardBlocked = false;
				return { result: { value: true } };
			}
			return { result: { value: guardBlocked && !guardRemoved } };
		}
		if (request.method === "Page.getFrameTree") {
			return { frameTree: { frame: { id: "top-frame", loaderId: fixture.loaderId ?? "loader-1", url: fixture.currentUrl ?? pageUrl } } };
		}
		if (request.method === "DOM.getDocument") {
			return { root: { nodeId: 1, nodeName: "#document", documentURL: fixture.currentUrl ?? pageUrl } };
		}
		if (request.method === "DOM.querySelectorAll") {
			const selector = request.params["selector"];
			if (selector === "form") return { nodeIds: [2] };
			if (selector === "input, textarea, select, button") return { nodeIds: fixture.hasSelect ? [3, 4, 5, 8] : [3, 4, 5] };
			if (selector === "base[target]") return { nodeIds: fixture.baseTarget === undefined ? [] : [6] };
			if (selector === "input[form], textarea[form], select[form], button[form]") return { nodeIds: [] };
			if (selector === ":disabled") return { nodeIds: [] };
			return { nodeIds: [] };
		}
		if (request.method === "DOM.describeNode") {
			const backendNodeId = request.params["backendNodeId"];
			const nodeId = request.params["nodeId"] ?? (
				backendNodeId === 102 ? 2
					: backendNodeId === 103 ? 3
						: backendNodeId === 104 ? 4
							: backendNodeId === 105 ? 5
								: backendNodeId === 108 ? 8
									: undefined
			);
			if (nodeId === 1) {
				return { node: { nodeId: 1, nodeName: "#document", baseURL: fixture.baseURL ?? pageUrl } };
			}
			if (nodeId === 2) {
				if (fixture.changeTargetAfterSecondInsert && insertCount >= 2) fixture.formTarget = fixture.changeTargetAfterSecondInsert;
				const attributes = [
					"id", "login",
					"action", fixture.formAction ?? "/auth",
					...(fixture.formTarget === undefined ? [] : ["target", fixture.formTarget]),
					...(fixture.formMethod === undefined ? [] : ["method", fixture.formMethod]),
					...(fixture.formEnctype === undefined ? [] : ["enctype", fixture.formEnctype]),
				];
				return {
					node: {
						nodeId: 2,
						backendNodeId: 102,
						nodeName: "FORM",
						localName: "form",
						attributes,
					},
				};
			}
			if (nodeId === 3) {
				return { node: { nodeId: 3, backendNodeId: 103, nodeName: "INPUT", localName: "input", attributes: ["name", "user", "type", "text"] } };
			}
			if (nodeId === 4) {
				return {
					node: {
						nodeId: 4,
						backendNodeId: fixture.replacePasswordAfterReview ? 204 : 104,
						nodeName: "INPUT",
						localName: "input",
						attributes: ["name", "password", "type", "password"],
					},
				};
			}
			if (nodeId === 5) {
				return {
					node: {
						nodeId: 5,
						backendNodeId: 105,
						nodeName: "BUTTON",
						localName: "button",
						attributes: [
							"id", "submit",
							"type", "submit",
							...(fixture.submitterAction === undefined ? [] : ["formaction", fixture.submitterAction]),
							...(fixture.submitterTarget === undefined ? [] : ["formtarget", fixture.submitterTarget]),
							...(fixture.submitterMethod === undefined ? [] : ["formmethod", fixture.submitterMethod]),
						],
					},
				};
			}
			if (nodeId === 6) return { node: { nodeId: 6, nodeName: "BASE", localName: "base", attributes: ["target", fixture.baseTarget ?? ""] } };
			if (nodeId === 8) return { node: { nodeId: 8, backendNodeId: 108, nodeName: "SELECT", localName: "select", attributes: ["name", "region"] } };
		}
		return {};
	};
	const peer = fakeTransport(reply, (request, emit) => {
		if (request.method === "DOM.focus") {
			const nodeId = nodeIdOf(request.params);
			if (nodeId !== undefined) focusedNodeId = nodeId;
		}
		if (request.method === "Input.dispatchKeyEvent" &&
			request.params["type"] === "keyDown" &&
			request.params["key"] === "a" &&
			fixture.stealFocusOnSelectAll !== undefined) {
			focusedNodeId = fixture.stealFocusOnSelectAll;
		}
		if (request.method === "Runtime.callFunctionOn" && String(request.params["functionDeclaration"] ?? "").includes("execCommand")) {
			if (insertCount === 0 && fixture.denyAfterFirstInsert) {
				emit({
					method: "Fetch.requestPaused",
					sessionId: "page-session",
					params: {
						requestId: "denied-between-fields",
						request: { url: "https://other.test/leak", method: "GET" },
						resourceType: "Document",
						frameId: "top-frame",
					},
				});
			}
		}
		if (request.method === "Input.dispatchKeyEvent" &&
			request.params["type"] === "keyDown" &&
			request.params["key"] === "Backspace" &&
			focusedNodeId !== undefined) {
			fieldValues.set(focusedNodeId, "");
		}
		if (request.method === "Input.dispatchKeyEvent" &&
			request.params["type"] === "keyDown" &&
			request.params["key"] === "Enter" &&
			fixture.nativeGetBlocked === true) {
			if (guardInstalled) guardBlocked = true;
			else if (fixture.submitUrl !== undefined) emit({
				method: "Fetch.requestPaused",
				sessionId: "page-session",
				params: {
					requestId: "native-get-submission",
					request: { url: fixture.submitUrl, method: fixture.submitMethod ?? "GET" },
					resourceType: "Document",
					frameId: "top-frame",
				},
			});
		} else if (request.method === "Input.dispatchKeyEvent" &&
			request.params["type"] === "keyDown" &&
			request.params["key"] === "Enter" &&
			fixture.submitUrl !== undefined) {
			emit({
				method: "Fetch.requestPaused",
				sessionId: "page-session",
				params: {
					requestId: "form-submission",
					request: { url: fixture.submitUrl, method: fixture.submitMethod ?? "POST" },
					resourceType: "Document",
					frameId: "top-frame",
				},
			});
		}
	});
	return Object.assign(peer, { fieldValues });
}

async function armFormPage(
	channel: BrowserChannel,
	peer: ReturnType<typeof fakeTransport>,
	takeovers: unknown[] = [],
): Promise<ReturnType<typeof armRequestBound>> {
	const bound = armRequestBound(channel, {
		exact: [{ method: "GET", url: pageUrl, frame: "top" }],
	}, (event) => takeovers.push(event), [{
		sessionId: "page-session",
		targetType: "page",
		topFrameId: "top-frame",
	}]);
	await Bun.sleep(0);
	expect(peer.sent.some((request) => request.method === "Target.setAutoAttach")).toBe(true);
	return bound;
}

async function reviewPage(
	channel: BrowserChannel,
	bound: ReturnType<typeof armRequestBound>,
	documentUrl = pageUrl,
	allowedOrigin = origin,
): Promise<FormBinding> {
	const reviewed = await reviewForm(channel, "page-session", {
		documentUrl,
		allowedOrigin,
		usernameField: "user",
		passwordField: "password",
		requestBound: bound,
	});
	if (reviewed.status !== "reviewed") throw new Error(`form review failed: ${reviewed.reason}`);
	return reviewed.binding;
}

const values = { username: "test-user", password: "test-password" };

function credentialInserts(peer: ReturnType<typeof formTransport>): Request[] {
	return peer.sent.filter((request) => request.method === "Runtime.callFunctionOn" && String(request.params["functionDeclaration"] ?? "").includes("execCommand"));
}

function insertedTexts(peer: ReturnType<typeof formTransport>): string[] {
	return credentialInserts(peer).map((request) => {
		const args = request.params["arguments"];
		const first = Array.isArray(args) ? args[0] : undefined;
		return first !== null && typeof first === "object" && "value" in first ? String(first.value ?? "") : "";
	});
}

describe("decideRequest", () => {
	test("denies a top-level document whose URL carries a filled secret", () => {
		const secret = "s3cret pass+7f3a";
		const bound: DocumentBound = { allowedOrigin: origin, secrets: [secret, "482915"] };
		const request = (method: string, url: string) => ({ method, url, resourceType: "Document", frame: "top" as const });
		expect(decideRequest(request("GET", `https://site.test/auth?password=${encodeURIComponent(secret)}`), bound)).toEqual({
			allow: false,
			reason: "the form would send the password in the page address",
		});
		expect(decideRequest(request("GET", `https://site.test/auth/s3cret%20pass%2B7f3a`), bound)).toEqual({
			allow: false,
			reason: "the form would send the password in the page address",
		});
		expect(decideRequest(request("GET", "https://site.test/auth?code=482915"), bound)).toEqual({
			allow: false,
			reason: "the form would send the password in the page address",
		});
		expect(decideRequest(request("POST", "https://site.test/auth"), bound)).toEqual({ allow: true });
		expect(decideRequest(request("POST", `https://site.test/auth?password=${encodeURIComponent(secret)}`), bound)).toEqual({
			allow: false,
			reason: "the form would send the password in the page address",
		});
		expect(decideRequest(request("GET", `https://site.test/auth?user=test-user`), bound)).toEqual({ allow: true });
	});

	test("requires every active document bound", () => {
		const cases: Array<{ name: string; request: typeof pageRequest; bound: DocumentBound; allow: boolean }> = [
			{ name: "exact step before sign-in", request: pageRequest, bound: { exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, allow: true },
			{ name: "step bound with matching origin", request: pageRequest, bound: { allowedOrigin: origin, exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, allow: true },
			{ name: "same-origin redirect outside exact step", request: { ...pageRequest, url: "https://site.test/redirected" }, bound: { allowedOrigin: origin, exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, allow: false },
			{ name: "exact URL on another origin", request: { ...pageRequest, url: "https://other.test/login" }, bound: { allowedOrigin: origin, exact: [{ method: "GET", url: "https://other.test/login", frame: "top" }] }, allow: false },
			{ name: "reviewed origin after sign-in", request: { ...pageRequest, url: "https://site.test/next" }, bound: { allowedOrigin: origin }, allow: true },
			{ name: "POST on reviewed origin", request: { ...pageRequest, method: "POST", url: "https://site.test/auth" }, bound: { allowedOrigin: origin }, allow: true },
			{ name: "off-origin after sign-in", request: { ...pageRequest, url: "https://other.test/login" }, bound: { allowedOrigin: origin }, allow: false },
			{ name: "no active bound", request: pageRequest, bound: {}, allow: false },
			{ name: "wrong exact frame", request: { ...pageRequest, frame: "any" }, bound: { exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, allow: false },
		];
		for (const item of cases) expect(decideRequest(item.request, item.bound).allow, item.name).toBe(item.allow);
	});
});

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

	test("pauses only documents and resumes attached worker targets", async () => {
		const peer = fakeTransport((request) => request.method === "Page.getFrameTree"
			? { frameTree: { frame: { id: "top-frame", loaderId: "loader-1", url: pageUrl } } }
			: {});
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, (event) => takeovers.push(event));
		await Bun.sleep(0);
		peer.emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "page-session", targetInfo: { type: "page", targetId: "page-target", url: pageUrl } },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		const enable = peer.sent.find((request) => request.method === "Fetch.enable");
		expect(enable?.params).toEqual({
			patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
		});
		expect(peer.sent.some((request) => request.method === "Emulation.setScriptExecutionDisabled")).toBe(false);
		peer.emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "worker-session", targetInfo: { type: "service_worker", targetId: "worker-target", url: "https://site.test/sw.js" } },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(peer.sent.some((request) => request.method === "Runtime.runIfWaitingForDebugger" && request.sessionId === "worker-session")).toBe(true);
		expect(takeovers).toEqual([]);
		guard.close();
		channel.close();
	});

	test("denies stale-session document events and releases them", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { allowedOrigin: origin }, (event) => takeovers.push(event), [{
			sessionId: "current-session",
			targetType: "page",
			topFrameId: "top-frame",
		}]);
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "previous-controller-session",
			params: {
				requestId: "old-session-request",
				request: { url: pageUrl, method: "GET" },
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
			origin,
			method: "GET",
			resourceType: "Document",
			reason: "browser channel is unarmed",
		});
		guard.close();
		channel.close();
	});

	test("continues iframe documents without applying the top-frame pin", async () => {
		const peer = fakeTransport((request) => request.method === "Page.getFrameTree"
			? { frameTree: { frame: { id: "top-frame", loaderId: "loader-1", url: pageUrl } } }
			: {});
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { allowedOrigin: origin }, (event) => takeovers.push(event));
		peer.emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "page-session", targetInfo: { type: "page", targetId: "page-target", url: pageUrl } },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "page-session",
			params: {
				requestId: "iframe-document",
				request: { url: "https://other.test/captcha", method: "GET" },
				resourceType: "Document",
				frameId: "child-frame",
			},
		});
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest").map((request) => request.params)).toEqual([{ requestId: "iframe-document" }]);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(0);
		expect(takeovers).toEqual([]);
		expect(guard.isActive()).toBe(true);
		guard.close();
		channel.close();
	});

	test("consumes an exact entry before acknowledging a duplicate document", async () => {
		let duplicateSent = false;
		const peer = fakeTransport(() => ({}), (request, emit) => {
			if (request.method === "Fetch.continueRequest" && !duplicateSent) {
				duplicateSent = true;
				emit({
					method: "Fetch.requestPaused",
					sessionId: "page-session",
					params: {
						requestId: "duplicate-document",
						request: { url: pageUrl, method: "GET" },
						resourceType: "Document",
						frameId: "top-frame",
					},
				});
			}
		});
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { exact: [{ method: "GET", url: pageUrl, frame: "top" }] }, () => {}, [{
			sessionId: "page-session",
			targetType: "page",
			topFrameId: "top-frame",
		}]);
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "page-session",
			params: {
				requestId: "first-document",
				request: { url: pageUrl, method: "GET" },
				resourceType: "Document",
				frameId: "top-frame",
			},
		});
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(1);
		guard.close();
		channel.close();
	});

	test("an origin-only bound continues a same-origin top-level request and fails a cross-origin one", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { allowedOrigin: origin }, (event) => takeovers.push(event), [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		guard.setBound({ allowedOrigin: origin, secrets: ["throwaway-password"] });
		guard.setBound({});
		expect(guard.pinnedOrigin()).toBe(origin);
		expect(guard.sessionFor("target-1")).toBe("session-1");
		expect(guard.sessionFor("target-missing")).toBeUndefined();
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "session-1",
			params: {
				requestId: "same-origin",
				request: { url: `${origin}/home`, method: "GET" },
				resourceType: "Document",
				frameId: "frame-1",
			},
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest").map((request) => request.params)).toEqual([{ requestId: "same-origin" }]);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(0);
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "session-1",
			params: {
				requestId: "cross-origin",
				request: { url: "https://other.test/home", method: "GET" },
				resourceType: "Document",
				frameId: "frame-1",
			},
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest").map((request) => request.params)).toEqual([
			{ requestId: "cross-origin", errorReason: "BlockedByClient" },
		]);
		expect(guard.sessionFor("target-1")).toBe("session-1");
		guard.close();
		channel.close();
	});

	test("secrets accumulate across setBound calls for the guard's life", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		guard.setBound({ secrets: ["pw-value"] });
		guard.setBound({ secrets: ["code-value"] });
		guard.setBound({});
		peer.emit({
			method: "Fetch.requestPaused",
			sessionId: "session-1",
			params: {
				requestId: "pw-url",
				request: { url: `${origin}/home?next=pw-value`, method: "GET" },
				resourceType: "Document",
				frameId: "frame-1",
			},
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest").map((request) => request.params)).toEqual([
			{ requestId: "pw-url", errorReason: "BlockedByClient" },
		]);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("a detached page session leaves the guard registries so release drains", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		peer.emit({
			method: "Page.frameStartedNavigating",
			sessionId: "session-1",
			params: { frameId: "frame-1" },
		});
		peer.emit({
			method: "Target.detachedFromTarget",
			params: { sessionId: "session-1" },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(guard.sessionFor("target-1")).toBeUndefined();
		expect(await guard.release()).toBe(true);
		expect(peer.sent.some((request) => request.method === "Target.setDiscoverTargets" && request.params["discover"] === false)).toBe(true);
		channel.close();
	});

	test("force release detaches every page session without waiting for a pending navigation", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [
			{ sessionId: "session-1", targetType: "page", topFrameId: "frame-1", targetId: "target-1" },
			{ sessionId: "session-2", targetType: "page", topFrameId: "frame-2", targetId: "target-2" },
		]);
		peer.emit({
			method: "Page.frameStartedNavigating",
			sessionId: "session-1",
			params: { frameId: "frame-1" },
		});
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(await guard.release({ force: true })).toBe(true);
		const detached = peer.sent
			.filter((request) => request.method === "Target.detachFromTarget")
			.map((request) => request.params["sessionId"])
			.sort();
		expect(detached).toEqual(["session-1", "session-2"]);
		expect(peer.sent.some((request) => request.method === "Target.setDiscoverTargets" && request.params["discover"] === false)).toBe(true);
		expect(peer.sent.some((request) => request.method === "Target.setAutoAttach" && request.params["autoAttach"] === false)).toBe(true);
		expect(guard.isActive()).toBe(false);
		channel.close();
	});

	test("force release returns false when a detach step rejects", async () => {
		const peer = fakeTransport((request) => request.method === "Target.detachFromTarget" ? { __error: "detach failed" } : {});
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [
			{ sessionId: "session-1", targetType: "page", topFrameId: "frame-1", targetId: "target-1" },
		]);
		expect(await guard.release({ force: true })).toBe(false);
		expect(peer.sent.some((request) => request.method === "Target.detachFromTarget" && request.params["sessionId"] === "session-1")).toBe(true);
		channel.close();
	});

	test("force release returns false when the channel already dropped", async () => {
		const peer = fakeTransport();
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [
			{ sessionId: "session-1", targetType: "page", topFrameId: "frame-1", targetId: "target-1" },
		]);
		await guard.ready;
		channel.close();
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(await guard.release({ force: true })).toBe(false);
	});

	test("force release returns false when a target attaching during release cannot be closed", async () => {
		const peer = fakeTransport(
			(request) => request.method === "Target.closeTarget" ? { __error: "close failed" } : {},
			(request, emit) => {
				if (request.method === "Target.setDiscoverTargets" && request.params["discover"] === false) {
					emit({
						method: "Target.attachedToTarget",
						params: { sessionId: "late-session", targetInfo: { type: "page", targetId: "late-target", url: "about:blank" } },
					});
				}
			},
		);
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [
			{ sessionId: "session-1", targetType: "page", topFrameId: "frame-1", targetId: "target-1" },
		]);
		expect(await guard.release({ force: true })).toBe(false);
		expect(peer.sent.some((request) => request.method === "Target.closeTarget" && request.params["targetId"] === "late-target")).toBe(true);
		channel.close();
	});

	test("launch on a held guard refuses a cross-origin url before any command and navigates same-origin on it", async () => {
		const url = `${origin}/launched`;
		const peer = fakeTransport((request) => {
			if (request.method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-2", loaderId: "loader-2", url: "about:blank" } } };
			if (request.method === "Target.createTarget") return { targetId: "target-2" };
			if (request.method === "Page.navigate") return { frameId: "frame-2" };
			return {};
		}, (request, emit) => {
			if (request.method === "Target.createTarget") {
				emit({
					method: "Target.attachedToTarget",
					params: { sessionId: "session-2", targetInfo: { type: "page", targetId: "target-2", url: "about:blank" } },
				});
			}
			if (request.method === "Page.navigate") {
				emit({
					method: "Fetch.requestPaused",
					sessionId: "session-2",
					params: { requestId: "doc-2", request: { url, method: "GET" }, resourceType: "Document", frameId: "frame-2" },
				});
			}
			if (request.method === "Fetch.continueRequest") {
				emit({ method: "Page.loadEventFired", sessionId: "session-2", params: {} });
			}
		});
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { allowedOrigin: origin, secrets: ["throwaway-password"] }, (event) => takeovers.push(event), [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		await guard.ready;
		let connects = 0;
		const connect = () => { connects += 1; return channel; };
		const sentBefore = peer.sent.length;
		await expect(launchBrowserTarget("container", "https://other.test/page", connect, { channel, requestBound: guard }))
			.rejects.toThrow("browser is locked to https://site.test until this task ends");
		expect(peer.sent).toHaveLength(sentBefore);
		expect(connects).toBe(0);
		expect(guard.isActive()).toBe(true);
		await launchBrowserTarget("container", url, connect, { channel, requestBound: guard });
		expect(connects).toBe(0);
		expect(peer.sent.some((request) => request.method === "Page.navigate" && request.params["url"] === url && request.sessionId === "session-2")).toBe(true);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(guard.isActive()).toBe(true);
		expect(guard.sessionFor("target-2")).toBe("session-2");
		expect(peer.sent.some((request) => request.method === "Target.detachFromTarget" && request.sessionId === "session-2")).toBe(false);
		expect(takeovers).toEqual([]);
		guard.close();
		channel.close();
	});

	test("a held launch continues a same-origin redirect hop and leaves the guard active", async () => {
		const url = `${origin}/reports`;
		const redirectUrl = `${origin}/reports/`;
		let continues = 0;
		const peer = fakeTransport((request) => {
			if (request.method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-2", loaderId: "loader-2", url: "about:blank" } } };
			if (request.method === "Target.createTarget") return { targetId: "target-2" };
			if (request.method === "Page.navigate") return { frameId: "frame-2" };
			return {};
		}, (request, emit) => {
			if (request.method === "Target.createTarget") {
				emit({
					method: "Target.attachedToTarget",
					params: { sessionId: "session-2", targetInfo: { type: "page", targetId: "target-2", url: "about:blank" } },
				});
			}
			if (request.method === "Page.navigate") {
				emit({
					method: "Fetch.requestPaused",
					sessionId: "session-2",
					params: { requestId: "doc-1", request: { url, method: "GET" }, resourceType: "Document", frameId: "frame-2" },
				});
			}
			if (request.method === "Fetch.continueRequest") {
				continues += 1;
				emit({ method: "Page.loadEventFired", sessionId: "session-2", params: {} });
				if (continues === 1) {
					emit({ method: "Page.frameRequestedNavigation", sessionId: "session-2", params: { frameId: "frame-2" } });
					emit({
						method: "Fetch.requestPaused",
						sessionId: "session-2",
						params: { requestId: "doc-2", request: { url: redirectUrl, method: "GET" }, resourceType: "Document", frameId: "frame-2" },
					});
				}
			}
		});
		const channel = new BrowserChannel(peer);
		const takeovers: unknown[] = [];
		const guard = armRequestBound(channel, { allowedOrigin: origin, secrets: ["throwaway-password"] }, (event) => takeovers.push(event), [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		await guard.ready;
		guard.setBound({});
		let connects = 0;
		const connect = () => { connects += 1; return channel; };
		await launchBrowserTarget("container", url, connect, { channel, requestBound: guard });
		expect(connects).toBe(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest").map((request) => request.params["requestId"])).toEqual(["doc-1", "doc-2"]);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(0);
		expect(guard.isActive()).toBe(true);
		expect(takeovers).toEqual([]);
		guard.close();
		channel.close();
	});

	test.each([
		["before the page is created", undefined, []],
		["while the page is created", "Target.createTarget", ["Target.createTarget"]],
	] as const)("a held launch cancelled %s never navigates and leaves the guard active", async (_when, during, sent) => {
		const controller = new AbortController();
		const peer = fakeTransport((request) => request.method === "Target.createTarget" ? { targetId: "target-2" } : {}, (request) => {
			if (request.method === during) controller.abort();
		});
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		await guard.ready;
		if (during === undefined) controller.abort();
		const err = await launchBrowserTarget("container", `${origin}/launched`, () => channel, { channel, requestBound: guard }, { abortSignal: controller.signal })
			.catch((error: unknown) => error);
		expect(err).toBe(controller.signal.reason);
		expect(peer.sent.map((r) => r.method).filter((m) => m === "Target.createTarget" || m === "Page.navigate")).toEqual([...sent]);
		expect(guard.isActive()).toBe(true);
		guard.close();
		channel.close();
	});

	test("a held launch is not satisfied by another page's allowed request", async () => {
		const url = `${origin}/launched`;
		const peer = fakeTransport((request) => {
			if (request.method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-2", loaderId: "loader-2", url: "about:blank" } } };
			if (request.method === "Target.createTarget") return { targetId: "target-2" };
			if (request.method === "Page.navigate") return { frameId: "frame-2" };
			return {};
		}, (request, emit) => {
			if (request.method === "Target.createTarget") {
				emit({
					method: "Target.attachedToTarget",
					params: { sessionId: "session-2", targetInfo: { type: "page", targetId: "target-2", url: "about:blank" } },
				});
			}
			if (request.method === "Page.navigate") {
				emit({
					method: "Fetch.requestPaused",
					sessionId: "session-1",
					params: { requestId: "other-doc", request: { url: `${origin}/other`, method: "GET" }, resourceType: "Document", frameId: "frame-1" },
				});
			}
		});
		const channel = new BrowserChannel(peer);
		const guard = armRequestBound(channel, { allowedOrigin: origin }, () => {}, [{
			sessionId: "session-1",
			targetType: "page",
			topFrameId: "frame-1",
			targetId: "target-1",
		}]);
		await guard.ready;
		await expect(launchBrowserTarget("container", url, () => channel, { channel, requestBound: guard }))
			.rejects.toThrow("browser launch navigation was not authorized");
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest").map((request) => request.params["requestId"])).toEqual(["other-doc"]);
		expect(guard.isActive()).toBe(true);
		guard.close();
		channel.close();
	}, 10_000);

	test("hands over before filling for an off-origin effective action", async () => {
		const peer = formTransport({ formAction: "https://other.test/auth" });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const result = await reviewForm(channel, "page-session", {
			documentUrl: pageUrl,
			allowedOrigin: origin,
			usernameField: "user",
			passwordField: "password",
			requestBound: guard,
		});
		expect(result.status).toBe("handover");
		expect(credentialInserts(peer)).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("hands over for non-top submission targets during review", async () => {
		const peer = formTransport({ formTarget: "sink" });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const reviewed = await reviewForm(channel, "page-session", {
			documentUrl: pageUrl,
			allowedOrigin: origin,
			usernameField: "user",
			passwordField: "password",
			requestBound: guard,
		});
		expect(reviewed.status).toBe("handover");
		expect(credentialInserts(peer)).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("rechecks the submission target before pressing Enter", async () => {
		const peer = formTransport({ changeTargetAfterSecondInsert: "sink" });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result.status).toBe("handover");
		expect(credentialInserts(peer)).toHaveLength(2);
		expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent" && request.params["key"] === "Enter")).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("resolves base URL and submitter formaction before setting the origin pin", async () => {
		const peer = formTransport({
			baseURL: "https://site.test/account/forms/",
			formAction: "submit",
			submitterAction: "../auth",
		});
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		expect(binding.baseURL).toBe("https://site.test/account/forms/");
		expect(binding.actionUrl).toBe("https://site.test/account/auth");
		expect(binding.allowedOrigin).toBe(origin);
		guard.close();
		channel.close();
	});

	test("hands over an explicit GET form before filling, for form and submitter methods", async () => {
		for (const fixture of [
			{ formMethod: "GET" },
			{ formMethod: "get" },
			{ formMethod: "post", submitterMethod: "GET" },
		] as FormFixture[]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const result = await reviewForm(channel, "page-session", {
				documentUrl: pageUrl,
				allowedOrigin: origin,
				usernameField: "user",
				passwordField: "password",
				requestBound: guard,
			});
			expect(result).toEqual({ status: "handover", reason: "the form would send the password in the page address" });
			expect(credentialInserts(peer)).toHaveLength(0);
			expect(peer.sent.filter((request) => request.method === "Runtime.callFunctionOn")).toHaveLength(0);
			guard.close();
			channel.close();
		}
	});

	test("hands over an explicit GET one-field form before filling", async () => {
		for (const fixture of [
			{ formMethod: "GET" },
			{ formMethod: "post", submitterMethod: "get" },
		] as FormFixture[]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const result = await reviewOneFieldForm(channel, "page-session", {
				documentUrl: pageUrl,
				allowedOrigin: origin,
				fieldName: "user",
				requestBound: guard,
			});
			expect(result).toEqual({ status: "handover", reason: "the form would send the password in the page address" });
			expect(credentialInserts(peer)).toHaveLength(0);
			guard.close();
			channel.close();
		}
	});

	test("blocks a no-method native GET submission inside the page and clears the filled fields", async () => {
		const peer = formTransport({
			nativeGetBlocked: true,
			submitMethod: "GET",
			submitUrl: "https://site.test/auth?user=test-user&password=test-password",
		});
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result).toEqual({ status: "handover", reason: "the form would send the password in the page address" });
		expect(peer.fieldValues.get(3) ?? "").toBe("");
		expect(peer.fieldValues.get(4) ?? "").toBe("");
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(0);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(0);
		expect(guard.isActive()).toBe(false);
		guard.close();
		channel.close();
	});

	test("blocks a no-method native GET one-field submission and clears the code field", async () => {
		const peer = formTransport({
			nativeGetBlocked: true,
			submitMethod: "GET",
			submitUrl: "https://site.test/auth?code=482915",
		});
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const reviewed = await reviewOneFieldForm(channel, "page-session", {
			documentUrl: pageUrl,
			allowedOrigin: origin,
			fieldName: "user",
			requestBound: guard,
		});
		if (reviewed.status !== "reviewed") throw new Error(`form review failed: ${reviewed.reason}`);
		const result = await fillAndSubmitOneField(channel, "page-session", reviewed.binding, "482915");
		expect(result).toEqual({ status: "handover", reason: "the form would send the password in the page address" });
		expect(peer.fieldValues.get(3) ?? "").toBe("");
		expect(insertedTexts(peer)).toEqual(["482915"]);
		guard.close();
		channel.close();
	});

	test("accepts a select and multipart form, then submits with Enter", async () => {
		const peer = formTransport({
			hasSelect: true,
			formMethod: "post",
			formEnctype: "multipart/form-data",
			submitMethod: "POST",
			submitUrl: "https://site.test/auth",
		});
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result).toEqual({ status: "submitted" });
		expect(insertedTexts(peer)).toEqual([
			values.username,
			values.password,
		]);
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent").map((request) => request.params["type"])).toContain("char");
		expect(peer.sent.filter((request) => request.method === "Input.dispatchMouseEvent")).toHaveLength(0);
		expect(guard.isActive()).toBe(true);
		guard.close();
		channel.close();
	});

	test("same-URL replacement and swapped form identities hand over before insertion", async () => {
		for (const change of [
			(fixture: FormFixture) => { fixture.loaderId = "loader-replaced"; },
			(fixture: FormFixture) => { fixture.replacePasswordAfterReview = true; },
		]) {
			const fixture: FormFixture = {};
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const binding = await reviewPage(channel, guard);
			change(fixture);
			const result = await fillAndSubmit(channel, "page-session", binding, values);
			expect(result.status).toBe("handover");
			expect(credentialInserts(peer)).toHaveLength(0);
			guard.close();
			channel.close();
		}
	});

	test("form action mutation after review and denial between fields stop credential entry", async () => {
		for (const fixture of [
			{ changeActionAfterFirstInsert: "https://other.test/auth" },
			{ denyAfterFirstInsert: true },
		]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const binding = await reviewPage(channel, guard);
			const result = await fillAndSubmit(channel, "page-session", binding, values);
			expect(result.status).toBe("handover");
			expect(insertedTexts(peer)).toEqual([
				values.username,
			]);
			expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent" && request.params["key"] === "Enter")).toHaveLength(0);
			guard.close();
			channel.close();
		}
	});

	test("an off-origin document request during Enter disarms the reviewed origin", async () => {
		const peer = formTransport({ submitUrl: "https://other.test/auth", submitMethod: "POST" });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result.status).toBe("handover");
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(1);
		expect(guard.isActive()).toBe(false);
		guard.close();
		channel.close();
	});

	test("hands over before credential insertion when focus moves during select-all", async () => {
		const peer = formTransport({ stealFocusOnSelectAll: 9 });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result).toEqual({ status: "handover", reason: "the reviewed field did not keep focus before credential insertion" });
		expect(peer.fieldValues.get(9)).toBeUndefined();
		expect(peer.fieldValues.get(3) ?? "").toBe("");
		expect(peer.fieldValues.get(4) ?? "").toBe("");
		expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent" && request.params["key"] === "Enter")).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("hands over before code insertion when focus moves during select-all", async () => {
		const peer = formTransport({ stealFocusOnSelectAll: 9 });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const reviewed = await reviewOneFieldForm(channel, "page-session", {
			documentUrl: pageUrl,
			allowedOrigin: origin,
			fieldName: "user",
			requestBound: guard,
		});
		if (reviewed.status !== "reviewed") throw new Error(`form review failed: ${reviewed.reason}`);
		const result = await fillAndSubmitOneField(channel, "page-session", reviewed.binding, "482915");
		expect(result).toEqual({ status: "handover", reason: "the reviewed field did not keep focus before credential insertion" });
		expect(peer.fieldValues.get(9)).toBeUndefined();
		expect(peer.fieldValues.get(3) ?? "").toBe("");
		guard.close();
		channel.close();
	});

	test("hands over and types no credential elsewhere when focus moves after the focus check", async () => {
		const peer = formTransport({ stealFocusAfterFocusCheck: 9 });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result.status).toBe("handover");
		expect(peer.fieldValues.get(3) ?? "").toBe("");
		expect(peer.fieldValues.get(4) ?? "").toBe("");
		expect(peer.fieldValues.get(9) ?? "").toBe("");
		expect([...peer.fieldValues.values()]).not.toContain(values.username);
		expect([...peer.fieldValues.values()]).not.toContain(values.password);
		expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent" && request.params["key"] === "Enter")).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("refocuses the reviewed password field and submits when focus moves after both credentials landed", async () => {
		const peer = formTransport({ stealFocusAfterLastInsertCheck: 9, formMethod: "post", submitMethod: "POST", submitUrl: "https://site.test/auth" });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result).toEqual({ status: "submitted" });
		expect(peer.fieldValues.get(3)).toBe(values.username);
		expect(peer.fieldValues.get(4)).toBe(values.password);
		expect(peer.fieldValues.get(9) ?? "").toBe("");
		expect(peer.sent.filter((request) => request.method === "DOM.focus" && request.params["nodeId"] === 4).length).toBeGreaterThan(0);
		guard.close();
		channel.close();
	});

	test("refocuses and submits when the page moves focus right after a credential landed", async () => {
		for (const stealFocusAfterInsert of [1, 2]) {
			const peer = formTransport({ stealFocusAfterInsert, formMethod: "post", submitMethod: "POST", submitUrl: "https://site.test/auth" });
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const binding = await reviewPage(channel, guard);
			const result = await fillAndSubmit(channel, "page-session", binding, values);
			expect(result).toEqual({ status: "submitted" });
			expect(peer.fieldValues.get(3)).toBe(values.username);
			expect(peer.fieldValues.get(4)).toBe(values.password);
			expect(peer.fieldValues.get(9) ?? "").toBe("");
			guard.close();
			channel.close();
		}
	});

	test("hands over before Enter when focus moves while the submit guard is installed", async () => {
		const peer = formTransport({ stealFocusOnGuardInstall: 9 });
		const channel = new BrowserChannel(peer);
		const guard = await armFormPage(channel, peer);
		const binding = await reviewPage(channel, guard);
		const result = await fillAndSubmit(channel, "page-session", binding, values);
		expect(result).toEqual({ status: "handover", reason: "the reviewed field did not keep focus before Enter" });
		expect(peer.fieldValues.get(9)).toBeUndefined();
		expect(peer.sent.filter((request) => request.method === "Input.dispatchKeyEvent" && request.params["key"] === "Enter")).toHaveLength(0);
		guard.close();
		channel.close();
	});

	test("refuses non-loopback cleartext document and action URLs", async () => {
		for (const fixture of [
			{ currentUrl: "http://site.test/login", baseURL: "http://site.test/login" },
			{ formAction: "http://other.test/auth" },
		]) {
			const peer = formTransport(fixture);
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const result = await reviewForm(channel, "page-session", {
				documentUrl: fixture.currentUrl ?? pageUrl,
				allowedOrigin: fixture.currentUrl ? "http://site.test" : origin,
				usernameField: "user",
				passwordField: "password",
				requestBound: guard,
			});
			expect(result.status).toBe("handover");
			guard.close();
			channel.close();
		}
	});

	test("scrubs credential-bearing protocol errors from logs", async () => {
		const logs: unknown[] = [];
		setLogWriter((record) => logs.push(record));
		setLogFile(null);
		try {
			const peer = formTransport();
			const channel = new BrowserChannel(peer);
			const guard = await armFormPage(channel, peer);
			const binding = await reviewPage(channel, guard);
			const result = await fillAndSubmit(channel, "page-session", binding, values);
			expect(result.status).toBe("submitted");
			expect(JSON.stringify(logs)).not.toContain(values.username);
			expect(JSON.stringify(logs)).not.toContain(values.password);
			guard.close();
			channel.close();
		} finally {
			setLogWriter(null);
			setLogFile(null);
		}
	});
});
