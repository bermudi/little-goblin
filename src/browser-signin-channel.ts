import { isIP } from "node:net";
import { sleep, within } from "./timing.ts";
import { BrowserChannel, armRequestBound } from "./browser-channel.ts";
import type { FormBinding, OneFieldFormBinding, RequestBound, TakeoverEvent } from "./browser-channel.ts";
import { z } from "zod";

const targetInfoResult = z.object({
	targetInfos: z.array(z.object({
		targetId: z.string().min(1),
		type: z.string(),
		url: z.string(),
	}).passthrough()),
});
const attachedTarget = z.object({
	sessionId: z.string().min(1),
	targetInfo: z.object({
		targetId: z.string().min(1),
		type: z.string(),
		url: z.string(),
	}).passthrough(),
});
const frameTree = z.object({
	frameTree: z.object({
		frame: z.object({
			id: z.string().min(1),
			url: z.string(),
			loaderId: z.string().optional(),
		}).passthrough(),
	}).passthrough(),
});
const domNode = z.object({
	nodeId: z.number().int().nonnegative(),
	nodeName: z.string(),
	localName: z.string().optional(),
	nodeValue: z.string().optional(),
	attributes: z.array(z.string()).optional(),
	children: z.array(z.unknown()).optional(),
	documentURL: z.string().optional(),
}).passthrough();
const domDocument = z.object({ root: domNode });
const nodeIds = z.object({ nodeIds: z.array(z.number().int().nonnegative()) });
const describedNode = z.object({ node: domNode });

type AttributeMap = Map<string, string>;
type Control = { nodeId: number; tag: string; name: string; type: string; value: string; attributes: AttributeMap };
export type BrowserSigninPage = {
	channel: BrowserChannel;
	requestBound: RequestBound;
	sessionId: string;
	targetId: string;
	frameId: string;
	loaderId: string;
	binding: FormBinding;
	documentUrl: string;
	actionOrigin: string;
	reviewedNodes: { form: number; fields: number[]; submitter: number };
	totpBinding?: OneFieldFormBinding;
};
export type BrowserSigninReview =
	| { kind: "ready"; page: BrowserSigninPage }
	| { kind: "handover"; reason: string; requestBound?: RequestBound };

function attrMap(values: string[] | undefined): AttributeMap | undefined {
	const attributes = values ?? [];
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

function loopback(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
	if (isIP(host) !== 4) return false;
	const first = Number(host.split(".")[0]);
	return first === 127;
}

function securePage(url: URL): boolean {
	return url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname));
}

async function waitForPageTarget(channel: BrowserChannel, signal?: AbortSignal): Promise<z.infer<typeof attachedTarget>> {
	const seen: Array<z.infer<typeof attachedTarget>> = [];
	const unsubscribe = channel.onEvent((event) => {
		if (event.method !== "Target.attachedToTarget") return;
		const parsed = attachedTarget.safeParse(event.params);
		if (parsed.success) seen.push(parsed.data);
	});
	const targets = targetInfoResult.parse(await channel.send("Target.getTargets"));
	const pages = targets.targetInfos.filter((target) => target.type === "page");
	if (pages.length !== 1) {
		unsubscribe();
		throw new Error("browser does not have exactly one page");
	}
	const target = pages[0];
	if (target === undefined) {
		unsubscribe();
		throw new Error("browser page is missing");
	}
	const alreadyAttached = seen.find((item) => item.targetInfo.targetId === target.targetId);
	if (alreadyAttached !== undefined) {
		unsubscribe();
		return alreadyAttached;
	}
	const attached = new Promise<z.infer<typeof attachedTarget>>((resolve, reject) => {
		const onAbort = () => {
			unsubscribe();
			reject(new Error("browser sign-in was cancelled"));
		};
		const off = channel.onEvent((event) => {
			if (event.method !== "Target.attachedToTarget") return;
			const parsed = attachedTarget.safeParse(event.params);
			if (!parsed.success || parsed.data.targetInfo.targetId !== target.targetId) return;
			off();
			unsubscribe();
			signal?.removeEventListener("abort", onAbort);
			resolve(parsed.data);
		});
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	const pending = await within(attached, 3_000, signal);
	if (pending.kind === "settled") return pending.value;
	unsubscribe();
	if (pending.kind === "aborted") throw new Error("browser sign-in was cancelled");
	const attachResult = z.object({ sessionId: z.string().min(1) }).safeParse(
		await channel.send("Target.attachToTarget", { targetId: target.targetId, flatten: true }),
	);
	if (!attachResult.success) throw new Error("browser page could not be attached");
	return await new Promise((resolve, reject) => {
		const stop = channel.onEvent((event) => {
			if (event.method !== "Target.attachedToTarget") return;
			const parsed = attachedTarget.safeParse(event.params);
			if (!parsed.success || parsed.data.sessionId !== attachResult.data.sessionId) return;
			stop();
			signal?.removeEventListener("abort", onAbort);
			resolve(parsed.data);
		});
		const onAbort = () => {
			stop();
			reject(new Error("browser sign-in was cancelled"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function controlOf(node: z.infer<typeof domNode>): Control | undefined {
	const attributes = attrMap(node.attributes);
	if (attributes === undefined) return undefined;
	const tag = (node.localName ?? node.nodeName).toLowerCase();
	return {
		nodeId: node.nodeId,
		tag,
		name: attributes.get("name") ?? "",
		type: (attributes.get("type") ?? (tag === "button" ? "submit" : "text")).toLowerCase(),
		value: attributes.get("value") ?? "",
		attributes,
	};
}

async function query(channel: BrowserChannel, sessionId: string, nodeId: number, selector: string): Promise<number[]> {
	return nodeIds.parse(await channel.send("DOM.querySelectorAll", { nodeId, selector }, sessionId)).nodeIds;
}

async function describe(channel: BrowserChannel, sessionId: string, nodeId: number): Promise<z.infer<typeof domNode>> {
	return describedNode.parse(await channel.send("DOM.describeNode", { nodeId, depth: -1, pierce: true }, sessionId)).node;
}

async function reviewForm(
	channel: BrowserChannel,
	sessionId: string,
	requestBound: RequestBound,
	targetId: string,
): Promise<BrowserSigninReview> {
	const tree = frameTree.parse(await channel.send("Page.getFrameTree", {}, sessionId));
	const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId));
	const frame = tree.frameTree.frame;
	const documentUrl = document.root.documentURL;
	if (documentUrl === undefined || frame.url !== documentUrl) {
		return { kind: "handover", reason: "page identity could not be confirmed", requestBound };
	}
	const pageUrl = new URL(documentUrl);
	if (!securePage(pageUrl)) {
		return { kind: "handover", reason: "sign-in requires HTTPS or a loopback page", requestBound };
	}
	const formIds = await query(channel, sessionId, document.root.nodeId, "form");
	if (formIds.length !== 1) {
		return { kind: "handover", reason: "page does not have exactly one plain form", requestBound };
	}
	const formId = formIds[0];
	if (formId === undefined) return { kind: "handover", reason: "form is missing", requestBound };
	const form = await describe(channel, sessionId, formId);
	const formAttrs = attrMap(form.attributes);
	if (formAttrs === undefined) return { kind: "handover", reason: "form could not be read", requestBound };
	const method = (formAttrs.get("method") ?? "get").toUpperCase();
	const actionText = formAttrs.get("action") ?? documentUrl;
	const actionUrl = new URL(actionText, pageUrl);
	if (method !== "POST" || !securePage(actionUrl)) {
		return { kind: "handover", reason: "form action must be a secure POST", requestBound };
	}
	const controls: Control[] = [];
	for (const id of await query(channel, sessionId, form.nodeId, "input, textarea, select, button")) {
		const control = controlOf(await describe(channel, sessionId, id));
		if (control === undefined) return { kind: "handover", reason: "form controls could not be read", requestBound };
		controls.push(control);
	}
	if (controls.some((control) => control.tag === "select" || control.attributes.has("form"))) {
		return { kind: "handover", reason: "form uses a control that needs manual review", requestBound };
	}
	const username = controls.filter((control) =>
		control.tag === "input" &&
		["text", "email"].includes(control.type) &&
		control.name !== "" &&
		control.attributes.get("disabled") === undefined,
	);
	const password = controls.filter((control) =>
		control.tag === "input" &&
		control.type === "password" &&
		control.name !== "" &&
		control.attributes.get("disabled") === undefined,
	);
	const submitters = controls.filter((control) =>
		(control.tag === "button" || control.tag === "input") &&
		control.type === "submit" &&
		control.attributes.get("disabled") === undefined,
	);
	if (username.length !== 1 || password.length !== 1 || submitters.length !== 1) {
		return { kind: "handover", reason: "form does not have one username, password and submit button", requestBound };
	}
	const selectedSubmitter = submitters[0];
	if (selectedSubmitter === undefined) return { kind: "handover", reason: "submit button is missing", requestBound };
	const names: string[] = [];
	for (const control of controls) {
		if (control.name === "" || control.attributes.get("disabled") !== undefined) continue;
		if (control.type === "button" || control.type === "reset") continue;
		if ((control.type === "checkbox" || control.type === "radio") && !control.attributes.has("checked")) continue;
		if ((control.tag === "button" || control.type === "submit") && control.nodeId !== selectedSubmitter.nodeId) continue;
		names.push(control.name);
	}
	if (names.length === 0) return { kind: "handover", reason: "form has no successful fields", requestBound };
	const usernameControl = username[0];
	const passwordControl = password[0];
	if (usernameControl === undefined || passwordControl === undefined) {
		return { kind: "handover", reason: "credential fields are missing", requestBound };
	}
	const binding = {
		documentUrl,
		actionUrl: actionUrl.href,
		usernameField: usernameControl.name,
		passwordField: passwordControl.name,
		successfulFields: names,
		requestBound,
		sessionId,
		targetId,
		frameId: frame.id,
		loaderId: frame.loaderId ?? "",
		formNodeId: form.nodeId,
		usernameNodeId: usernameControl.nodeId,
		passwordNodeId: passwordControl.nodeId,
		submitterNodeId: selectedSubmitter.nodeId,
	};
	return {
		kind: "ready",
		page: {
			channel,
			requestBound,
			sessionId,
			targetId,
			frameId: frame.id,
			loaderId: frame.loaderId ?? "",
			binding,
			documentUrl,
			actionOrigin: actionUrl.origin,
			reviewedNodes: {
				form: form.nodeId,
				fields: [usernameControl.nodeId, passwordControl.nodeId],
				submitter: selectedSubmitter.nodeId,
			},
		},
	};
}

export async function reviewedSigninPageIsCurrent(page: BrowserSigninPage): Promise<boolean> {
	try {
		const targets = targetInfoResult.parse(await page.channel.send("Target.getTargets"));
		const target = targets.targetInfos.find((item) => item.targetId === page.targetId && item.type === "page");
		if (target === undefined || target.url !== page.documentUrl) return false;
		const tree = frameTree.parse(await page.channel.send("Page.getFrameTree", {}, page.sessionId));
		const document = domDocument.parse(await page.channel.send("DOM.getDocument", { depth: -1, pierce: true }, page.sessionId));
		if (!(tree.frameTree.frame.id === page.frameId &&
			(tree.frameTree.frame.loaderId ?? "") === page.loaderId &&
			tree.frameTree.frame.url === page.documentUrl &&
			document.root.documentURL === page.documentUrl)) return false;
		const forms = await query(page.channel, page.sessionId, document.root.nodeId, "form");
		if (forms.length !== 1 || forms[0] !== page.reviewedNodes.form) return false;
		const controls = await query(page.channel, page.sessionId, forms[0] ?? 0, "input, textarea, select, button");
		return page.reviewedNodes.fields.every((nodeId) => controls.includes(nodeId)) &&
			controls.includes(page.reviewedNodes.submitter);
	} catch {
		return false;
	}
}

export async function reviewSigninTotpPage(page: BrowserSigninPage): Promise<BrowserSigninPage | null> {
	try {
		const tree = frameTree.parse(await page.channel.send("Page.getFrameTree", {}, page.sessionId));
		const document = domDocument.parse(await page.channel.send("DOM.getDocument", { depth: -1, pierce: true }, page.sessionId));
		const frame = tree.frameTree.frame;
		const documentUrl = document.root.documentURL;
		if (documentUrl === undefined || frame.url !== documentUrl || !securePage(new URL(documentUrl))) return null;
		const formIds = await query(page.channel, page.sessionId, document.root.nodeId, "form");
		if (formIds.length !== 1) return null;
		const formId = formIds[0];
		if (formId === undefined) return null;
		const form = await describe(page.channel, page.sessionId, formId);
		const attributes = attrMap(form.attributes);
		if (attributes === undefined) return null;
		const actionUrl = new URL(attributes.get("action") ?? documentUrl, documentUrl);
		if ((attributes.get("method") ?? "GET").toUpperCase() !== "POST" || !securePage(actionUrl)) return null;
		const ids = await query(page.channel, page.sessionId, form.nodeId, "input, textarea, select, button");
		const controls: Control[] = [];
		for (const id of ids) {
			const control = controlOf(await describe(page.channel, page.sessionId, id));
			if (control === undefined) return null;
			controls.push(control);
		}
		if (controls.some((control) => control.tag === "select" || control.attributes.has("form"))) return null;
		const codes = controls.filter((control) =>
			control.tag === "input" &&
			control.name !== "" &&
			control.attributes.get("disabled") === undefined &&
			["text", "tel", "number"].includes(control.type),
		);
		const submitters = controls.filter((control) =>
			(control.tag === "button" || control.tag === "input") &&
			control.type === "submit" &&
			control.attributes.get("disabled") === undefined,
		);
		if (codes.length !== 1 || submitters.length !== 1 || controls.some((control) =>
			control.name !== "" &&
			control.attributes.get("disabled") === undefined &&
			control.tag === "input" &&
			control !== codes[0] &&
			!["submit", "button", "reset"].includes(control.type),
		)) return null;
		const code = codes[0];
		if (code === undefined) return null;
		const successfulFields = controls
			.filter((control) => control.name !== "" && control.attributes.get("disabled") === undefined &&
				(control.nodeId === code.nodeId || (control.tag === "input" && control.type === "hidden") ||
					((control.tag === "button" || control.type === "submit") && control === submitters[0])))
			.map((control) => control.name);
		if (successfulFields.length === 0) return null;
		return {
			...page,
			documentUrl,
			frameId: frame.id,
			loaderId: frame.loaderId ?? "",
			actionOrigin: actionUrl.origin,
			totpBinding: {
				documentUrl,
				actionUrl: actionUrl.href,
				fieldName: code.name,
				successfulFields,
				requestBound: page.requestBound,
			},
			reviewedNodes: {
				form: form.nodeId,
				fields: [code.nodeId],
				submitter: submitters[0]?.nodeId ?? 0,
			},
		};
	} catch {
		return null;
	}
}

export async function connectAndReviewSigninPage(
	container: string,
	options: {
		connect?: (container: string) => BrowserChannel;
		onTakeover?: (event: TakeoverEvent) => void;
		signal?: AbortSignal;
	} = {},
): Promise<BrowserSigninReview> {
	const channel = (options.connect ?? ((name) => BrowserChannel.connect(name)))(container);
	const requestBound = armRequestBound(channel, [], options.onTakeover ?? (() => {}));
	try {
		const attached = await waitForPageTarget(channel, options.signal);
		for (let attempt = 0; attempt < 100 && !requestBound.isTopLevelPage(attached.sessionId); attempt += 1) {
			await sleep(10, options.signal);
		}
		if (!requestBound.isTopLevelPage(attached.sessionId)) {
			return { kind: "handover", reason: "browser page could not be armed", requestBound };
		}
		const reviewed = await reviewForm(channel, attached.sessionId, requestBound, attached.targetInfo.targetId);
		if (reviewed.kind === "handover") {
			requestBound.close();
			channel.close();
		}
		return reviewed;
	} catch {
		requestBound.close();
		channel.close();
		return { kind: "handover", reason: "browser page could not be reviewed" };
	}
}
