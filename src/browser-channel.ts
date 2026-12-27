import { log } from "./log.ts";
import { sleep, within } from "./timing.ts";
import { z } from "zod";

const cdpMessage = z.object({
	id: z.number().int().positive().optional(),
	method: z.string().optional(),
	params: z.record(z.string(), z.unknown()).optional(),
	result: z.record(z.string(), z.unknown()).optional(),
	error: z.object({ code: z.number(), message: z.string() }).optional(),
	sessionId: z.string().optional(),
}).passthrough();

const targetAttached = z.object({
	sessionId: z.string().min(1),
	targetInfo: z.object({
		targetId: z.string().min(1).optional(),
		type: z.string(),
		url: z.string().optional(),
	}).passthrough(),
});

const createdTarget = z.object({ targetId: z.string().min(1) });
const navigateResult = z.object({ frameId: z.string().optional(), errorText: z.string().optional() }).passthrough();
const launchedTarget = z.object({
	sessionId: z.string().min(1),
	targetInfo: z.object({ targetId: z.string().min(1), type: z.string() }).passthrough(),
});
const frameTreeResult = z.object({
	frameTree: z.object({
		frame: z.object({ id: z.string().min(1), loaderId: z.string().min(1), url: z.string() }).passthrough(),
	}).passthrough(),
});

const fetchPaused = z.object({
	requestId: z.string().min(1),
	request: z.object({
		url: z.string(),
		method: z.string(),
	}).passthrough(),
	resourceType: z.string(),
	frameId: z.string().optional(),
});

type CdpDomNode = {
	nodeId: number;
	backendNodeId?: number | undefined;
	nodeName: string;
	localName?: string | undefined;
	nodeValue?: string | undefined;
	attributes?: string[] | undefined;
	children?: CdpDomNode[] | undefined;
	documentURL?: string | undefined;
	baseURL?: string | undefined;
};

const domNode: z.ZodType<CdpDomNode> = z.object({
	nodeId: z.number().int().nonnegative(),
	backendNodeId: z.number().int().positive().optional(),
	nodeName: z.string(),
	localName: z.string().optional(),
	nodeValue: z.string().optional(),
	attributes: z.array(z.string()).optional(),
	children: z.array(z.lazy(() => domNode)).optional(),
	documentURL: z.string().optional(),
	baseURL: z.string().optional(),
}).passthrough();

const domDocument = z.object({ root: domNode });
const domNodeIds = z.object({ nodeIds: z.array(z.number().int().nonnegative()) });
const domDescribe = z.object({ node: domNode });
const domResolved = z.object({ object: z.object({ objectId: z.string().min(1) }).passthrough() });
const runtimeValue = z.object({
	result: z.object({ value: z.unknown().optional() }).passthrough(),
	exceptionDetails: z.unknown().optional(),
});
const domBox = z.object({
	model: z.object({
		content: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
	}).passthrough(),
});

export type BrowserEvent = {
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
};
export type BrowserResourceType = "Document";
export type BrowserTransport = {
	stdout: ReadableStream<Uint8Array>;
	write(data: Uint8Array): boolean;
	close(): void;
	exited: Promise<unknown>;
};
export type ExactDocumentBound = {
	method: "GET" | "POST";
	url: string;
	frame: "top" | "any";
};
export type DocumentBound = {
	allowedOrigin?: string;
	exact?: readonly ExactDocumentBound[];
	secrets?: readonly string[];
};
export type RequestDecision = { allow: true } | { allow: false; reason: string };
export type TakeoverEvent = { origin: string; method: string; resourceType: string; reason: string };
export type BoundOutcome = { kind: "allowed"; sessionId: string } | { kind: "takeover"; event: TakeoverEvent };
export type RequestBound = {
	setBound(bound: DocumentBound): void;
	takeover(event: TakeoverEvent): void;
	isActive(): boolean;
	isTopLevelPage(sessionId: string): boolean;
	sessionFor(targetId: string): string | undefined;
	pinnedOrigin(): string | undefined;
	onDecision(listener: (outcome: BoundOutcome) => void): () => void;
	close(): void;
	release(options?: { force?: boolean }): Promise<boolean>;
	ready: Promise<boolean>;
};
export type FormBinding = {
	sessionId: string;
	frameId: string;
	loaderId: string;
	formBackendNodeId: number;
	usernameBackendNodeId: number;
	passwordBackendNodeId: number;
	submitterBackendNodeId: number;
	documentUrl: string;
	baseURL: string;
	actionUrl: string;
	allowedOrigin: string;
	usernameField: string;
	passwordField: string;
	requestBound: RequestBound;
};
export type OneFieldFormBinding = {
	sessionId: string;
	frameId: string;
	loaderId: string;
	formBackendNodeId: number;
	fieldBackendNodeId: number;
	submitterBackendNodeId: number;
	documentUrl: string;
	baseURL: string;
	actionUrl: string;
	allowedOrigin: string;
	fieldName: string;
	requestBound: RequestBound;
};
export type FormValues = { username: string; password: string };
export type FillAndSubmitResult =
	| { status: "submitted" }
	| { status: "handover"; reason: string };

const GET_FORM_REASON = "the form would send the password in the page address";

export function decideRequest(
	request: { method: string; url: string; resourceType: string; frame: "top" | "any" },
	bound: DocumentBound,
): RequestDecision {
	if (request.resourceType !== "Document") return { allow: false, reason: "request is not a document" };
	const hasOrigin = bound.allowedOrigin !== undefined;
	const hasExact = bound.exact !== undefined;
	if (!hasOrigin && !hasExact) return { allow: false, reason: "document has no active bound" };
	if (request.frame === "top" && urlCarriesSecret(request.url, bound.secrets ?? [])) {
		return { allow: false, reason: GET_FORM_REASON };
	}
	if (hasOrigin && safeOrigin(request.url) !== bound.allowedOrigin) {
		return { allow: false, reason: "document is outside the reviewed origin" };
	}
	if (hasExact && !bound.exact?.some((entry) =>
		request.method === entry.method &&
		request.url === entry.url &&
		(entry.frame === "any" || request.frame === "top"),
	)) {
		return { allow: false, reason: "document is outside the exact step bound" };
	}
	if (request.method !== "GET" && request.method !== "POST") {
		return { allow: false, reason: "document method is not allowed" };
	}
	return { allow: true };
}

function exactEntryMatches(
	entry: ExactDocumentBound,
	request: { method: string; url: string; frame: "top" | "any" },
): boolean {
	return request.method === entry.method &&
		request.url === entry.url &&
		(entry.frame === "any" || request.frame === "top");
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
				void Promise.resolve(proc.stdin.write(data)).catch((error: unknown) => log.error("browser channel write failed", error, { container }));
				void Promise.resolve(proc.stdin.flush()).catch((error: unknown) => log.error("browser channel flush failed", error, { container }));
				return true;
			} catch (error) {
				log.error("browser channel write failed", error, { container });
				return false;
			}
		},
		close() {
			try {
				void Promise.resolve(proc.stdin.end()).catch((error: unknown) => log.warn("browser channel input close failed", {
					error: error instanceof Error ? error.message : "unknown",
				}));
			} catch (error) {
				log.warn("browser channel input close failed", { error: error instanceof Error ? error.message : "unknown" });
			}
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
	#bufferParts: Uint8Array[] = [];
	#bufferLength = 0;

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
				let start = 0;
				for (let index = 0; index < part.length; index += 1) {
					if (part[index] !== 0) continue;
					const messageLength = this.#bufferLength + index - start;
					if (messageLength > 32 * 1024 * 1024) {
						this.#fail(new Error("browser protocol message exceeds 32 MiB"));
						return;
					}
					const bytes = new Uint8Array(messageLength);
					let offset = 0;
					for (const buffered of this.#bufferParts) {
						bytes.set(buffered, offset);
						offset += buffered.length;
					}
					bytes.set(part.subarray(start, index), offset);
					this.#receive(new TextDecoder().decode(bytes));
					this.#bufferParts = [];
					this.#bufferLength = 0;
					start = index + 1;
				}
				const tail = part.subarray(start);
				if (this.#bufferLength + tail.length > 32 * 1024 * 1024) {
					this.#fail(new Error("browser protocol message exceeds 32 MiB"));
					return;
				}
				if (tail.length > 0) {
					this.#bufferParts.push(tail);
					this.#bufferLength += tail.length;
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
	initialBound: DocumentBound,
	onTakeover: (event: TakeoverEvent) => void,
	initialTargets: readonly { sessionId: string; targetType: "page"; topFrameId: string; targetId?: string }[] = [],
): RequestBound {
	let pinnedOrigin = initialBound.allowedOrigin;
	let bound: DocumentBound = {
		...(initialBound.allowedOrigin === undefined ? {} : { allowedOrigin: initialBound.allowedOrigin }),
		...(initialBound.exact === undefined ? {} : { exact: [...initialBound.exact] }),
		...(initialBound.secrets === undefined ? {} : { secrets: [...initialBound.secrets] }),
	};
	let active = true;
	let channelClosed = false;
	const armedTargets = new Map<string, { targetType: string; topFrameId?: string; targetId?: string }>();
	const attachedSessions = new Set<string>();
	const attachedPages = new Map<string, string>();
	let releasing = false;
	let collectingLateCleanups = false;
	let lateReleaseCleanups: Array<Promise<boolean>> = [];
	const pendingNavigations = new Set<string>();
	let navigationEvents = 0;
	const detachedTarget = z.object({ sessionId: z.string().min(1) }).passthrough();
	const topFrameEvent = z.object({ frameId: z.string() }).passthrough();
	const committedFrame = z.object({ frame: z.object({ id: z.string() }).passthrough() }).passthrough();
	const trackNavigation = (event: BrowserEvent): void => {
		if (event.sessionId === undefined) return;
		const topFrameId = armedTargets.get(event.sessionId)?.topFrameId;
		if (topFrameId === undefined) return;
		const frameId = event.method === "Page.frameNavigated"
			? committedFrame.safeParse(event.params).data?.frame.id
			: topFrameEvent.safeParse(event.params).data?.frameId;
		if (frameId !== topFrameId) return;
		switch (event.method) {
			case "Page.frameRequestedNavigation":
			case "Page.frameStartedNavigating":
				pendingNavigations.add(event.sessionId);
				navigationEvents += 1;
				break;
			case "Page.frameNavigated":
			case "Page.frameStoppedLoading":
			case "Page.frameClearedScheduledNavigation":
			case "Page.navigatedWithinDocument":
				pendingNavigations.delete(event.sessionId);
				navigationEvents += 1;
				break;
		}
	};
	for (const target of initialTargets) {
		armedTargets.set(target.sessionId, { targetType: target.targetType, topFrameId: target.topFrameId, ...(target.targetId === undefined ? {} : { targetId: target.targetId }) });
	}
	const decisionListeners = new Set<(outcome: BoundOutcome) => void>();
	let takeoverReported = false;
	const notifyDecision = (outcome: BoundOutcome): void => {
		for (const listener of decisionListeners) {
			try {
				listener(outcome);
			} catch {
				log.warn("browser decision callback failed");
			}
		}
	};
	const emitTakeover = (event: TakeoverEvent): void => {
		try {
			onTakeover(event);
		} catch {
			log.warn("browser takeover callback failed");
		}
		notifyDecision({ kind: "takeover", event });
	};
	const takeover = (url: string, method: string, resourceType: string, reason: string): void => {
		let origin = "unknown";
		try {
			origin = new URL(url).origin;
		} catch {
			log.warn("browser request origin could not be parsed");
		}
		disarm({ origin, method, resourceType, reason });
	};
	const disarm = (event: TakeoverEvent): void => {
		active = false;
		bound = { exact: [] };
		if (takeoverReported) return;
		takeoverReported = true;
		emitTakeover(event);
	};
	const unsubscribe = channel.onEvent((event) => {
		if (event.method === "channel.closed") {
			channelClosed = true;
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser channel dropped" });
			return;
		}
		if (event.method === "Target.detachedFromTarget") {
			const sessionId = detachedTarget.safeParse(event.params).data?.sessionId;
			if (sessionId !== undefined) {
				armedTargets.delete(sessionId);
				attachedSessions.delete(sessionId);
				attachedPages.delete(sessionId);
				pendingNavigations.delete(sessionId);
			}
			return;
		}
		if (event.method === "Target.attachedToTarget") {
			const parsed = targetAttached.safeParse(event.params);
			if (!parsed.success) {
				disarm({ origin: "unknown", method: "", resourceType: "", reason: "target attachment could not be parsed" });
				return;
			}
			const { sessionId, targetInfo } = parsed.data;
			if (targetInfo.type === "browser_ui") {
				void channel.send("Target.detachFromTarget", { sessionId }).catch(() => {
					disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser UI target could not be detached" });
				});
				return;
			}
			if (releasing) {
				const command = targetInfo.type === "page" && targetInfo.targetId !== undefined
					? channel.send("Target.closeTarget", { targetId: targetInfo.targetId })
					: channel.send("Target.detachFromTarget", { sessionId });
				const tracked: Promise<boolean> = command.then(
					() => true,
					() => {
						log.warn("browser target attached during release could not be closed", { type: targetInfo.type });
						return false;
					},
				);
				if (collectingLateCleanups) lateReleaseCleanups.push(tracked);
				return;
			}
			attachedSessions.add(sessionId);
			if (targetInfo.type === "page" && targetInfo.targetId !== undefined) attachedPages.set(sessionId, targetInfo.targetId);
			const pageTarget = targetInfo.type === "page" || targetInfo.type === "iframe";
			const workerTarget = ["worker", "service_worker", "shared_worker"].includes(targetInfo.type);
			void (async () => {
				let setupError: unknown;
				try {
					if (pageTarget) {
						await channel.send("Target.setAutoAttach", {
							autoAttach: true,
							waitForDebuggerOnStart: true,
							flatten: true,
						}, sessionId);
						await channel.send("Page.enable", {}, sessionId);
						const frameTree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
						const topFrameId = targetInfo.type === "page" ? frameTree.frameTree.frame.id : undefined;
						await channel.send("Fetch.enable", {
							patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
						}, sessionId);
						armedTargets.set(sessionId, { targetType: targetInfo.type, ...(topFrameId ? { topFrameId } : {}), ...(targetInfo.targetId === undefined ? {} : { targetId: targetInfo.targetId }) });
					} else if (!workerTarget) {
						disarm({
							origin: safeOrigin(targetInfo.url ?? ""),
							method: "",
							resourceType: targetInfo.type,
							reason: "unsupported target attached",
						});
					}
				} catch (error) {
					setupError = error;
				}
				try {
					await channel.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
				} catch (error) {
					setupError ??= error;
				}
				if (setupError !== undefined) {
					disarm({
						origin: safeOrigin(targetInfo.url ?? ""),
						method: "",
						resourceType: targetInfo.type,
						reason: "target could not be armed or resumed",
					});
				}
			})().catch(() => {
				disarm({
					origin: safeOrigin(targetInfo.url ?? ""),
					method: "",
					resourceType: targetInfo.type,
					reason: "target could not be armed or resumed",
				});
			});
			return;
		}
		if (event.method.startsWith("Page.")) {
			trackNavigation(event);
			return;
		}
		if (event.method !== "Fetch.requestPaused") return;
		const parsed = fetchPaused.safeParse(event.params);
		if (!parsed.success || !event.sessionId) {
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "paused request could not be parsed" });
			return;
		}
		const pausedSessionId = event.sessionId;
		const { requestId, request, resourceType, frameId } = parsed.data;
		const targetInfo = armedTargets.get(event.sessionId);
		if (resourceType !== "Document") {
			void channel.send("Fetch.continueRequest", { requestId }, event.sessionId).catch(() => {
				disarm({
					origin: safeOrigin(request.url),
					method: request.method,
					resourceType,
					reason: "unexpected subresource pause could not be released",
				});
			});
			return;
		}
		if (targetInfo !== undefined && (targetInfo.targetType !== "page" || frameId === undefined || frameId !== targetInfo.topFrameId)) {
			void channel.send("Fetch.continueRequest", { requestId }, event.sessionId).catch(() => {
				disarm({
					origin: safeOrigin(request.url),
					method: request.method,
					resourceType,
					reason: "frame document request could not be released",
				});
			});
			return;
		}
		const requestFrame: "top" | "any" = targetInfo?.targetType === "page" && frameId !== undefined && frameId === targetInfo.topFrameId
			? "top"
			: "any";
		const requestData = {
			method: request.method,
			url: request.url,
			resourceType,
			frame: requestFrame,
		};
		const decision = active && targetInfo !== undefined
			? decideRequest(requestData, bound)
			: { allow: false, reason: "browser channel is unarmed" };
		if (decision.allow && bound.exact !== undefined) {
			const consumedIndex = bound.exact.findIndex((entry) => exactEntryMatches(entry, requestData));
			if (consumedIndex >= 0) {
				const exact = [...bound.exact];
				exact.splice(consumedIndex, 1);
				bound = { ...bound, exact };
			}
		}
		const command = decision.allow ? "Fetch.continueRequest" : "Fetch.failRequest";
		void channel.send(command, decision.allow
			? { requestId }
			: { requestId, errorReason: "BlockedByClient" }, event.sessionId)
			.then(() => {
				if (decision.allow) notifyDecision({ kind: "allowed", sessionId: pausedSessionId });
			})
			.catch(() => {
				disarm({
					origin: safeOrigin(request.url),
					method: request.method,
					resourceType,
					reason: "request decision failed",
				});
			});
		if (!decision.allow) {
			takeover(request.url, request.method, resourceType, decision.reason);
		}
	});
	const ready = channel.send("Target.setDiscoverTargets", { discover: true })
		.then(() => channel.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }))
		.then(() => active)
		.catch(() => {
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser channel could not be armed" });
			return false;
		});
	return {
		ready,
		setBound(next) {
			if (!active) return;
			if (pinnedOrigin !== undefined && next.allowedOrigin !== undefined && next.allowedOrigin !== pinnedOrigin) {
				disarm({
					origin: next.allowedOrigin,
					method: "",
					resourceType: "Document",
					reason: "reviewed origin pin cannot change",
				});
				return;
			}
			if (pinnedOrigin === undefined && next.allowedOrigin !== undefined) pinnedOrigin = next.allowedOrigin;
			const secrets = [...new Set([...(bound.secrets ?? []), ...(next.secrets ?? [])])];
			bound = {
				...(pinnedOrigin === undefined ? {} : { allowedOrigin: pinnedOrigin }),
				...(next.exact === undefined ? {} : { exact: [...next.exact] }),
				...(secrets.length === 0 ? {} : { secrets }),
			};
		},
		takeover(event) { disarm(event); },
		isActive() { return active; },
		isTopLevelPage(sessionId) { return active && armedTargets.get(sessionId)?.targetType === "page"; },
		sessionFor(targetId) {
			for (const [sessionId, target] of armedTargets) {
				if (target.targetId === targetId && (target.targetType === "page" || target.targetType === "iframe")) return sessionId;
			}
			return undefined;
		},
		pinnedOrigin() { return pinnedOrigin; },
		onDecision(listener) {
			decisionListeners.add(listener);
			return () => decisionListeners.delete(listener);
		},
		close() { unsubscribe(); active = false; bound = { exact: [] }; decisionListeners.clear(); },
		async release(options?: { force?: boolean }) {
			releasing = true;
			if (options?.force === true) {
				let complete = !channelClosed;
				collectingLateCleanups = true;
				lateReleaseCleanups = [];
				const step = async (send: () => Promise<unknown>): Promise<void> => {
					const settled = await within(send().then(() => true, () => false), 2_000);
					if (settled.kind !== "settled" || settled.value !== true) complete = false;
				};
				const pages = [...armedTargets].filter(([, target]) => target.targetType === "page").map(([sessionId]) => sessionId);
				const unarmedPages = [...attachedPages].filter(([sessionId]) => !pages.includes(sessionId));
				await Promise.all(unarmedPages.map(([, targetId]) => step(() => channel.send("Target.closeTarget", { targetId }))));
				const others = [...new Set([...armedTargets.keys(), ...attachedSessions])]
					.filter((sessionId) => !pages.includes(sessionId) && !attachedPages.has(sessionId));
				await Promise.all(others.map((sessionId) => step(() => channel.send("Target.detachFromTarget", { sessionId }))));
				await step(() => channel.send("Target.setDiscoverTargets", { discover: false }));
				await Promise.all([
					...pages.map((sessionId) => step(() => channel.send("Target.detachFromTarget", { sessionId }))),
					step(() => channel.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })),
				]);
				while (lateReleaseCleanups.length > 0) {
					const batch = lateReleaseCleanups;
					lateReleaseCleanups = [];
					const settled = await within(Promise.allSettled(batch), 2_000);
					if (settled.kind !== "settled" || settled.value.some((result) => result.status === "rejected" || !result.value)) complete = false;
				}
				collectingLateCleanups = false;
				unsubscribe();
				active = false;
				bound = { exact: [] };
				decisionListeners.clear();
				if (!complete) log.warn("browser guard force release could not detach every session", { pages: pages.length });
				return complete;
			}
			const deniedBefore = takeoverReported;
			const startEvents = navigationEvents;
			let seen = navigationEvents;
			let rounds = 0;
			const drain = async (): Promise<boolean> => {
				let quietRounds = 0;
				for (; rounds < 120 && quietRounds < 6; rounds += 1) {
					await sleep(25);
					quietRounds = pendingNavigations.size === 0 && seen === navigationEvents ? quietRounds + 1 : 0;
					seen = navigationEvents;
				}
				return quietRounds >= 6;
			};
			const hold = (): false => {
				log.warn("browser guard kept its pages held: a top-level navigation was still pending at release", {
					pending: pendingNavigations.size,
				});
				unsubscribe();
				active = false;
				bound = { exact: [] };
				decisionListeners.clear();
				return false;
			};
			if (!(await drain())) return hold();
			const step = async (send: () => Promise<unknown>): Promise<void> => {
				await within(send().catch(() => undefined), 2_000);
			};
			const pages = [...armedTargets].filter(([, target]) => target.targetType === "page").map(([sessionId]) => sessionId);
			const unarmedPages = [...attachedPages].filter(([sessionId]) => !pages.includes(sessionId));
			await Promise.all(unarmedPages.map(([, targetId]) => step(() => channel.send("Target.closeTarget", { targetId }))));
			const others = [...new Set([...armedTargets.keys(), ...attachedSessions])]
				.filter((sessionId) => !pages.includes(sessionId) && !attachedPages.has(sessionId));
			await Promise.all(others.map((sessionId) => step(() => channel.send("Target.detachFromTarget", { sessionId }))));
			await step(() => channel.send("Target.setDiscoverTargets", { discover: false }));
			while (pendingNavigations.size > 0 || seen !== navigationEvents) {
				if (!(await drain())) return hold();
			}
			const finalDetach = Promise.all([
				...pages.map((sessionId) => step(() => channel.send("Target.detachFromTarget", { sessionId }))),
				step(() => channel.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })),
			]);
			const eventsAtFinalSend = navigationEvents;
			await finalDetach;
			unsubscribe();
			active = false;
			bound = { exact: [] };
			decisionListeners.clear();
			const navigatedDuringRelease = navigationEvents !== startEvents;
			if (navigationEvents !== eventsAtFinalSend) log.warn("browser page started a top-level navigation as its guard was released");
			else if (navigatedDuringRelease) log.warn("browser page navigated during release; the guard waited it out before letting go");
			return !navigatedDuringRelease && takeoverReported === deniedBefore;
		},
	};
}

async function navigateLaunchedPage(args: {
	channel: BrowserChannel;
	guard: RequestBound;
	completion: Promise<BoundOutcome>;
	sessionId: string;
	url: string;
}): Promise<void> {
	const { channel, guard, completion, sessionId, url } = args;
	let loads = 0;
	let navigations = 0;
	let topFrameId: string | undefined;
	const stopLoadWatch = channel.onEvent((event) => {
		if (event.sessionId !== sessionId) return;
		if (event.method === "Page.loadEventFired") loads += 1;
		if ((event.method === "Page.frameRequestedNavigation" || event.method === "Page.frameStartedNavigating") &&
			topFrameId !== undefined && event.params["frameId"] === topFrameId) navigations += 1;
	});
	try {
		const navigated = navigateResult.parse(await channel.send("Page.navigate", { url }, sessionId));
		topFrameId = navigated.frameId;
		const outcome = await within(completion, 5_000);
		if (outcome.kind !== "settled" || outcome.value.kind !== "allowed" ||
			navigated.errorText !== undefined || !guard.isActive()) {
			throw new Error("browser launch navigation was not authorized");
		}
		let loaded = 0;
		for (let round = 0; round < 4; round += 1) {
			for (let attempt = 0; attempt < 600 && loads <= loaded && guard.isActive(); attempt += 1) await sleep(25);
			if (!guard.isActive()) throw new Error("browser launch navigation was not authorized");
			if (loads <= loaded) throw new Error("browser launch page did not finish loading");
			loaded = loads;
			const settledNavigations = navigations;
			for (let attempt = 0; attempt < 12 && navigations === settledNavigations && guard.isActive(); attempt += 1) await sleep(25);
			if (!guard.isActive()) throw new Error("browser launch navigation was not authorized");
			if (navigations === settledNavigations) return;
		}
		throw new Error("browser launch page kept navigating");
	} finally {
		stopLoadWatch();
	}
}

interface LaunchControl {
	abortSignal?: AbortSignal | undefined;
	onInput?: () => void;
}

async function openBlankPage(channel: BrowserChannel, control: LaunchControl): Promise<z.infer<typeof createdTarget>> {
	control.abortSignal?.throwIfAborted();
	control.onInput?.();
	return createdTarget.parse(await channel.send("Target.createTarget", { url: "about:blank" }));
}

async function launchOnHeldBrowser(
	held: { channel: BrowserChannel; requestBound: RequestBound },
	url: string | undefined,
	control: LaunchControl,
): Promise<void> {
	const { channel, requestBound: guard } = held;
	if (url !== undefined) {
		const pinned = guard.pinnedOrigin();
		if (new URL(url).origin !== pinned) {
			throw new Error(`browser is locked to ${pinned ?? "unknown"} until this task ends`);
		}
	}
	if (url === undefined) {
		await openBlankPage(channel, control);
		return;
	}
	let stopDecision: () => void = () => {};
	let launchedSessionId: string | undefined;
	try {
		const completion = new Promise<BoundOutcome>((resolve) => {
			stopDecision = guard.onDecision((outcome) => {
				if (outcome.kind === "takeover") resolve(outcome);
				else if (launchedSessionId !== undefined && outcome.sessionId === launchedSessionId) resolve(outcome);
			});
		});
		const created = await openBlankPage(channel, control);
		let sessionId: string | undefined;
		for (let attempt = 0; attempt < 500 && sessionId === undefined; attempt += 1) {
			control.abortSignal?.throwIfAborted();
			sessionId = guard.sessionFor(created.targetId);
			if (sessionId === undefined) await sleep(10);
		}
		if (sessionId === undefined) throw new Error("browser launch page could not be armed");
		launchedSessionId = sessionId;
		control.abortSignal?.throwIfAborted();
		await navigateLaunchedPage({ channel, guard, completion, sessionId, url });
	} finally {
		stopDecision();
	}
}

export async function launchBrowserTarget(
	container: string,
	url?: string,
	connect: (container: string) => BrowserChannel = (name) => BrowserChannel.connect(name),
	held?: { channel: BrowserChannel; requestBound: RequestBound },
	control: LaunchControl = {},
): Promise<void> {
	if (held !== undefined) {
		await launchOnHeldBrowser(held, url, control);
		return;
	}
	const channel = connect(container);
	const destination = url ?? "about:blank";
	const guard = armRequestBound(channel, url === undefined
		? { exact: [] }
		: {
			allowedOrigin: new URL(destination).origin,
			exact: [{ method: "GET", url: destination, frame: "top" }],
		}, (event) => log.warn("browser launch handed over", { origin: event.origin, reason: event.reason }));
	const sessions = new Map<string, string>();
	const stopWatching = channel.onEvent((event) => {
		if (event.method !== "Target.attachedToTarget") return;
		const parsed = launchedTarget.safeParse(event.params);
		if (parsed.success) sessions.set(parsed.data.targetInfo.targetId, parsed.data.sessionId);
	});
	let failed = false;
	let launchedSessionId: string | undefined;
	try {
		const completion = new Promise<BoundOutcome>((resolve) => {
			guard.onDecision((outcome) => {
				if (outcome.kind === "takeover") resolve(outcome);
				else if (launchedSessionId !== undefined && outcome.sessionId === launchedSessionId) resolve(outcome);
			});
		});
		const ready = await guard.ready;
		control.abortSignal?.throwIfAborted();
		if (!ready) throw new Error("browser launch could not be armed");
		const created = await openBlankPage(channel, control);
		if (url === undefined) return;
		let sessionId: string | undefined;
		for (let attempt = 0; attempt < 500 && sessionId === undefined; attempt += 1) {
			control.abortSignal?.throwIfAborted();
			const attached = sessions.get(created.targetId);
			if (attached !== undefined && guard.isTopLevelPage(attached)) sessionId = attached;
			else await sleep(10);
		}
		if (sessionId === undefined) throw new Error("browser launch page could not be armed");
		launchedSessionId = sessionId;
		control.abortSignal?.throwIfAborted();
		await navigateLaunchedPage({ channel, guard, completion, sessionId, url: destination });
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		stopWatching();
		const released = await guard.release();
		channel.close();
		if (!released && !failed) throw new Error("browser launch page navigated while its guard was being released");
	}
}

function safeOrigin(value: string): string {
	try { return new URL(value).origin; } catch { return "unknown"; }
}

export function urlCarriesSecret(value: string, secrets: readonly string[]): boolean {
	let parsed: URL | undefined;
	try {
		parsed = new URL(value);
	} catch {
		parsed = undefined;
	}
	const values = parsed === undefined ? [] : [...parsed.searchParams.values()];
	for (const secret of secrets) {
		if (secret.length === 0) continue;
		if (value.includes(secret) || value.includes(encodeURIComponent(secret))) return true;
		if (values.some((entry) => entry === secret)) return true;
	}
	return false;
}

type AttributeMap = Map<string, string>;
type ControlEntry = { nodeId: number; tag: string; attributes: AttributeMap; name: string; value: string };
function attributesOf(node: z.infer<typeof domNode>): AttributeMap | undefined {
	const attributes = node.attributes ?? [];
	if (attributes.length % 2 !== 0) return undefined;
	const result = new Map<string, string>();
	for (let index = 0; index < attributes.length; index += 2) {
		const key = attributes[index];
		const value = attributes[index + 1];
		if (key === undefined || value === undefined || result.has(key)) return undefined;
		result.set(key, value);
	}
	return result;
}

async function describeNode(channel: BrowserChannel, sessionId: string, nodeId: number): Promise<z.infer<typeof domNode>> {
	return domDescribe.parse(await channel.send("DOM.describeNode", { nodeId, depth: 1, pierce: true }, sessionId)).node;
}

async function queryNodeIds(channel: BrowserChannel, sessionId: string, nodeId: number, selector: string): Promise<number[]> {
	return domNodeIds.parse(await channel.send("DOM.querySelectorAll", { nodeId, selector }, sessionId)).nodeIds;
}

export type FormReview = Pick<FormBinding, "documentUrl" | "allowedOrigin" | "usernameField" | "passwordField" | "requestBound">;
export type ReviewFormResult = { status: "reviewed"; binding: FormBinding } | { status: "handover"; reason: string };

export async function reviewForm(channel: BrowserChannel, sessionId: string, reviewed: FormReview): Promise<ReviewFormResult> {
	try {
		if (!reviewed.requestBound.isTopLevelPage(sessionId)) return { status: "handover", reason: "form session is not a top-level page" };
		const frameTree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
		const frame = frameTree.frameTree.frame;
		if (frame.url !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const doc = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		if (doc.documentURL !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const documentDescription = await describeNode(channel, sessionId, doc.nodeId);
		const baseURL = documentDescription.baseURL;
		if (baseURL === undefined || !credentialUrlAllowed(reviewed.documentUrl) || !credentialUrlAllowed(baseURL)) {
			return { status: "handover", reason: "document URL or base URL is not safe for form submission" };
		}
		const allowedOrigin = normalizedOrigin(reviewed.allowedOrigin);
		if (allowedOrigin === undefined || allowedOrigin !== reviewed.allowedOrigin ||
			normalizedOrigin(reviewed.documentUrl) !== allowedOrigin) {
			return { status: "handover", reason: "document is outside the reviewed origin" };
		}
		const forms = await queryNodeIds(channel, sessionId, doc.nodeId, "form");
		if (forms.length !== 1) return { status: "handover", reason: "page does not have exactly one form" };
		const form = await describeNode(channel, sessionId, forms[0] ?? 0);
		const formAttributes = attributesOf(form);
		if (!formAttributes || form.backendNodeId === undefined) return { status: "handover", reason: "form identity could not be read" };
		const controls = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
		const described = await Promise.all(controls.map((id) => describeNode(channel, sessionId, id)));
		const entries = described.map((node) => ({ node, control: makeControl(node) }));
		if (entries.some(({ control }) => control?.attributes.has("form") === true)) {
			return { status: "handover", reason: "form controls override their form owner" };
		}
		const disabledControls = new Set(await queryNodeIds(channel, sessionId, form.nodeId, ":disabled"));
		const username = entries.filter(({ control }) => control?.name === reviewed.usernameField &&
			control.attributes.get("disabled") === undefined &&
			(control.tag === "textarea" || (control.tag === "input" &&
				["text", "email", "search", "tel", "url"].includes((control.attributes.get("type") ?? "text").toLowerCase()))));
		const password = entries.filter(({ control }) => control?.name === reviewed.passwordField &&
			control.attributes.get("disabled") === undefined &&
			control.tag === "input" && (control.attributes.get("type") ?? "text").toLowerCase() === "password");
		const submitters = entries.filter(({ control }) => control !== undefined &&
			["button", "input"].includes(control.tag) &&
			control.attributes.get("disabled") === undefined &&
			(control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase() === "submit");
		const user = username[0]?.node.backendNodeId;
		const pass = password[0]?.node.backendNodeId;
		const submit = submitters[0]?.node.backendNodeId;
		const submitter = submitters[0]?.control;
		if (username.length !== 1 || password.length !== 1 || submitters.length !== 1 ||
			user === undefined || pass === undefined || submit === undefined || submitter === undefined || frame.loaderId === "") {
			return { status: "handover", reason: "reviewed form identities could not be read" };
		}
		if (disabledControls.has(username[0]?.control?.nodeId ?? -1) || disabledControls.has(password[0]?.control?.nodeId ?? -1)) {
			return { status: "handover", reason: "credential fields are disabled" };
		}
		const formId = formAttributes.get("id");
		if (formId !== undefined) {
			const externalControlIds = await queryNodeIds(channel, sessionId, doc.nodeId, "input[form], textarea[form], select[form], button[form]");
			const inForm = new Set(controls);
			for (const nodeId of externalControlIds) {
				if (inForm.has(nodeId)) continue;
				const external = makeControl(await describeNode(channel, sessionId, nodeId));
				if (external?.attributes.get("form") === formId) {
					return { status: "handover", reason: "external control points at the reviewed form" };
				}
			}
		}
		const baseTargets = await queryNodeIds(channel, sessionId, doc.nodeId, "base[target]");
		const baseTarget = baseTargets.length === 0
			? undefined
			: attributesOf(await describeNode(channel, sessionId, baseTargets[0] ?? 0))?.get("target");
		if (!samePageTarget(submitter.attributes, formAttributes, baseTarget)) {
			return { status: "handover", reason: "form submission target is not the reviewed page" };
		}
		const methodValue = submitter.attributes.get("formmethod") ?? formAttributes.get("method");
		const method = (methodValue ?? "get").trim().toLowerCase();
		if (method === "dialog") return { status: "handover", reason: "dialog forms do not submit a document request" };
		if (methodValue !== undefined && method !== "post") return { status: "handover", reason: GET_FORM_REASON };
		const action = effectiveAction(reviewed.documentUrl, baseURL, formAttributes, submitter.attributes);
		if (action === undefined || normalizedOrigin(action) !== allowedOrigin || !credentialUrlAllowed(action)) {
			return { status: "handover", reason: "effective form action is outside the reviewed origin" };
		}
		reviewed.requestBound.setBound({ allowedOrigin });
		return {
			status: "reviewed",
			binding: {
				...reviewed,
				sessionId,
				frameId: frame.id,
				loaderId: frame.loaderId,
				formBackendNodeId: form.backendNodeId,
				usernameBackendNodeId: user,
				passwordBackendNodeId: pass,
				submitterBackendNodeId: submit,
				baseURL,
				actionUrl: action,
			},
		};
	} catch {
		return { status: "handover", reason: "form could not be reviewed" };
	}
}

export async function reviewOneFieldForm(
	channel: BrowserChannel,
	sessionId: string,
	reviewed: Pick<OneFieldFormBinding, "documentUrl" | "allowedOrigin" | "fieldName" | "requestBound">,
): Promise<{ status: "reviewed"; binding: OneFieldFormBinding } | { status: "handover"; reason: string }> {
	try {
		if (!reviewed.requestBound.isTopLevelPage(sessionId)) return { status: "handover", reason: "form session is not a top-level page" };
		const frame = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId)).frameTree.frame;
		if (frame.url !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		if (document.documentURL !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const root = await describeNode(channel, sessionId, document.nodeId);
		const baseURL = root.baseURL;
		const allowedOrigin = normalizedOrigin(reviewed.allowedOrigin);
		if (baseURL === undefined || allowedOrigin !== reviewed.allowedOrigin ||
			normalizedOrigin(reviewed.documentUrl) !== allowedOrigin ||
			!credentialUrlAllowed(reviewed.documentUrl) || !credentialUrlAllowed(baseURL)) {
			return { status: "handover", reason: "document URL or base URL is not safe for form submission" };
		}
		const forms = await queryNodeIds(channel, sessionId, document.nodeId, "form");
		if (forms.length !== 1) return { status: "handover", reason: "page does not have exactly one form" };
		const form = await describeNode(channel, sessionId, forms[0] ?? 0);
		const formAttributes = attributesOf(form);
		if (!formAttributes || form.backendNodeId === undefined) return { status: "handover", reason: "form identity could not be read" };
		const ids = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
		const nodes = await Promise.all(ids.map((id) => describeNode(channel, sessionId, id)));
		const entries = nodes.map((node) => ({ node, control: makeControl(node) }));
		if (entries.some(({ control }) => control?.attributes.has("form") === true)) {
			return { status: "handover", reason: "form controls override their form owner" };
		}
		const fields = entries.filter(({ control }) => control?.name === reviewed.fieldName &&
			control.tag === "input" && ["text", "tel", "number"].includes(
				(control.attributes.get("type") ?? "text").toLowerCase(),
			) && control.attributes.get("disabled") === undefined);
		const submitters = entries.filter(({ control }) => control !== undefined &&
			["button", "input"].includes(control.tag) &&
			control.attributes.get("disabled") === undefined &&
			(control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase() === "submit");
		const fieldBackendNodeId = fields[0]?.node.backendNodeId;
		const submitterBackendNodeId = submitters[0]?.node.backendNodeId;
		const submitterAttributes = submitters[0]?.control?.attributes;
		if (fields.length !== 1 || submitters.length !== 1 ||
			fieldBackendNodeId === undefined || submitterBackendNodeId === undefined || !submitterAttributes ||
			frame.loaderId === "") {
			return { status: "handover", reason: "reviewed form identities could not be read" };
		}
		const baseTargetIds = await queryNodeIds(channel, sessionId, document.nodeId, "base[target]");
		const baseTarget = baseTargetIds.length === 0
			? undefined
			: attributesOf(await describeNode(channel, sessionId, baseTargetIds[0] ?? 0))?.get("target");
		if (!samePageTarget(submitterAttributes, formAttributes, baseTarget)) {
			return { status: "handover", reason: "form submission target is not the reviewed page" };
		}
		const methodValue = submitterAttributes.get("formmethod") ?? formAttributes.get("method");
		const method = (methodValue ?? "get").trim().toLowerCase();
		if (method === "dialog") return { status: "handover", reason: "dialog forms do not submit a document request" };
		if (methodValue !== undefined && method !== "post") return { status: "handover", reason: GET_FORM_REASON };
		const action = effectiveAction(reviewed.documentUrl, baseURL, formAttributes, submitterAttributes);
		if (action === undefined || normalizedOrigin(action) !== allowedOrigin || !credentialUrlAllowed(action)) {
			return { status: "handover", reason: "effective form action is outside the reviewed origin" };
		}
		return {
			status: "reviewed",
			binding: {
				sessionId,
				frameId: frame.id,
				loaderId: frame.loaderId,
				formBackendNodeId: form.backendNodeId,
				fieldBackendNodeId,
				submitterBackendNodeId,
				documentUrl: reviewed.documentUrl,
				baseURL,
				actionUrl: action,
				allowedOrigin,
				fieldName: reviewed.fieldName,
				requestBound: reviewed.requestBound,
			},
		};
	} catch {
		return { status: "handover", reason: "form could not be reviewed" };
	}
}

async function bindingIdentityMatches(
	channel: BrowserChannel,
	sessionId: string,
	binding: FormBinding | OneFieldFormBinding,
): Promise<boolean> {
	if (sessionId !== binding.sessionId) return false;
	try {
		const frame = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId)).frameTree.frame;
		if (frame.id !== binding.frameId || frame.loaderId !== binding.loaderId || frame.url !== binding.documentUrl) return false;
		const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		const describedDocument = await describeNode(channel, sessionId, document.nodeId);
		if (document.documentURL !== binding.documentUrl || describedDocument.baseURL !== binding.baseURL) return false;
		const identityIds = "fieldBackendNodeId" in binding
			? [binding.formBackendNodeId, binding.fieldBackendNodeId, binding.submitterBackendNodeId]
			: [binding.formBackendNodeId, binding.usernameBackendNodeId, binding.passwordBackendNodeId, binding.submitterBackendNodeId];
		for (const backendNodeId of identityIds) {
			const result = domDescribe.safeParse(await channel.send("DOM.describeNode", { backendNodeId, depth: 0, pierce: true }, sessionId));
			if (!result.success || result.data.node.backendNodeId !== backendNodeId) return false;
		}
		const form = await channel.send("DOM.describeNode", {
			backendNodeId: binding.formBackendNodeId,
			depth: 0,
			pierce: true,
		}, sessionId);
		const formNode = domDescribe.parse(form).node;
		const formAttributes = attributesOf(formNode);
		const submitter = await channel.send("DOM.describeNode", { backendNodeId: binding.submitterBackendNodeId, depth: 0, pierce: true }, sessionId);
		const submitterNode = domDescribe.parse(submitter).node;
		const submitterAttributes = attributesOf(submitterNode);
		if (!formAttributes || !submitterAttributes) return false;
		const baseTargets = await queryNodeIds(channel, sessionId, document.nodeId, "base[target]");
		const baseTarget = baseTargets.length === 0
			? undefined
			: attributesOf(await describeNode(channel, sessionId, baseTargets[0] ?? 0))?.get("target");
		const method = (submitterAttributes.get("formmethod") ?? formAttributes.get("method") ?? "get").trim().toLowerCase();
		if (method === "dialog" || !samePageTarget(submitterAttributes, formAttributes, baseTarget)) return false;
		const action = effectiveAction(binding.documentUrl, binding.baseURL, formAttributes, submitterAttributes);
		return action === binding.actionUrl &&
			normalizedOrigin(action) === binding.allowedOrigin &&
			credentialUrlAllowed(action);
	} catch {
		return false;
	}
}

export async function formBindingIsCurrent(channel: BrowserChannel, binding: FormBinding | OneFieldFormBinding): Promise<boolean> {
	return binding.requestBound.isActive() &&
		binding.requestBound.isTopLevelPage(binding.sessionId) &&
		await bindingIdentityMatches(channel, binding.sessionId, binding);
}

function samePageTarget(
	submitterAttributes: AttributeMap,
	formAttributes: AttributeMap,
	baseTarget: string | undefined,
): boolean {
	const target = (submitterAttributes.get("formtarget") ??
		formAttributes.get("target") ??
		baseTarget ??
		"_self").toLowerCase();
	return target === "" || target === "_self" || target === "_top";
}

function effectiveAction(
	documentUrl: string,
	baseURL: string,
	formAttributes: AttributeMap,
	submitterAttributes: AttributeMap,
): string | undefined {
	try {
		const value = submitterAttributes.has("formaction")
			? submitterAttributes.get("formaction") ?? ""
			: formAttributes.get("action") ?? documentUrl;
		return new URL(value, baseURL).href;
	} catch {
		return undefined;
	}
}

function normalizedOrigin(value: string): string | undefined {
	try { return new URL(value).origin; } catch { return undefined; }
}

function credentialUrlAllowed(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" ||
			(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
	} catch {
		return false;
	}
}

type SubmissionOutcome = "loaded" | "no-navigation" | "denied" | "stalled";

type SubmitGuard = { blocked(): Promise<boolean>; remove(): Promise<void> };

const SUBMIT_GUARD_INSTALL = `function () {
	const form = this;
	const previous = window.__goblinSubmitGuard;
	if (previous && typeof previous.handler === "function") window.removeEventListener("submit", previous.handler, false);
	const state = { blocked: false, handler: null };
	state.handler = function (event) {
		if (event.target !== form || event.defaultPrevented) return;
		const submitter = event.submitter || null;
		const method = submitter && typeof submitter.formMethod === "string" && submitter.formMethod !== ""
			? submitter.formMethod
			: (typeof form.method === "string" && form.method !== "" ? form.method : "get");
		if (String(method).toLowerCase() === "get") {
			event.preventDefault();
			state.blocked = true;
		}
	};
	window.__goblinSubmitGuard = state;
	window.addEventListener("submit", state.handler, false);
	return true;
}`;

const SUBMIT_GUARD_REMOVE = `function () {
	const state = window.__goblinSubmitGuard;
	if (state) {
		if (typeof state.handler === "function") window.removeEventListener("submit", state.handler, false);
		delete window.__goblinSubmitGuard;
	}
	return true;
}`;

async function installSubmitGuard(channel: BrowserChannel, sessionId: string, formBackendNodeId: number): Promise<SubmitGuard> {
	const resolved = domResolved.parse(await channel.send("DOM.resolveNode", { backendNodeId: formBackendNodeId }, sessionId));
	let installed: z.infer<typeof runtimeValue>;
	try {
		installed = runtimeValue.parse(await channel.send("Runtime.callFunctionOn", {
			objectId: resolved.object.objectId,
			functionDeclaration: SUBMIT_GUARD_INSTALL,
			returnByValue: true,
		}, sessionId));
	} finally {
		await channel.send("Runtime.releaseObject", { objectId: resolved.object.objectId }, sessionId).catch(() => undefined);
	}
	if (installed.exceptionDetails !== undefined || installed.result.value !== true) {
		throw new Error("submit guard could not be installed");
	}
	let removed = false;
	return {
		async blocked() {
			try {
				const result = runtimeValue.parse(await channel.send("Runtime.evaluate", {
					expression: "Boolean(window.__goblinSubmitGuard && window.__goblinSubmitGuard.blocked === true)",
					returnByValue: true,
				}, sessionId));
				return result.exceptionDetails === undefined && result.result.value === true;
			} catch {
				return false;
			}
		},
		async remove() {
			if (removed) return;
			removed = true;
			await channel.send("Runtime.evaluate", {
				expression: SUBMIT_GUARD_REMOVE,
				returnByValue: true,
			}, sessionId).catch(() => undefined);
		},
	};
}

const CLEAR_FIELD_VALUE = `function () {
	if (typeof this.value !== "string") return false;
	const prototype = typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null;
	const setter = prototype ? Object.getOwnPropertyDescriptor(prototype, "value")?.set : undefined;
	if (setter) setter.call(this, "");
	else this.value = "";
	this.dispatchEvent(new Event("input", { bubbles: true }));
	this.dispatchEvent(new Event("change", { bubbles: true }));
	return true;
}`;

async function clearFormField(
	channel: BrowserChannel,
	sessionId: string,
	target: { nodeId: number } | { backendNodeId: number },
): Promise<void> {
	try {
		const resolved = domResolved.parse(await channel.send("DOM.resolveNode", target, sessionId));
		try {
			const cleared = runtimeValue.parse(await channel.send("Runtime.callFunctionOn", {
				objectId: resolved.object.objectId,
				functionDeclaration: CLEAR_FIELD_VALUE,
				returnByValue: true,
			}, sessionId));
			if (cleared.exceptionDetails !== undefined) log.warn("browser form field could not be cleared", { reason: "field script failed" });
		} finally {
			await channel.send("Runtime.releaseObject", { objectId: resolved.object.objectId }, sessionId).catch(() => undefined);
		}
	} catch (err) {
		log.warn("browser form field could not be cleared", err, { reason: "field could not be resolved" });
		return;
	}
}

async function fieldHasFocus(
	channel: BrowserChannel,
	sessionId: string,
	backendNodeId: number,
): Promise<boolean> {
	try {
		const resolved = domResolved.parse(await channel.send("DOM.resolveNode", { backendNodeId }, sessionId));
		try {
			const focused = runtimeValue.parse(await channel.send("Runtime.callFunctionOn", {
				objectId: resolved.object.objectId,
				functionDeclaration: "function () { return document.activeElement === this || (typeof this.matches === 'function' && this.matches(':focus')); }",
				returnByValue: true,
			}, sessionId));
			return focused.exceptionDetails === undefined && focused.result.value === true;
		} finally {
			await channel.send("Runtime.releaseObject", { objectId: resolved.object.objectId }, sessionId).catch(() => undefined);
		}
	} catch {
		return false;
	}
}

const INSERT_TEXT = `function (text) {
	const focused = () => document.activeElement === this || (typeof this.matches === "function" && this.matches(":focus"));
	if (!focused()) return false;
	const before = new Map();
	for (const element of document.querySelectorAll("input, textarea")) {
		if (typeof element.value === "string") before.set(element, element.value);
	}
	let inserted = false;
	try {
		inserted = document.execCommand("insertText", false, text);
	} catch {
		return false;
	}
	if (!inserted) return false;
	if (!focused()) {
		const other = document.activeElement;
		if (other && before.has(other) && typeof other.value === "string" && other.value !== before.get(other) && other.value.includes(text)) {
			other.value = other.value.replace(text, "");
			other.dispatchEvent(new Event("input", { bubbles: true }));
			other.dispatchEvent(new Event("change", { bubbles: true }));
		}
		return false;
	}
	return typeof this.value === "string" && this.value === text;
}`;

async function insertTextIntoField(
	channel: BrowserChannel,
	sessionId: string,
	backendNodeId: number,
	text: string,
): Promise<boolean> {
	try {
		const resolved = domResolved.parse(await channel.send("DOM.resolveNode", { backendNodeId }, sessionId));
		try {
			const inserted = runtimeValue.parse(await channel.send("Runtime.callFunctionOn", {
				objectId: resolved.object.objectId,
				functionDeclaration: INSERT_TEXT,
				arguments: [{ value: text }],
				returnByValue: true,
			}, sessionId));
			return inserted.exceptionDetails === undefined && inserted.result.value === true;
		} finally {
			await channel.send("Runtime.releaseObject", { objectId: resolved.object.objectId }, sessionId).catch(() => undefined);
		}
	} catch {
		return false;
	}
}

function watchSubmission(
	channel: BrowserChannel,
	sessionId: string,
	frameId: string,
	requestBound: RequestBound,
): { settled(): Promise<SubmissionOutcome>; stop(): void } {
	let requested = false;
	let outcome: SubmissionOutcome | undefined;
	let stopped = false;
	const offEvents = channel.onEvent((event) => {
		if (event.method === "channel.closed") {
			outcome ??= "stalled";
			return;
		}
		if (event.sessionId !== sessionId) return;
		if ((event.method === "Page.frameRequestedNavigation" || event.method === "Page.frameStartedNavigating") &&
			event.params["frameId"] === frameId) requested = true;
		if (event.method === "Page.loadEventFired" && requested) outcome ??= "loaded";
	});
	const offDecision = requestBound.onDecision((decision) => {
		if (decision.kind === "takeover") outcome ??= "denied";
	});
	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		offEvents();
		offDecision();
	};
	return {
		async settled() {
			try {
				for (let attempt = 0; attempt < 60 && !requested && outcome === undefined; attempt += 1) await sleep(25);
				if (!requested && outcome === undefined) return requestBound.isActive() ? "no-navigation" : "denied";
				for (let attempt = 0; attempt < 600 && outcome === undefined; attempt += 1) await sleep(25);
				return outcome ?? "stalled";
			} finally {
				stop();
			}
		},
		stop,
	};
}

function submissionResult(outcome: SubmissionOutcome): FillAndSubmitResult {
	if (outcome === "loaded" || outcome === "no-navigation") return { status: "submitted" };
	if (outcome === "denied") return { status: "handover", reason: "document navigation was denied during form submission" };
	return { status: "handover", reason: "the page did not finish loading after submission" };
}

function handoverForm(binding: FormBinding, reason: string): FillAndSubmitResult {
	binding.requestBound.takeover({
		origin: binding.allowedOrigin,
		method: "",
		resourceType: "Document",
		reason,
	});
	log.warn("browser form handed over", { reason });
	return { status: "handover", reason };
}

function makeControl(node: z.infer<typeof domNode>): ControlEntry | undefined {
	const attributes = attributesOf(node);
	if (!attributes) return undefined;
	const name = attributes.get("name") ?? "";
	return {
		nodeId: node.nodeId,
		tag: (node.localName ?? node.nodeName).toLowerCase(),
		attributes,
		name,
		value: attributes.get("value") ?? "",
	};
}

export async function fillAndSubmit(
	channel: BrowserChannel,
	sessionId: string,
	binding: FormBinding,
	values: FormValues,
	stillAllowed?: () => boolean,
): Promise<FillAndSubmitResult> {
	const takeover: { event: TakeoverEvent | undefined } = { event: undefined };
	const observedTakeover = (): TakeoverEvent | undefined => takeover.event;
	const unsubscribeDecision = binding.requestBound.onDecision((outcome) => {
		if (outcome.kind === "takeover") takeover.event = outcome.event;
	});
	let submitGuard: SubmitGuard | undefined;
	let filledUsername = false;
	let filledPassword = false;
	const clearFilled = async (): Promise<void> => {
		if (filledUsername) await clearFormField(channel, sessionId, { backendNodeId: binding.usernameBackendNodeId });
		if (filledPassword) await clearFormField(channel, sessionId, { backendNodeId: binding.passwordBackendNodeId });
	};
	const handoverAfterFill = async (reason: string): Promise<FillAndSubmitResult> => {
		await clearFilled();
		return handoverForm(binding, reason);
	};
	try {
		if (sessionId !== binding.sessionId || !binding.requestBound.isActive() || !binding.requestBound.isTopLevelPage(sessionId)) {
			return handoverForm(binding, "form session is not a top-level page");
		}
		binding.requestBound.setBound({ allowedOrigin: binding.allowedOrigin, secrets: [values.password] });
		const requireCurrentForm = async (): Promise<{
			usernameNodeId: number;
			passwordNodeId: number;
		} | undefined> => {
			if (!binding.requestBound.isActive() || !binding.requestBound.isTopLevelPage(sessionId) || observedTakeover() !== undefined) return undefined;
			if (!(await bindingIdentityMatches(channel, sessionId, binding))) return undefined;
			const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
			const forms = await queryNodeIds(channel, sessionId, document.nodeId, "form");
			if (forms.length !== 1) return undefined;
			const form = await describeNode(channel, sessionId, forms[0] ?? 0);
			if (form.backendNodeId !== binding.formBackendNodeId) return undefined;
			const controlIds = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
			const controls: ControlEntry[] = [];
			for (const nodeId of controlIds) {
				const control = makeControl(await describeNode(channel, sessionId, nodeId));
				if (!control || control.attributes.has("form")) return undefined;
				controls.push(control);
			}
			const disabledControls = new Set(await queryNodeIds(channel, sessionId, form.nodeId, ":disabled"));
			const username = controls.filter((control) =>
				control.name === binding.usernameField &&
				control.attributes.get("disabled") === undefined &&
				!disabledControls.has(control.nodeId) &&
				(control.tag === "textarea" ||
					(control.tag === "input" &&
						["text", "email", "search", "tel", "url"].includes((control.attributes.get("type") ?? "text").toLowerCase()))),
			);
			const password = controls.filter((control) =>
				control.name === binding.passwordField &&
				control.attributes.get("disabled") === undefined &&
				!disabledControls.has(control.nodeId) &&
				control.tag === "input" &&
				(control.attributes.get("type") ?? "text").toLowerCase() === "password",
			);
			const submitters = controls.filter((control) => {
				if (control.attributes.get("disabled") !== undefined) return false;
				const type = (control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase();
				return (control.tag === "button" || control.tag === "input") && type === "submit";
			});
			if (username.length !== 1 || password.length !== 1 || submitters.length !== 1) return undefined;
			const userNode = await describeNode(channel, sessionId, username[0]?.nodeId ?? 0);
			const passwordNode = await describeNode(channel, sessionId, password[0]?.nodeId ?? 0);
			const submitterNode = await describeNode(channel, sessionId, submitters[0]?.nodeId ?? 0);
			if (userNode.backendNodeId !== binding.usernameBackendNodeId ||
				passwordNode.backendNodeId !== binding.passwordBackendNodeId ||
				submitterNode.backendNodeId !== binding.submitterBackendNodeId) return undefined;
			return {
				usernameNodeId: username[0]?.nodeId ?? 0,
				passwordNodeId: password[0]?.nodeId ?? 0,
			};
		};
		for (const [field, text] of [
			["username", values.username],
			["password", values.password],
		] as const) {
			const nodes = await requireCurrentForm();
			if (!nodes) {
				await clearFilled();
				return handoverForm(binding, "reviewed form identity or origin changed before credential insertion");
			}
			const nodeId = field === "username" ? nodes.usernameNodeId : nodes.passwordNodeId;
			await channel.send("DOM.focus", { nodeId }, sessionId);
			await channel.send("Input.dispatchKeyEvent", {
				type: "keyDown",
				key: "a",
				code: "KeyA",
				modifiers: 2,
				windowsVirtualKeyCode: 65,
			}, sessionId);
			await channel.send("Input.dispatchKeyEvent", {
				type: "keyUp",
				key: "a",
				code: "KeyA",
				modifiers: 2,
				windowsVirtualKeyCode: 65,
			}, sessionId);
			const current = await requireCurrentForm();
			if (!current || observedTakeover() !== undefined) {
				await clearFilled();
				return handoverForm(binding, "reviewed form identity or origin changed before credential insertion");
			}
			const fieldBackendNodeId = field === "username" ? binding.usernameBackendNodeId : binding.passwordBackendNodeId;
			if (!(await fieldHasFocus(channel, sessionId, fieldBackendNodeId))) {
				await clearFilled();
				return handoverForm(binding, "the reviewed field did not keep focus before credential insertion");
			}
			if (stillAllowed?.() === false) {
				await clearFilled();
				return handoverForm(binding, "the task or desktop changed during sign-in");
			}
			if (field === "username") filledUsername = true;
			else filledPassword = true;
			if (!(await insertTextIntoField(channel, sessionId, fieldBackendNodeId, text))) {
				await clearFilled();
				return handoverForm(binding, "credential insertion did not land in the reviewed field");
			}
		}
		const nodes = await requireCurrentForm();
		if (!nodes || observedTakeover() !== undefined) {
			await clearFilled();
			return handoverForm(binding, "reviewed form identity or origin changed before Enter");
		}
		await channel.send("DOM.focus", { nodeId: nodes.passwordNodeId }, sessionId);
		const readyToSubmit = await requireCurrentForm();
		if (!readyToSubmit || observedTakeover() !== undefined) {
			await clearFilled();
			return handoverForm(binding, "reviewed form identity or origin changed before Enter");
		}
		if (stillAllowed?.() === false) {
			await clearFilled();
			return handoverForm(binding, "the task or desktop changed during sign-in");
		}
		try {
			submitGuard = await installSubmitGuard(channel, sessionId, binding.formBackendNodeId);
		} catch {
			await clearFilled();
			return handoverForm(binding, "the form submission could not be checked before Enter");
		}
		if (observedTakeover() !== undefined || !(await fieldHasFocus(channel, sessionId, binding.passwordBackendNodeId))) {
			return await handoverAfterFill(observedTakeover()?.reason ?? "the reviewed field did not keep focus before Enter");
		}
		const submission = watchSubmission(channel, sessionId, binding.frameId, binding.requestBound);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		if (!binding.requestBound.isActive() || observedTakeover() !== undefined) {
			await channel.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
			submission.stop();
			return await handoverAfterFill(observedTakeover()?.reason ?? "document navigation was denied during form submission");
		}
		await channel.send("Input.dispatchKeyEvent", {
			type: "char",
			key: "Enter",
			code: "Enter",
			text: "\r",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		if (await submitGuard.blocked()) {
			submission.stop();
			return await handoverAfterFill(GET_FORM_REASON);
		}
		const settled = submissionResult(await submission.settled());
		if (settled.status !== "submitted" || observedTakeover() !== undefined) {
			return await handoverAfterFill(observedTakeover()?.reason ??
				(settled.status === "handover" ? settled.reason : "document navigation was denied during form submission"));
		}
		log.info("browser form submitted", { allowedOrigin: binding.allowedOrigin });
		return settled;
	} catch {
		log.warn("browser form operation failed");
		binding.requestBound.takeover({
			origin: binding.allowedOrigin,
			method: "",
			resourceType: "Document",
			reason: "browser form operation failed",
		});
		throw new Error("browser form operation failed");
	} finally {
		await submitGuard?.remove();
		unsubscribeDecision();
	}
}

export async function fillAndSubmitOneField(
	channel: BrowserChannel,
	sessionId: string,
	binding: OneFieldFormBinding,
	value: string,
	stillAllowed?: () => boolean,
): Promise<FillAndSubmitResult> {
	const takeover: { event: TakeoverEvent | undefined } = { event: undefined };
	const observedTakeover = (): TakeoverEvent | undefined => takeover.event;
	const unsubscribeDecision = binding.requestBound.onDecision((outcome) => {
		if (outcome.kind === "takeover") takeover.event = outcome.event;
	});
	let submitGuard: SubmitGuard | undefined;
	let filled = false;
	const clearFilled = async (): Promise<void> => {
		if (filled) await clearFormField(channel, sessionId, { backendNodeId: binding.fieldBackendNodeId });
	};
	try {
		if (sessionId !== binding.sessionId || !binding.requestBound.isActive() ||
			!binding.requestBound.isTopLevelPage(sessionId) ||
			!(await bindingIdentityMatches(channel, sessionId, binding))) {
			return { status: "handover", reason: "reviewed code form identity or origin changed" };
		}
		binding.requestBound.setBound({ allowedOrigin: binding.allowedOrigin, secrets: [value] });
		const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		const field = await channel.send("DOM.describeNode", {
			backendNodeId: binding.fieldBackendNodeId,
			depth: 0,
			pierce: true,
		}, sessionId);
		const node = domDescribe.parse(field).node;
		if (document.documentURL !== binding.documentUrl || node.backendNodeId !== binding.fieldBackendNodeId) {
			return { status: "handover", reason: "reviewed code field is no longer available" };
		}
		await channel.send("DOM.focus", { backendNodeId: binding.fieldBackendNodeId }, sessionId);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "a",
			code: "KeyA",
			modifiers: 2,
			windowsVirtualKeyCode: 65,
		}, sessionId);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "a",
			code: "KeyA",
			modifiers: 2,
			windowsVirtualKeyCode: 65,
		}, sessionId);
		if (!binding.requestBound.isActive() || !(await bindingIdentityMatches(channel, sessionId, binding))) {
			return { status: "handover", reason: "reviewed code form identity or origin changed before insertion" };
		}
		if (!(await fieldHasFocus(channel, sessionId, binding.fieldBackendNodeId))) {
			return { status: "handover", reason: "the reviewed field did not keep focus before credential insertion" };
		}
		if (stillAllowed?.() === false) return { status: "handover", reason: "the task or desktop changed during sign-in" };
		filled = true;
		if (!(await insertTextIntoField(channel, sessionId, binding.fieldBackendNodeId, value))) {
			await clearFilled();
			return { status: "handover", reason: "credential insertion did not land in the reviewed field" };
		}
		if (!binding.requestBound.isActive() || !(await bindingIdentityMatches(channel, sessionId, binding))) {
			await clearFilled();
			return { status: "handover", reason: "reviewed code form identity or origin changed before Enter" };
		}
		await channel.send("DOM.focus", { backendNodeId: binding.fieldBackendNodeId }, sessionId);
		if (!binding.requestBound.isActive() || !(await bindingIdentityMatches(channel, sessionId, binding))) {
			await clearFilled();
			return { status: "handover", reason: "reviewed code form identity or origin changed before Enter" };
		}
		if (stillAllowed?.() === false) {
			await clearFilled();
			return { status: "handover", reason: "the task or desktop changed during sign-in" };
		}
		try {
			submitGuard = await installSubmitGuard(channel, sessionId, binding.formBackendNodeId);
		} catch {
			await clearFilled();
			return { status: "handover", reason: "the form submission could not be checked before Enter" };
		}
		if (!(await fieldHasFocus(channel, sessionId, binding.fieldBackendNodeId))) {
			await clearFilled();
			return { status: "handover", reason: "the reviewed field did not keep focus before Enter" };
		}
		const submission = watchSubmission(channel, sessionId, binding.frameId, binding.requestBound);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		await channel.send("Input.dispatchKeyEvent", {
			type: "char",
			key: "Enter",
			code: "Enter",
			text: "\r",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		await channel.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		}, sessionId);
		if (await submitGuard.blocked()) {
			submission.stop();
			await clearFilled();
			return { status: "handover", reason: GET_FORM_REASON };
		}
		const settled = submissionResult(await submission.settled());
		if (settled.status !== "submitted" || observedTakeover() !== undefined) {
			await clearFilled();
			return { status: "handover", reason: observedTakeover()?.reason ?? (settled.status === "handover" ? settled.reason : "document navigation was denied during form submission") };
		}
		log.info("browser code form submitted", { allowedOrigin: binding.allowedOrigin });
		return settled;
	} catch {
		binding.requestBound.takeover({
			origin: binding.allowedOrigin,
			method: "",
			resourceType: "Document",
			reason: "browser code form operation failed",
		});
		throw new Error("browser code form operation failed");
	} finally {
		await submitGuard?.remove();
		unsubscribeDecision();
	}
}
