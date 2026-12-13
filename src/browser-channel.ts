import { createHash } from "node:crypto";
import { log } from "./log.ts";
import { z } from "zod";

const cdpMessage = z.object({
	id: z.number().int().positive().optional(),
	method: z.string().optional(),
	params: z.record(z.string(), z.unknown()).optional(),
	result: z.record(z.string(), z.unknown()).optional(),
	error: z.object({ code: z.number(), message: z.string() }).optional(),
	sessionId: z.string().optional(),
}).passthrough();

export type BrowserEvent = {
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
};
export type BrowserResourceType = "Document" | "Stylesheet" | "Image" | "Font" | "Script" | "Media";
export type BrowserTransport = {
	stdout: ReadableStream<Uint8Array>;
	write(data: Uint8Array): boolean;
	close(): void;
	exited: Promise<unknown>;
};
export type BoundRequest = {
	method: "GET" | "HEAD" | "POST";
	url: string;
	resourceType: BrowserResourceType;
	frame: "top" | "any";
	body?: { sha256: string };
};
export type RequestDecision = { allow: true } | { allow: false; reason: string };

export function decideRequest(
	request: { method: string; url: string; resourceType: string; frame: "top" | "any"; postData?: string },
	bound: readonly BoundRequest[],
): RequestDecision {
	const hash = request.postData === undefined ? undefined : createHash("sha256").update(request.postData).digest("hex");
	const matched = bound.some((entry) =>
		request.method === entry.method &&
		request.url === entry.url &&
		request.resourceType === entry.resourceType &&
		(entry.frame === "any" || request.frame === "top") &&
		(entry.method === "POST"
			? entry.body !== undefined && entry.body.sha256 === hash
			: request.postData === undefined),
	);
	return matched ? { allow: true } : { allow: false, reason: "request is not in the exact step bound" };
}

function podmanTransport(container: string): BrowserTransport {
	const proc = Bun.spawn(
		["podman", "exec", "-i", "--user", "root", container, "socat", "STDIO", "UNIX-CONNECT:/run/goblin-cdp/cdp.sock"],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	let stderr = "";
	const drainStderr = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of proc.stderr) {
			if (stderr.length < 4096) stderr += decoder.decode(chunk, { stream: true });
		}
	})();
	const exited = proc.exited.then(async (code) => {
		await drainStderr;
		if (code !== 0) log.error("browser channel process exited", new Error(`exit ${code}`), { container, stderr: stderr.slice(0, 300) });
	});
	return {
		stdout: proc.stdout,
		write(data) {
			try {
				proc.stdin.write(data);
				Promise.resolve(proc.stdin.flush()).catch((error: unknown) => log.error("browser channel flush failed", error, { container }));
				return true;
			} catch (error) {
				log.error("browser channel write failed", error, { container });
				return false;
			}
		},
		close() {
			try { proc.stdin.end(); } catch {}
			if (proc.exitCode === null) proc.kill("SIGTERM");
		},
		exited,
	};
}

export class BrowserChannel {
	readonly #transport: BrowserTransport;
	readonly #pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
	readonly #listeners = new Set<(event: BrowserEvent) => void>();
	#nextId = 1;
	#closed = false;
	#buffer = new Uint8Array();

	constructor(transport: BrowserTransport) {
		this.#transport = transport;
		void this.#read();
		void transport.exited.then(() => this.#fail(new Error("browser channel disconnected")));
		log.info("browser channel connected");
	}

	static connect(container: string): BrowserChannel {
		return new BrowserChannel(podmanTransport(container));
	}

	onEvent(listener: (event: BrowserEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
		if (this.#closed) return Promise.reject(new Error("browser channel is closed"));
		const id = this.#nextId++;
		const message = new TextEncoder().encode(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			if (!this.#transport.write(message)) {
				this.#pending.delete(id);
				reject(new Error("browser channel write failed"));
			}
		});
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#transport.close();
		this.#fail(new Error("browser channel closed"));
		log.info("browser channel disconnected");
	}

	async #read(): Promise<void> {
		try {
			for await (const part of this.#transport.stdout) {
				const combined = new Uint8Array(this.#buffer.length + part.length);
				combined.set(this.#buffer);
				combined.set(part, this.#buffer.length);
				this.#buffer = combined;
				let end: number;
				while ((end = this.#buffer.indexOf(0)) >= 0) {
					const bytes = this.#buffer.slice(0, end);
					this.#buffer = this.#buffer.slice(end + 1);
					this.#receive(new TextDecoder().decode(bytes));
				}
			}
			this.#fail(new Error("browser channel stream ended"));
		} catch (error) {
			log.error("browser channel read failed", error);
			this.#fail(error instanceof Error ? error : new Error(String(error)));
		}
	}

	#receive(raw: string): void {
		let parsed: unknown;
		try { parsed = JSON.parse(raw); } catch (error) {
			log.error("browser protocol JSON parse failed", error);
			this.#fail(new Error("invalid browser protocol JSON"));
			return;
		}
		const result = cdpMessage.safeParse(parsed);
		if (!result.success) {
			log.error("browser protocol validation failed", result.error);
			this.#fail(new Error("invalid browser protocol message"));
			return;
		}
		const message = result.data;
		if (message.id !== undefined) {
			const pending = this.#pending.get(message.id);
			if (!pending) return;
			this.#pending.delete(message.id);
			if (message.error) pending.reject(new Error(`CDP ${message.error.code}: ${message.error.message}`));
			else pending.resolve(message.result ?? {});
			return;
		}
		if (message.method !== undefined) {
			const event = { method: message.method, params: message.params ?? {}, ...(message.sessionId ? { sessionId: message.sessionId } : {}) };
			for (const listener of this.#listeners) listener(event);
		}
	}

	#fail(error: Error): void {
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		this.#closed = true;
		log.error("browser channel unarmed", error);
		for (const listener of this.#listeners) listener({ method: "channel.closed", params: {} });
	}
}

export function armRequestBound(
	channel: BrowserChannel,
	requests: readonly BoundRequest[],
	onTakeover: (event: { origin: string; method: string; resourceType: string; reason: string }) => void,
): { setBound(requests: readonly BoundRequest[]): void; close(): void } {
	let bound = [...requests];
	let active = true;
	const armedTargets = new Map<string, { targetType: string; topFrameId?: string }>();
	const networkRequests = new Map<string, string>();
	const takeover = (url: string, method: string, resourceType: string, reason: string): void => {
		let origin = "unknown";
		try { origin = new URL(url).origin; } catch {}
		onTakeover({ origin, method, resourceType, reason });
	};
	const unsubscribe = channel.onEvent((event) => {
		if (event.method === "channel.closed") {
			active = false;
			takeover("", "", "", "browser channel dropped");
			return;
		}
		if (event.method === "Target.attachedToTarget") {
			const info = event.params["targetInfo"];
			const sid = event.params["sessionId"];
			if (typeof sid !== "string" || typeof info !== "object" || info === null) {
				active = false;
				takeover("", "", "", "target attachment could not be armed");
				return;
			}
			const target = info as Record<string, unknown>;
			const targetType = String(target["type"] ?? "");
			if (!["page", "iframe", "worker", "service_worker", "shared_worker", "browser_ui"].includes(targetType)) {
				active = false;
				takeover(String(target["url"] ?? ""), "", "", `unsupported target type ${targetType}`);
				return;
			}
			const setup = async (): Promise<void> => {
				await channel.send("Target.setAutoAttach", {
					autoAttach: true,
					waitForDebuggerOnStart: true,
					flatten: true,
				}, sid);
				let topFrameId: string | undefined;
				if (targetType === "page") {
					await channel.send("Page.enable", {}, sid);
					const tree = await channel.send("Page.getFrameTree", {}, sid);
					const frameTree = tree["frameTree"];
					if (typeof frameTree !== "object" || frameTree === null || typeof (frameTree as Record<string, unknown>)["frame"] !== "object") {
						throw new Error("Page.getFrameTree returned no root frame");
					}
					const rootFrame = (frameTree as Record<string, unknown>)["frame"] as Record<string, unknown>;
					if (typeof rootFrame["id"] !== "string") throw new Error("Page.getFrameTree returned an invalid root frame id");
					topFrameId = rootFrame["id"];
				}
				await channel.send("Runtime.enable", {}, sid);
				await channel.send("Network.enable", {}, sid);
				await channel.send("Network.setBlockedURLs", {
					urlPatterns: [
						{ urlPattern: "ws://*/*", block: true },
						{ urlPattern: "wss://*/*", block: true },
					],
				}, sid);
				await channel.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sid);
				armedTargets.set(sid, { targetType, ...(topFrameId ? { topFrameId } : {}) });
				await channel.send("Runtime.runIfWaitingForDebugger", {}, sid);
			};
			void setup()
				.catch((error: unknown) => {
					active = false;
					takeover(String(target["url"] ?? ""), "", "", `target arming failed: ${String(error)}`);
				});
			return;
		}
		if (event.method === "Network.requestWillBeSent" && event.sessionId) {
			const requestId = event.params["requestId"];
			const request = event.params["request"];
			if (typeof requestId === "string" && typeof request === "object" && request !== null) {
				networkRequests.set(`${event.sessionId}:${requestId}`, String((request as Record<string, unknown>)["url"] ?? ""));
			}
			return;
		}
		if ((event.method === "Network.loadingFailed" || event.method === "Network.loadingFinished") && event.sessionId) {
			const requestId = event.params["requestId"];
			if (typeof requestId === "string") {
				const key = `${event.sessionId}:${requestId}`;
				const url = networkRequests.get(key) ?? "";
				networkRequests.delete(key);
				const blockedReason = event.params["blockedReason"];
				if (blockedReason === "inspector" && /^wss?:\/\//.test(url)) {
					takeover(url, "GET", "WebSocket", "WebSocket handshake blocked before dispatch");
				}
			}
			return;
		}
		if (event.method !== "Fetch.requestPaused") return;
		const requestId = event.params["requestId"];
		const request = event.params["request"];
		if (typeof requestId !== "string" || typeof request !== "object" || request === null || !event.sessionId) {
			active = false;
			takeover("", "", "", "paused request could not be parsed");
			return;
		}
		const req = request as Record<string, unknown>;
		const frameId = event.params["frameId"];
		const targetInfo = armedTargets.get(event.sessionId);
		const parsed = {
			method: String(req["method"] ?? ""),
			url: String(req["url"] ?? ""),
			resourceType: String(event.params["resourceType"] ?? "Other"),
			frame: targetInfo?.targetType === "page" && typeof frameId === "string" && frameId === targetInfo.topFrameId
				? "top" as const
				: "any" as const,
			...(typeof req["postData"] === "string" ? { postData: req["postData"] } : {}),
		};
		const decision = active && armedTargets.has(event.sessionId) ? decideRequest(parsed, bound) : { allow: false as const, reason: "channel is unarmed" };
		const command = decision.allow ? "Fetch.continueRequest" : "Fetch.failRequest";
		void channel.send(command, decision.allow
			? { requestId }
			: { requestId, errorReason: "BlockedByClient" }, event.sessionId)
			.catch((error: unknown) => {
				active = false;
				takeover(parsed.url, parsed.method, parsed.resourceType, `request decision failed: ${String(error)}`);
			});
		if (!decision.allow) takeover(parsed.url, parsed.method, parsed.resourceType, decision.reason);
	});
	void channel.send("Target.setDiscoverTargets", { discover: true })
		.then(() => channel.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }))
		.catch((error: unknown) => {
			active = false;
			takeover("", "", "", `channel arming failed: ${String(error)}`);
		});
	return {
		setBound(next) { bound = [...next]; },
		close() { unsubscribe(); active = false; },
	};
}
