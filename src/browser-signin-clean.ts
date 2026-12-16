import { z } from "zod";
import { urlCarriesSecret } from "./browser-channel.ts";
import type { BrowserChannel } from "./browser-channel.ts";
import { sleep, within } from "./timing.ts";

const targetList = z.object({
	targetInfos: z.array(z.object({
		targetId: z.string().min(1),
		type: z.string(),
		url: z.string().optional(),
	}).passthrough()),
});
const attached = z.object({ sessionId: z.string().min(1) });
const attachedWaiting = z.object({ sessionId: z.string().min(1), waitingForDebugger: z.boolean().optional() }).passthrough();
const frameTreeResult = z.object({
	frameTree: z.object({
		frame: z.object({ id: z.string().min(1), loaderId: z.string().optional(), url: z.string().optional() }).passthrough(),
	}).passthrough(),
});
type DomNode = {
	nodeType: number;
	nodeName: string;
	backendNodeId: number;
	nodeValue?: string | undefined;
	frameId?: string | undefined;
	attributes?: string[] | undefined;
	children?: DomNode[] | undefined;
	shadowRoots?: DomNode[] | undefined;
	contentDocument?: DomNode | undefined;
	templateContent?: DomNode | undefined;
	pseudoElements?: DomNode[] | undefined;
};
const domNode: z.ZodType<DomNode> = z.lazy(() => z.object({
	nodeType: z.number().int(),
	nodeName: z.string(),
	backendNodeId: z.number().int(),
	nodeValue: z.string().optional(),
	frameId: z.string().optional(),
	attributes: z.array(z.string()).optional(),
	children: z.array(domNode).optional(),
	shadowRoots: z.array(domNode).optional(),
	contentDocument: domNode.optional(),
	templateContent: domNode.optional(),
	pseudoElements: z.array(domNode).optional(),
}));
const documentResult = z.object({ root: domNode });
const isolatedWorld = z.object({ executionContextId: z.number().int() });
const resolvedNode = z.object({ object: z.object({ objectId: z.string().min(1) }).passthrough() });
const valueResult = z.object({
	result: z.object({ value: z.unknown() }).passthrough(),
	exceptionDetails: z.unknown().optional(),
});
const createdTarget = z.object({ targetId: z.string().min(1) });
const cookieList = z.object({ cookies: z.array(z.unknown()) });
const usage = z.object({ usage: z.number() });

export type SigninFilledValues = {
	inputs: readonly string[];
	secrets: readonly string[];
};
export type SigninCleanInput = {
	filled: SigninFilledValues;
	boundTargetId: string;
	boundLoaderId: string;
	sessionFor?: (targetId: string) => string | undefined;
};
export type SigninCheck = { clean: true } | { clean: false; reason: string };

const CAPTURE_TARGETS = new Set(["page", "iframe"]);
const FORM_VALUE_NODES = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function holds(text: string, values: readonly string[]): boolean {
	return values.some((value) => value.length > 0 && text.includes(value));
}

type Scan = { canvas: boolean; texts: string[]; controls: Array<{ backendNodeId: number; frameId: string }> };

const BLOCK_TAGS = new Set([
	"ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE",
	"BR", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P",
	"PRE", "SECTION", "TABLE", "TD", "TH", "TR", "UL",
]);

function scanTree(root: DomNode, rootFrameId: string): Scan {
	const scan: Scan = { canvas: false, texts: [], controls: [] };
	const stack: Array<{ node: DomNode; frameId: string; exit?: boolean }> = [{ node: root, frameId: rootFrameId }];
	let rendered = "";
	while (stack.length > 0) {
		const next = stack.pop();
		if (next === undefined) break;
		const { node } = next;
		if (next.exit === true) {
			if (node.nodeType === 1 && BLOCK_TAGS.has(node.nodeName)) rendered += "\n";
			continue;
		}
		const frameId = node.nodeName === "#document" && node.frameId !== undefined ? node.frameId : next.frameId;
		if (node.nodeName === "CANVAS") scan.canvas = true;
		if (node.nodeValue !== undefined && node.nodeValue.length > 0) {
			scan.texts.push(node.nodeValue);
			if (node.nodeType === 3 || node.nodeType === 4) rendered += node.nodeValue;
		}
		for (const attribute of node.attributes ?? []) scan.texts.push(attribute);
		if (FORM_VALUE_NODES.has(node.nodeName)) scan.controls.push({ backendNodeId: node.backendNodeId, frameId });
		const block = node.nodeType === 1 && BLOCK_TAGS.has(node.nodeName);
		if (block) rendered += "\n";
		const nested: Array<{ node: DomNode; frameId: string; exit?: boolean }> = [];
		if (block) nested.push({ node, frameId, exit: true });
		for (const child of node.children ?? []) nested.push({ node: child, frameId });
		for (const shadow of node.shadowRoots ?? []) nested.push({ node: shadow, frameId });
		for (const pseudo of node.pseudoElements ?? []) nested.push({ node: pseudo, frameId });
		if (node.templateContent !== undefined) nested.push({ node: node.templateContent, frameId });
		if (node.contentDocument !== undefined) {
			nested.push({ node: node.contentDocument, frameId: node.contentDocument.frameId ?? frameId });
		}
		for (let index = nested.length - 1; index >= 0; index -= 1) {
			const item = nested[index];
			if (item !== undefined) stack.push(item);
		}
	}
	if (rendered.length > 0) scan.texts.push(rendered);
	return scan;
}

async function controlValue(
	channel: BrowserChannel,
	sessionId: string,
	contextId: number,
	backendNodeId: number,
): Promise<string> {
	const resolved = resolvedNode.parse(await channel.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sessionId));
	try {
		const read = valueResult.parse(await channel.send("Runtime.callFunctionOn", {
			objectId: resolved.object.objectId,
			functionDeclaration: "function () { return typeof this.value === 'string' ? this.value : ''; }",
			returnByValue: true,
		}, sessionId));
		if (read.exceptionDetails !== undefined || typeof read.result.value !== "string") {
			throw new Error("form control value could not be read");
		}
		return read.result.value;
	} finally {
		await channel.send("Runtime.releaseObject", { objectId: resolved.object.objectId }, sessionId).catch(() => undefined);
	}
}

async function checkTarget(
	channel: BrowserChannel,
	sessionId: string,
	input: SigninCleanInput,
	targetId: string,
): Promise<SigninCheck> {
	const tree = frameTreeResult.parse(await channel.send("Page.getFrameTree", {}, sessionId));
	if (targetId === input.boundTargetId && tree.frameTree.frame.loaderId === input.boundLoaderId) {
		return { clean: false, reason: "the page has not left the sign-in document" };
	}
	if (tree.frameTree.frame.url !== undefined && urlCarriesSecret(tree.frameTree.frame.url, input.filled.secrets)) {
		return { clean: false, reason: "a page address still shows a filled secret" };
	}
	const document = documentResult.parse(await channel.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId));
	const scan = scanTree(document.root, tree.frameTree.frame.id);
	if (scan.canvas) return { clean: false, reason: "the page draws on a canvas the check cannot read" };
	if (scan.texts.some((text) => holds(text, input.filled.secrets))) {
		return { clean: false, reason: "page text still shows a filled secret" };
	}
	const contexts = new Map<string, number>();
	for (const control of scan.controls) {
		let contextId = contexts.get(control.frameId);
		if (contextId === undefined) {
			contextId = isolatedWorld.parse(await channel.send("Page.createIsolatedWorld", {
				frameId: control.frameId,
				worldName: "goblin-signin-check",
			}, sessionId)).executionContextId;
			contexts.set(control.frameId, contextId);
		}
		const value = await controlValue(channel, sessionId, contextId, control.backendNodeId);
		if (holds(value, input.filled.inputs)) return { clean: false, reason: "a form field still holds a filled value" };
	}
	return { clean: true };
}

export async function checkSigninPagesClean(channel: BrowserChannel, input: SigninCleanInput): Promise<SigninCheck> {
	const targets = targetList.parse(await channel.send("Target.getTargets", {})).targetInfos
		.filter((target) => CAPTURE_TARGETS.has(target.type));
	for (const target of targets) {
		if (target.url !== undefined && urlCarriesSecret(target.url, input.filled.secrets)) {
			return { clean: false, reason: "a page address still shows a filled secret" };
		}
		let sessionId: string;
		let attachedHere = false;
		if (input.sessionFor !== undefined) {
			const armed = input.sessionFor(target.targetId);
			if (armed === undefined) return { clean: false, reason: "a page is not under the sign-in lock" };
			sessionId = armed;
		} else {
			try {
				sessionId = attached.parse(await channel.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
				attachedHere = true;
			} catch {
				return { clean: false, reason: "a page or frame could not be read" };
			}
		}
		try {
			const checked = await within(checkTarget(channel, sessionId, input, target.targetId), 10_000);
			if (checked.kind !== "settled") return { clean: false, reason: "a page or frame took too long to read" };
			if (!checked.value.clean) return checked.value;
		} catch {
			return { clean: false, reason: "a page or frame could not be read" };
		} finally {
			if (attachedHere) await channel.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
		}
	}
	return { clean: true };
}

async function command(
	channel: BrowserChannel,
	method: string,
	params: Record<string, unknown>,
	sessionId?: string,
): Promise<Record<string, unknown>> {
	try {
		return await channel.send(method, params, sessionId);
	} catch (err) {
		throw new Error(`${method} failed`, { cause: err });
	}
}

async function clearStorage(channel: BrowserChannel, sessionId: string, origins: readonly string[]): Promise<SigninCheck> {
	await command(channel, "Storage.clearCookies", {});
	for (const origin of origins) {
		await command(channel, "Storage.clearDataForOrigin", { origin, storageTypes: "all" }, sessionId);
	}
	if (cookieList.parse(await command(channel, "Storage.getCookies", {})).cookies.length > 0) {
		return { clean: false, reason: "cookies remain after clearing" };
	}
	for (const origin of origins) {
		let left = usage.parse(await command(channel, "Storage.getUsageAndQuota", { origin }, sessionId)).usage;
		for (let attempt = 0; attempt < 40 && left > 0; attempt += 1) {
			await sleep(50);
			left = usage.parse(await command(channel, "Storage.getUsageAndQuota", { origin }, sessionId)).usage;
		}
		if (left > 0) return { clean: false, reason: "site storage remains after clearing" };
	}
	return { clean: true };
}

export async function closeOtherPages(
	channel: BrowserChannel,
	options: { sessionFor?: (targetId: string) => string | undefined } = {},
): Promise<{ keep: string; result: SigninCheck }> {
	const waiting = new Set<Promise<unknown>>();
	let stopWaiting: (() => void) | undefined;
	if (options.sessionFor === undefined) {
		stopWaiting = channel.onEvent((event) => {
			if (event.method !== "Target.attachedToTarget") return;
			const parsed = attachedWaiting.safeParse(event.params);
			if (!parsed.success || parsed.data.waitingForDebugger !== true) return;
			const { sessionId } = parsed.data;
			const work = (async () => {
				await channel.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
				await channel.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
			})();
			waiting.add(work);
			void work.finally(() => {
				waiting.delete(work);
			});
		});
		await channel.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
	}
	try {
		const keep = createdTarget.parse(await channel.send("Target.createTarget", { url: "about:blank" })).targetId;
		const others = async (): Promise<string[]> => targetList.parse(await channel.send("Target.getTargets", {})).targetInfos
			.filter((target) => target.type === "page" && target.targetId !== keep)
			.map((target) => target.targetId);
		for (const targetId of await others()) {
			await channel.send("Target.closeTarget", { targetId }).catch(() => undefined);
		}
		let open = await others();
		for (let attempt = 0; attempt < 60 && open.length > 0; attempt += 1) {
			await sleep(50);
			open = await others();
		}
		if (open.length > 0) return { keep, result: { clean: false, reason: "a page could not be closed" } };
		return { keep, result: { clean: true } };
	} finally {
		stopWaiting?.();
		await Promise.allSettled([...waiting]);
	}
}

export async function endSigninSession(
	channel: BrowserChannel,
	origins: readonly string[],
	options: { sessionFor?: (targetId: string) => string | undefined } = {},
): Promise<SigninCheck> {
	const { keep, result } = await closeOtherPages(channel, options);
	if (!result.clean) return result;
	const others = async (): Promise<string[]> => targetList.parse(await channel.send("Target.getTargets", {})).targetInfos
		.filter((target) => target.type === "page" && target.targetId !== keep)
		.map((target) => target.targetId);
	let cleared: SigninCheck;
	if (options.sessionFor !== undefined) {
		let sessionId: string | undefined;
		for (let attempt = 0; attempt < 60 && sessionId === undefined; attempt += 1) {
			sessionId = options.sessionFor(keep);
			if (sessionId === undefined) await sleep(50);
		}
		if (sessionId === undefined) return { clean: false, reason: "a page is not under the sign-in lock" };
		cleared = await clearStorage(channel, sessionId, origins);
	} else {
		const sessionId = attached.parse(await channel.send("Target.attachToTarget", { targetId: keep, flatten: true })).sessionId;
		try {
			cleared = await clearStorage(channel, sessionId, origins);
		} finally {
			await channel.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
		}
	}
	if (!cleared.clean) return cleared;
	if ((await others()).length > 0) return { clean: false, reason: "a page opened while the session was cleared" };
	return { clean: true };
}
