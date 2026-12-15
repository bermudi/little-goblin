import { expect, test } from "bun:test";
import { BrowserChannel, armRequestBound } from "./browser-channel.ts";
import type { BrowserTransport, RequestBound } from "./browser-channel.ts";
import { connectAndReviewSigninPage, reviewSigninTotpPage } from "./browser-signin-channel.ts";
import type { BrowserSigninPage } from "./browser-signin-channel.ts";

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

type TotpFormFixture = {
	fieldName: string;
	fieldExtraAttributes?: string[];
	formAction?: string;
	formId?: string;
	buttonId?: string;
	buttonValue?: string;
};

function totpFormReply(fixture: TotpFormFixture): (request: Request) => unknown {
	const fieldAttributes = ["name", fixture.fieldName, "type", "text", ...(fixture.fieldExtraAttributes ?? [])];
	const formAttributes = [
		"id", fixture.formId ?? "second-form",
		"method", "post",
		"action", fixture.formAction ?? "/second",
	];
	const buttonAttributes = ["id", fixture.buttonId ?? "save", "type", "submit", ...(fixture.buttonValue === undefined ? [] : ["value", fixture.buttonValue])];
	return (request) => {
		const params = request.params;
		if (request.method === "Target.getTargets") {
			return { targetInfos: [{ targetId: "target-1", type: "page", url: documentUrl }] };
		}
		if (request.method === "Target.setDiscoverTargets" || request.method === "Target.setAutoAttach" ||
			request.method === "Page.enable" || request.method === "Fetch.enable" ||
			request.method === "Runtime.runIfWaitingForDebugger") return {};
		if (request.method === "Page.getFrameTree") {
			return { frameTree: { frame: { id: "frame-1", loaderId: "loader-2", url: documentUrl } } };
		}
		if (request.method === "DOM.getDocument") {
			return { root: { nodeId: 1, nodeName: "#document", documentURL: documentUrl } };
		}
		if (request.method === "DOM.querySelectorAll") {
			const selector = params["selector"];
			if (selector === "form") return { nodeIds: [2] };
			if (selector === "input, textarea, select, button") return { nodeIds: [3, 4] };
			return { nodeIds: [] };
		}
		if (request.method === "DOM.describeNode") {
			const nodeId = params["nodeId"];
			if (nodeId === 1) return { node: { nodeId: 1, nodeName: "#document", baseURL: documentUrl } };
			if (nodeId === 2) {
				return { node: { nodeId: 2, backendNodeId: 102, nodeName: "FORM", localName: "form", attributes: formAttributes } };
			}
			if (nodeId === 3) {
				return { node: { nodeId: 3, backendNodeId: 103, nodeName: "INPUT", localName: "input", attributes: fieldAttributes } };
			}
			if (nodeId === 4) {
				return { node: { nodeId: 4, backendNodeId: 104, nodeName: "BUTTON", localName: "button", attributes: buttonAttributes } };
			}
		}
		return {};
	};
}

async function totpPageFor(fixture: TotpFormFixture): Promise<{ page: BrowserSigninPage; bound: RequestBound; channel: BrowserChannel }> {
	const peer = fakeChannel(totpFormReply(fixture));
	const bound = armRequestBound(peer.channel, { allowedOrigin: origin }, () => {}, [{
		sessionId: "session-1",
		targetType: "page",
		topFrameId: "frame-1",
	}]);
	await bound.ready;
	const page: BrowserSigninPage = {
		channel: peer.channel,
		requestBound: bound,
		sessionId: "session-1",
		targetId: "target-1",
		frameId: "frame-1",
		loaderId: "loader-1",
		documentUrl,
		actionOrigin: origin,
		binding: {
			sessionId: "session-1",
			frameId: "frame-1",
			loaderId: "loader-1",
			formBackendNodeId: 102,
			usernameBackendNodeId: 103,
			passwordBackendNodeId: 104,
			submitterBackendNodeId: 105,
			documentUrl,
			baseURL: documentUrl,
			actionUrl: `${origin}/auth`,
			allowedOrigin: origin,
			usernameField: "user",
			passwordField: "password",
			requestBound: bound,
		},
	};
	return { page, bound, channel: peer.channel };
}

test("a one-field form without one-time-code evidence is not reviewed as a code challenge", async () => {
	const { page, channel } = await totpPageFor({ fieldName: "profile", formAction: "/profile", formId: "profile-form", buttonId: "save" });
	try {
		expect(await reviewSigninTotpPage(page)).toEqual({
			kind: "handover",
			reason: "the second form could not be confirmed as a one-time code challenge",
		});
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("a one-time-code field is reviewed as a code challenge", async () => {
	const { page, channel } = await totpPageFor({ fieldName: "code", formAction: "/otp", formId: "otp-form", buttonId: "verify" });
	try {
		const reviewed = await reviewSigninTotpPage(page);
		expect(reviewed.kind).toBe("reviewed");
		if (reviewed.kind === "reviewed") {
			expect(reviewed.page.totpBinding?.fieldName).toBe("code");
			expect(reviewed.page.totpBinding?.actionUrl).toBe(`${origin}/otp`);
		}
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("the one-time-code autocomplete token counts as challenge evidence", async () => {
	const { page, channel } = await totpPageFor({
		fieldName: "field",
		fieldExtraAttributes: ["autocomplete", "one-time-code"],
		formAction: "/second",
		formId: "second-form",
		buttonId: "continue-button",
	});
	try {
		expect((await reviewSigninTotpPage(page)).kind).toBe("reviewed");
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("a bare code placeholder and a Verify button are not one-time-code evidence", async () => {
	const { page, channel } = await totpPageFor({
		fieldName: "profile",
		fieldExtraAttributes: ["placeholder", "Enter code"],
		formAction: "/profile",
		formId: "profile-form",
		buttonId: "save",
		buttonValue: "Verify",
	});
	try {
		expect(await reviewSigninTotpPage(page)).toEqual({
			kind: "handover",
			reason: "the second form could not be confirmed as a one-time code challenge",
		});
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("a verification_code field is reviewed as a code challenge", async () => {
	const { page, channel } = await totpPageFor({ fieldName: "verification_code" });
	try {
		expect((await reviewSigninTotpPage(page)).kind).toBe("reviewed");
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("verification wording on the field counts as challenge evidence", async () => {
	const { page, channel } = await totpPageFor({
		fieldName: "response",
		fieldExtraAttributes: ["placeholder", "Enter the verification code"],
	});
	try {
		expect((await reviewSigninTotpPage(page)).kind).toBe("reviewed");
	} finally {
		await page.requestBound.release();
		channel.close();
	}
});

test("a held review reuses the held channel and guard without connecting again", async () => {
	const peer = fakeChannel(pageReply);
	const bound = armRequestBound(peer.channel, { allowedOrigin: origin }, () => {}, [{
		sessionId: "session-1",
		targetType: "page",
		topFrameId: "frame-1",
		targetId: "target-1",
	}]);
	try {
		await bound.ready;
		let connects = 0;
		const review = await connectAndReviewSigninPage("fake-container", {
			connect: () => { connects += 1; return peer.channel; },
			held: { channel: peer.channel, requestBound: bound },
		});
		expect(review.kind).toBe("ready");
		if (review.kind === "ready") {
			expect(review.page.sessionId).toBe("session-1");
			expect(review.page.targetId).toBe("target-1");
			expect(review.page.binding.allowedOrigin).toBe(origin);
			expect(review.page.requestBound).toBe(bound);
		}
		expect(connects).toBe(0);
		expect(peer.sent.filter((request) => request.method === "Target.setDiscoverTargets")).toHaveLength(1);
		expect(peer.closed()).toBe(false);
	} finally {
		await bound.release();
		peer.channel.close();
	}
}, 10_000);

test("a held review with one unarmed page hands over as not armed without closing or releasing", async () => {
	const peer = fakeChannel(pageReply);
	const bound = armRequestBound(peer.channel, { allowedOrigin: origin }, () => {});
	try {
		await bound.ready;
		const review = await connectAndReviewSigninPage("fake-container", {
			connect: () => peer.channel,
			held: { channel: peer.channel, requestBound: bound },
		});
		expect(review).toEqual({ kind: "handover", reason: "browser page could not be armed" });
		expect(peer.closed()).toBe(false);
		expect(bound.isActive()).toBe(true);
	} finally {
		await bound.release();
		peer.channel.close();
	}
}, 10_000);

test("a held review whose page list never arrives hands over on abort without closing", async () => {
	const peer = fakeChannel((request, emit) => {
		if (request.method === "Target.getTargets") return new Promise(() => {});
		return pageReply(request, emit);
	});
	const bound = armRequestBound(peer.channel, { allowedOrigin: origin }, () => {}, [{
		sessionId: "session-1",
		targetType: "page",
		targetId: "target-1",
		topFrameId: "frame-1",
	}]);
	try {
		await bound.ready;
		const controller = new AbortController();
		const startedAt = performance.now();
		const reviewPromise = connectAndReviewSigninPage("fake-container", {
			connect: () => peer.channel,
			held: { channel: peer.channel, requestBound: bound },
			signal: controller.signal,
		});
		controller.abort();
		const review = await reviewPromise;
		expect(performance.now() - startedAt).toBeLessThan(500);
		expect(review).toEqual({ kind: "handover", reason: "browser page could not be reviewed" });
		expect(peer.closed()).toBe(false);
		expect(bound.isActive()).toBe(true);
	} finally {
		await bound.release();
		peer.channel.close();
	}
}, 10_000);

test("a held review with two pages hands over even when one is armed", async () => {
	const peer = fakeChannel((request, emit) => {
		if (request.method === "Target.getTargets") {
			return { targetInfos: [
				{ targetId: "target-1", type: "page", url: documentUrl },
				{ targetId: "target-2", type: "page", url: documentUrl },
			] };
		}
		return pageReply(request, emit);
	});
	const bound = armRequestBound(peer.channel, { allowedOrigin: origin }, () => {}, [{
		sessionId: "session-1",
		targetType: "page",
		topFrameId: "frame-1",
		targetId: "target-1",
	}]);
	try {
		await bound.ready;
		const review = await connectAndReviewSigninPage("fake-container", {
			connect: () => peer.channel,
			held: { channel: peer.channel, requestBound: bound },
		});
		expect(review).toEqual({ kind: "handover", reason: "browser does not have exactly one page" });
		expect(peer.closed()).toBe(false);
		expect(bound.isActive()).toBe(true);
	} finally {
		await bound.release();
		peer.channel.close();
	}
}, 10_000);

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
