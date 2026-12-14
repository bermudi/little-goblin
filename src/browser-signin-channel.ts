import { sleep, within, type Within } from "./timing.ts";
import {
	BrowserChannel,
	armRequestBound,
	formBindingIsCurrent,
	reviewForm as bindReviewedForm,
	reviewOneFieldForm,
} from "./browser-channel.ts";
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
	onTakeover?: (event: TakeoverEvent) => void;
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
	return /^127(?:\.\d{1,3}){3}$/.test(host);
}

function securePage(url: URL): boolean {
	return url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname));
}

async function waitForPageTarget(channel: BrowserChannel, signal?: AbortSignal): Promise<z.infer<typeof attachedTarget>> {
	const seen: Array<z.infer<typeof attachedTarget>> = [];
	const listeners = new Set<(value: z.infer<typeof attachedTarget>) => void>();
	const unsubscribe = channel.onEvent((event) => {
		if (event.method !== "Target.attachedToTarget") return;
		const parsed = attachedTarget.safeParse(event.params);
		if (!parsed.success) return;
		seen.push(parsed.data);
		for (const listener of [...listeners]) listener(parsed.data);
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
	const matchesTarget = (item: z.infer<typeof attachedTarget>) => item.targetInfo.targetId === target.targetId;
	const alreadyAttached = seen.find(matchesTarget);
	if (alreadyAttached !== undefined) {
		unsubscribe();
		return alreadyAttached;
	}
	let stopAutomatic = () => {};
	const automaticMatch = new Promise<z.infer<typeof attachedTarget>>((resolve) => {
		const listener = (value: z.infer<typeof attachedTarget>) => {
			if (!matchesTarget(value)) return;
			stopAutomatic();
			resolve(value);
		};
		listeners.add(listener);
		stopAutomatic = () => listeners.delete(listener);
	});
	let automatic: Within<z.infer<typeof attachedTarget>>;
	try {
		automatic = await within(automaticMatch, 3_000, signal);
	} finally {
		stopAutomatic();
	}
	if (automatic.kind === "settled") {
		unsubscribe();
		return automatic.value;
	}
	if (automatic.kind === "aborted" || signal?.aborted === true) {
		unsubscribe();
		throw new Error("browser sign-in was cancelled");
	}
	const late = seen.find(matchesTarget);
	if (late !== undefined) {
		unsubscribe();
		return late;
	}
	const attachResponse = channel.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
	try {
		return await new Promise<z.infer<typeof attachedTarget>>((resolve, reject) => {
			let expectedSessionId: string | undefined;
			let cleanup = () => {};
			const finish = (value: z.infer<typeof attachedTarget>) => {
				cleanup();
				resolve(value);
			};
			const fail = (error: Error) => {
				cleanup();
				reject(error);
			};
			const onAbort = () => fail(new Error("browser sign-in was cancelled"));
			const listener = (value: z.infer<typeof attachedTarget>) => {
				if (expectedSessionId !== undefined) {
					if (value.sessionId === expectedSessionId) finish(value);
					return;
				}
				if (matchesTarget(value)) finish(value);
			};
			cleanup = () => {
				listeners.delete(listener);
				signal?.removeEventListener("abort", onAbort);
			};
			listeners.add(listener);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted === true) {
				onAbort();
				return;
			}
			void attachResponse.then((result) => {
				const parsed = z.object({ sessionId: z.string().min(1) }).safeParse(result);
				if (!parsed.success) {
					fail(new Error("browser page could not be attached"));
					return;
				}
				expectedSessionId = parsed.data.sessionId;
				const matched = seen.find((item) => item.sessionId === expectedSessionId);
				if (matched !== undefined) {
					finish(matched);
					return;
				}
				finish({
					sessionId: expectedSessionId,
					targetInfo: { targetId: target.targetId, type: target.type, url: target.url },
				});
			}, (error: unknown) => {
				fail(error instanceof Error ? error : new Error("browser page could not be attached"));
			});
		});
	} finally {
		unsubscribe();
	}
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

async function inspectSigninPage(
	channel: BrowserChannel,
	sessionId: string,
	requestBound: RequestBound,
	targetId: string,
	onTakeover?: (event: TakeoverEvent) => void,
): Promise<BrowserSigninReview> {
	const tree = frameTree.parse(await channel.send("Page.getFrameTree", {}, sessionId));
	const document = domDocument.parse(await channel.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId));
	const frame = tree.frameTree.frame;
	const documentUrl = document.root.documentURL;
	if (documentUrl === undefined || frame.url !== documentUrl) {
		return { kind: "handover", reason: "page identity could not be confirmed", requestBound };
	}
	if (!securePage(new URL(documentUrl))) {
		return { kind: "handover", reason: "sign-in requires HTTPS or a loopback page", requestBound };
	}
	const formIds = await query(channel, sessionId, document.root.nodeId, "form");
	if (formIds.length !== 1) {
		return { kind: "handover", reason: "page does not have exactly one plain form", requestBound };
	}
	const formId = formIds[0];
	if (formId === undefined) return { kind: "handover", reason: "form is missing", requestBound };
	const controls: Control[] = [];
	for (const id of await query(channel, sessionId, formId, "input, textarea, select, button")) {
		const control = controlOf(await describe(channel, sessionId, id));
		if (control === undefined) return { kind: "handover", reason: "form controls could not be read", requestBound };
		controls.push(control);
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
	const usernameControl = username[0];
	const passwordControl = password[0];
	if (usernameControl === undefined || passwordControl === undefined) {
		return { kind: "handover", reason: "credential fields are missing", requestBound };
	}
	const bindingReview = await bindReviewedForm(channel, sessionId, {
		documentUrl,
		allowedOrigin: new URL(documentUrl).origin,
		usernameField: usernameControl.name,
		passwordField: passwordControl.name,
		requestBound,
	});
	if (bindingReview.status !== "reviewed") {
		return { kind: "handover", reason: bindingReview.reason, requestBound };
	}
	const binding: FormBinding = bindingReview.binding;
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
		actionOrigin: new URL(binding.actionUrl).origin,
			...(onTakeover === undefined ? {} : { onTakeover }),
		},
	};
}

export async function reviewedSigninPageIsCurrent(page: BrowserSigninPage): Promise<boolean> {
	try {
		const targets = targetInfoResult.parse(await page.channel.send("Target.getTargets"));
		const target = targets.targetInfos.find((item) => item.targetId === page.targetId && item.type === "page");
		if (target === undefined || target.url !== page.documentUrl) return false;
		return await formBindingIsCurrent(page.channel, page.totpBinding ?? page.binding);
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
		if (documentUrl === undefined || frame.url !== documentUrl || !securePage(new URL(documentUrl)) ||
			new URL(documentUrl).origin !== page.binding.allowedOrigin ||
			!page.requestBound.isTopLevelPage(page.sessionId) || !page.requestBound.isActive()) return null;
		const formIds = await query(page.channel, page.sessionId, document.root.nodeId, "form");
		if (formIds.length !== 1 || formIds[0] === undefined) return null;
		const form = await describe(page.channel, page.sessionId, formIds[0]);
		const formAttrs = attrMap(form.attributes);
		if (formAttrs === undefined) return null;
		const ids = await query(page.channel, page.sessionId, form.nodeId, "input, textarea, select, button");
		const controls: Control[] = [];
		for (const id of ids) {
			const control = controlOf(await describe(page.channel, page.sessionId, id));
			if (control === undefined) return null;
			controls.push(control);
		}
		const codes = controls.filter((control) =>
			control.tag === "input" && control.name !== "" &&
			control.attributes.get("disabled") === undefined &&
			["text", "tel", "number"].includes(control.type));
		const submits = controls.filter((control) =>
			["button", "input"].includes(control.tag) && control.type === "submit" &&
			control.attributes.get("disabled") === undefined);
		if (codes.length !== 1 || submits.length !== 1 ||
			controls.some((control) => control.tag === "select" || control.attributes.has("form")) ||
			codes[0] === undefined || controls.some((control) =>
				control.name !== "" &&
				control.attributes.get("disabled") === undefined &&
				control.tag === "input" &&
				control !== codes[0] &&
				!["hidden", "submit", "button", "reset"].includes(control.type),
			)) return null;
		const reviewed = await reviewOneFieldForm(page.channel, page.sessionId, {
			documentUrl,
			allowedOrigin: page.binding.allowedOrigin,
			fieldName: codes[0].name,
			requestBound: page.requestBound,
		});
		if (reviewed.status !== "reviewed") return null;
		return {
			...page,
			documentUrl,
			frameId: frame.id,
			loaderId: frame.loaderId ?? "",
			actionOrigin: new URL(reviewed.binding.actionUrl).origin,
			totpBinding: reviewed.binding,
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
	const requestBound = armRequestBound(channel, {}, options.onTakeover ?? (() => {}));
	try {
		const attached = await waitForPageTarget(channel, options.signal);
		for (let attempt = 0; attempt < 100 && !requestBound.isTopLevelPage(attached.sessionId); attempt += 1) {
			await sleep(10, options.signal);
		}
		if (!requestBound.isTopLevelPage(attached.sessionId)) {
			return { kind: "handover", reason: "browser page could not be armed", requestBound };
		}
		const reviewed = await inspectSigninPage(
			channel,
			attached.sessionId,
			requestBound,
			attached.targetInfo.targetId,
			options.onTakeover,
		);
		if (reviewed.kind === "handover") {
			await requestBound.release();
			channel.close();
		}
		return reviewed;
	} catch {
		await requestBound.release();
		channel.close();
		return { kind: "handover", reason: "browser page could not be reviewed" };
	}
}
