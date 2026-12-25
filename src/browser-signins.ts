import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { channelOf } from "./conversation-address.ts";
import type { ConversationStore } from "./conversation.ts";
import type { Desktops } from "./desktops.ts";
import { DesktopLeaseError } from "./desktops.ts";
import { leaseHeldBy } from "./desktops-store.ts";
import type { LeaseHolder } from "./desktops-store.ts";
import { log } from "./log.ts";
import { BrowserChannel, fillAndSubmit, fillAndSubmitOneField } from "./browser-channel.ts";
import { checkSigninPagesClean, closeOtherPages, endSigninSession } from "./browser-signin-clean.ts";
import type { SigninCheck } from "./browser-signin-clean.ts";
import type { FormValues, RequestBound, TakeoverEvent } from "./browser-channel.ts";
import { connectAndReviewSigninPage, reviewSigninTotpPage, reviewedSigninPageIsCurrent } from "./browser-signin-channel.ts";
import type { BrowserSigninPage } from "./browser-signin-channel.ts";
import type { TaskPass, TaskPassLogin } from "./task-pass.ts";
import type { Conversation } from "./conversation-read.ts";
import { sleep, within } from "./timing.ts";

const states = ["open", "filling", "submitted", "handover", "dismissed", "uncertain"] as const;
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
	saved: z.enum(["saved", "failed"]).nullable(),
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
export type BrowserSigninOutcome = "submitted" | "handover" | "dismissed";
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
	saved: "saved" | "failed" | null;
};
export type BrowserSigninUpdate = {
	parentConversationId: string;
	desktop: string;
	childConversationId: string;
	state: BrowserSigninState;
	version: string;
};
export type BrowserSigninInput = z.infer<typeof inputBody>;
export type BrowserSigninDeps = {
	store: Pick<ConversationStore, "db" | "get">;
	children: { get(conversationId: string): SigninChild | null };
	desktops: Pick<Desktops, "get">;
	pass: TaskPass;
	shareId: () => string | undefined;
	now: () => Date;
	connect?: typeof connectAndReviewSigninPage;
	browser?: (container: string) => BrowserChannel;
};
export type SigninChild = {
	parentConversationId: string | null;
	type: string;
	status: string;
	desktop: string | null;
};
export type CaptureGate = { ok: true } | { ok: false; reason: string };

type Candidate = z.infer<typeof candidateSchema>;
const holdRow = z.object({
	desktop: z.string(),
	child_conversation_id: z.string(),
	target_id: z.string(),
	loader_id: z.string(),
	origins_json: z.string(),
	created_at: z.iso.datetime(),
});
type Hold = { desktop: string; child: string; targetId: string; loaderId: string; origins: string[] };
type Filled = { inputs: string[]; secrets: string[] };
type Pending = {
	page: BrowserSigninPage;
	candidates: Candidate[];
	chosenCandidateId?: string;
	takeover?: TakeoverEvent;
};
type HeldEntry = { child: string; page: BrowserSigninPage; blocked?: TakeoverEvent };
type BrowserCheck = SigninCheck & { kind: "settled" | "timeout" | "error" };
type Scope = { id: string; parentConversationId: string; childConversationId: string };
type ConversationAuthority = {
	parent: Conversation;
	child: SigninChild;
	container: string;
	bootGen: string | null;
};

async function releasePage(page: BrowserSigninPage): Promise<void> {
	await page.requestBound.release();
	page.channel.close();
}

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

const staleSigninReason = "the browser task ended before sign-in finished";

function isTerminalSignin(state: BrowserSigninState): boolean {
	return state === "submitted" || state === "handover" || state === "dismissed" || state === "uncertain";
}

function updateVersion(row: z.infer<typeof requestRow>): string {
	const hash = createHash("sha256");
	hash.update(JSON.stringify([row.id, row.state, row.stage, row.saved, row.reason]));
	return hash.digest("hex").slice(0, 16);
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
		state TEXT NOT NULL CHECK (state IN ('open','filling','submitted','handover','dismissed','uncertain')),
		stage TEXT NOT NULL DEFAULT 'password' CHECK (stage IN ('password','totp')),
		reason TEXT,
		saved TEXT CHECK (saved IN ('saved','failed')),
		created_at TEXT NOT NULL
	)`);
	const requestColumns = new Set(
		db.query<{ name: string }, []>("PRAGMA table_info(browser_signin_requests)").all().map((column) => column.name),
	);
	if (!requestColumns.has("stage")) db.run("ALTER TABLE browser_signin_requests ADD COLUMN stage TEXT NOT NULL DEFAULT 'password'");
	if (!requestColumns.has("saved")) db.run("ALTER TABLE browser_signin_requests ADD COLUMN saved TEXT");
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
	const saveResult = db.query("UPDATE browser_signin_requests SET saved = ? WHERE id = ?");
	const active = new Map<string, Pending>();
	const waiters = new Map<string, (result: BrowserSigninResult) => void>();
	const filled = new Map<string, Filled>();
	const releases = new Map<string, Promise<void>>();
	const held = new Map<string, HeldEntry>();
	const recoveryPending = new Set<string>();
	function retireStale(row: {
		id: string;
		parent_conversation_id: string;
		child_conversation_id: string;
		desktop: string;
		state: BrowserSigninState;
	}): boolean {
		if (row.state !== "open" && row.state !== "uncertain") return false;
		const retired = transition.run("handover", staleSigninReason,
			row.id, row.parent_conversation_id, row.child_conversation_id, row.state).changes === 1;
		if (retired) {
			settle(row.desktop, row.child_conversation_id, { requestId: row.id, outcome: "handover", reason: staleSigninReason });
		}
		return retired;
	}
	const staleRequest = z.object({
		id: idSchema,
		parent_conversation_id: z.string(),
		child_conversation_id: z.string(),
		desktop: z.string(),
		state: stateSchema,
	});
	for (const row of z.array(staleRequest).parse(db.query(`SELECT id, parent_conversation_id, child_conversation_id, desktop, state
		FROM browser_signin_requests WHERE state IN ('open','uncertain')`).all())) {
		if (authority(row.child_conversation_id, row.parent_conversation_id, row.desktop) === null) retireStale(row);
	}
	db.run(`CREATE TABLE IF NOT EXISTS browser_signin_holds (
		desktop TEXT PRIMARY KEY,
		child_conversation_id TEXT NOT NULL,
		target_id TEXT NOT NULL,
		loader_id TEXT NOT NULL,
		origins_json TEXT NOT NULL,
		created_at TEXT NOT NULL
	)`);
	const holdSelect = db.query("SELECT desktop, child_conversation_id, target_id, loader_id, origins_json, created_at FROM browser_signin_holds WHERE desktop = ?");
	const holdUpsert = db.query(`INSERT INTO browser_signin_holds (desktop, child_conversation_id, target_id, loader_id, origins_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(desktop) DO UPDATE SET child_conversation_id = excluded.child_conversation_id,
			target_id = excluded.target_id, loader_id = excluded.loader_id, origins_json = excluded.origins_json`);
	const holdDelete = db.query("DELETE FROM browser_signin_holds WHERE desktop = ? AND child_conversation_id = ?");
	const browser = deps.browser ?? ((container: string) => BrowserChannel.connect(container));

	function holdFor(desktop: string): Hold | null {
		const raw = holdSelect.get(desktop);
		if (raw === null) return null;
		const row = holdRow.parse(raw);
		const current = deps.desktops.get(desktop);
		if (current !== null && current.createdAt > Date.parse(row.created_at)) {
			forgetHold(desktop, row.child_conversation_id);
			return null;
		}
		let origins: unknown;
		try {
			origins = JSON.parse(row.origins_json);
		} catch {
			origins = [];
		}
		return {
			desktop: row.desktop,
			child: row.child_conversation_id,
			targetId: row.target_id,
			loaderId: row.loader_id,
			origins: z.array(z.string()).catch([]).parse(origins),
		};
	}

	function forgetHold(desktop: string, child: string): void {
		held.get(desktop)?.page.channel.close();
		held.delete(desktop);
		recoveryPending.delete(desktop);
		filled.delete(child);
		holdDelete.run(desktop, child);
		log.info("browser sign-in hold dropped: its desktop was destroyed", { desktop, child });
	}

	function isHeldPage(desktop: string, page: BrowserSigninPage): boolean {
		const entry = held.get(desktop);
		return entry !== undefined && entry.page.channel === page.channel &&
			entry.page.requestBound === page.requestBound;
	}

	function recordFill(row: z.infer<typeof requestRow>, page: BrowserSigninPage, inputs: string[], secrets: string[]): void {
		const previous = holdFor(row.desktop);
		const origins = new Set(previous?.child === row.child_conversation_id ? previous.origins : []);
		for (const value of [row.document_url, row.action_url, page.documentUrl]) {
			const origin = originOf(value);
			if (origin !== "unknown") origins.add(origin);
		}
		holdUpsert.run(row.desktop, row.child_conversation_id, page.targetId, page.loaderId,
			JSON.stringify([...origins]), deps.now().toISOString());
		const priorHeld = held.get(row.desktop);
		held.set(row.desktop, {
			child: row.child_conversation_id,
			page,
			...(priorHeld?.child === row.child_conversation_id && priorHeld.blocked !== undefined ? { blocked: priorHeld.blocked } : {}),
		});
		const known = filled.get(row.child_conversation_id) ?? { inputs: [], secrets: [] };
		known.inputs.push(...inputs.filter((value) => value.length > 0));
		known.secrets.push(...secrets.filter((value) => value.length > 0));
		filled.set(row.child_conversation_id, known);
	}

	async function withBrowser(
		container: string,
		work: (channel: BrowserChannel) => Promise<SigninCheck>,
		heldEntry?: HeldEntry,
	): Promise<BrowserCheck> {
		let channel: BrowserChannel;
		if (heldEntry !== undefined) {
			channel = heldEntry.page.channel;
		} else {
			try {
				channel = browser(container);
			} catch {
				return { clean: false, reason: "the desktop browser could not be reached", kind: "error" };
			}
		}
		try {
			const checked = await within(work(channel), 30_000);
			return checked.kind === "settled"
				? { ...checked.value, kind: "settled" }
				: { clean: false, reason: "the desktop browser did not answer in time", kind: "timeout" };
		} catch (err) {
			log.warn("desktop browser read failed during a sign-in check", err);
			return { clean: false, reason: "the desktop browser could not be read", kind: "error" };
		} finally {
			if (heldEntry === undefined) channel.close();
		}
	}

	async function clearHold(hold: Hold): Promise<boolean> {
		await releases.get(hold.child);
		const entry = held.get(hold.desktop);
		const heldEntry = entry !== undefined && entry.child === hold.child ? entry : undefined;
		if (heldEntry !== undefined && heldEntry.page.requestBound.isActive()) {
			const ended = await withBrowser("", (channel) => endSigninSession(channel, hold.origins, {
				sessionFor: (targetId) => heldEntry.page.requestBound.sessionFor(targetId),
			}), heldEntry);
			if (!ended.clean) {
				log.warn("browser sign-in session could not be cleared", { desktop: hold.desktop, child: hold.child, reason: ended.reason });
				if (ended.kind !== "settled" && held.get(hold.desktop) === heldEntry) {
					heldEntry.page.channel.close();
					held.delete(hold.desktop);
					recoveryPending.add(hold.desktop);
				}
				return false;
			}
			await heldEntry.page.requestBound.release();
			heldEntry.page.channel.close();
			held.delete(hold.desktop);
			recoveryPending.delete(hold.desktop);
			holdDelete.run(hold.desktop, hold.child);
			filled.delete(hold.child);
			log.info("browser sign-in session cleared", { desktop: hold.desktop, child: hold.child, origins: hold.origins.length });
			return true;
		}
		if (heldEntry !== undefined) {
			heldEntry.page.channel.close();
			held.delete(hold.desktop);
		}
		const container = deps.desktops.get(hold.desktop)?.container ?? "";
		if (container === "") {
			log.warn("browser sign-in session could not be cleared", { desktop: hold.desktop, child: hold.child, reason: "desktop has no container" });
			return false;
		}
		const ended = await withBrowser(container, (channel) => endSigninSession(channel, hold.origins));
		if (!ended.clean) {
			log.warn("browser sign-in session could not be cleared", { desktop: hold.desktop, child: hold.child, reason: ended.reason });
			return false;
		}
		holdDelete.run(hold.desktop, hold.child);
		filled.delete(hold.child);
		recoveryPending.delete(hold.desktop);
		log.info("browser sign-in session cleared", { desktop: hold.desktop, child: hold.child, origins: hold.origins.length });
		return true;
	}

	async function captureGate(childConversationId: string, desktop: string): Promise<CaptureGate> {
		const hold = holdFor(desktop);
		if (hold === null) return { ok: true };
		const refuse = (reason: string): CaptureGate => {
			log.warn("browser capture refused after sign-in", { desktop, child: childConversationId, reason });
			return { ok: false, reason: `captures are off until the page is clear: ${reason}. Ask the operator to take over.` };
		};
		if (hold.child !== childConversationId) return refuse("another task's sign-in session is on this desktop");
		const entry = held.get(desktop);
		const heldEntry = entry !== undefined && entry.child === childConversationId ? entry : undefined;
		const heldRefusal = (candidate: HeldEntry | undefined): string | null => {
			if (candidate === undefined) return "the sign-in lock dropped";
			if (candidate.blocked !== undefined) {
				const blocked = candidate.blocked;
				return blocked.method !== "" && blocked.origin !== candidate.page.requestBound.pinnedOrigin()
					? `the page tried to leave the signed-in site (${blocked.origin})`
					: `the sign-in lock shut (${blocked.reason})`;
			}
			return candidate.page.requestBound.isActive() ? null : "the sign-in lock dropped";
		};
		if (heldEntry !== undefined) {
			const reason = heldRefusal(heldEntry);
			if (reason !== null) return refuse(reason);
		}
		const values = filled.get(childConversationId);
		if (values === undefined) return refuse("the filled values are no longer known");
		await releases.get(childConversationId);
		let checked: SigninCheck;
		if (heldEntry !== undefined) {
			checked = await withBrowser("", (channel) => checkSigninPagesClean(channel, {
				filled: values,
				boundTargetId: hold.targetId,
				boundLoaderId: hold.loaderId,
				sessionFor: (targetId) => heldEntry.page.requestBound.sessionFor(targetId),
			}), heldEntry);
		} else {
			const container = deps.desktops.get(desktop)?.container ?? "";
			if (container === "") return refuse("the desktop browser could not be reached");
			checked = await withBrowser(container, (channel) => checkSigninPagesClean(channel, {
				filled: values,
				boundTargetId: hold.targetId,
				boundLoaderId: hold.loaderId,
			}));
		}
		if (heldEntry !== undefined) {
			const currentEntry = held.get(desktop);
			const current = currentEntry !== undefined && currentEntry.child === childConversationId ? currentEntry : undefined;
			const reason = heldRefusal(current);
			if (reason !== null) return refuse(reason);
		}
		if (!checked.clean) return refuse(checked.reason);
		log.info("browser capture allowed after sign-in check", { desktop, child: childConversationId });
		return { ok: true };
	}

	async function endTask(childConversationId: string, desktop: string): Promise<void> {
		const hold = holdFor(desktop);
		if (hold === null || hold.child !== childConversationId) return;
		await clearHold(hold);
	}

	function heldBrowser(desktop: string): { channel: BrowserChannel; requestBound: RequestBound } | undefined {
		const entry = held.get(desktop);
		return entry === undefined ? undefined : { channel: entry.page.channel, requestBound: entry.page.requestBound };
	}

	async function recoverFrozenPages(desktop: string): Promise<boolean> {
		const container = deps.desktops.get(desktop)?.container ?? "";
		if (container === "") return false;
		let fresh: BrowserChannel;
		try {
			fresh = browser(container);
		} catch {
			return false;
		}
		try {
			const closed = await within(closeOtherPages(fresh), 10_000);
			return closed.kind === "settled" && closed.value.result.clean;
		} catch {
			return false;
		} finally {
			fresh.close();
		}
	}

	async function liftLock(desktop: string): Promise<void> {
		const entry = held.get(desktop);
		if (entry === undefined) {
			if (!recoveryPending.has(desktop)) return;
			const recovered = await recoverFrozenPages(desktop);
			if (recovered) {
				recoveryPending.delete(desktop);
				log.info("browser sign-in frozen pages closed", { desktop });
			} else {
				log.warn("browser sign-in frozen pages could not be closed; the next Take control retries", { desktop });
			}
			return;
		}
		let lifted = false;
		try {
			lifted = await entry.page.requestBound.release({ force: true });
		} catch (err) {
			log.warn("browser sign-in lock could not be released", err, { desktop, child: entry.child });
		}
		entry.page.channel.close();
		held.delete(desktop);
		if (lifted) {
			recoveryPending.delete(desktop);
			log.info("browser sign-in lock lifted for operator control", { desktop, child: entry.child });
			return;
		}
		const recovered = await recoverFrozenPages(desktop);
		if (recovered) {
			recoveryPending.delete(desktop);
			log.info("browser sign-in frozen pages closed", { desktop, child: entry.child });
		} else {
			recoveryPending.add(desktop);
			log.warn("browser sign-in frozen pages could not be closed; the next Take control retries", { desktop });
		}
	}

	async function claimGuard(desktop: string, holder: LeaseHolder): Promise<void> {
		if (holder.kind === "operator") {
			await liftLock(desktop);
			return;
		}
		const hold = holdFor(desktop);
		if (hold === null) return;
		if (holder.kind === "conversation" && holder.id === hold.child) return;
		if (await clearHold(hold)) return;
		throw new DesktopLeaseError(`desktop ${desktop} still holds a sign-in session from another task; the operator must clear it`);
	}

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
		if (current.state === "submitted" || current.state === "handover" || current.state === "dismissed") {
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
		settle(current.desktop, scope.childConversationId, result);
		return result;
	}

	function settle(desktop: string, child: string, result: BrowserSigninResult): void {
		const waiting = waiters.get(result.requestId);
		waiters.delete(result.requestId);
		waiting?.(result);
		const pending = active.get(result.requestId);
		active.delete(result.requestId);
		if (pending !== undefined) {
			if (isHeldPage(desktop, pending.page)) {
				pending.page.requestBound.setBound({});
			} else {
				const released = releasePage(pending.page);
				const tracked = released.finally(() => {
					if (releases.get(child) === tracked) releases.delete(child);
				});
				releases.set(child, tracked);
			}
		}
		log.info("browser sign-in request settled", { request: result.requestId, outcome: result.outcome });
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
		const heldEntry = held.get(desktop);
		if (heldEntry !== undefined && heldEntry.child !== childConversationId) {
			const reason = "another task's sign-in session is on this desktop";
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				"", "", "", "", "", "", "", "", "[]", "[]", "handover",
				reason, deps.now().toISOString());
			log.warn("browser sign-in request handed over", { request: requestId, reason });
			return { requestId, outcome: "handover", reason };
		}
		let takeover: TakeoverEvent | undefined;
		const review = await (deps.connect ?? connectAndReviewSigninPage)(owner.container, {
			onTakeover(event) {
				takeover = event;
				const current = held.get(desktop);
				if (current !== undefined && current.child === childConversationId && current.blocked === undefined) {
					current.blocked = event;
				}
			},
			...(signal === undefined ? {} : { signal }),
			...(heldEntry === undefined ? {} : { held: { channel: heldEntry.page.channel, requestBound: heldEntry.page.requestBound } }),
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
			if (!isHeldPage(desktop, page)) await releasePage(page);
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
				page.binding.usernameField, page.binding.passwordField, "[]",
				"[]", "handover", "saved logins could not be listed", deps.now().toISOString());
			return { requestId, outcome: "handover", reason: "saved logins could not be listed" };
		}
		const candidates = listCandidates(loginItems, page.documentUrl);
		if (!requestBoundActive(page, takeover)) {
			if (!isHeldPage(desktop, page)) await releasePage(page);
			insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
				page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
				page.binding.usernameField, page.binding.passwordField, "[]",
				JSON.stringify(candidates), "handover", "browser requests require operator review", deps.now().toISOString());
			return { requestId, outcome: "handover", reason: "browser requests require operator review" };
		}
		insert.run(requestId, parentConversationId, childConversationId, desktop, owner.container, owner.bootGen,
			page.targetId, page.sessionId, page.frameId, page.loaderId, page.documentUrl, page.binding.actionUrl,
			page.binding.usernameField, page.binding.passwordField, "[]",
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
		const saved = row.state === "open" ? readCandidates(row.candidates_json) : [];
		return {
			id: row.id,
			state: row.state,
			stage: row.stage,
			pageOrigin: originOf(row.document_url),
			actionOrigin: originOf(row.action_url),
			candidates: saved.map(({ id, title, username, hasTotp }) => ({ id, title, username, hasTotp })),
			reason: row.reason,
			saved: row.saved,
		};
	}

	function getForChild(parentConversationId: string, childConversationId: string): BrowserSigninCard | null {
		const raw = byChild.get(parentConversationId, childConversationId);
		if (raw === null) return null;
		const row = requestRow.parse(raw);
		if (authority(childConversationId, parentConversationId, row.desktop) === null) {
			if (retireStale(row)) return cardFor({ ...row, state: "handover", reason: staleSigninReason });
			if (!isTerminalSignin(row.state)) return null;
		}
		return cardFor(row);
	}

	function updates(): BrowserSigninUpdate[] {
		const rows = z.array(requestRow).parse(db.query(
			"SELECT * FROM browser_signin_requests ORDER BY created_at, rowid",
		).all());
		const latest = new Map<string, z.infer<typeof requestRow>>();
		for (const row of rows) {
			latest.set(`${row.parent_conversation_id}\u0000${row.child_conversation_id}`, row);
		}
		const listed: BrowserSigninUpdate[] = [];
		for (const stored of latest.values()) {
			let row = stored;
			if (authority(row.child_conversation_id, row.parent_conversation_id, row.desktop) === null) {
				if (retireStale(row)) row = { ...row, state: "handover", reason: staleSigninReason };
				else if (!isTerminalSignin(row.state)) continue;
			}
			listed.push({
				parentConversationId: row.parent_conversation_id,
				desktop: row.desktop,
				childConversationId: row.child_conversation_id,
				state: row.state,
				version: updateVersion(row),
			});
		}
		return listed;
	}

	function attention(): Array<{
		id: string;
		parentConversationId: string;
		childConversationId: string;
		desktop: string;
		state: BrowserSigninState;
		documentUrl: string;
		createdAt: string;
	}> {
		const raw = db.query(`SELECT id, parent_conversation_id, child_conversation_id, desktop, state, document_url, created_at
			FROM browser_signin_requests WHERE state IN ('open','filling','uncertain')
			ORDER BY created_at, id`).all();
		const rows = z.array(z.object({
			id: idSchema,
			parent_conversation_id: z.string(),
			child_conversation_id: z.string(),
			desktop: z.string(),
			state: stateSchema,
			document_url: z.string(),
			created_at: z.string(),
		})).parse(raw);
		const listed = [];
		for (const row of rows) {
			if (authority(row.child_conversation_id, row.parent_conversation_id, row.desktop) === null) {
				retireStale(row);
				continue;
			}
			listed.push({
				id: row.id,
				parentConversationId: row.parent_conversation_id,
				childConversationId: row.child_conversation_id,
				desktop: row.desktop,
				state: row.state,
				documentUrl: row.document_url,
				createdAt: row.created_at,
			});
		}
		return listed;
	}

	async function decide(
		scope: Scope,
		input: BrowserSigninInput,
		signal?: AbortSignal,
	): Promise<BrowserSigninCard | null | "other-chat"> {
		const row = read(scope);
		if (row === null || row === "other-chat") return row;
		if (authority(row.child_conversation_id, row.parent_conversation_id, row.desktop) === null) {
			retireStale(row);
			return null;
		}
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
		let values: FormValues | undefined;
		let chosen: Candidate | undefined;
		let code: string | null = null;
		if (input.action === "choose") {
			if (row.stage === "totp" && pending.chosenCandidateId !== undefined && input.candidateId !== pending.chosenCandidateId) {
				finish(scope, "handover", "the one-time code must use the login chosen for the password");
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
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
				pending.chosenCandidateId = chosen.id;
			}
		} else if (input.action === "manual") {
			if (row.stage === "totp") {
				finish(scope, "handover", "this code form needs a saved one-time code");
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
			values = { username: input.username, password: input.password };
		}
		if ((row.stage === "password" && values === undefined) ||
			(row.stage === "totp" && (code === null || pending.page.totpBinding === undefined)) ||
			signal?.aborted === true || !verifyAuthority(row, pending)) {
			values = undefined;
			code = null;
			finish(scope, "handover", "the page or desktop changed before sign-in");
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (transition.run("filling", null, scope.id, scope.parentConversationId, scope.childConversationId, "open").changes !== 1) {
			return getForChild(scope.parentConversationId, scope.childConversationId);
		}
		if (row.stage === "totp" && code !== null) {
			recordFill(row, pending.page, [code], [code]);
		} else if (values !== undefined) {
			recordFill(row, pending.page, [values.username, values.password], [values.password]);
		}
		const stillAllowed = (): boolean => signal?.aborted !== true && verifyAuthority(row, pending);
		let result: Awaited<ReturnType<typeof fillAndSubmit>>;
		try {
			if (row.stage === "totp") {
				const binding = pending.page.totpBinding;
				if (binding === undefined || code === null) {
					finish(scope, "handover", "the reviewed one-time code form is no longer available");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				const pageCurrent = await reviewedSigninPageIsCurrent(pending.page);
				if (!pageCurrent || !stillAllowed()) {
					values = undefined;
					code = null;
					finish(scope, "handover", "the page or desktop changed before sign-in");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				result = await fillAndSubmitOneField(pending.page.channel, pending.page.sessionId, binding, code, stillAllowed);
			} else if (values !== undefined) {
				const pageCurrent = await reviewedSigninPageIsCurrent(pending.page);
				if (!pageCurrent || !stillAllowed()) {
					values = undefined;
					finish(scope, "handover", "the page or desktop changed before sign-in");
					return getForChild(scope.parentConversationId, scope.childConversationId);
				}
				result = await fillAndSubmit(pending.page.channel, pending.page.sessionId, pending.page.binding, values, stillAllowed);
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
			let ambiguous: string | null = null;
			for (let attempt = 0; attempt < 60 && totpPage === null; attempt += 1) {
				await sleep(50);
				const reviewed = await reviewSigninTotpPage(pending.page);
				if (reviewed.kind === "reviewed") {
					totpPage = reviewed.page;
				} else if (reviewed.kind === "handover") {
					ambiguous ??= reviewed.reason;
				}
			}
			if (totpPage !== null) {
				pending.page = totpPage;
				if (chosen !== undefined) pending.candidates = [chosen];
				db.query(`UPDATE browser_signin_requests SET state = 'open', stage = 'totp',
					document_url = ?, action_url = ?, frame_id = ?, loader_id = ?,
					username_field = ?, password_field = '', successful_fields_json = ?, candidates_json = ?, reason = NULL
					WHERE id = ? AND state = 'filling'`).run(
					totpPage.documentUrl,
					totpPage.totpBinding?.actionUrl ?? "",
					totpPage.frameId,
					totpPage.loaderId,
					totpPage.totpBinding?.fieldName ?? "",
					"[]",
					chosen === undefined ? row.candidates_json : JSON.stringify([chosen]),
					scope.id,
				);
				log.info("browser sign-in one-time code requested", { request: scope.id });
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
			if (ambiguous !== null) {
				finish(scope, "handover", ambiguous);
				return getForChild(scope.parentConversationId, scope.childConversationId);
			}
		}
		if (input.action === "manual" && input.saveToPass) {
			let saved: "saved" | "failed" = "failed";
			const shareId = deps.shareId();
			if (shareId !== undefined) {
				try {
					saved = await deps.pass.createLogin({
						shareId,
						title: `${originOf(row.document_url)} login`,
						username: input.username,
						password: input.password,
						url: row.document_url,
					}) === null ? "failed" : "saved";
				} catch {
					saved = "failed";
				}
			}
			saveResult.run(saved, scope.id);
			if (saved === "failed") log.warn("browser sign-in succeeded but Pass save failed", { request: scope.id });
		}
		finish(scope, "submitted");
		return getForChild(scope.parentConversationId, scope.childConversationId);
	}

	function status(scope: Scope): BrowserSigninState | null | "other-chat" {
		const row = read(scope);
		return row === null || row === "other-chat" ? row : row.state;
	}

	return {
		request,
		captureGate,
		endTask,
		claimGuard,
		heldBrowser,
		liftLock,
		attention,
		updates,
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
