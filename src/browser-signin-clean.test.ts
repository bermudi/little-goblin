import { expect, test } from "bun:test";
import { BrowserChannel } from "./browser-channel.ts";
import type { BrowserTransport } from "./browser-channel.ts";
import { checkSigninPagesClean } from "./browser-signin-clean.ts";

const homeUrl = "https://accounts.example.test/home";

type Request = {
	id: number;
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
};

function pageChannel(documentRoot: unknown): BrowserChannel {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const transport: BrowserTransport = {
		stdout: new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
		}),
		write(data) {
			const request = JSON.parse(new TextDecoder().decode(data).replace(/\0$/, "")) as Request;
			let result: unknown = {};
			if (request.method === "Target.getTargets") {
				result = { targetInfos: [{ targetId: "target-1", type: "page", url: homeUrl }] };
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
