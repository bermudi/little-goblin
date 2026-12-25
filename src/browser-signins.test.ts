import { Database } from "bun:sqlite";
import { expect, jest, test } from "bun:test";
import { BrowserChannel } from "./browser-channel.ts";
import type { BrowserTransport, DocumentBound, RequestBound, TakeoverEvent } from "./browser-channel.ts";
import type { Conversation } from "./conversation-read.ts";
import type { AgentChild } from "./agent-children.ts";
import type { DesktopRow } from "./desktops-store.ts";
import { makeBrowserSignins, type BrowserSigninCard } from "./browser-signins.ts";
import type { BrowserSigninPage } from "./browser-signin-channel.ts";
import { setLogFile, setLogStream } from "./log.ts";
import type { TaskPass } from "./task-pass.ts";

const parentId = "app/chat-1017";
const childId = "app/child-1017";
const documentUrl = "https://accounts.example.test/login";

function conversation(): Conversation {
	return {
		id: parentId,
		chatId: 0,
		threadId: null,
		title: null,
		titleImplicit: false,
		model: null,
		thinking: null,
		voice: false,
		memoryExcluded: false,
		memoryExcludedByProject: false,
		persona: "personal",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		agentType: null,
		programRunId: null,
		epoch: 0,
		createdAt: "2026-12-14T00:00:00.000Z",
	};
}

function desktop(): DesktopRow {
	return {
		name: "desk-1017",
		container: "throwaway-container",
		image: "not-built",
		network: false,
		reserved: false,
		leaseKind: "conversation",
		leaseId: childId,
		leaseExpiresAt: 1_900_000_000_000,
		lastObsId: null,
		lastObsUsed: false,
		lastObsHash: null,
		lastActSig: null,
		lastActFrameHash: null,
		bootGen: "boot-1",
		shotSeq: 0,
		createdAt: 0,
		lastUsedAt: 0,
	};
}

function browserChannel(
	currentUrl: () => string,
	onInsertText?: (text: string) => Promise<void> | undefined,
	options: { events?: string[]; totpLoaderId?: string; secondTarget?: boolean; onClose?: () => void; hangMethod?: string } = {},
): BrowserChannel {
	let totpForm = false;
	const closedTargets = new Set<string>();
	const createdTargets: string[] = [];
	let output: ReadableStreamDefaultController<Uint8Array> | undefined;
	const sendResult = (id: number, result: unknown) => {
		output?.enqueue(new TextEncoder().encode(`${JSON.stringify({ id, result })}\0`));
	};
	const reply = (method: string, params: Record<string, unknown>, url: string): unknown => {
		if (method === "DOM.resolveNode") return { object: { objectId: "form-object" } };
		if (method === "Runtime.callFunctionOn") return { result: { value: true } };
		if (method === "Runtime.evaluate") return { result: { value: false } };
		if (method === "Target.getTargets") {
			const targetInfos: Array<{ targetId: string; type: string; url: string }> = [];
			if (!closedTargets.has("target-1")) targetInfos.push({ targetId: "target-1", type: "page", url });
			if (options.secondTarget === true && !closedTargets.has("target-2")) {
				targetInfos.push({ targetId: "target-2", type: "page", url: "https://accounts.example.test/home" });
			}
			for (const targetId of createdTargets) {
				if (!closedTargets.has(targetId)) targetInfos.push({ targetId, type: "page", url: "about:blank" });
			}
			return { targetInfos };
		}
		if (method === "Target.createTarget") {
			createdTargets.push("keep-1");
			return { targetId: "keep-1" };
		}
		if (method === "Target.closeTarget") {
			closedTargets.add(String(params["targetId"] ?? ""));
			return {};
		}
		if (method === "Storage.getCookies") return { cookies: [] };
		if (method === "Storage.getUsageAndQuota") return { usage: 0 };
		if (method === "Target.attachToTarget") return { sessionId: "session-1" };
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1", loaderId: totpForm ? options.totpLoaderId ?? "loader-1" : "loader-1", url } } };
		if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeName: "#document", nodeType: 9, backendNodeId: 1, documentURL: url } };
		if (method === "DOM.querySelectorAll") {
			const selector = params["selector"];
			if (selector === "form") return { nodeIds: [2] };
			if (selector === "input, textarea, select, button") return { nodeIds: totpForm ? [3, 4] : [3, 4, 5] };
			return { nodeIds: [] };
		}
		if (method === "DOM.describeNode") {
			const backendNodeId = params["backendNodeId"];
			const nodeId = params["nodeId"] ?? (
				backendNodeId === 2 || backendNodeId === 102 ? 2
					: backendNodeId === 3 || backendNodeId === 103 ? 3
						: backendNodeId === 4 || backendNodeId === 104 ? 4
							: backendNodeId === 5 || backendNodeId === 105 ? 5
								: undefined
			);
			if (nodeId === 1) return { node: { nodeId: 1, nodeName: "#document", baseURL: url } };
			if (nodeId === 2) {
				return {
					node: {
						nodeId: 2,
						backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 2,
						nodeName: "FORM",
						localName: "form",
						attributes: totpForm
							? ["id", "otp-form", "method", "post", "action", "/verify"]
							: ["id", "login", "action", "/auth"],
					},
				};
			}
			if (totpForm && nodeId === 3) {
				return { node: { nodeId: 3, backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 3, nodeName: "INPUT", localName: "input", attributes: ["name", "code", "type", "text", "autocomplete", "one-time-code"] } };
			}
			if (totpForm && nodeId === 4) {
				return { node: { nodeId: 4, backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 4, nodeName: "BUTTON", localName: "button", attributes: ["id", "verify", "type", "submit"] } };
			}
			if (nodeId === 3) {
				return { node: { nodeId: 3, backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 3, nodeName: "INPUT", localName: "input", attributes: ["name", "user", "type", "text"] } };
			}
			if (nodeId === 4) {
				return { node: { nodeId: 4, backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 4, nodeName: "INPUT", localName: "input", attributes: ["name", "password", "type", "password"] } };
			}
			if (nodeId === 5) {
				return {
					node: {
						nodeId: 5,
						backendNodeId: typeof backendNodeId === "number" ? backendNodeId : 5,
						nodeName: "BUTTON",
						localName: "button",
						attributes: ["id", "submit", "type", "submit"],
					},
				};
			}
		}
		return {};
	};
	const transport: BrowserTransport = {
		stdout: new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
		write(bytes) {
			const request = JSON.parse(new TextDecoder().decode(bytes).replace(/\0$/, "")) as {
				id: number;
				method: string;
				params?: Record<string, unknown>;
			};
			options.events?.push(request.method);
			if (request.method === options.hangMethod) return true;
			const url = currentUrl();
			const params = request.params ?? {};
			if (request.method === "Input.dispatchKeyEvent" && params["type"] === "char" && params["key"] === "Enter") {
				if (options.totpLoaderId !== undefined) totpForm = true;
				output?.enqueue(new TextEncoder().encode(`${JSON.stringify({ method: "Page.frameRequestedNavigation", params: { frameId: "frame-1" }, sessionId: "session-1" })}\0`));
				output?.enqueue(new TextEncoder().encode(`${JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "session-1" })}\0`));
			}
			if (request.method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("execCommand")) {
				const args = params["arguments"];
				const first = Array.isArray(args) ? args[0] : undefined;
				const text = first !== null && typeof first === "object" && "value" in first ? String(first.value ?? "") : "";
				const pending = onInsertText?.(text);
				if (pending !== undefined) {
					void pending.then(() => sendResult(request.id, reply(request.method, params, url)));
					return true;
				}
			}
			sendResult(request.id, reply(request.method, params, url));
			return true;
		},
		close() { options.onClose?.(); output?.close(); },
		exited: new Promise(() => {}),
	};
	return new BrowserChannel(transport);
}

function requestBound(
	onRelease?: (options?: { force?: boolean }) => void,
	options: { onTakeover?: ((event: TakeoverEvent) => void) | undefined; setBounds?: DocumentBound[]; forceReleaseOk?: (() => boolean) | undefined } = {},
): RequestBound {
	let active = true;
	return {
		setBound(bound) { options.setBounds?.push(bound); },
		takeover(event) { active = false; options.onTakeover?.(event); },
		isActive() { return active; },
		isTopLevelPage(sessionId) { return active && (sessionId === "session-1" || sessionId === "session-2"); },
		sessionFor(targetId) {
			if (!active) return undefined;
			if (targetId === "target-1") return "session-1";
			if (targetId === "keep-1") return "session-keep";
			return undefined;
		},
		pinnedOrigin() { return "https://accounts.example.test"; },
		onDecision() { return () => {}; },
		close() { active = false; },
		async release(releaseOptions?: { force?: boolean }) {
			onRelease?.(releaseOptions);
			return releaseOptions?.force === true ? options.forceReleaseOk?.() ?? true : true;
		},
		ready: Promise.resolve(true),
	};
}

function page(
	channel: BrowserChannel,
	onRelease?: (options?: { force?: boolean }) => void,
	options: { onTakeover?: ((event: TakeoverEvent) => void) | undefined; setBounds?: DocumentBound[]; bound?: RequestBound; sessionId?: string; forceReleaseOk?: (() => boolean) | undefined } = {},
): BrowserSigninPage {
	const requestBoundValue = options.bound ?? requestBound(onRelease, options);
	const pageSessionId = options.sessionId ?? "session-1";
	return {
		channel,
		requestBound: requestBoundValue,
		sessionId: pageSessionId,
		targetId: "target-1",
		frameId: "frame-1",
		loaderId: "loader-1",
		documentUrl,
		actionOrigin: "https://accounts.example.test",
		binding: {
			sessionId: pageSessionId,
			frameId: "frame-1",
			loaderId: "loader-1",
			formBackendNodeId: 2,
			usernameBackendNodeId: 3,
			passwordBackendNodeId: 4,
			submitterBackendNodeId: 5,
			documentUrl,
			baseURL: documentUrl,
			actionUrl: "https://accounts.example.test/auth",
			allowedOrigin: "https://accounts.example.test",
			usernameField: "user",
			passwordField: "password",
			requestBound: requestBoundValue,
		},
	};
}

function rig(
	currentUrl: () => string,
	options: {
		onInsertText?: (text: string) => Promise<void> | undefined;
		leaseExpiresAt?: () => number;
		shareId?: () => string | undefined;
		createLogin?: (input: Parameters<TaskPass["createLogin"]>[0]) => Promise<string | null>;
		listLogins?: TaskPass["listLogins"];
		childStatus?: () => string;
		totpLoaderId?: string;
		events?: string[];
		secondTarget?: boolean;
		heldSessionId?: string;
		hangMethod?: string;
		forceReleaseOk?: () => boolean;
		freshChannel?: () => BrowserChannel;
		bootGen?: () => string;
		onReadLogin?: () => void;
	} = {},
) {
	const db = new Database(":memory:");
	const parent = conversation();
	const child: AgentChild = {
		conversationId: childId,
		parentConversationId: parentId,
		type: "computer",
		status: "running",
		task: "sign in",
		tools: ["request_login"],
		settlements: 0,
		createdAt: "2026-12-14T00:00:00.000Z",
		startedAt: "2026-12-14T00:00:00.000Z",
		settledAt: null,
		desktop: "desk-1017",
	};
	const itemRef = "pass://share-1017/item-1017";
	const calls: string[] = [];
	const pass: TaskPass = {
		async prepare() { return null; },
		async listLogins() {
			if (options.listLogins !== undefined) return await options.listLogins();
			return [
				{ ref: itemRef, title: "Example login", username: "throwaway-user", urls: ["https://accounts.example.test/profile"], hasTotp: true },
				{ ref: "pass://share-1017/item-other", title: "Sibling", username: "other-user", urls: ["https://sub.accounts.example.test/"], hasTotp: false },
				{ ref: "pass://share-1017/item-plain", title: "Plain", username: "plain-user", urls: ["http://accounts.example.test/"], hasTotp: false },
			];
		},
		async readLogin() { calls.push("read-login"); options.onReadLogin?.(); return { username: "throwaway-user", password: "throwaway-password" }; },
		async totp() { calls.push("totp"); return "123456"; },
		async createLogin(input) {
			calls.push("create-login");
			return options.createLogin === undefined ? null : await options.createLogin(input);
		},
	};
	let connectCalls = 0;
	let heldConnectCalls = 0;
	let browserCalls = 0;
	let releaseCalls = 0;
	let closeCalls = 0;
	let lastPage: BrowserSigninPage | undefined;
	const setBounds: DocumentBound[] = [];
	const releaseForces: boolean[] = [];
	const onRelease = (releaseOptions?: { force?: boolean }) => {
		releaseCalls += 1;
		releaseForces.push(releaseOptions?.force === true);
		options.events?.push("release");
	};
	const channel = browserChannel(currentUrl, options.onInsertText, {
		...(options.totpLoaderId === undefined ? {} : { totpLoaderId: options.totpLoaderId }),
		...(options.events === undefined ? {} : { events: options.events }),
		...(options.secondTarget === undefined ? {} : { secondTarget: options.secondTarget }),
		...(options.hangMethod === undefined ? {} : { hangMethod: options.hangMethod }),
		onClose: () => { closeCalls += 1; options.events?.push("channel-close"); },
	});
	const service = makeBrowserSignins({
		store: { db, get: (id) => id === parentId ? parent : null },
		children: {
			get: (id) => id === childId
				? { ...child, status: options.childStatus?.() ?? child.status }
				: null,
		},
		desktops: {
			get: (name) => name === "desk-1017"
				? {
					...desktop(),
					leaseExpiresAt: options.leaseExpiresAt?.() ?? desktop().leaseExpiresAt,
					bootGen: options.bootGen?.() ?? "boot-1",
				}
				: null,
		},
		pass,
		shareId: options.shareId ?? (() => undefined),
		now: () => new Date("2026-12-14T00:00:00.000Z"),
		connect: async (_container, connectOptions) => {
			connectCalls += 1;
			if (connectOptions?.held !== undefined) heldConnectCalls += 1;
			if (connectOptions?.held !== undefined) {
				lastPage = page(connectOptions.held.channel, onRelease, {
					bound: connectOptions.held.requestBound,
					onTakeover: connectOptions.onTakeover,
					...(options.heldSessionId === undefined ? {} : { sessionId: options.heldSessionId }),
				});
			} else {
				lastPage = page(channel, onRelease, { onTakeover: connectOptions?.onTakeover, setBounds, forceReleaseOk: options.forceReleaseOk });
			}
			return { kind: "ready", page: lastPage };
		},
		browser: () => {
			browserCalls += 1;
			if (options.freshChannel !== undefined) return options.freshChannel();
			throw new Error("no desktop browser in this test");
		},
	});
	return {
		db,
		parent,
		service,
		calls,
		channel,
		pass,
		setBounds,
		releaseForces,
		counts: () => ({ connectCalls, heldConnectCalls, browserCalls, releaseCalls, closeCalls }),
		bound: () => lastPage?.requestBound,
		lastPage: () => lastPage,
	};
}

function returnedCard(result: BrowserSigninCard | null | "other-chat"): BrowserSigninCard {
	if (result === null || result === "other-chat") throw new Error("private sign-in card was not returned");
	return result;
}

async function submittedManual(app: ReturnType<typeof rig>): Promise<BrowserSigninCard> {
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: false },
	));
	expect(updated.state).toBe("submitted");
	expect(await resultPromise).toEqual({ requestId: card.id, outcome: "submitted" });
	return updated;
}

test("matches saved logins by exact scheme and host, and hands over a stale page without reading fields", async () => {
	let currentUrl = documentUrl;
	const app = rig(() => currentUrl);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	expect(card?.candidates.map((candidate) => candidate.title)).toEqual(["Example login"]);
	expect(card?.candidates[0]?.username).toBe("throwaway-user");
	currentUrl = "https://attacker.example.test/login";
	const candidateId = card?.candidates[0]?.id;
	if (candidateId === undefined || card === null) throw new Error("private sign-in card was not created");
	const updated = await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId },
	);
	expect(updated).not.toBeNull();
	expect(app.calls).toEqual([]);
	expect((await resultPromise).outcome).toBe("handover");
	expect(JSON.stringify(updated)).not.toContain("throwaway-password");
	app.channel.close();
	app.db.close();
});

test("a crash during filling becomes uncertain on restart and cannot be retried", async () => {
	const app = rig(() => documentUrl);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	app.db.query("UPDATE browser_signin_requests SET state = 'filling' WHERE id = ?").run(card.id);
	const restarted = makeBrowserSignins({
		store: { db: app.db, get: (id) => id === parentId ? conversation() : null },
		children: {
			get: (id) => id === childId
				? { parentConversationId: parentId, type: "computer", status: "running", desktop: "desk-1017" }
				: null,
		},
		desktops: { get: (name) => name === "desk-1017" ? desktop() : null },
		pass: app.pass,
		shareId: () => undefined,
		now: () => new Date("2026-12-14T00:00:00.000Z"),
	});
	expect(restarted.status({ id: card.id, parentConversationId: parentId, childConversationId: childId })).toBe("uncertain");
	expect(restarted.attention().map((item) => item.state)).toEqual(["uncertain"]);
	expect(await restarted.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId: card.candidates[0]?.id ?? "" },
	)).toMatchObject({ state: "uncertain" });
	app.channel.close();
	app.db.close();
	void resultPromise;
});

test("a sign-in hold survives a restart: captures stay off, other tasks cannot claim, and a failed clear keeps it", async () => {
	const app = rig(() => documentUrl);
	app.db.run(`INSERT INTO browser_signin_holds (desktop, child_conversation_id, target_id, loader_id, origins_json, created_at)
		VALUES ('desk-1017', ?, 'target-1', 'loader-1', '["https://accounts.example.test"]', '2026-12-14T00:00:00.000Z')`, [childId]);
	const own = await app.service.captureGate(childId, "desk-1017");
	expect(own.ok).toBe(false);
	expect(own.ok ? "" : own.reason).toContain("the filled values are no longer known");
	const other = await app.service.captureGate("app/child-other", "desk-1017");
	expect(other.ok ? "" : other.reason).toContain("another task's sign-in session");
	expect((await app.service.captureGate(childId, "desk-free")).ok).toBe(true);
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	await app.service.claimGuard("desk-1017", { kind: "conversation", id: childId });
	await expect(app.service.claimGuard("desk-1017", { kind: "conversation", id: "app/child-other" }))
		.rejects.toThrow(/still holds a sign-in session/);
	await app.service.endTask(childId, "desk-1017");
	const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
	expect(kept.n).toBe(1);
	app.channel.close();
	app.db.close();
});

test("a hold left by a destroyed desktop does not block the new desktop of the same name", async () => {
	const app = rig(() => documentUrl);
	app.db.run(`INSERT INTO browser_signin_holds (desktop, child_conversation_id, target_id, loader_id, origins_json, created_at)
		VALUES ('desk-1017', ?, 'target-1', 'loader-1', '["https://accounts.example.test"]', '1969-12-31T00:00:00.000Z')`, [childId]);
	await app.service.claimGuard("desk-1017", { kind: "conversation", id: "app/child-other" });
	expect((await app.service.captureGate("app/child-other", "desk-1017")).ok).toBe(true);
	expect(app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds").get()).toEqual({ n: 0 });
	app.channel.close();
	app.db.close();
});

test("stops credential insertion when sign-in authority is lost while filling", async () => {
	for (const mode of ["abort", "lease"] as const) {
		let leaseExpiresAt = 1_900_000_000_000;
		let insertStartedResolve: (() => void) | undefined;
		const insertStarted = new Promise<void>((resolve) => {
			insertStartedResolve = resolve;
		});
		let releaseInsert: (() => void) | undefined;
		const released = new Promise<void>((resolve) => {
			releaseInsert = resolve;
		});
		const inserted: string[] = [];
		const app = rig(() => documentUrl, {
			leaseExpiresAt: () => leaseExpiresAt,
			onInsertText: (text) => {
				inserted.push(text);
				insertStartedResolve?.();
				return text === "throwaway-user" ? released : undefined;
			},
		});
		const resultPromise = app.service.request(childId, "desk-1017");
		for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
		const card = app.service.getForChild(parentId, childId);
		if (card === null) throw new Error("private sign-in card was not created");
		const controller = new AbortController();
		const decision = app.service.decide(
			{ id: card.id, parentConversationId: parentId, childConversationId: childId },
			{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: false },
			controller.signal,
		);
		await insertStarted;
		if (mode === "abort") controller.abort();
		else leaseExpiresAt = 0;
		releaseInsert?.();
		await decision;
		const result = await resultPromise;
		expect(inserted, mode).toEqual(["throwaway-user"]);
		expect(result).toEqual({
			requestId: card.id,
			outcome: "handover",
			reason: "the task or desktop changed during sign-in",
		});
		const row = app.db.query("SELECT state, reason FROM browser_signin_requests WHERE id = ?").get(card.id) as {
			state: string;
			reason: string | null;
		};
		expect(row, mode).toEqual({ state: "handover", reason: "the task or desktop changed during sign-in" });
		app.channel.close();
		app.db.close();
	}
});

test("a filled manual sign-in settles as submitted", async () => {
	const app = rig(() => documentUrl);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: false },
	));
	expect(updated.state).toBe("submitted");
	expect(await resultPromise).toEqual({ requestId: card.id, outcome: "submitted" });
	app.channel.close();
	app.db.close();
});

test("reports whether a manual login was saved to Proton Pass", async () => {
	const cases: Array<{
		name: string;
		shareId: () => string | undefined;
		createLogin?: () => Promise<string | null>;
		expected: "saved" | "failed";
		warned: boolean;
		called: boolean;
	}> = [
		{
			name: "saved",
			shareId: () => "share-1017-vault-01",
			createLogin: async () => "pass://share-1017-vault-01/item-1017",
			expected: "saved",
			warned: false,
			called: true,
		},
		{
			name: "no configured vault",
			shareId: () => undefined,
			expected: "failed",
			warned: true,
			called: false,
		},
		{
			name: "createLogin returns null",
			shareId: () => "share-1017-vault-01",
			createLogin: async () => null,
			expected: "failed",
			warned: true,
			called: true,
		},
		{
			name: "createLogin throws",
			shareId: () => "share-1017-vault-01",
			createLogin: async () => {
				throw new Error("pass-cli failed");
			},
			expected: "failed",
			warned: true,
			called: true,
		},
	];
	for (const item of cases) {
		const lines: string[] = [];
		setLogFile(null);
		setLogStream({ write(chunk: string) { lines.push(String(chunk)); return true; } } as unknown as NodeJS.WriteStream);
		try {
			const app = rig(() => documentUrl, {
				shareId: item.shareId,
				...(item.createLogin === undefined ? {} : { createLogin: item.createLogin }),
			});
			const resultPromise = app.service.request(childId, "desk-1017");
			for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
			const card = app.service.getForChild(parentId, childId);
			if (card === null) throw new Error("private sign-in card was not created");
			const updated = returnedCard(await app.service.decide(
				{ id: card.id, parentConversationId: parentId, childConversationId: childId },
				{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: true },
			));
			expect(updated.state, item.name).toBe("submitted");
			expect(updated.saved, item.name).toBe(item.expected);
			expect(app.calls.includes("create-login"), item.name).toBe(item.called);
			expect((await resultPromise).outcome, item.name).toBe("submitted");
			const row = app.db.query("SELECT state, saved FROM browser_signin_requests WHERE id = ?").get(card.id) as {
				state: string;
				saved: string | null;
			};
			expect(row, item.name).toEqual({ state: "submitted", saved: item.expected });
			const warned = lines.some((line) => line.includes("Pass save failed"));
			expect(warned, item.name).toBe(item.warned);
			app.channel.close();
			app.db.close();
		} finally {
			setLogStream(null);
		}
	}
});

test("a manual login without save requested has no Pass save outcome", async () => {
	const app = rig(() => documentUrl);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: false },
	));
	expect(updated.saved).toBeNull();
	expect(app.calls).not.toContain("create-login");
	await resultPromise;
	app.channel.close();
	app.db.close();
});

test("updates announce sign-in states with no private values", async () => {
	const app = rig(() => documentUrl, {
		shareId: () => "share-1017-vault-01",
		createLogin: async () => "pass://share-1017-vault-01/item-1017",
	});
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const open = app.service.updates();
	expect(open).toEqual([{
		parentConversationId: parentId,
		desktop: "desk-1017",
		childConversationId: childId,
		state: "open",
		version: expect.any(String),
	}]);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: true },
	));
	expect(updated.state).toBe("submitted");
	expect(updated.saved).toBe("saved");
	const done = app.service.updates();
	expect(done).toEqual([{
		parentConversationId: parentId,
		desktop: "desk-1017",
		childConversationId: childId,
		state: "submitted",
		version: expect.any(String),
	}]);
	expect(done[0]?.version).not.toBe(open[0]?.version);
	const serialized = JSON.stringify(done);
	expect(serialized).not.toContain("throwaway-user");
	expect(serialized).not.toContain("throwaway-password");
	expect(serialized).not.toContain(documentUrl);
	expect(serialized).not.toContain("Example login");
	expect(await resultPromise).toEqual({ requestId: card.id, outcome: "submitted" });
	app.channel.close();
	app.db.close();
});

test("an immediate Pass-list handover is announced as an update", async () => {
	const app = rig(() => documentUrl, {
		listLogins: async () => {
			throw new Error("pass-cli failed");
		},
	});
	const result = await app.service.request(childId, "desk-1017");
	expect(result).toEqual({
		requestId: expect.any(String),
		outcome: "handover",
		reason: "saved logins could not be listed",
	});
	expect(app.service.updates()).toEqual([{
		parentConversationId: parentId,
		desktop: "desk-1017",
		childConversationId: childId,
		state: "handover",
		version: expect.any(String),
	}]);
	expect(JSON.stringify(app.service.updates())).not.toContain("throwaway-user");
	app.channel.close();
	app.db.close();
});

test("attention retires an open request once the child is no longer running", async () => {
	let childStatus = "running";
	const app = rig(() => documentUrl, { childStatus: () => childStatus });
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	expect(app.service.attention()).toHaveLength(1);
	childStatus = "done";
	expect(app.service.attention()).toEqual([]);
	const row = app.db.query("SELECT state, reason FROM browser_signin_requests WHERE id = ?").get(card.id) as {
		state: string;
		reason: string | null;
	};
	expect(row).toEqual({ state: "handover", reason: "the browser task ended before sign-in finished" });
	app.channel.close();
	app.db.close();
	void resultPromise;
});

test("startup reconciliation retires an open request whose child is gone", async () => {
	const app = rig(() => documentUrl);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const restarted = makeBrowserSignins({
		store: { db: app.db, get: (id) => id === parentId ? conversation() : null },
		children: { get: () => null },
		desktops: { get: () => null },
		pass: app.pass,
		shareId: () => undefined,
		now: () => new Date("2026-12-14T00:00:00.000Z"),
	});
	const row = app.db.query("SELECT state, reason FROM browser_signin_requests WHERE id = ?").get(card.id) as {
		state: string;
		reason: string | null;
	};
	expect(row).toEqual({ state: "handover", reason: "the browser task ended before sign-in finished" });
	expect(restarted.attention()).toEqual([]);
	app.channel.close();
	app.db.close();
	void resultPromise;
});

test("a terminal handover card stays readable after its child settles and refuses decisions", async () => {
	let childStatus = "running";
	const app = rig(() => documentUrl, {
		childStatus: () => childStatus,
		listLogins: async () => {
			throw new Error("pass-cli failed");
		},
	});
	const result = await app.service.request(childId, "desk-1017");
	expect(result).toEqual({
		requestId: expect.any(String),
		outcome: "handover",
		reason: "saved logins could not be listed",
	});
	expect(app.service.getForChild(parentId, childId)?.state).toBe("handover");
	childStatus = "done";
	const settled = app.service.getForChild(parentId, childId);
	expect(settled).toMatchObject({
		state: "handover",
		reason: "saved logins could not be listed",
		candidates: [],
	});
	if (settled === null) throw new Error("settled handover card was not returned");
	const scope = { id: settled.id, parentConversationId: parentId, childConversationId: childId };
	expect(await app.service.decide(scope, {
		action: "choose",
		candidateId: "00000000-0000-4000-8000-000000000001",
	})).toBeNull();
	expect(await app.service.decide(scope, { action: "dismiss" })).toBeNull();
	expect(app.service.updates()).toEqual([{
		parentConversationId: parentId,
		desktop: "desk-1017",
		childConversationId: childId,
		state: "handover",
		version: expect.any(String),
	}]);
	const row = app.db.query("SELECT state, reason FROM browser_signin_requests WHERE id = ?").get(settled.id) as {
		state: string;
		reason: string | null;
	};
	expect(row).toEqual({ state: "handover", reason: "saved logins could not be listed" });
	expect(app.service.getForChild(parentId, "app/no-such-child")).toBeNull();
	app.channel.close();
	app.db.close();
});

test("a settled submitted and saved card keeps its result", async () => {
	let childStatus = "running";
	const app = rig(() => documentUrl, {
		childStatus: () => childStatus,
		shareId: () => "share-1017-vault-01",
		createLogin: async () => "pass://share-1017-vault-01/item-1017",
	});
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: true },
	));
	expect(updated).toMatchObject({ state: "submitted", saved: "saved" });
	expect(await resultPromise).toEqual({ requestId: card.id, outcome: "submitted" });
	const liveVersion = app.service.updates()[0]?.version ?? "";
	expect(liveVersion).not.toBe("");
	childStatus = "done";
	expect(app.service.updates()).toEqual([{
		parentConversationId: parentId,
		desktop: "desk-1017",
		childConversationId: childId,
		state: "submitted",
		version: liveVersion,
	}]);
	const settled = app.service.getForChild(parentId, childId);
	expect(settled).toMatchObject({ state: "submitted", saved: "saved", candidates: [] });
	if (settled === null) throw new Error("settled submitted card was not returned");
	expect(await app.service.decide(
		{ id: settled.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "dismiss" },
	)).toBeNull();
	app.channel.close();
	app.db.close();
});

test("a card read retires an open request whose child settled and shows it as handover", async () => {
	let childStatus = "running";
	const app = rig(() => documentUrl, { childStatus: () => childStatus });
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	childStatus = "done";
	const settled = app.service.getForChild(parentId, childId);
	expect(settled).toMatchObject({
		state: "handover",
		reason: "the browser task ended before sign-in finished",
		candidates: [],
	});
	const row = app.db.query("SELECT state, reason FROM browser_signin_requests WHERE id = ?").get(card.id) as {
		state: string;
		reason: string | null;
	};
	expect(row).toEqual({ state: "handover", reason: "the browser task ended before sign-in finished" });
	expect(app.service.attention()).toEqual([]);
	app.channel.close();
	app.db.close();
	void resultPromise;
});

test("a one-time code form that replaces the password form in the same document gets the second card", async () => {
	const app = rig(() => documentUrl, { totpLoaderId: "loader-1" });
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const candidateId = card.candidates[0]?.id;
	if (candidateId === undefined) throw new Error("no matching login was offered");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId },
	));
	expect(updated).toMatchObject({ state: "open", stage: "totp" });
	app.channel.close();
	app.db.close();
	void resultPromise;
});

const twoCodeLogins: TaskPass["listLogins"] = async () => [
	{ ref: "pass://share-1017/item-a", title: "Login A", username: "a-user", urls: ["https://accounts.example.test/"], hasTotp: true },
	{ ref: "pass://share-1017/item-b", title: "Login B", username: "b-user", urls: ["https://accounts.example.test/"], hasTotp: true },
];

async function reachSecondCard(withTotpLoader: string) {
	const app = rig(() => documentUrl, { totpLoaderId: withTotpLoader, listLogins: twoCodeLogins });
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const [first, second] = card.candidates;
	if (first === undefined || second === undefined) throw new Error("both logins were not offered");
	const updated = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId: first.id },
	));
	return { app, resultPromise, card, first, second, updated };
}

test("the second card offers only the login chosen for the password and refuses the other login's code", async () => {
	const { app, resultPromise, card, second, updated } = await reachSecondCard("loader-2");
	expect(updated).toMatchObject({ state: "open", stage: "totp" });
	expect(updated.candidates.map((candidate) => candidate.title)).toEqual(["Login A"]);
	const refused = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId: second.id },
	));
	expect(refused.state).toBe("handover");
	expect(refused.reason).toContain("login chosen for the password");
	expect(app.calls).not.toContain("totp");
	expect((await resultPromise).outcome).toBe("handover");
	app.channel.close();
	app.db.close();
});

test("after submit the guard stays armed and connected until endTask releases and closes it exactly once", async () => {
	const app = rig(() => documentUrl);
	await submittedManual(app);
	expect(app.counts()).toEqual({ connectCalls: 1, heldConnectCalls: 0, browserCalls: 0, releaseCalls: 0, closeCalls: 0 });
	expect(app.setBounds).toContainEqual({});
	expect(app.service.heldBrowser("desk-1017")?.requestBound).toBe(app.bound());
	expect(app.service.heldBrowser("desk-1017")?.channel).toBe(app.channel);
	await app.service.endTask(childId, "desk-1017");
	expect(app.counts().releaseCalls).toBe(1);
	expect(app.counts().closeCalls).toBe(1);
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	await app.service.endTask(childId, "desk-1017");
	expect(app.counts().releaseCalls).toBe(1);
	expect(app.counts().closeCalls).toBe(1);
	app.db.close();
});

test("claimGuard from another holder releases a held guard exactly once", async () => {
	const app = rig(() => documentUrl);
	await submittedManual(app);
	expect(app.counts().releaseCalls).toBe(0);
	await app.service.claimGuard("desk-1017", { kind: "conversation", id: "app/child-other" });
	expect(app.counts().releaseCalls).toBe(1);
	expect(app.counts().closeCalls).toBe(1);
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	app.db.close();
});

test("captureGate while held checks on the held channel without a new connection or an attach", async () => {
	const events: string[] = [];
	const app = rig(() => documentUrl, { events, totpLoaderId: "loader-2" });
	await submittedManual(app);
	const before = app.counts();
	const start = events.length;
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate).toEqual({ ok: true });
	expect(app.counts()).toEqual(before);
	const during = events.slice(start);
	expect(during).toContain("Target.getTargets");
	expect(during).not.toContain("Target.attachToTarget");
	expect(during).not.toContain("Target.detachFromTarget");
	app.channel.close();
	app.db.close();
});

test("captureGate while held refuses a target without an armed session", async () => {
	const app = rig(() => documentUrl, { totpLoaderId: "loader-2", secondTarget: true });
	await submittedManual(app);
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate.ok).toBe(false);
	expect(gate.ok ? "" : gate.reason).toContain("a page is not under the sign-in lock");
	app.channel.close();
	app.db.close();
});

test("a second request while held reuses the held channel and guard", async () => {
	const app = rig(() => documentUrl);
	await submittedManual(app);
	const firstBound = app.bound();
	const before = app.service.getForChild(parentId, childId);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30; attempt += 1) {
		const card = app.service.getForChild(parentId, childId);
		if (card !== null && card.id !== before?.id && card.state === "open") break;
		await Bun.sleep(0);
	}
	const card = app.service.getForChild(parentId, childId);
	if (card === null || card.id === before?.id) throw new Error("second sign-in card was not created");
	expect(app.counts().heldConnectCalls).toBe(1);
	expect(app.counts().browserCalls).toBe(0);
	expect(app.bound()).toBe(firstBound);
	expect(app.lastPage()?.channel).toBe(app.channel);
	const dismissed = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "dismiss" },
	));
	expect(dismissed.state).toBe("dismissed");
	expect((await resultPromise).outcome).toBe("dismissed");
	expect(app.counts().releaseCalls).toBe(0);
	expect(app.counts().closeCalls).toBe(0);
	app.channel.close();
	app.db.close();
});

test("endTask while held ends the session on the held channel before release and close, then later requests connect fresh", async () => {
	const events: string[] = [];
	const app = rig(() => documentUrl, { events });
	await submittedManual(app);
	const start = events.length;
	await app.service.endTask(childId, "desk-1017");
	const during = events.slice(start);
	expect(during).not.toContain("Target.attachToTarget");
	expect(during).not.toContain("Target.detachFromTarget");
	const created = during.indexOf("Target.createTarget");
	const released = during.indexOf("release");
	const closed = during.indexOf("channel-close");
	expect(created).toBeGreaterThanOrEqual(0);
	expect(released).toBeGreaterThan(created);
	expect(closed).toBeGreaterThan(released);
	expect((await app.service.captureGate(childId, "desk-1017")).ok).toBe(true);
	const before = app.service.getForChild(parentId, childId);
	const second = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30; attempt += 1) {
		const card = app.service.getForChild(parentId, childId);
		if (card !== null && card.id !== before?.id && card.state === "open") break;
		await Bun.sleep(0);
	}
	expect(app.counts().connectCalls).toBe(2);
	expect(app.counts().heldConnectCalls).toBe(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null || card.id === before?.id) throw new Error("fresh sign-in card was not created");
	returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "dismiss" },
	));
	expect((await second).outcome).toBe("dismissed");
	app.db.close();
});

test("a blocked navigation after submit refuses the next capture with the blocked origin", async () => {
	const app = rig(() => documentUrl, { totpLoaderId: "loader-2" });
	await submittedManual(app);
	const bound = app.bound();
	if (bound === undefined) throw new Error("sign-in guard is missing");
	bound.takeover({
		origin: "https://evil.example.test",
		method: "GET",
		resourceType: "Document",
		reason: "document is outside the reviewed origin",
	});
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate.ok).toBe(false);
	expect(gate.ok ? "" : gate.reason).toContain("captures are off until the page is clear: the page tried to leave the signed-in site (https://evil.example.test). Ask the operator to take over.");
	app.channel.close();
	app.db.close();
});

test("dismissing a held review on a replacement tab does not release or close the shared line", async () => {
	const app = rig(() => documentUrl, { totpLoaderId: "loader-2", heldSessionId: "session-2" });
	await submittedManual(app);
	const firstBound = app.bound();
	const before = app.service.getForChild(parentId, childId);
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30; attempt += 1) {
		const card = app.service.getForChild(parentId, childId);
		if (card !== null && card.id !== before?.id && card.state === "open") break;
		await Bun.sleep(0);
	}
	const card = app.service.getForChild(parentId, childId);
	if (card === null || card.id === before?.id) throw new Error("replacement sign-in card was not created");
	expect(app.lastPage()?.sessionId).toBe("session-2");
	expect(app.bound()).toBe(firstBound);
	const dismissed = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "dismiss" },
	));
	expect(dismissed.state).toBe("dismissed");
	expect((await resultPromise).outcome).toBe("dismissed");
	expect(app.counts().releaseCalls).toBe(0);
	expect(app.counts().closeCalls).toBe(0);
	expect((await app.service.captureGate(childId, "desk-1017")).ok).toBe(true);
	expect(app.counts().browserCalls).toBe(0);
	app.channel.close();
	app.db.close();
});

test("a takeover during the capture check refuses the capture", async () => {
	const app = rig(() => documentUrl, { totpLoaderId: "loader-2" });
	await submittedManual(app);
	const bound = app.bound();
	if (bound === undefined) throw new Error("sign-in guard is missing");
	const gatePromise = app.service.captureGate(childId, "desk-1017");
	bound.takeover({
		origin: "https://evil.example.test",
		method: "GET",
		resourceType: "Document",
		reason: "document is outside the reviewed origin",
	});
	const gate = await gatePromise;
	expect(gate.ok).toBe(false);
	expect(gate.ok ? "" : gate.reason).toContain("the page tried to leave the signed-in site (https://evil.example.test)");
	app.channel.close();
	app.db.close();
});

test("a same-origin exact-bound failure refuses captures with the lock-shut reason", async () => {
	const app = rig(() => documentUrl);
	await submittedManual(app);
	const bound = app.bound();
	if (bound === undefined) throw new Error("sign-in guard is missing");
	bound.takeover({
		origin: "https://accounts.example.test",
		method: "GET",
		resourceType: "Document",
		reason: "document is outside the exact step bound",
	});
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate.ok).toBe(false);
	const reason = gate.ok ? "" : gate.reason;
	expect(reason).toContain("the sign-in lock shut (document is outside the exact step bound)");
	expect(reason).not.toContain("tried to leave");
	app.channel.close();
	app.db.close();
});

test("liftLock with a dropped held channel closes frozen pages over a fresh connection and keeps the hold row", async () => {
	const events: string[] = [];
	let dropped = false;
	const fresh = browserChannel(() => documentUrl, undefined, { events });
	const app = rig(() => documentUrl, {
		events,
		forceReleaseOk: () => !dropped,
		freshChannel: () => fresh,
	});
	await submittedManual(app);
	dropped = true;
	app.channel.close();
	const start = events.length;
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	const during = events.slice(start);
	expect(app.releaseForces).toEqual([true]);
	const created = during.indexOf("Target.createTarget");
	const closed = during.indexOf("Target.closeTarget");
	expect(created).toBeGreaterThanOrEqual(0);
	expect(closed).toBeGreaterThan(created);
	expect(during.some((method) => method.startsWith("Storage."))).toBe(false);
	expect(app.counts().browserCalls).toBe(1);
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
	expect(kept.n).toBe(1);
	app.db.close();
});

test("a held teardown that times out closes the held channel and drops the held entry but keeps the hold row", async () => {
	const app = rig(() => documentUrl, { hangMethod: "Target.createTarget" });
	await submittedManual(app);
	expect(app.service.heldBrowser("desk-1017")).toBeDefined();
	jest.useFakeTimers();
	try {
		const ending = app.service.endTask(childId, "desk-1017");
		for (let attempt = 0; attempt < 10; attempt += 1) await Promise.resolve();
		jest.advanceTimersByTime(30_000);
		await ending;
	} finally {
		jest.useRealTimers();
	}
	expect(app.counts().closeCalls).toBe(1);
	expect(app.counts().releaseCalls).toBe(0);
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
	expect(kept.n).toBe(1);
	app.db.close();
});

test("a held teardown timeout leaves recovery pending until an operator lift closes the frozen pages", async () => {
	const events: string[] = [];
	const fresh = browserChannel(() => documentUrl, undefined, { events });
	const app = rig(() => documentUrl, { events, hangMethod: "Target.createTarget", freshChannel: () => fresh });
	await submittedManual(app);
	jest.useFakeTimers();
	try {
		const ending = app.service.endTask(childId, "desk-1017");
		for (let attempt = 0; attempt < 10; attempt += 1) await Promise.resolve();
		jest.advanceTimersByTime(30_000);
		await ending;
	} finally {
		jest.useRealTimers();
	}
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	expect(app.counts().browserCalls).toBe(0);
	const start = events.length;
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	const during = events.slice(start);
	const created = during.indexOf("Target.createTarget");
	const closedPage = during.indexOf("Target.closeTarget");
	expect(created).toBeGreaterThanOrEqual(0);
	expect(closedPage).toBeGreaterThan(created);
	expect(during.some((method) => method.startsWith("Storage."))).toBe(false);
	expect(app.counts().browserCalls).toBe(1);
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	expect(app.counts().browserCalls).toBe(1);
	const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
	expect(kept.n).toBe(1);
	app.db.close();
});

test("a teardown that fails after Take control lifted its lock does not mark recovery pending", async () => {
	const app = rig(() => documentUrl, { hangMethod: "Target.createTarget" });
	await submittedManual(app);
	const ending = app.service.endTask(childId, "desk-1017");
	for (let attempt = 0; attempt < 10; attempt += 1) await Promise.resolve();
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	await ending;
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	expect(app.counts().browserCalls).toBe(0);
	app.db.close();
});

test("a failed frozen-page recovery stays pending and the next lift retries it", async () => {
	const lines: string[] = [];
	setLogFile(null);
	setLogStream({ write(chunk: string) { lines.push(String(chunk)); return true; } } as unknown as NodeJS.WriteStream);
	try {
		let dropped = false;
		let connectOk = false;
		const fresh = browserChannel(() => documentUrl);
		const app = rig(() => documentUrl, {
			forceReleaseOk: () => !dropped,
			freshChannel: () => {
				if (!connectOk) throw new Error("connect failed");
				return fresh;
			},
		});
		await submittedManual(app);
		dropped = true;
		app.channel.close();
		await app.service.claimGuard("desk-1017", { kind: "operator" });
		expect(lines.join("")).toContain("browser sign-in frozen pages could not be closed; the next Take control retries");
		expect(app.counts().browserCalls).toBe(1);
		connectOk = true;
		await app.service.claimGuard("desk-1017", { kind: "operator" });
		expect(lines.join("")).toContain("browser sign-in frozen pages closed");
		expect(app.counts().browserCalls).toBe(2);
		await app.service.claimGuard("desk-1017", { kind: "operator" });
		expect(app.counts().browserCalls).toBe(2);
		const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
		expect(kept.n).toBe(1);
		app.db.close();
	} finally {
		setLogStream(null);
	}
});

test("operator claim lifts a held lock: release and close once, hold row kept, next captureGate uses a fresh connection", async () => {
	const app = rig(() => documentUrl);
	await submittedManual(app);
	expect(app.counts()).toEqual({ connectCalls: 1, heldConnectCalls: 0, browserCalls: 0, releaseCalls: 0, closeCalls: 0 });
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	expect(app.counts().releaseCalls).toBe(1);
	expect(app.releaseForces).toEqual([true]);
	expect(app.counts().closeCalls).toBe(1);
	expect(app.service.heldBrowser("desk-1017")).toBeUndefined();
	const kept = app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds WHERE desktop = 'desk-1017'").get() as { n: number };
	expect(kept.n).toBe(1);
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate.ok).toBe(false);
	expect(gate.ok ? "" : gate.reason).toContain("the desktop browser could not be reached");
	expect(app.counts().browserCalls).toBe(1);
	expect(app.counts().connectCalls).toBe(1);
	await app.service.claimGuard("desk-1017", { kind: "operator" });
	expect(app.counts().releaseCalls).toBe(1);
	expect(app.counts().closeCalls).toBe(1);
	app.db.close();
});

test("a fill then handover refuses the next capture with the lock-shut reason, not the left-site reason", async () => {
	let insertStartedResolve: (() => void) | undefined;
	const insertStarted = new Promise<void>((resolve) => {
		insertStartedResolve = resolve;
	});
	let releaseInsert: (() => void) | undefined;
	const released = new Promise<void>((resolve) => {
		releaseInsert = resolve;
	});
	const app = rig(() => documentUrl, {
		onInsertText: (text) => {
			insertStartedResolve?.();
			return text === "throwaway-user" ? released : undefined;
		},
	});
	const resultPromise = app.service.request(childId, "desk-1017");
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	const controller = new AbortController();
	const decision = app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: false },
		controller.signal,
	);
	await insertStarted;
	controller.abort();
	releaseInsert?.();
	await decision;
	expect(await resultPromise).toEqual({
		requestId: card.id,
		outcome: "handover",
		reason: "the task or desktop changed during sign-in",
	});
	const gate = await app.service.captureGate(childId, "desk-1017");
	expect(gate.ok).toBe(false);
	const reason = gate.ok ? "" : gate.reason;
	expect(reason).toContain("the sign-in lock shut (the task or desktop changed during sign-in)");
	expect(reason).not.toContain("tried to leave");
	app.channel.close();
	app.db.close();
});

test("the chosen login's one-time code still submits on the second card", async () => {
	const { app, resultPromise, card, first, updated } = await reachSecondCard("loader-2");
	expect(updated).toMatchObject({ state: "open", stage: "totp" });
	const submitted = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "choose", candidateId: first.id },
	));
	expect(submitted.state).toBe("submitted");
	expect(app.calls.filter((call) => call === "totp")).toHaveLength(1);
	expect((await resultPromise).outcome).toBe("submitted");
	app.channel.close();
	app.db.close();
});

async function openRequest(app: ReturnType<typeof rig>, signal?: AbortSignal) {
	const result = app.service.request(childId, "desk-1017", signal);
	for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
	const card = app.service.getForChild(parentId, childId);
	if (card === null) throw new Error("private sign-in card was not created");
	return { result, card, scope: { id: card.id, parentConversationId: parentId, childConversationId: childId } };
}

const manual = (password: string) => ({ action: "manual", username: "throwaway-user", password, saveToPass: false });

test("a sign-in card answers only to its own chat", async () => {
	const app = rig(() => documentUrl);
	const { card, scope } = await openRequest(app);
	const other = { ...scope, childConversationId: "app/child-other" };
	expect(app.service.status(other)).toBe("other-chat");
	expect(await app.service.decide(other, { action: "dismiss" })).toBe("other-chat");
	expect(await app.service.decide({ ...scope, parentConversationId: "app/chat-other" }, manual("throwaway-password"))).toBe("other-chat");
	expect(app.service.status(scope)).toBe("open");
	expect(app.service.getForChild(parentId, childId)?.id).toBe(card.id);
	app.channel.close();
	app.db.close();
});

test("an archived or restarted chat desktop refuses the answer and types nothing", async () => {
	for (const mode of ["archived", "rebooted"] as const) {
		let bootGen = "boot-1";
		const typed: string[] = [];
		const app = rig(() => documentUrl, { bootGen: () => bootGen, onInsertText: (text) => { typed.push(text); return undefined; } });
		const { result, scope } = await openRequest(app);
		if (mode === "archived") app.parent.archivedAt = "2026-12-14T00:00:00.000Z";
		else bootGen = "boot-2";
		await app.service.decide(scope, manual("throwaway-password"));
		expect(typed, mode).toEqual([]);
		expect((await result).outcome, mode).toBe("handover");
		if (mode === "archived") {
			expect((await app.service.request(childId, "desk-1017")).outcome).toBe("handover");
			expect(app.counts().connectCalls).toBe(1);
		}
		app.channel.close();
		app.db.close();
	}
});

test("a page that changes while the saved login is read gets nothing typed", async () => {
	let currentUrl = documentUrl;
	const typed: string[] = [];
	const app = rig(() => currentUrl, {
		onReadLogin: () => { currentUrl = "https://attacker.example.test/login"; },
		onInsertText: (text) => { typed.push(text); return undefined; },
	});
	const { result, card, scope } = await openRequest(app);
	await app.service.decide(scope, { action: "choose", candidateId: card.candidates[0]?.id });
	expect(app.calls).toEqual(["read-login"]);
	expect(typed).toEqual([]);
	expect((await result).outcome).toBe("handover");
	app.channel.close();
	app.db.close();
});

test("two answers at once type the login once", async () => {
	const typed: string[] = [];
	const app = rig(() => documentUrl, { onInsertText: (text) => { typed.push(text); return undefined; } });
	const { result, scope } = await openRequest(app);
	await Promise.all([app.service.decide(scope, manual("throwaway-password")), app.service.decide(scope, manual("throwaway-password"))]);
	expect(typed).toEqual(["throwaway-user", "throwaway-password"]);
	expect((await result).outcome).toBe("submitted");
	app.channel.close();
	app.db.close();
});

test("a dismissal cannot take back a sign-in that is being typed or is done", async () => {
	const typing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const app = rig(() => documentUrl, {
		onInsertText: () => { typing.resolve(); return release.promise; },
	});
	const { result, scope } = await openRequest(app);
	const answering = app.service.decide(scope, manual("throwaway-password"));
	await typing.promise;
	expect(returnedCard(await app.service.decide(scope, { action: "dismiss" })).state).toBe("filling");
	release.resolve();
	expect(returnedCard(await answering).state).toBe("submitted");
	expect((await result).outcome).toBe("submitted");
	expect(returnedCard(await app.service.decide(scope, { action: "dismiss" })).state).toBe("submitted");
	app.channel.close();
	app.db.close();
});

test("a stopped task dismisses its sign-in card", async () => {
	for (const when of ["before", "after"] as const) {
		const app = rig(() => documentUrl);
		const stop = new AbortController();
		if (when === "before") stop.abort();
		const result = app.service.request(childId, "desk-1017", stop.signal);
		if (when === "after") {
			for (let attempt = 0; attempt < 30 && app.service.attention().length === 0; attempt += 1) await Bun.sleep(0);
			stop.abort();
		}
		expect((await result).outcome, when).toBe("dismissed");
		expect(app.service.getForChild(parentId, childId)?.state, when).toBe("dismissed");
		app.channel.close();
		app.db.close();
	}
});

test("a second sign-in keeps the first password and site under watch", async () => {
	let currentUrl = documentUrl;
	const app = rig(() => currentUrl);
	app.db.run(`INSERT INTO browser_signin_holds (desktop, child_conversation_id, target_id, loader_id, origins_json, created_at)
		VALUES ('desk-1017', ?, 'target-1', 'loader-1', '["https://earlier.example.test"]', '2026-12-14T00:00:00.000Z')`, [childId]);
	for (const password of ["first-password-1017", "second-password-1017"]) {
		const { result, scope } = await openRequest(app);
		expect(returnedCard(await app.service.decide(scope, manual(password))).state).toBe("submitted");
		await result;
	}
	expect(app.db.query("SELECT origins_json AS origins FROM browser_signin_holds").get()).toEqual({
		origins: JSON.stringify(["https://earlier.example.test", "https://accounts.example.test"]),
	});
	currentUrl = `${documentUrl}?echo=first-password-1017`;
	expect(await app.service.captureGate(childId, "desk-1017")).toMatchObject({
		ok: false,
		reason: expect.stringContaining("a page address still shows a filled secret"),
	});
	await app.service.endTask("app/child-other", "desk-1017");
	expect(app.db.query("SELECT COUNT(*) AS n FROM browser_signin_holds").get()).toEqual({ n: 1 });
	app.channel.close();
	app.db.close();
});

test("a card that goes stale while waiting ends the request and unlocks the page", async () => {
	let leaseExpiresAt = desktop().leaseExpiresAt ?? 0;
	const app = rig(() => documentUrl, { leaseExpiresAt: () => leaseExpiresAt });
	const { result, card } = await openRequest(app);
	const answered: unknown[] = [];
	void result.then((value) => answered.push(value));
	leaseExpiresAt = 0;
	expect(app.service.attention()).toEqual([]);
	for (let attempt = 0; attempt < 30 && answered.length === 0; attempt += 1) await Bun.sleep(0);
	expect(answered).toEqual([{ requestId: card.id, outcome: "handover", reason: "the browser task ended before sign-in finished" }]);
	expect(app.counts().releaseCalls).toBe(1);
	app.channel.close();
	app.db.close();
});

test("a one-time code card refuses a typed username and password", async () => {
	const { app, resultPromise, card } = await reachSecondCard("loader-2");
	const answered = returnedCard(await app.service.decide(
		{ id: card.id, parentConversationId: parentId, childConversationId: childId },
		{ action: "manual", username: "throwaway-user", password: "throwaway-password", saveToPass: true },
	));
	expect(answered).toMatchObject({ state: "handover", reason: "this code form needs a saved one-time code" });
	expect(app.calls).toEqual(["read-login"]);
	expect((await resultPromise).outcome).toBe("handover");
	app.channel.close();
	app.db.close();
});
