import { z } from "zod";
import { matchGroup } from "../match-group.ts";
import { describeMailDecision, sendCheck } from "../mail-approval.ts";
import { mailDraftVersion } from "../mail-outbox.ts";
import { gmailMailChoice } from "../mail-mcp.ts";
import { refusalText } from "../program-approval.ts";
import { APP_ACTOR } from "../targets.ts";
import { BOT_NAME_TAKEN, BotNameTakenError } from "../bots.ts";
import { log } from "../log.ts";
import { programChanges } from "./app-program-diff.ts";
import { NO_STORE, parsedJson } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppActionDecisionResponse, AppApprovalDecisionResponse, AppApprovalsResponse, AppMailApprovalDetail, AppMailDecisionResponse, AppProgramProposal } from "./app-wire.ts";
import type { OutboxEntry } from "../mail-outbox.ts";
import type { ProgramProposal } from "../program-proposals.ts";
import type { ProgramApproval } from "../program-approval.ts";
import { versionedJson } from "./live-version.ts";
import { noticeMessage } from "../app-approvals.ts";
import { parsePublicLookupArgs } from "../public-brief.ts";

const programDecisionBody = z.object({
	action: z.enum(["approve", "reject"]),
});

const mailDecisionBody = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("send"), draftVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
	z.strictObject({ action: z.literal("cancel") }),
	z.strictObject({ action: z.literal("answer"), formId: z.uuid(), choice: gmailMailChoice }),
]);
const botDecisionBody = z.strictObject({ action: z.enum(["approve", "decline"]) });
const actionDecisionBody = z.strictObject({
	action: z.enum(["approve", "decline"]),
	key: z.uuid().optional(),
	brief: z.string().optional(),
});

const askCloseBody = z.object({ by: z.enum(["tap", "dismiss"]) }).strict();

function approvalUnavailable(): Response {
	return Response.json(
		{ error: "approvals are not configured" },
		{ status: 503, headers: NO_STORE },
	);
}

const approvalIdSchema = z
	.string()
	.regex(/^\d+$/)
	.transform(Number)
	.pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));

function approvalId(text: string): number | null {
	const parsed = approvalIdSchema.safeParse(text);
	return parsed.success ? parsed.data : null;
}

function badId(): Response {
	return Response.json({ error: "bad id" }, { status: 400, headers: NO_STORE });
}

function programView(
	owner: Pick<ProgramApproval, "base" | "candidate">,
	proposal: ProgramProposal,
): AppProgramProposal {
	const candidate = owner.candidate(proposal);
	const base = owner.base(proposal);
	return {
		id: proposal.id,
		kind: proposal.kind,
		targetId: proposal.targetId,
		target: proposal.target,
		state: proposal.state,
		createdAt: proposal.createdAt,
		decidedAt: proposal.decidedAt,
		decidedBy: proposal.decidedBy,
		activatedId: proposal.activatedId,
		candidate,
		changes: candidate !== null && base !== null ? programChanges(base, candidate) : null,
	};
}

function mailView(row: OutboxEntry) {
	return {
		id: row.id,
		...(row.sender === null ? {} : { from: row.sender.address, draftVersion: mailDraftVersion(row) }),
		...(row.status === "sending" ? { sendCheck: sendCheck(row, "unresolved") } : {}),
		to: row.to,
		cc: row.cc,
		subject: row.subject,
		replyToId: row.replyToId,
		target: row.target,
		status: row.status,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		decidedAt: row.decidedAt,
		decidedBy: row.decidedBy,
		sentId: row.sentId,
	};
}

function mailDetail(row: OutboxEntry): AppMailApprovalDetail {
	return mailView(row);
}

export function approvalsBody(
	deps: Pick<AppChannelDeps, "approvals" | "store">,
): AppApprovalsResponse | null {
	if (deps.approvals === undefined) return null;
	const owner = deps.approvals.program;
	return {
		programs: owner.pending().map((proposal) => programView(owner, proposal)),
		mail: deps.approvals.mail.pending().map((row) => ({ ...mailView(row), body: row.body })),
		bots: deps.approvals.bot?.pending() ?? [],
		actions: deps.approvals.action?.pending().map((request) => ({
			id: request.id,
			conversationId: request.conversationId,
			conversationTitle: deps.store.get(request.conversationId)?.title ?? null,
			tool: request.tool,
			args: request.args,
			target: request.target,
			origins: request.origins,
			key: request.key,
			state: request.state,
			createdAt: request.createdAt,
		})) ?? [],
		workingActions: deps.approvals.action?.workingIds() ?? [],
		serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
	};
}

export async function handleApprovalsRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	const path = url.pathname;

	if (path === "/api/app/approvals") {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const body = approvalsBody(deps);
		if (body === null) return approvalUnavailable();
		return versionedJson(body);
	}

	const askCloseMatch = path.match(/^\/api\/app\/asks\/([^/]+)\/close$/);
	if (askCloseMatch !== null) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.asks === undefined) {
			return Response.json({ error: "asks are not configured" }, { status: 503, headers: NO_STORE });
		}
		const idText = matchGroup(askCloseMatch, 1);
		if (!/^\d+$/.test(idText) || !Number.isSafeInteger(Number(idText)) || Number(idText) < 1) {
			return Response.json({ error: "bad id" }, { status: 400, headers: NO_STORE });
		}
		const mediaType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
		if (mediaType !== "application/json") {
			return Response.json({ error: "expected application/json" }, { status: 415, headers: NO_STORE });
		}
		let input: unknown;
		try {
			input = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = askCloseBody.safeParse(input);
		if (!parsed.success) return Response.json({ error: "bad body" }, { status: 400, headers: NO_STORE });
		const id = Number(idText);
		const outcome = deps.asks.close(id, parsed.data.by);
		if (outcome === "missing") {
			return Response.json({ error: "question not found" }, { status: 404, headers: NO_STORE });
		}
		if (outcome === "out-of-scope") {
			return Response.json({ error: "question is outside this chat" }, { status: 404, headers: NO_STORE });
		}
		log.info("ask closed from app card", { ask: id, by: parsed.data.by, outcome });
		return Response.json({ ok: true, closed: outcome === "closed" }, { headers: NO_STORE });
	}

	const programApprovalMatch = path.match(/^\/api\/app\/approvals\/program\/([^/]+)$/);
	if (programApprovalMatch) {
		if (req.method !== "POST" && req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.approvals === undefined) return approvalUnavailable();
		const id = approvalId(programApprovalMatch[1] ?? "");
		if (id === null) return badId();
		if (req.method === "GET") {
			const proposal = deps.approvals.program.get(id);
			if (proposal === null) {
				return Response.json({ error: "program proposal not found" }, { status: 404, headers: NO_STORE });
			}
			return Response.json(programView(deps.approvals.program, proposal), { headers: NO_STORE });
		}
		const body = await parsedJson(req, programDecisionBody);
		if (body instanceof Response) return body;
		const outcome = await deps.approvals.program.decide(
			id,
			body.action,
			APP_ACTOR,
		);
		const response: AppApprovalDecisionResponse =
			outcome.kind === "activated"
				? {
						status: "activated",
						message: `program "${outcome.program.name}" is active`,
						programId: outcome.program.id,
						...(outcome.hookUrl !== undefined ? { hookUrl: outcome.hookUrl } : {}),
					}
				: outcome.kind === "rejected"
					? { status: "rejected", message: "proposal rejected — nothing was granted" }
					: outcome.kind === "needs-public-url"
						? {
								status: "needs-public-url",
								message:
									"publicUrl isn't set — add it to goblin.json5 and restart Goblin, then approve again; the proposal stays pending",
							}
						: {
								status: "refused",
								message: refusalText(outcome.refusal),
							};
		return Response.json(response, {
			status: outcome.kind === "needs-public-url" ? 422 : 200,
			headers: NO_STORE,
		});
	}

	const mailApprovalMatch = path.match(/^\/api\/app\/approvals\/mail\/([^/]+)$/);
	if (mailApprovalMatch) {
		if (req.method !== "POST" && req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.approvals === undefined) return approvalUnavailable();
		const id = approvalId(mailApprovalMatch[1] ?? "");
		if (id === null) return badId();
		if (req.method === "GET") {
			const row = deps.approvals.mail.get(id);
			if (row === null) {
				return Response.json({ error: "mail draft not found" }, { status: 404, headers: NO_STORE });
			}
			return Response.json(mailDetail(row), { headers: NO_STORE });
		}
		const body = await parsedJson(req, mailDecisionBody);
		if (body instanceof Response) return body;
		const outcome = await deps.approvals.mail.decide(
			id,
			body.action === "answer" ? { formId: body.formId, choice: body.choice } : body.action,
			APP_ACTOR,
			body.action === "send" && body.draftVersion !== undefined ? { draftVersion: body.draftVersion } : undefined,
		);
		const message = outcome.kind === "retry" ? outcome.message : describeMailDecision(outcome);
		const response: AppMailDecisionResponse = outcome.kind === "form"
			? { status: "form", message, formId: outcome.formId, form: outcome.form }
			: { status: outcome.kind, message };
		return Response.json(response, { headers: NO_STORE });
	}

	const botApprovalMatch = path.match(/^\/api\/app\/approvals\/bot\/([^/]+)$/);
	if (botApprovalMatch !== null) {
		if (req.method !== "POST" && req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const botApprovals = deps.approvals?.bot;
		if (botApprovals === undefined) return approvalUnavailable();
		const id = approvalId(botApprovalMatch[1] ?? "");
		if (id === null) return badId();
		if (req.method === "GET") {
			const proposal = botApprovals.get(id);
			if (proposal === null) {
				return Response.json({ error: "bot proposal not found" }, { status: 404, headers: NO_STORE });
			}
			return Response.json(proposal, { headers: NO_STORE });
		}
		const body = await parsedJson(req, botDecisionBody);
		if (body instanceof Response) return body;
		let outcome: ReturnType<typeof botApprovals.approve> | ReturnType<typeof botApprovals.decline>;
		try {
			outcome = body.action === "approve"
				? botApprovals.approve(id)
				: botApprovals.decline(id);
		} catch (err) {
			if (!(err instanceof BotNameTakenError)) throw err;
			log.info("app bot proposal decision refused", { proposal: id, action: body.action, reason: "name-taken" });
			return Response.json({ error: BOT_NAME_TAKEN }, { status: 409, headers: NO_STORE });
		}
		if (outcome.kind === "approved" || outcome.kind === "declined") {
			deps.runtime.emitConversationHistory(outcome.proposal.conversationId);
		}
		log.info("app bot proposal decision", { proposal: id, action: body.action, outcome: outcome.kind });
		const response: AppApprovalDecisionResponse =
			outcome.kind === "approved"
				? { status: "activated", message: `Bot "${outcome.proposal.name}" was created.` }
				: outcome.kind === "declined"
					? { status: "rejected", message: `Bot proposal "${outcome.proposal.name}" was declined.` }
					: outcome.kind === "settled"
						? { status: "settled", message: `Bot proposal "${outcome.proposal.name}" was already decided.` }
						: { status: "gone", message: "Bot proposal not found." };
		return Response.json(response, { headers: NO_STORE });
	}

	const actionApprovalMatch = path.match(/^\/api\/app\/approvals\/action\/([^/]+)$/);
	if (actionApprovalMatch !== null) {
		if (req.method !== "POST" && req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.approvals?.action === undefined) return approvalUnavailable();
		const id = approvalId(actionApprovalMatch[1] ?? "");
		if (id === null) return badId();
		if (req.method === "GET") {
			const request = deps.approvals.action.get(id);
			if (request === null || deps.store.get(request.conversationId) === null) {
				return Response.json({ error: "action request not found" }, { status: 404, headers: NO_STORE });
			}
			return Response.json({
				id: request.id,
				conversationId: request.conversationId,
				conversationTitle: deps.store.get(request.conversationId)?.title ?? null,
				tool: request.tool,
				args: request.args,
				target: request.target,
				origins: request.origins,
				key: request.key,
				state: request.state,
				createdAt: request.createdAt,
				...(request.outcome === null ? {} : { outcome: request.outcome }),
			}, { headers: NO_STORE });
		}
		const mediaType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
		if (mediaType !== "application/json") {
			return Response.json({ error: "expected application/json" }, { status: 415, headers: NO_STORE });
		}
		let input: unknown;
		try {
			input = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = actionDecisionBody.safeParse(input);
		if (!parsed.success) return Response.json({ error: "bad body" }, { status: 400, headers: NO_STORE });
		const mismatch = (): Response =>
			Response.json({ status: "mismatch" } satisfies AppActionDecisionResponse, { status: 409, headers: NO_STORE });
		const bound = deps.approvals.action.get(id);
		if (bound !== null) {
			if (bound.tool === "public_lookup") {
				const args = parsePublicLookupArgs(bound.args);
				const keyBound = parsed.data.key !== undefined && bound.key !== null && parsed.data.key === bound.key;
				if (!args.ok) {
					if (parsed.data.action !== "decline" || !keyBound) return mismatch();
				} else if (
					parsed.data.brief === undefined ||
					!keyBound ||
					args.brief !== parsed.data.brief
				) return mismatch();
			} else if (
				parsed.data.brief !== undefined ||
				(parsed.data.key !== undefined && parsed.data.key !== bound.key)
			) {
				return mismatch();
			}
		}
		if (parsed.data.action === "decline") {
			const current = deps.approvals.action.get(id);
			if (current === null || deps.store.get(current.conversationId) === null) {
				return Response.json({ status: "gone" } satisfies AppActionDecisionResponse, { headers: NO_STORE });
			}
			const request = deps.approvals.action.decline(id, APP_ACTOR, parsed.data.key);
			if (request === null) {
				if (parsed.data.key !== undefined) {
					const now = deps.approvals.action.get(id);
					if (now !== null && now.key !== parsed.data.key) return mismatch();
				}
				return Response.json({
					status: deps.store.get(current.conversationId) === null ? "gone" : "settled",
				} satisfies AppActionDecisionResponse, { headers: NO_STORE });
			}
			try {
				deps.store.append(request.conversationId, [noticeMessage(`Declined: action ${id} (${request.tool}) did not run.`)]);
				deps.runtime.emitConversationHistory(request.conversationId);
			} catch (err) {
				log.warn("action request notice failed", err, { request: id, conversation: request.conversationId, tool: request.tool });
			}
			log.info("action request state changed", { request: id, conversation: request.conversationId, tool: request.tool, state: "declined", actor: APP_ACTOR });
			return Response.json({ status: "declined" } satisfies AppActionDecisionResponse, { headers: NO_STORE });
		}
		const status = await deps.runtime.runActionRequest(id, APP_ACTOR, parsed.data.key);
		if (status === "restarting") {
			return Response.json(
				{ error: "Goblin is restarting — approve it again in a moment" },
				{ status: 503, headers: NO_STORE },
			);
		}
		const request = deps.approvals.action.get(id);
		if (status === "gone" || request === null || deps.store.get(request.conversationId) === null) {
			return Response.json({ status: "gone" } satisfies AppActionDecisionResponse, { headers: NO_STORE });
		}
		if (status === "settled" && parsed.data.key !== undefined && request.key !== parsed.data.key) return mismatch();
		const responseStatus: AppActionDecisionResponse["status"] =
			status === "settled"
				? "settled"
				: request.state === "done" || request.state === "failed" || request.state === "uncertain" || request.state === "expired"
					? request.state
					: "settled";
		const response: AppActionDecisionResponse = {
			status: responseStatus,
			...(responseStatus === "done" && request.outcome !== null ? { outcome: request.outcome } : {}),
		};
		return Response.json(response, { headers: NO_STORE });
	}

	return null;
}
