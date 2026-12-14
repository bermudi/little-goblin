import { createHash } from "node:crypto";
import { log } from "./log.ts";
import { within } from "./timing.ts";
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
		type: z.string(),
		url: z.string().optional(),
	}).passthrough(),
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
		postData: z.string().optional(),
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
}).passthrough();

const domDocument = z.object({ root: domNode });
const domNodeIds = z.object({ nodeIds: z.array(z.number().int().nonnegative()) });
const domDescribe = z.object({ node: domNode });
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
export type TakeoverEvent = { origin: string; method: string; resourceType: string; reason: string };
export type BoundOutcome = { kind: "allowed" } | { kind: "takeover"; event: TakeoverEvent };
export type RequestBound = {
	setBound(requests: readonly BoundRequest[]): void;
	takeover(event: TakeoverEvent): void;
	isTopLevelPage(sessionId: string): boolean;
	onDecision(listener: (outcome: BoundOutcome) => void): () => void;
	close(): void;
};
type FormBindingIdentity = {
	sessionId: string;
	frameId: string;
	loaderId: string;
	formBackendNodeId: number;
	submitterBackendNodeId: number;
	documentUrl: string;
	actionUrl: string;
	successfulFields: readonly string[];
	requestBound: RequestBound;
};
export type FormBinding = FormBindingIdentity & {
	usernameBackendNodeId: number;
	passwordBackendNodeId: number;
	usernameField: string;
	passwordField: string;
};
export type OneFieldFormBinding = FormBindingIdentity & {
	fieldBackendNodeId: number;
	fieldName: string;
};
export type FormValues = { username: string; password: string };
export type FillAndSubmitResult =
	| { status: "submitted"; bodySha256: string }
	| { status: "handover"; reason: string };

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

function boundEntryMatches(
	entry: BoundRequest,
	request: { method: string; url: string; resourceType: string; frame: "top" | "any"; postData?: string },
): boolean {
	const hash = request.postData === undefined ? undefined : createHash("sha256").update(request.postData).digest("hex");
	return request.method === entry.method &&
		request.url === entry.url &&
		request.resourceType === entry.resourceType &&
		(entry.frame === "any" || request.frame === "top") &&
		(entry.method === "POST"
			? entry.body !== undefined && entry.body.sha256 === hash
			: request.postData === undefined);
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
				let start = 0;
				for (let index = 0; index < part.length; index += 1) {
					if (part[index] !== 0) continue;
					if (this.#buffer.length + index - start > 32 * 1024 * 1024) {
						this.#fail(new Error("browser protocol message exceeds 32 MiB"));
						return;
					}
					const bytes = new Uint8Array(this.#buffer.length + index - start);
					bytes.set(this.#buffer);
					bytes.set(part.subarray(start, index), this.#buffer.length);
					this.#receive(new TextDecoder().decode(bytes));
					this.#buffer = new Uint8Array();
					start = index + 1;
				}
				const tail = part.subarray(start);
				if (this.#buffer.length + tail.length > 32 * 1024 * 1024) {
					this.#fail(new Error("browser protocol message exceeds 32 MiB"));
					return;
				}
				if (tail.length > 0) {
					const combined = new Uint8Array(this.#buffer.length + tail.length);
					combined.set(this.#buffer);
					combined.set(tail, this.#buffer.length);
					this.#buffer = combined;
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
	onTakeover: (event: TakeoverEvent) => void,
	initialTargets: readonly { sessionId: string; targetType: "page"; topFrameId: string }[] = [],
): RequestBound {
	let bound = [...requests];
	let active = true;
	const armedTargets = new Map<string, { targetType: string; topFrameId?: string }>();
	for (const target of initialTargets) {
		armedTargets.set(target.sessionId, { targetType: target.targetType, topFrameId: target.topFrameId });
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
		bound = [];
		if (takeoverReported) return;
		takeoverReported = true;
		emitTakeover(event);
	};
	const unsubscribe = channel.onEvent((event) => {
		if (event.method === "channel.closed") {
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser channel dropped" });
			return;
		}
		if (event.method === "Target.attachedToTarget") {
			const parsed = targetAttached.safeParse(event.params);
			if (!parsed.success) {
				disarm({ origin: "unknown", method: "", resourceType: "", reason: "target attachment could not be parsed" });
				return;
			}
			const { sessionId, targetInfo } = parsed.data;
			if (["worker", "service_worker", "shared_worker"].includes(targetInfo.type)) {
				disarm({
					origin: safeOrigin(targetInfo.url ?? ""),
					method: "",
					resourceType: targetInfo.type,
					reason: "worker target attached while JavaScript is disabled",
				});
				return;
			}
			if (targetInfo.type === "browser_ui") {
				void channel.send("Target.detachFromTarget", { sessionId }).catch(() => {
					disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser UI target could not be detached" });
				});
				return;
			}
			if (targetInfo.type !== "page" && targetInfo.type !== "iframe") {
				disarm({
					origin: safeOrigin(targetInfo.url ?? ""),
					method: "",
					resourceType: targetInfo.type,
					reason: "unsupported target attached",
				});
				return;
			}
			void (async () => {
				await channel.send("Target.setAutoAttach", {
					autoAttach: true,
					waitForDebuggerOnStart: true,
					flatten: true,
				}, sessionId);
				await channel.send("Page.enable", {}, sessionId);
				const frameTree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
				const topFrameId = targetInfo.type === "page" ? frameTree.frameTree.frame.id : undefined;
				await channel.send("Emulation.setScriptExecutionDisabled", { value: true }, sessionId);
				await channel.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId);
				armedTargets.set(sessionId, { targetType: targetInfo.type, ...(topFrameId ? { topFrameId } : {}) });
				await channel.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
			})().catch(() => {
				disarm({
					origin: safeOrigin(targetInfo.url ?? ""),
					method: "",
					resourceType: targetInfo.type,
					reason: "target could not be armed",
				});
			});
			return;
		}
		if (event.method !== "Fetch.requestPaused") return;
		const parsed = fetchPaused.safeParse(event.params);
		if (!parsed.success || !event.sessionId) {
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "paused request could not be parsed" });
			return;
		}
		const { requestId, request, resourceType, frameId } = parsed.data;
		const targetInfo = armedTargets.get(event.sessionId);
		const requestFrame: "top" | "any" = targetInfo?.targetType === "page" && frameId !== undefined && frameId === targetInfo.topFrameId
			? "top"
			: "any";
		const requestData = {
			method: request.method,
			url: request.url,
			resourceType,
			frame: requestFrame,
			...(request.postData === undefined ? {} : { postData: request.postData }),
		};
		const decision = active && targetInfo !== undefined
			? decideRequest(requestData, bound)
			: { allow: false, reason: "browser channel is unarmed" };
		if (decision.allow && (request.method === "POST" || (request.method === "GET" && resourceType === "Document"))) {
			const consumedIndex = bound.findIndex((entry) => boundEntryMatches(entry, requestData));
			if (consumedIndex >= 0) bound.splice(consumedIndex, 1);
		}
		const command = decision.allow ? "Fetch.continueRequest" : "Fetch.failRequest";
		void channel.send(command, decision.allow
			? { requestId }
			: { requestId, errorReason: "BlockedByClient" }, event.sessionId)
			.then(() => {
				if (decision.allow) notifyDecision({ kind: "allowed" });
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
	void channel.send("Target.setDiscoverTargets", { discover: true })
		.then(() => channel.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }))
		.catch(() => {
			disarm({ origin: "unknown", method: "", resourceType: "", reason: "browser channel could not be armed" });
		});
	return {
		setBound(next) { bound = active ? [...next] : []; },
		takeover(event) { disarm(event); },
		isTopLevelPage(sessionId) { return active && armedTargets.get(sessionId)?.targetType === "page"; },
		onDecision(listener) {
			decisionListeners.add(listener);
			return () => decisionListeners.delete(listener);
		},
		close() { unsubscribe(); active = false; bound = []; decisionListeners.clear(); },
	};
}

export async function launchBrowserTarget(
	container: string,
	url?: string,
	connect: (container: string) => BrowserChannel = (name) => BrowserChannel.connect(name),
): Promise<void> {
	const channel = connect(container);
	const destination = url ?? "about:blank";
	const guard = armRequestBound(channel, url === undefined ? [] : [{
		method: "GET",
		url: destination,
		resourceType: "Document",
		frame: "top",
	}], (event) => log.warn("browser launch handed over", { origin: event.origin, reason: event.reason }));
	try {
		const completion = new Promise<BoundOutcome>((resolve) => {
			guard.onDecision((outcome) => {
				if (outcome.kind === "allowed" || outcome.kind === "takeover") resolve(outcome);
			});
		});
		await channel.send("Target.createTarget", { url: destination });
		if (url !== undefined) {
			const outcome = await within(completion, 5_000);
			if (outcome.kind !== "settled" || outcome.value.kind !== "allowed") {
				throw new Error("browser launch navigation was not authorized");
			}
		}
	} finally {
		guard.close();
		channel.close();
	}
}

function safeOrigin(value: string): string {
	try { return new URL(value).origin; } catch { return "unknown"; }
}

type AttributeMap = Map<string, string>;
type ControlEntry = { nodeId: number; tag: string; attributes: AttributeMap; name: string; value: string };
type FormField = { name: string; value: string };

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

function textContent(node: z.infer<typeof domNode>): string {
	const own = node.nodeName === "#text" ? node.nodeValue ?? "" : "";
	return own + (node.children ?? []).map(textContent).join("");
}

async function describeNode(channel: BrowserChannel, sessionId: string, nodeId: number): Promise<z.infer<typeof domNode>> {
	return domDescribe.parse(await channel.send("DOM.describeNode", { nodeId, depth: 1, pierce: true }, sessionId)).node;
}

async function queryNodeIds(channel: BrowserChannel, sessionId: string, nodeId: number, selector: string): Promise<number[]> {
	return domNodeIds.parse(await channel.send("DOM.querySelectorAll", { nodeId, selector }, sessionId)).nodeIds;
}

async function currentDocument(
	channel: BrowserChannel,
	sessionId: string,
	expectedUrl: string,
): Promise<z.infer<typeof domDocument> | undefined> {
	try {
		const frameTree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
		const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId));
		const documentUrl = document.root.documentURL;
		if (documentUrl === undefined ||
			frameTree.frameTree.frame.url !== documentUrl ||
			frameTree.frameTree.frame.url !== expectedUrl) return undefined;
		return document;
	} catch {
		return undefined;
	}
}

export type FormReview = Pick<FormBinding, "documentUrl" | "actionUrl" | "usernameField" | "passwordField" | "successfulFields" | "requestBound">;
export type ReviewFormResult = { status: "reviewed"; binding: FormBinding } | { status: "handover"; reason: string };

export async function reviewForm(channel: BrowserChannel, sessionId: string, reviewed: FormReview): Promise<ReviewFormResult> {
	try {
		if (!reviewed.requestBound.isTopLevelPage(sessionId)) return { status: "handover", reason: "form session is not a top-level page" };
		const frameTree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
		const frame = frameTree.frameTree.frame;
		if (frame.url !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const doc = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		if (doc.documentURL !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const forms = await queryNodeIds(channel, sessionId, doc.nodeId, "form");
		if (forms.length !== 1) return { status: "handover", reason: "page does not have exactly one plain form" };
		const form = await describeNode(channel, sessionId, forms[0] ?? 0);
		const formAttributes = attributesOf(form);
		if (!formAttributes || form.backendNodeId === undefined) return { status: "handover", reason: "form identity could not be read" };
		if ((await queryNodeIds(channel, sessionId, doc.nodeId, "base")).length > 0) return { status: "handover", reason: "page has a base element whose effective action cannot be reviewed" };
		if ((await queryNodeIds(channel, sessionId, form.nodeId, "select")).length > 0) return { status: "handover", reason: "select controls cannot be reviewed safely" };
		const action = new URL(formAttributes.get("action") ?? reviewed.documentUrl, new URL(reviewed.documentUrl)).href;
		const method = (formAttributes.get("method") ?? "get").toUpperCase();
		const enctype = (formAttributes.get("enctype") ?? "application/x-www-form-urlencoded").toLowerCase();
		if (method !== "POST" || action !== new URL(reviewed.actionUrl).href ||
			enctype !== "application/x-www-form-urlencoded" ||
			!["_self", ""].includes((formAttributes.get("target") ?? "_self").toLowerCase())) {
			return { status: "handover", reason: "form action or submission mode does not match" };
		}
		const controls = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
		const described = await Promise.all(controls.map((id) => describeNode(channel, sessionId, id)));
		if (described.some((node) => (node.localName ?? node.nodeName).toLowerCase() === "select")) {
			return { status: "handover", reason: "select controls cannot be reviewed safely" };
		}
		const entries = described.map((node) => ({ node, control: makeControl(node) }));
		const username = entries.filter(({ control }) => control?.name === reviewed.usernameField);
		const password = entries.filter(({ control }) => control?.name === reviewed.passwordField);
		const submitters = entries.filter(({ control }) => control !== undefined &&
			["button", "input"].includes(control.tag) &&
			(control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase() === "submit");
		const user = username[0]?.node.backendNodeId;
		const pass = password[0]?.node.backendNodeId;
		const submit = submitters[0]?.node.backendNodeId;
		if (username.length !== 1 || password.length !== 1 || submitters.length !== 1 ||
			user === undefined || pass === undefined || submit === undefined || frame.loaderId === "") {
			return { status: "handover", reason: "reviewed form identities could not be read" };
		}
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
			},
		};
	} catch {
		return { status: "handover", reason: "form could not be reviewed" };
	}
}

export async function reviewOneFieldForm(
	channel: BrowserChannel,
	sessionId: string,
	reviewed: Pick<OneFieldFormBinding, "documentUrl" | "actionUrl" | "fieldName" | "successfulFields" | "requestBound">,
): Promise<{ status: "reviewed"; binding: OneFieldFormBinding } | { status: "handover"; reason: string }> {
	try {
		if (!reviewed.requestBound.isTopLevelPage(sessionId)) return { status: "handover", reason: "form session is not a top-level page" };
		const frame = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId)).frameTree.frame;
		if (frame.url !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const doc = domDocument.parse(await channel.send("DOM.getDocument", { depth: 0, pierce: true }, sessionId)).root;
		if (doc.documentURL !== reviewed.documentUrl) return { status: "handover", reason: "current document does not match the reviewed page" };
		const forms = await queryNodeIds(channel, sessionId, doc.nodeId, "form");
		if (forms.length !== 1) return { status: "handover", reason: "page does not have exactly one plain form" };
		const form = await describeNode(channel, sessionId, forms[0] ?? 0);
		const formAttributes = attributesOf(form);
		if (!formAttributes || form.backendNodeId === undefined) return { status: "handover", reason: "form identity could not be read" };
		if ((await queryNodeIds(channel, sessionId, doc.nodeId, "base")).length > 0) return { status: "handover", reason: "page has a base element whose effective action cannot be reviewed" };
		const action = new URL(formAttributes.get("action") ?? reviewed.documentUrl, new URL(reviewed.documentUrl)).href;
		const method = (formAttributes.get("method") ?? "get").toUpperCase();
		const enctype = (formAttributes.get("enctype") ?? "application/x-www-form-urlencoded").toLowerCase();
		if (method !== "POST" || action !== new URL(reviewed.actionUrl).href ||
			enctype !== "application/x-www-form-urlencoded" ||
			!["_self", ""].includes((formAttributes.get("target") ?? "_self").toLowerCase())) {
			return { status: "handover", reason: "form action or submission mode does not match" };
		}
		const ids = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
		const controls = await Promise.all(ids.map((id) => describeNode(channel, sessionId, id)));
		const entries = controls.map((node) => ({ node, control: makeControl(node) }));
		const field = entries.filter(({ control }) => control?.name === reviewed.fieldName &&
			control.tag === "input" && ["text", "email", "search", "tel", "number"].includes(
				(control.attributes.get("type") ?? "text").toLowerCase(),
			));
		const submitters = entries.filter(({ control }) => control !== undefined &&
			["button", "input"].includes(control.tag) &&
			(control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase() === "submit");
		const fieldBackendNodeId = field[0]?.node.backendNodeId;
		const submitterBackendNodeId = submitters[0]?.node.backendNodeId;
		if (field.length !== 1 || submitters.length !== 1 || fieldBackendNodeId === undefined ||
			submitterBackendNodeId === undefined || frame.loaderId === "") {
			return { status: "handover", reason: "reviewed form identities could not be read" };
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
				actionUrl: action,
				fieldName: reviewed.fieldName,
				successfulFields: reviewed.successfulFields,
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
		const identityIds = "fieldBackendNodeId" in binding
			? [binding.formBackendNodeId, binding.fieldBackendNodeId, binding.submitterBackendNodeId]
			: [binding.formBackendNodeId, binding.usernameBackendNodeId, binding.passwordBackendNodeId, binding.submitterBackendNodeId];
		for (const backendNodeId of identityIds) {
			const result = domDescribe.safeParse(await channel.send("DOM.describeNode", { backendNodeId, depth: 0, pierce: true }, sessionId));
			if (!result.success || result.data.node.backendNodeId !== backendNodeId) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export async function formBindingIsCurrent(
	channel: BrowserChannel,
	binding: FormBinding | OneFieldFormBinding,
): Promise<boolean> {
	return binding.requestBound.isTopLevelPage(binding.sessionId) &&
		await bindingIdentityMatches(channel, binding.sessionId, binding);
}

function handoverForm(binding: FormBinding | OneFieldFormBinding, reason: string): FillAndSubmitResult {
	binding.requestBound.setBound([]);
	binding.requestBound.takeover({
		origin: safeOrigin(binding.actionUrl),
		method: "POST",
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

function supportedInputType(type: string): boolean {
	return ["text", "password", "hidden", "email", "search", "tel", "url", "number", "checkbox", "radio", "submit", "button", "reset"].includes(type);
}

type FillField = { name: string; value: string; types: readonly string[] };

async function fillAndSubmitFields(
	channel: BrowserChannel,
	sessionId: string,
	binding: FormBinding | OneFieldFormBinding,
	values: readonly FillField[],
): Promise<FillAndSubmitResult> {
	let observedTakeover: TakeoverEvent | undefined;
	let lastOutcome: BoundOutcome | undefined;
	let resolveOutcome: ((outcome: BoundOutcome) => void) | undefined;
	const unsubscribeDecision = binding.requestBound.onDecision((outcome) => {
		lastOutcome = outcome;
		if (outcome.kind === "takeover") observedTakeover = outcome.event;
		resolveOutcome?.(outcome);
		resolveOutcome = undefined;
	});
	try {
		binding.requestBound.setBound([]);
		if (sessionId !== binding.sessionId || !binding.requestBound.isTopLevelPage(sessionId)) {
			return handoverForm(binding, "form session is not a top-level page");
		}
		if (values.some((field) => field.value.includes("\n") || field.value.includes("\r"))) {
			return handoverForm(binding, "credential values are not valid for text fields");
		}
		const expectedDocument = new URL(binding.documentUrl);
		const expectedAction = new URL(binding.actionUrl);
		const safeCredentialUrl = (url: URL): boolean => url.protocol === "https:" ||
			(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
		if (!safeCredentialUrl(expectedDocument)) {
			return handoverForm(binding, "form binding document is invalid");
		}
		const document = await currentDocument(channel, sessionId, binding.documentUrl);
		if (!document || !(await bindingIdentityMatches(channel, sessionId, binding))) return handoverForm(binding, "current document does not match the reviewed page");
		if (observedTakeover) return handoverForm(binding, "browser request requires takeover");
		if (!safeCredentialUrl(expectedAction)) {
			return handoverForm(binding, "form binding action is invalid");
		}
		if ((await queryNodeIds(channel, sessionId, document.root.nodeId, "base")).length > 0) {
			return handoverForm(binding, "page has a base element whose effective action cannot be reviewed");
		}
		const forms = await queryNodeIds(channel, sessionId, document.root.nodeId, "form");
		if (forms.length !== 1) return handoverForm(binding, "page does not have exactly one plain form");
		const form = await describeNode(channel, sessionId, forms[0] ?? 0);
		const formAttributes = attributesOf(form);
		if (!formAttributes || form.backendNodeId !== binding.formBackendNodeId) return handoverForm(binding, "form attributes or identity could not be read");
		const formMethod = (formAttributes.get("method") ?? "get").toUpperCase();
		const formActionText = formAttributes.get("action") ?? binding.documentUrl;
		const formAction = new URL(formActionText, expectedDocument).href;
		const enctype = (formAttributes.get("enctype") ?? "application/x-www-form-urlencoded").toLowerCase();
		const target = (formAttributes.get("target") ?? "_self").toLowerCase();
		if (formMethod !== "POST" || formAction !== expectedAction.href || enctype !== "application/x-www-form-urlencoded" || (target !== "_self" && target !== "")) {
			return handoverForm(binding, "form action or submission mode does not match");
		}
		if ((await queryNodeIds(channel, sessionId, form.nodeId, "select")).length > 0) {
			return handoverForm(binding, "select controls cannot be serialized safely");
		}
		const disabledFieldsets = await queryNodeIds(channel, sessionId, form.nodeId, "fieldset[disabled]");
		if (disabledFieldsets.length > 0) return handoverForm(binding, "form contains disabled fieldset controls");
		const controlIds = await queryNodeIds(channel, sessionId, form.nodeId, "input, textarea, select, button");
		const controls: ControlEntry[] = [];
		for (const nodeId of controlIds) {
			const control = makeControl(await describeNode(channel, sessionId, nodeId));
			if (!control) return handoverForm(binding, "form control attributes could not be read");
			controls.push(control);
		}
		const valueControls = new Map<string, ControlEntry>();
		for (const field of values) {
			const matches = controls.filter((control) => {
				if (control.name !== field.name || control.attributes.get("disabled") !== undefined) return false;
				if (control.tag === "textarea") return field.types.includes("textarea");
				return control.tag === "input" &&
					field.types.includes((control.attributes.get("type") ?? "text").toLowerCase());
			});
			if (matches.length !== 1 || valueControls.has(field.name)) {
				return handoverForm(binding, "expected form field is missing or ambiguous");
			}
			const match = matches[0];
			if (match !== undefined) valueControls.set(field.name, match);
		}
		for (const [name, control] of valueControls) {
			const expectedBackendNodeId = "fieldBackendNodeId" in binding
				? control.name === binding.fieldName ? binding.fieldBackendNodeId : undefined
				: control.name === binding.usernameField ? binding.usernameBackendNodeId
					: control.name === binding.passwordField ? binding.passwordBackendNodeId
						: undefined;
			if (expectedBackendNodeId === undefined ||
				(await describeNode(channel, sessionId, control.nodeId)).backendNodeId !== expectedBackendNodeId) {
				return handoverForm(binding, `${name} field identity changed`);
			}
		}
		const submitters = controls.filter((control) => {
			if (control.attributes.get("disabled") !== undefined) return false;
			const type = (control.attributes.get("type") ?? (control.tag === "button" ? "submit" : "text")).toLowerCase();
			return (control.tag === "button" || control.tag === "input") && type === "submit";
		});
		if (submitters.length !== 1) {
			return handoverForm(binding, "form does not have one explicit submit button");
		}
		const submitter = submitters[0];
		if (!submitter) return handoverForm(binding, "form submit button is missing");
		if ((await describeNode(channel, sessionId, submitter.nodeId)).backendNodeId !== binding.submitterBackendNodeId) {
			return handoverForm(binding, "submit button identity changed");
		}
		if (["formaction", "formmethod", "formenctype", "formtarget"].some((name) => submitter.attributes.has(name))) {
			return handoverForm(binding, "submit button overrides the reviewed form");
		}
		if (controls.some((control) => control.attributes.has("form"))) {
			return handoverForm(binding, "form control overrides its form owner");
		}
		const formId = formAttributes.get("id");
		if (formId !== undefined) {
			const externalControlIds = await queryNodeIds(
				channel,
				sessionId,
				document.root.nodeId,
				"input[form], textarea[form], select[form], button[form]",
			);
			const inFormIds = new Set(controlIds);
			for (const nodeId of externalControlIds) {
				if (inFormIds.has(nodeId)) continue;
				const external = makeControl(await describeNode(channel, sessionId, nodeId));
				if (!external) return handoverForm(binding, "external form control attributes could not be read");
				if (external.attributes.get("form") === formId) {
					return handoverForm(binding, "external control points at the reviewed form");
				}
			}
		}
		const fields: FormField[] = [];
		const valueFieldsSeen = new Set<string>();
		for (const control of controls) {
			const described = await describeNode(channel, sessionId, control.nodeId);
			const tag = control.tag;
			if (tag === "input") {
				const type = (control.attributes.get("type") ?? "text").toLowerCase();
				if (!supportedInputType(type)) return handoverForm(binding, "form has an unsupported control");
				if (type === "button" || type === "reset") continue;
				if (control.attributes.get("disabled") !== undefined || control.name === "") continue;
				if ((type === "checkbox" || type === "radio") && control.attributes.get("checked") === undefined) continue;
				if (type === "submit") {
					if (control.nodeId === submitter.nodeId) fields.push({ name: control.name, value: control.value });
					continue;
				}
				const replacement = values.find((field) => field.name === control.name);
				let value = replacement?.value ?? control.value;
				if (replacement !== undefined) valueFieldsSeen.add(replacement.name);
				if (type === "checkbox" || type === "radio") value = control.attributes.get("value") ?? "on";
				fields.push({ name: control.name, value });
				continue;
			}
			if (tag === "button") {
				const type = (control.attributes.get("type") ?? "submit").toLowerCase();
				if (type === "submit" && control.nodeId === submitter.nodeId && control.name !== "") {
					fields.push({ name: control.name, value: control.value });
				}
				continue;
			}
			if (tag === "textarea") {
				if (control.attributes.get("disabled") !== undefined || control.name === "") continue;
				const replacement = values.find((field) => field.name === control.name);
				const value = replacement?.value ?? textContent(described).replace(/\r?\n/g, "\r\n");
				if (replacement !== undefined) valueFieldsSeen.add(replacement.name);
				fields.push({ name: control.name, value });
				continue;
			}
			if (tag === "select") {
				if (control.attributes.get("disabled") !== undefined || control.name === "") continue;
				const optionIds = await queryNodeIds(channel, sessionId, control.nodeId, "option");
				const options = [];
				for (const optionId of optionIds) {
					const option = await describeNode(channel, sessionId, optionId);
					const optionAttributes = attributesOf(option);
					if (!optionAttributes) return handoverForm(binding, "select option could not be read");
					options.push({
						selected: optionAttributes.has("selected"),
						disabled: optionAttributes.has("disabled"),
						value: optionAttributes.get("value") ?? textContent(option),
					});
				}
				let selected = options.filter((option) => option.selected && !option.disabled);
				if (selected.length === 0 && control.attributes.get("multiple") === undefined) {
					const first = options.find((option) => !option.disabled);
					selected = first ? [first] : [];
				}
				for (const option of selected) fields.push({ name: control.name, value: option.value });
			}
		}
		if (valueFieldsSeen.size !== values.length) return handoverForm(binding, "expected form fields are not successful controls");
		if (fields.length !== binding.successfulFields.length ||
			fields.some((field, index) => field.name !== binding.successfulFields[index])) {
			return handoverForm(binding, "successful form controls do not match the reviewed fields");
		}
		if (observedTakeover) return handoverForm(binding, "browser request requires takeover");
		const body = new URLSearchParams();
		for (const field of fields) body.append(field.name, field.value);
		const bodySha256 = createHash("sha256").update(body.toString()).digest("hex");
		for (const control of valueControls.values()) {
			if (!(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) return handoverForm(binding, "reviewed page changed before credential insertion");
			await channel.send("DOM.focus", { nodeId: control.nodeId }, sessionId);
			await channel.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 }, sessionId);
			await channel.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 }, sessionId);
			const replacement = values.find((field) => field.name === control.name);
			if (replacement === undefined) return handoverForm(binding, "form field value is missing");
			if (!(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) return handoverForm(binding, "reviewed page changed before credential insertion");
			await channel.send("Input.insertText", { text: replacement.value }, sessionId);
		}
		if (observedTakeover) return handoverForm(binding, "browser request requires takeover");
		await channel.send("DOM.scrollIntoViewIfNeeded", { nodeId: submitter.nodeId }, sessionId);
		const box = domBox.parse(await channel.send("DOM.getBoxModel", { nodeId: submitter.nodeId }, sessionId));
		const quad = box.model.content;
		const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
		const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
		const clickDocument = await currentDocument(channel, sessionId, binding.documentUrl);
		if (!clickDocument || !(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) {
			return handoverForm(binding, "reviewed page changed before form submission");
		}
		lastOutcome = undefined;
		binding.requestBound.setBound([{
			method: "POST",
			url: expectedAction.href,
			resourceType: "Document",
			frame: "top",
			body: { sha256: bodySha256 },
		}]);
		const decision = new Promise<BoundOutcome>((resolve) => {
			if (lastOutcome !== undefined) {
				resolve(lastOutcome);
				return;
			}
			resolveOutcome = resolve;
		});
		if (!(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) return handoverForm(binding, "reviewed page changed before form submission");
		await channel.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
		const submitDocument = await currentDocument(channel, sessionId, binding.documentUrl);
		if (!submitDocument || !(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) {
			return handoverForm(binding, "reviewed page changed before form submission");
		}
		if (!(await bindingIdentityMatches(channel, sessionId, binding)) || observedTakeover) return handoverForm(binding, "reviewed page changed before form submission");
		await channel.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
		const outcome = await within(decision, 3_000);
		if (outcome.kind !== "settled") return handoverForm(binding, "form submission was not confirmed");
		if (outcome.value.kind !== "allowed") return handoverForm(binding, "form request requires takeover");
		log.info("browser form submitted", { fieldCount: fields.length });
		return { status: "submitted", bodySha256 };
	} catch {
		log.warn("browser form operation failed");
		binding.requestBound.takeover({
			origin: safeOrigin(binding.actionUrl),
			method: "POST",
			resourceType: "Document",
			reason: "browser form operation failed",
		});
		throw new Error("browser form operation failed");
	} finally {
		unsubscribeDecision();
	}
}

export function fillAndSubmit(
	channel: BrowserChannel,
	sessionId: string,
	binding: FormBinding,
	values: FormValues,
): Promise<FillAndSubmitResult> {
	return fillAndSubmitFields(channel, sessionId, binding, [
		{ name: binding.usernameField, value: values.username, types: ["text", "email", "search", "tel", "url"] },
		{ name: binding.passwordField, value: values.password, types: ["password"] },
	]);
}

export function fillAndSubmitOneField(
	channel: BrowserChannel,
	sessionId: string,
	binding: OneFieldFormBinding,
	value: string,
): Promise<FillAndSubmitResult> {
	return fillAndSubmitFields(channel, sessionId, binding, [
		{ name: binding.fieldName, value, types: ["text", "email", "search", "tel", "number"] },
	]);
}
