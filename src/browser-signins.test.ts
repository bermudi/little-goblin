import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { BrowserChannel } from "./browser-channel.ts";
import type { BrowserTransport, RequestBound } from "./browser-channel.ts";
import type { Conversation } from "./conversation-read.ts";
import type { AgentChild } from "./agent-children.ts";
import type { DesktopRow } from "./desktops-store.ts";
import { makeBrowserSignins } from "./browser-signins.ts";
import type { BrowserSigninPage } from "./browser-signin-channel.ts";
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

function browserChannel(currentUrl: () => string): BrowserChannel {
	let output: ReadableStreamDefaultController<Uint8Array> | undefined;
	const transport: BrowserTransport = {
		stdout: new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
		write(bytes) {
			const request = JSON.parse(new TextDecoder().decode(bytes).replace(/\0$/, "")) as {
				id: number;
				method: string;
			};
			const url = currentUrl();
			const result = request.method === "Target.getTargets"
				? { targetInfos: [{ targetId: "target-1", type: "page", url }] }
				: request.method === "Page.getFrameTree"
					? { frameTree: { frame: { id: "frame-1", loaderId: "loader-1", url } } }
					: request.method === "DOM.getDocument"
						? { root: { nodeId: 1, nodeName: "#document", documentURL: url } }
						: {};
			output?.enqueue(new TextEncoder().encode(`${JSON.stringify({ id: request.id, result })}\0`));
			return true;
		},
		close() { output?.close(); },
		exited: new Promise(() => {}),
	};
	return new BrowserChannel(transport);
}

function requestBound(): RequestBound {
	return {
		setBound() {},
		takeover() {},
		isActive() { return true; },
		isTopLevelPage(sessionId) { return sessionId === "session-1"; },
		onDecision() { return () => {}; },
		close() {},
		async release() { return true; },
		ready: Promise.resolve(true),
	};
}

function page(channel: BrowserChannel): BrowserSigninPage {
	const requestBoundValue = requestBound();
	return {
		channel,
		requestBound: requestBoundValue,
		sessionId: "session-1",
		targetId: "target-1",
		frameId: "frame-1",
		loaderId: "loader-1",
		documentUrl,
		actionOrigin: "https://accounts.example.test",
		binding: {
			sessionId: "session-1",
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

function rig(currentUrl: () => string) {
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
			return [
				{ ref: itemRef, title: "Example login", username: "throwaway-user", urls: ["https://accounts.example.test/profile"], hasTotp: true },
				{ ref: "pass://share-1017/item-other", title: "Sibling", username: "other-user", urls: ["https://sub.accounts.example.test/"], hasTotp: false },
			];
		},
		async readLogin() { calls.push("read-login"); return { username: "throwaway-user", password: "throwaway-password" }; },
		async totp() { calls.push("totp"); return "123456"; },
		async createLogin() { calls.push("create-login"); return null; },
	};
	const channel = browserChannel(currentUrl);
	const service = makeBrowserSignins({
		store: { db, get: (id) => id === parentId ? parent : null },
		children: { get: (id) => id === childId ? child : null },
		desktops: { get: (name) => name === "desk-1017" ? desktop() : null },
		pass,
		shareId: () => undefined,
		now: () => new Date("2026-12-14T00:00:00.000Z"),
		connect: async () => ({ kind: "ready", page: page(channel) }),
		browser: () => { throw new Error("no desktop browser in this test"); },
	});
	return { db, service, calls, channel, pass };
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
		children: { get: () => null },
		desktops: { get: () => null },
		pass: app.pass,
		shareId: () => undefined,
		now: () => new Date("2026-12-14T00:00:00.000Z"),
	});
	expect(restarted.status({ id: card.id, parentConversationId: parentId, childConversationId: childId })).toBe("uncertain");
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
