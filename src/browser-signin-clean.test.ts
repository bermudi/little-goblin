import { expect, test } from "bun:test";
import { BrowserChannel } from "./browser-channel.ts";
import type { BrowserTransport } from "./browser-channel.ts";
import { checkSigninPagesClean, closeOtherPages } from "./browser-signin-clean.ts";

const homeUrl = "https://accounts.example.test/home";

type Request = {
	id: number;
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
};

function pageChannel(
	documentRoot: unknown,
	options: {
		extraTarget?: boolean;
		sent?: string[];
		sentParams?: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }>;
		emitWaitingAttach?: boolean;
	} = {},
): BrowserChannel {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const closedTargets = new Set<string>();
	const createdTargets: string[] = [];
	const transport: BrowserTransport = {
		stdout: new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
		}),
		write(data) {
			const request = JSON.parse(new TextDecoder().decode(data).replace(/\0$/, "")) as Request;
			options.sent?.push(request.method);
			options.sentParams?.push({ method: request.method, params: request.params, ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }) });
			let result: unknown = {};
			if (request.method === "Target.getTargets") {
				const targetInfos: Array<{ targetId: string; type: string; url: string }> = [];
				if (!closedTargets.has("target-1")) targetInfos.push({ targetId: "target-1", type: "page", url: homeUrl });
				if (options.extraTarget === true && !closedTargets.has("target-2")) targetInfos.push({ targetId: "target-2", type: "page", url: homeUrl });
				for (const targetId of createdTargets) {
					if (!closedTargets.has(targetId)) targetInfos.push({ targetId, type: "page", url: "about:blank" });
				}
				result = { targetInfos };
			} else if (request.method === "Target.createTarget") {
				createdTargets.push("keep-1");
				result = { targetId: "keep-1" };
				if (options.emitWaitingAttach === true) {
					controller?.enqueue(new TextEncoder().encode(`${JSON.stringify({
						method: "Target.attachedToTarget",
						params: { sessionId: "created-session", targetInfo: { targetId: "keep-1", type: "page", url: "about:blank" }, waitingForDebugger: true },
					})}\0`));
				}
			} else if (request.method === "Target.closeTarget") {
				closedTargets.add(String(request.params["targetId"] ?? ""));
				result = {};
			} else if (request.method === "Target.attachToTarget") {
				result = { sessionId: "session-1" };
			} else if (request.method === "Page.getFrameTree") {
				result = { frameTree: { frame: { id: "frame-1", loaderId: "loader-2", url: homeUrl } } };
			} else if (request.method === "DOM.getDocument") {
				result = { root: documentRoot };
			}
			controller?.enqueue(new TextEncoder().encode(`${JSON.stringify({ id: request.id, result })}\0`));
			return true;
		},
		close() {
			controller?.close();
		},
		exited: new Promise(() => {}),
	};
	return new BrowserChannel(transport);
}

function spans(first: string, second: string): unknown {
	return {
		nodeType: 9,
		nodeName: "#document",
		backendNodeId: 1,
		children: [
			{
				nodeType: 1,
				nodeName: "DIV",
				backendNodeId: 2,
				children: [
					{
						nodeType: 1,
						nodeName: "SPAN",
						backendNodeId: 3,
						children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 4, nodeValue: first }],
					},
					{
						nodeType: 1,
						nodeName: "SPAN",
						backendNodeId: 5,
						children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 6, nodeValue: second }],
					},
				],
			},
		],
	};
}

test("a secret split across adjacent text nodes is still found in the page", async () => {
	const channel = pageChannel(spans("123", "456"));
	try {
		const checked = await checkSigninPagesClean(channel, {
			filled: { inputs: ["throwaway-user"], secrets: ["123456"] },
			boundTargetId: "target-1",
			boundLoaderId: "loader-1",
		});
		expect(checked).toEqual({ clean: false, reason: "page text still shows a filled secret" });
	} finally {
		channel.close();
	}
});

function paragraphs(first: string, second: string): unknown {
	const paragraph = (text: string, backendNodeId: number, childId: number) => ({
		nodeType: 1,
		nodeName: "P",
		backendNodeId,
		children: [{ nodeType: 3, nodeName: "#text", backendNodeId: childId, nodeValue: text }],
	});
	return {
		nodeType: 9,
		nodeName: "#document",
		backendNodeId: 1,
		children: [{
			nodeType: 1,
			nodeName: "DIV",
			backendNodeId: 2,
			children: [paragraph(first, 3, 4), paragraph(second, 5, 6)],
		}],
	};
}

test("a secret split across separate blocks is not rendered as one text", async () => {
	const channel = pageChannel(paragraphs("Order 123", "456 items"));
	try {
		const checked = await checkSigninPagesClean(channel, {
			filled: { inputs: ["throwaway-user"], secrets: ["123456"] },
			boundTargetId: "target-1",
			boundLoaderId: "loader-1",
		});
		expect(checked).toEqual({ clean: true });
	} finally {
		channel.close();
	}
});

test("with sessionFor the check runs on armed guard sessions and never attaches", async () => {
	const sent: string[] = [];
	const channel = pageChannel(spans("Wel", "come back"), { sent });
	try {
		const checked = await checkSigninPagesClean(channel, {
			filled: { inputs: ["throwaway-user"], secrets: ["123456"] },
			boundTargetId: "target-1",
			boundLoaderId: "loader-1",
			sessionFor: (targetId) => targetId === "target-1" ? "session-1" : undefined,
		});
		expect(checked).toEqual({ clean: true });
		expect(sent).not.toContain("Target.attachToTarget");
		expect(sent).not.toContain("Target.detachFromTarget");
	} finally {
		channel.close();
	}
});

test("a capture target without an armed session is not clean", async () => {
	const sent: string[] = [];
	const channel = pageChannel(spans("Wel", "come back"), { sent, extraTarget: true });
	try {
		const checked = await checkSigninPagesClean(channel, {
			filled: { inputs: ["throwaway-user"], secrets: ["123456"] },
			boundTargetId: "target-1",
			boundLoaderId: "loader-1",
			sessionFor: (targetId) => targetId === "target-1" ? "session-1" : undefined,
		});
		expect(checked).toEqual({ clean: false, reason: "a page is not under the sign-in lock" });
		expect(sent).not.toContain("Target.attachToTarget");
	} finally {
		channel.close();
	}
});

test("fresh closeOtherPages turns autoAttach off first and resumes any waiting session", async () => {
	const sent: string[] = [];
	const sentParams: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
	const channel = pageChannel(spans("Wel", "come back"), { sent, sentParams, emitWaitingAttach: true });
	try {
		const closed = await closeOtherPages(channel);
		expect(closed).toEqual({ keep: "keep-1", result: { clean: true } });
		const autoOff = sentParams.find((request) => request.method === "Target.setAutoAttach");
		expect(autoOff?.params).toEqual({ autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
		expect(sent.indexOf("Target.setAutoAttach")).toBeLessThan(sent.indexOf("Target.createTarget"));
		const runIndex = sentParams.findIndex((request) => request.method === "Runtime.runIfWaitingForDebugger");
		const detachIndex = sentParams.findIndex((request) => request.method === "Target.detachFromTarget");
		expect(runIndex).toBeGreaterThanOrEqual(0);
		expect(sentParams[runIndex]?.sessionId).toBe("created-session");
		expect(detachIndex).toBeGreaterThan(runIndex);
		expect(sentParams[detachIndex]?.params["sessionId"]).toBe("created-session");
	} finally {
		channel.close();
	}
});

test("held closeOtherPages does not touch autoAttach or waiting sessions", async () => {
	const sent: string[] = [];
	const channel = pageChannel(spans("Wel", "come back"), { sent, emitWaitingAttach: true });
	try {
		const closed = await closeOtherPages(channel, {
			sessionFor: (targetId) => targetId === "keep-1" ? "armed-session" : undefined,
		});
		expect(closed).toEqual({ keep: "keep-1", result: { clean: true } });
		expect(sent).not.toContain("Target.setAutoAttach");
		expect(sent).not.toContain("Runtime.runIfWaitingForDebugger");
	} finally {
		channel.close();
	}
});

test("a page whose rendered text has no filled secret passes the check", async () => {
	const channel = pageChannel(spans("Wel", "come back"));
	try {
		const checked = await checkSigninPagesClean(channel, {
			filled: { inputs: ["throwaway-user"], secrets: ["123456"] },
			boundTargetId: "target-1",
			boundLoaderId: "loader-1",
		});
		expect(checked).toEqual({ clean: true });
	} finally {
		channel.close();
	}
});
