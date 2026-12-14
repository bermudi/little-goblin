import { expect, test } from "bun:test";
import { BrowserChannel } from "./browser-channel.ts";
import type { BrowserTransport } from "./browser-channel.ts";
import { connectAndReviewSigninPage } from "./browser-signin-channel.ts";

const documentUrl = "https://accounts.example.test/login";
const origin = "https://accounts.example.test";

type Request = {
	id: number;
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
};

function fakeChannel(reply: (request: Request, emit: (value: unknown) => void) => unknown) {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	let closed = false;
	const sent: Request[] = [];
	const encode = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\0`);
	const transport: BrowserTransport = {
		stdout: new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
		}),
		write(data) {
			const request = JSON.parse(new TextDecoder().decode(data).replace(/\0$/, "")) as Request;
			sent.push(request);
			const emit = (value: unknown) => {
				controller?.enqueue(encode(value));
			};
			const result = reply(request, emit);
			if (result instanceof Promise) {
				void result.then((value) => {
					if (value !== undefined) emit({ id: request.id, result: value });
				});
			} else if (result !== undefined) {
				queueMicrotask(() => emit({ id: request.id, result }));
			}
			return true;
		},
		close() {
			closed = true;
			controller?.close();
		},
		exited: new Promise(() => {}),
	};
	return { channel: new BrowserChannel(transport), sent, closed: () => closed };
}

function pageReply(request: Request, emit: (value: unknown) => void): unknown {
	const params = request.params;
	if (request.method === "Target.getTargets") {
		return { targetInfos: [{ targetId: "target-1", type: "page", url: documentUrl }] };
	}
	if (request.method === "Target.setDiscoverTargets" || request.method === "Target.setAutoAttach" ||
		request.method === "Page.enable" || request.method === "Fetch.enable" ||
		request.method === "Runtime.runIfWaitingForDebugger") return {};
	if (request.method === "Page.getFrameTree") {
		return { frameTree: { frame: { id: "frame-1", loaderId: "loader-1", url: documentUrl } } };
	}
	if (request.method === "DOM.getDocument") {
		return { root: { nodeId: 1, nodeName: "#document", documentURL: documentUrl } };
	}
	if (request.method === "DOM.querySelectorAll") {
		const selector = params["selector"];
		if (selector === "form") return { nodeIds: [2] };
		if (selector === "input, textarea, select, button") return { nodeIds: [3, 4, 5] };
		return { nodeIds: [] };
	}
	if (request.method === "DOM.describeNode") {
		const backendNodeId = params["backendNodeId"];
		const nodeId = params["nodeId"] ?? (
			backendNodeId === 102 ? 2
				: backendNodeId === 103 ? 3
					: backendNodeId === 104 ? 4
						: backendNodeId === 105 ? 5
							: undefined
		);
		if (nodeId === 1) return { node: { nodeId: 1, nodeName: "#document", baseURL: documentUrl } };
		if (nodeId === 2) {
			return {
				node: {
					nodeId: 2,
					backendNodeId: 102,
					nodeName: "FORM",
					localName: "form",
					attributes: ["id", "login", "action", "/auth"],
				},
			};
		}
		if (nodeId === 3) {
			return { node: { nodeId: 3, backendNodeId: 103, nodeName: "INPUT", localName: "input", attributes: ["name", "user", "type", "text"] } };
		}
		if (nodeId === 4) {
			return { node: { nodeId: 4, backendNodeId: 104, nodeName: "INPUT", localName: "input", attributes: ["name", "password", "type", "password"] } };
		}
		if (nodeId === 5) {
			return {
				node: {
					nodeId: 5,
					backendNodeId: 105,
					nodeName: "BUTTON",
					localName: "button",
					attributes: ["id", "submit", "type", "submit"],
				},
			};
		}
	}
	if (request.method === "Target.attachToTarget") {
		emit({
			method: "Target.attachedToTarget",
			params: { sessionId: "session-1", targetInfo: { targetId: "target-1", type: "page", url: documentUrl } },
		});
		return { sessionId: "session-1" };
	}
	return {};
}

test("the fallback attach listener catches an attachment emitted inside the attach command", async () => {
	const peer = fakeChannel(pageReply);
	const review = await connectAndReviewSigninPage("fake-container", { connect: () => peer.channel });
	try {
		expect(review.kind).toBe("ready");
		if (review.kind === "ready") {
			expect(review.page.sessionId).toBe("session-1");
			expect(review.page.documentUrl).toBe(documentUrl);
			expect(review.page.binding.allowedOrigin).toBe(origin);
		}
		expect(peer.sent.filter((request) => request.method === "Target.attachToTarget")).toHaveLength(1);
	} finally {
		if (review.kind === "ready") {
			await review.page.requestBound.release();
			review.page.channel.close();
		} else {
			peer.channel.close();
		}
	}
}, 10_000);

test("a handover for an unarmed page releases interception and closes the channel", async () => {
	const peer = fakeChannel((request, emit) => {
		if (request.method === "Target.getTargets") {
			emit({
				method: "Target.attachedToTarget",
				params: { sessionId: "session-1", targetInfo: { targetId: "target-1", type: "page", url: documentUrl } },
			});
			return { targetInfos: [{ targetId: "target-1", type: "page", url: documentUrl }] };
		}
		if (request.method === "Page.getFrameTree") return new Promise(() => {});
		return {};
	});
	try {
		const review = await connectAndReviewSigninPage("fake-container", { connect: () => peer.channel });
		expect(review).toEqual({ kind: "handover", reason: "browser page could not be armed" });
		expect(peer.closed()).toBe(true);
		expect(peer.sent).toContainEqual(expect.objectContaining({
			method: "Target.setAutoAttach",
			params: { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
		}));
	} finally {
		peer.channel.close();
	}
}, 10_000);
