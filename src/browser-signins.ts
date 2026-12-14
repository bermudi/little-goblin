import { randomUUID } from "node:crypto";
import { z } from "zod";
import { channelOf } from "./conversation-address.ts";
import type { ConversationStore } from "./conversation.ts";
import type { AgentChildren } from "./agent-children.ts";
import type { Desktops } from "./desktops.ts";
import { leaseHeldBy } from "./desktops-store.ts";
import { log } from "./log.ts";
import { armRequestBound, fillAndSubmit, fillAndSubmitOneField } from "./browser-channel.ts";
import type { FormValues, TakeoverEvent } from "./browser-channel.ts";
import { connectAndReviewSigninPage, reviewSigninTotpPage, reviewedSigninPageIsCurrent } from "./browser-signin-channel.ts";
import type { BrowserSigninPage } from "./browser-signin-channel.ts";
import type { TaskPass, TaskPassLogin } from "./task-pass.ts";
import type { Conversation } from "./conversation-read.ts";
import { sleep } from "./timing.ts";

const states = ["open", "filling", "signed-in", "handover", "dismissed", "uncertain"] as const;
const stateSchema = z.enum(states);
const idSchema = z.uuid();
const candidateSchema = z.object({
	id: z.uuid(),
	ref: z.string(),
	title: z.string(),
	username: z.string(),
	hasTotp: z.boolean(),
});
const requestRow = z.object({
	id: idSchema,
	parent_conversation_id: z.string(),
	child_conversation_id: z.string(),
	desktop: z.string(),
	container: z.string(),
	boot_gen: z.string().nullable(),
	target_id: z.string(),
	session_id: z.string(),
	frame_id: z.string(),
	loader_id: z.string(),
	document_url: z.string(),
	action_url: z.string(),
	username_field: z.string(),
	password_field: z.string(),
	successful_fields_json: z.string(),
	candidates_json: z.string(),
	state: stateSchema,
	stage: z.enum(["password", "totp"]),
	reason: z.string().nullable(),
	created_at: z.string(),
});
const candidateList = z.array(candidateSchema);
const inputBody = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("choose"), candidateId: idSchema }),
	z.strictObject({
		action: z.literal("manual"),
		username: z.string().min(1).max(4096),
		password: z.string().min(1).max(4096),
		saveToPass: z.boolean().default(false),
	}),
	z.strictObject({ action: z.literal("dismiss") }),
]);

export type BrowserSigninState = z.infer<typeof stateSchema>;
export type BrowserSigninOutcome = "signed-in" | "handover" | "dismissed";
export type BrowserSigninResult = {
	requestId: string;
	outcome: BrowserSigninOutcome;
	reason?: string;
};
export type BrowserSigninCard = {
	id: string;
	state: BrowserSigninState;
	stage: "password" | "totp";
	pageOrigin: string;
	actionOrigin: string;
	candidates: Array<{ id: string; title: string; username: string; hasTotp: boolean }>;
	reason: string | null;
};
export type BrowserSigninInput = z.infer<typeof inputBody>;
export type BrowserSigninDeps = {
	store: Pick<ConversationStore, "db" | "get">;
	children: Pick<AgentChildren, "get">;
	desktops: Pick<Desktops, "get">;
	pass: TaskPass;
	shareId: () => string | undefined;
	now: () => Date;
	connect?: typeof connectAndReviewSigninPage;
};

type Candidate = z.infer<typeof candidateSchema>;
type Pending = {
	page: BrowserSigninPage;
	candidates: Candidate[];
	takeover?: TakeoverEvent;
};
type Scope = { id: string; parentConversationId: string; childConversationId: string };
type ConversationAuthority = {
	parent: Conversation;
	child: NonNullable<ReturnType<AgentChildren["get"]>>;
	container: string;
	bootGen: string | null;
};

function originOf(value: string): string {
	try {
		return new URL(value).origin;
	} catch {
		return "unknown";
	}
}

function sameSite(pageValue: string, savedValue: string): boolean {
	try {
		const page = new URL(pageValue);
		const saved = new URL(savedValue);
		return page.protocol === saved.protocol && page.host === saved.host &&
			(page.protocol === "https:" || (page.protocol === "http:" && isLoopback(page.hostname)));
	} catch {
		return false;
	}
}

function isLoopback(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
	const octets = host.split(".").map(Number);
	return octets.length === 4 && octets[0] === 127 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255);
}

function listCandidates(items: readonly TaskPassLogin[], pageUrl: string): Candidate[] {
	const result: Candidate[] = [];
	for (const item of items) {
		if (!item.urls.some((url) => sameSite(pageUrl, url))) continue;
		result.push({
			id: randomUUID(),
			ref: item.ref,
			title: item.title,
			username: item.username,
			hasTotp: item.hasTotp,
		});
	}
	return result;
}

function readCandidates(raw: string): Candidate[] {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error("browser sign-in candidate state is invalid");
	}
	return candidateList.parse(value);
}

function safeReason(reason: string): string {
	return reason.slice(0, 160);
}

export function makeBrowserSignins(deps: BrowserSigninDeps) {
	const { db } = deps.store;
	db.run(`CREATE TABLE IF NOT EXISTS browser_signin_requests (
		id TEXT PRIMARY KEY,
		parent_conversation_id TEXT NOT NULL,
		child_conversation_id TEXT NOT NULL,
		desktop TEXT NOT NULL,
		container TEXT NOT NULL,
		boot_gen TEXT,
		target_id TEXT NOT NULL,
		session_id TEXT NOT NULL,
		frame_id TEXT NOT NULL,
		loader_id TEXT NOT NULL,
		document_url TEXT NOT NULL,
		action_url TEXT NOT NULL,
		username_field TEXT NOT NULL,
		password_field TEXT NOT NULL,
		successful_fields_json TEXT NOT NULL,
		candidates_json TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('open','filling','signed-in','handover','dismissed','uncertain')),
		stage TEXT NOT NULL DEFAULT 'password' CHECK (stage IN ('password','totp')),
		reason TEXT,
		created_at TEXT NOT NULL
	)`);
	const requestColumns = new Set(
		db.query<{ name: string }, []>("PRAGMA table_info(browser_signin_requests)").all().map((column) => column.name),
	);
	if (!requestColumns.has("stage")) db.run("ALTER TABLE browser_signin_requests ADD COLUMN stage TEXT NOT NULL DEFAULT 'password'");
	const interrupted = db.run("UPDATE browser_signin_requests SET state = 'uncertain', reason = 'sign-in outcome was interrupted' WHERE state = 'filling'").changes;
	if (interrupted > 0) log.warn("browser sign-in operations interrupted", { count: interrupted });
	const select = db.query("SELECT * FROM browser_signin_requests WHERE id = ?");
	const byChild = db.query(`SELECT * FROM browser_signin_requests
		WHERE parent_conversation_id = ? AND child_conversation_id = ?
		ORDER BY created_at DESC, rowid DESC LIMIT 1`);
	const insert = db.query(`INSERT INTO browser_signin_requests
		(id, parent_conversation_id, child_conversation_id, desktop, container, boot_gen,
		target_id, session_id, frame_id, loader_id, document_url, action_url,
		username_field, password_field, successful_fields_json, candidates_json,
		state, reason, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	const transition = db.query(`UPDATE browser_signin_requests SET state = ?, reason = ?
		WHERE id = ? AND parent_conversation_id = ? AND child_conversation_id = ? AND state = ?`);
	const active = new Map<string, Pending>();
	const waiters = new Map<string, (result: BrowserSigninResult) => void>();

	function read(scope: Scope): z.infer<typeof requestRow> | null | "other-chat" {
		const raw = select.get(scope.id);
		if (raw === null) return null;
		const row = requestRow.parse(raw);
		if (row.parent_conversation_id !== scope.parentConversationId ||
			row.child_conversation_id !== scope.childConversationId) return "other-chat";
		return row;
	}

	function authority(childId: string, parentId: string, desktopName: string): ConversationAuthority | null {
		const parent = deps.store.get(parentId);
		const child = deps.children.get(childId);
		if (parent === null || channelOf(parentId) !== "app" || parent.archivedAt !== null ||
			parent.agentType !== null || parent.parentId !== null || child === null ||
			child.parentConversationId !== parentId || child.type !== "computer" ||
			child.desktop !== desktopName || child.status !== "running") return null;
		const desktop = deps.desktops.get(desktopName);
		if (desktop === null || desktop.container === "" ||
			!leaseHeldBy(desktop, { kind: "conversation", id: childId }, deps.now().getTime())) return null;
		return {
			parent,
			child,
			container: desktop.container,
			bootGen: desktop.bootGen ?? null,
		};
	}

	function verifyAuthority(row: z.infer<typeof requestRow>, pending: Pending): boolean {
		const current = authority(row.child_conversation_id, row.parent_conversation_id, row.desktop);
		if (current === null || current.container !== row.container || current.bootGen !== row.boot_gen) return false;
		return pending.page.targetId === row.target_id &&
			pending.page.sessionId === row.session_id &&
			pending.page.frameId === row.frame_id &&
			pending.page.loaderId === row.loader_id;
	}

	function finish(scope: Scope, state: BrowserSigninOutcome, reason?: string): BrowserSigninResult {
		const current = read(scope);
		if (current === null || current === "other-chat") {
			return { requestId: scope.id, outcome: "handover", reason: "sign-in request is no longer available" };
		}
		if (current.state === "signed-in" || current.state === "handover" || current.state === "dismissed") {
			return {
				requestId: scope.id,
				outcome: current.state,
				...(current.reason === null ? {} : { reason: current.reason }),
			};
		}
		if (state === "dismissed" && current.state !== "open") {
			return { requestId: scope.id, outcome: "handover", reason: "sign-in is already in progress" };
		}
		transition.run(state, reason ?? null, scope.id, scope.parentConversationId, scope.childConversationId, current.state);
		const result = { requestId: scope.id, outcome: state, ...(reason === undefined ? {} : { reason }) };
		const waiting = waiters.get(scope.id);
		waiters.delete(scope.id);
		waiting?.(result);
		const pending = active.get(scope.id);
		active.delete(scope.id);
		pending?.page.requestBound.close();
		pending?.page.channel.close();
		log.info("browser sign-in request settled", { request: scope.id, outcome: state });
		return result;
	}

	async function request(childConversationId: string, desktop: string, signal?: AbortSignal): Promise<BrowserSigninResult> {
		const child = deps.children.get(childConversationId);
		const parentConversationId = child?.parentConversationId ?? "";
		const requestId = randomUUID();
		if (parentConversationId === "" || authority(childConversationId, parentConversationId, desktop) === null) {
			log.warn("browser sign-in request refused", { request: requestId, reason: "desktop or chat authority is stale" });
			return { requestId, outcome: "handover", reason: "the desktop or chat is no longer available" };
		}
		const owner = authority(childConversationId, parentConversationId, desktop);
		if (owner === null) return { requestId, outcome: "handover", reason: "the desktop or chat is no longer available" };
		let takeover: TakeoverEvent | undefined;
		const review = await (deps.connect ?? connectAndReviewSigninPage)(owner.container, {
			onTakeover(event) { takeover = event; },
			...(signal === undefined ? {} : { signal }),
		});
		if (review.kind !== "ready") {
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				"", "", "", "", "", "", "", "", "[]", "[]", "handover",
				safeReason(review.reason), deps.now().toISOString());
			log.warn("browser sign-in request handed over", { request: requestId, reason: safeReason(review.reason) });
			return { requestId, outcome: "handover", reason: safeReason(review.reason) };
		}
		const page = review.page;
		let loginItems: TaskPassLogin[];
		try {
			loginItems = await deps.pass.listLogins();
		} catch {
			page.requestBound.close();
			page.channel.close();
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
				page.binding.usernameField, page.binding.passwordField, JSON.stringify(page.binding.successfulFields),
				"[]", "handover", "saved logins could not be listed", deps.now().toISOString());
			return { requestId, outcome: "handover", reason: "saved logins could not be listed" };
		}
		const candidates = listCandidates(loginItems, page.documentUrl);
		if (!requestBoundActive(page, takeover)) {
			page.requestBound.close();
			page.channel.close();
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
				page.binding.usernameField, page.binding.passwordField, JSON.stringify(page.binding.successfulFields),
				JSON.stringify(candidates), "handover", "browser requests require operator review", deps.now().toISOString());
			return { requestId, outcome: "handover", reason: "browser requests require operator review" };
		}
		insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
			page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
			page.binding.usernameField, page.binding.passwordField, JSON.stringify(page.binding.successfulFields),
			JSON.stringify(candidates), "open", null, deps.now().toISOString());
		active.set(requestId, { page, candidates, ...(takeover === undefined ? {} : { takeover }) });
		log.info("browser sign-in requested", { request: requestId, child: childConversationId });
		return await new Promise((resolve) => {
			if (signal === undefined) {
				waiters.set(requestId, resolve);
				return;
			}
			const onAbort = () => {
				finish({ id: requestId, parentConversationId, childConversationId }, "dismissed");
			};
			const settled = (result: BrowserSigninResult) => {
				signal.removeEventListener("abort", onAbort);
				resolve(result);
			};
			waiters.set(requestId, settled);
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
		});
	}

	function requestBoundActive(page: BrowserSigninPage, takeover: TakeoverEvent | undefined): boolean {
		return takeover === undefined && page.requestBound.isTopLevelPage(page.sessionId);
	}

	function cardFor(row: z.infer<typeof requestRow>): BrowserSigninCard {
		const saved = readCandidates(row.candidates_json);
		return {
			id: row.id,
			state: row.state,
			stage: row.stage,
			pageOrigin: originOf(row.document_url),
			actionOrigin: originOf(row.action_url),
			candidates: saved.map(({ id, title, username, hasTotp }) => ({ id, title, username, hasTotp })),
			reason: row.reason,
		};
	}

	function getForChild(parentConversationId: string, childConversationId: string): BrowserSigninCard | null {
		const raw = byChild.get(parentConversationId, childConversationId);
		if (raw === null) return null;
		const row = requestRow.parse(raw);
		if (authority(childConversationId, parentConversationId, row.desktop) === null) return null;
		return cardFor(row);
	}

	function attention(): Array<{
		id: string;
		parentConversationId: string;
		childConversationId: string;
		state: BrowserSigninState;
		documentUrl: string;
		createdAt: string;
	}> {
		const raw = db.query(`SELECT id, parent_conversation_id, child_conversation_id, state, document_url, created_at
			FROM browser_signin_requests WHERE state IN ('open','filling','uncertain')
			ORDER BY created_at, id`).all();
		return z.array(z.object({
			id: idSchema,
			parent_conversation_id: z.string(),
			child_conversation_id: z.string(),
			state: stateSchema,
			document_url: z.string(),
			created_at: z.string(),
		})).parse(raw).map((row) => ({
			id: row.id,
			parentConversationId: row.parent_conversation_id,
			childConversationId: row.child_conversation_id,
			state: row.state,
			documentUrl: row.document_url,
			createdAt: row.created_at,
		}));
	}

	async function decide(
		scope: Scope,
		input: BrowserSigninInput,
		signal?: AbortSignal,
	): Promise<BrowserSigninCard | null | "other-chat"> {
		const row = read(scope);
		if (row === null || row === "other-chat") return row;
		if (input.action === "dismiss") {
			finish(scope, "dismissed");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (row.state !== "open") return cardFor(row);
		const pending = active.get(scope.id);
		if (pending === undefined || !verifyAuthority(row, pending)) {
			finish(scope, "handover", "the page or desktop changed before sign-in");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (!(await reviewedSigninPageIsCurrent(pending.page))) {
			finish(scope, "handover", "the page changed before sign-in");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (transition.run("filling", null, scope.id, scope.parentConversationId, scope.childConversationId, "open").changes !== 1) {
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		let values: FormValues | undefined;
		let chosen: Candidate | undefined;
		let code: string | null = null;
		if (input.action === "choose") {
			chosen = pending.candidates.find((candidate) => candidate.id === input.candidateId);
			if (chosen === undefined) {
				finish(scope, "handover", "the selected login is no longer available");
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
			if (row.stage === "totp") {
				if (!chosen.hasTotp) {
					finish(scope, "handover", "the selected login has no saved one-time code");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				try {
					code = await deps.pass.totp(chosen.ref);
				} catch {
					code = null;
				}
				if (code === null) {
					finish(scope, "handover", "the saved one-time code could not be read");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
			} else {
				let readLogin: { username: string; password: string } | null;
				try {
					readLogin = await deps.pass.readLogin(chosen.ref);
				} catch {
					finish(scope, "handover", "the saved login could not be read");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				if (readLogin === null) {
					finish(scope, "handover", "the saved login could not be read");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				values = readLogin;
			}
		} else if (input.action === "manual") {
			if (row.stage === "totp") {
				finish(scope, "handover", "this code form needs a saved one-time code");
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
			values = { username: input.username, password: input.password };
		}
		if ((row.stage === "password" && values === undefined) ||
			(row.stage === "totp" && code === null) ||
			signal?.aborted === true || !verifyAuthority(row, pending) ||
			!(await reviewedSigninPageIsCurrent(pending.page))) {
			values = undefined;
			code = null;
			finish(scope, "handover", "the page or desktop changed before sign-in");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		let result: Awaited<ReturnType<typeof fillAndSubmit>>;
		try {
			if (row.stage === "totp") {
				const binding = pending.page.totpBinding;
				if (binding === undefined || code === null) {
					finish(scope, "handover", "the reviewed one-time code form is no longer available");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				result = await fillAndSubmitOneField(pending.page.channel, pending.page.sessionId, binding, code);
			} else if (values !== undefined) {
				result = await fillAndSubmit(pending.page.channel, pending.page.sessionId, pending.page.binding, values);
			} else {
				finish(scope, "handover", "the sign-in values are unavailable");
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
		} catch {
			values = undefined;
			code = null;
			finish(scope, "handover", "browser form operation failed");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		values = undefined;
		code = null;
		if (result.status !== "submitted") {
			finish(scope, "handover", result.reason);
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (row.stage === "password" && chosen?.hasTotp === true) {
			let totpPage: BrowserSigninPage | null = null;
			for (let attempt = 0; attempt < 60 && totpPage === null; attempt += 1) {
				await sleep(50);
				const reviewed = await reviewSigninTotpPage(pending.page);
				if (reviewed !== null && reviewed.loaderId !== row.loader_id) totpPage = reviewed;
			}
			if (totpPage !== null && totpPage.totpBinding !== undefined) {
				pending.page = totpPage;
				db.query(`UPDATE browser_signin_requests SET state = 'open', stage = 'totp',
					document_url = ?, action_url = ?, frame_id = ?, loader_id = ?,
					username_field = ?, password_field = '', successful_fields_json = ?, reason = NULL
					WHERE id = ? AND state = 'filling'`).run(
					totpPage.documentUrl,
					totpPage.totpBinding.actionUrl,
					totpPage.frameId,
					totpPage.loaderId,
					totpPage.totpBinding.fieldName,
					JSON.stringify(totpPage.totpBinding.successfulFields),
					scope.id,
				);
				log.info("browser sign-in one-time code requested", { request: scope.id });
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
		}
		if (input.action === "manual" && input.saveToPass) {
			const shareId = deps.shareId();
			if (shareId !== undefined) {
				let saved: string | null;
				try {
					saved = await deps.pass.createLogin({
						shareId,
						title: `${originOf(row.document_url)} login`,
						username: input.username,
						password: input.password,
						url: row.document_url,
					});
				} catch {
					saved = null;
				}
				if (saved === null) log.warn("browser sign-in succeeded but Pass save failed", { request: scope.id });
			}
		}
		finish(scope, "signed-in");
		return getForChild(scope.parentConversationId, scope.childConversationId);
	}

	function status(scope: Scope): BrowserSigninState | null | "other-chat" {
		const row = read(scope);
		return row === null || row === "other-chat" ? row : row.state;
	}

	return {
		request,
		attention,
		getForChild,
		status,
		async decide(scope: Scope, input: unknown, signal?: AbortSignal) {
			const parsed = inputBody.safeParse(input);
			if (!parsed.success) return null;
			return await decide(scope, parsed.data, signal);
		},
	};
}

export type BrowserSignins = ReturnType<typeof makeBrowserSignins>;
