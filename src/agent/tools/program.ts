import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { log } from "../../log.ts";
import type { ProgramProposal } from "../../program-proposals.ts";
import { PROPOSAL_CHARTER_MAX } from "../../program-proposals.ts";
import { requiresApproval, startProgramOps } from "../../program-ops.ts";
import type {
	EditableProgramPatch,
	ProgramOpResult,
	ProgramOps,
	ProgramStaged,
} from "../../program-ops.ts";
import { appConversationOf } from "../../targets.ts";
import type { ConversationTarget } from "../../targets.ts";
import type { ProgramRun } from "../../program-runs.ts";
import type { Program, ProgramsStore } from "../../programs.ts";
import { localTime } from "../../local-time.ts";

function executionView(run: ProgramRun) {
	return {
		scheduled_for: localTime(run.scheduledFor),
		started_at: localTime(run.startedAt),
		updated_at: localTime(run.updatedAt),
		status: run.status,
		task_outcome: run.outcome ?? "unconfirmed",
		conversation_id: run.conversationId,
		...(run.reason === null ? {} : { reason: run.reason }),
	};
}

function programView(program: Program): Record<string, unknown> {
	return {
		id: program.id,
		name: program.name,
		charter: program.charter,
		cron: program.cron,
		max_lateness_minutes: program.maxLatenessMinutes,
		has_hook: program.hookHash !== null,
		mail_filter: program.mailFilter,
		run_in: program.runMode,
		enabled: program.enabled,
		last_run: program.lastRun === null ? null : localTime(program.lastRun),
		next_run: program.nextRun === null ? null : localTime(program.nextRun),
	};
}

function proposalView(proposal: ProgramProposal): Record<string, unknown> {
	return {
		id: proposal.id,
		kind: proposal.kind,
		...(proposal.targetId !== null ? { program: proposal.targetId } : {}),
		state: proposal.state,
		request: proposal.draft ?? proposal.patch,
		created_at: localTime(proposal.createdAt),
		...(proposal.activatedId !== null ? { activated_program: proposal.activatedId } : {}),
	};
}

export type ProgramToolDeps = {
	programs: ProgramsStore;
	owns?: (target: ConversationTarget) => boolean;
	ownsScheduledRun?: (id: number) => boolean;
	target?: string;
	programRunId?: number | null;
	chatId?: number;
	threadId?: number | null;
	publicUrl: () => string | undefined;
	/** Absent when Telegram is disabled: hook grants still stage through
	 * the shared approval owner, but rotating an existing credential cannot
	 * mutate state before finding out the private lane is gone. */
	sendPrivate?: (text: string) => Promise<void>;
	/** Posts a staged proposal for the operator's decision — throws when the
	 *  approval could not be delivered. The staging turn's abort signal
	 *  fences the posting chunk by chunk; the proposal stays pending either
	 *  way. Absent only on bare listings. */
	requestApproval?(proposal: ProgramProposal, signal?: AbortSignal): Promise<void>;
	now?: () => number;
};

export function makePrivateSender(
	send: (chatId: number, text: string) => Promise<unknown>,
	operatorIds: () => number[],
): (text: string) => Promise<void> {
	return async (text) => {
		let delivered = 0;
		for (const id of operatorIds()) {
			try {
				await send(id, text);
				delivered++;
				log.info("private delivery", { user: id });
			} catch (err) {
				log.warn("private delivery failed", err, {
					user: id,
				});
			}
		}
		if (delivered === 0) {
			throw new Error(
				"couldn't DM the operator — they may need to open a private chat with the bot first",
			);
		}
	};
}

const listSchema = z.object({ action: z.literal("list"), id: z.number().int().positive().optional() });
const createSchema = z.object({
	action: z.literal("create"),
	name: z.string().min(1).max(100),
	charter: z.string().min(1).max(PROPOSAL_CHARTER_MAX),
	cron: z.string().min(5).optional(),
	maxLatenessMinutes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
	hook: z.boolean().optional(),
	mailFilter: z.string().min(1).max(500).optional(),
	runIn: z.enum(["chat", "fresh"]).optional(),
	replaces: z.number().int().positive().optional(),
});
const updateSchema = z.object({
	action: z.literal("update"),
	id: z.number().int().positive(),
	name: z.string().min(1).max(100).optional(),
	charter: z.string().min(1).max(PROPOSAL_CHARTER_MAX).optional(),
	cron: z.string().min(5).nullable().optional(),
	maxLatenessMinutes: z
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.nullable()
		.optional(),
	mailFilter: z.string().min(1).max(500).nullable().optional(),
	runIn: z.enum(["chat", "fresh"]).optional(),
});
const deleteSchema = z.object({ action: z.literal("delete"), id: z.number().int().positive() });
const toggleSchema = z.object({
	action: z.literal("toggle"),
	id: z.number().int().positive(),
	op: z.enum(["enable", "disable"]).optional(),
});
const hookSchema = z.object({
	action: z.literal("hook"),
	id: z.number().int().positive(),
	op: z.enum(["enable", "rotate", "disable"]),
});
const reviewSchema = z.object({ action: z.literal("review"), id: z.number().int().positive() });
const withdrawSchema = z.object({ action: z.literal("withdraw"), id: z.number().int().positive() });
const REPORT_MESSAGE_LIMIT = 4000;
const reportSchema = z.object({
	action: z.literal("report"),
	runId: z.number().int().positive(),
	outcome: z.enum(["done", "no_change", "blocked", "needs_operator"]),
	reason: z.string().trim().min(1).max(500).optional(),
	message: z
		.string()
		.min(1)
		.max(REPORT_MESSAGE_LIMIT)
		.refine((text) => text.trim() !== "", "must not be blank")
		.optional(),
});
const actionSchema = z.discriminatedUnion("action", [
	listSchema,
	reportSchema,
	createSchema,
	updateSchema,
	deleteSchema,
	toggleSchema,
	hookSchema,
	reviewSchema,
	withdrawSchema,
]);

export const programInputSchema = z
	.object({
		action: z.enum(["list", "create", "update", "delete", "toggle", "hook", "review", "withdraw", "report"]),
		runId: reportSchema.shape.runId.optional(),
		outcome: reportSchema.shape.outcome.optional(),
		reason: reportSchema.shape.reason,
		message: reportSchema.shape.message,
		name: createSchema.shape.name.optional(),
		charter: createSchema.shape.charter.optional(),
		cron: updateSchema.shape.cron,
		maxLatenessMinutes: updateSchema.shape.maxLatenessMinutes,
		hook: createSchema.shape.hook,
		mailFilter: updateSchema.shape.mailFilter,
		runIn: updateSchema.shape.runIn,
		id: updateSchema.shape.id.optional(),
		op: hookSchema.shape.op.optional(),
		replaces: createSchema.shape.replaces,
	})
	.strict()
	.superRefine((value, ctx) => {
		const result = actionSchema.safeParse(value);
		if (!result.success)
			for (const issue of result.error.issues) {
				const misplaced = issue.path[0] === "id" && value.id === undefined && value.replaces !== undefined;
				ctx.addIssue({
					code: "custom",
					path: issue.path,
					message: misplaced
						? `${issue.message} — replaces is only for create; put the number in id`
						: issue.message,
				});
			}
	});

export const programTool = (deps: ProgramToolDeps) => {
	const ops = startProgramOps({
		programs: deps.programs,
		...(deps.owns === undefined ? {} : { owns: deps.owns }),
		publicUrl: deps.publicUrl,
		requestApproval: async (proposal, signal) => {
			if (deps.requestApproval === undefined) {
				throw new Error("program approvals are not wired on this surface");
			}
			await deps.requestApproval(proposal, signal);
		},
	});
	return defineTool({
		description:
			"Manage programs. For scheduled work report once with the runId and outcome before finishing. Give a brief reason unless no_change. List with an id for scheduled execution history. A completed turn does not verify task success. Times in results are the operator's local time. A program is standing authority for one concern. Its charter says what it owns: scope, what needs the operator's OK, when to escalate, what not to do, and the steps — write that, not a one-line instruction. A cron is 5 fields (minute hour day month weekday) in server local time; translate the operator's wording into cron yourself (e.g. \"weekdays 8:30\" → \"30 8 * * 1-5\") and confirm the cron with them if ambiguous. Optional maxLatenessMinutes limits how late a scheduled fire may run; omitted means unlimited (fire once on wake). On update, null clears the limit. A late catch-up coalesces missed occurrences into at most one fire based on the latest missed occurrence. The 'hook' action gives a program a secret URL that external services POST to wake it — the URL is sent to the operator privately and never appears in you. A mail filter (Gmail query syntax, e.g. from:bank is:important) wakes the program when new matching mail arrives. In the app, choose runIn by when the operator wants to hear. \"chat\": every run sends a message in this chat, as for a daily digest. A repeating reminder that only posts fixed text is not a program: set it with watch and cron, which needs no approval. \"fresh\" (the default): they only want to hear if something happens, as in \"tell me if the price drops\". Each fresh run gets its own chat and stays silent; they hear only about blocked or needs_operator reports, failures, or a message passed with the report. Telegram programs always run in their chat. Grant-shaped changes are proposals, never self-grants: 'create', any charter text change, adding a trigger kind (a cron where none existed, a new or changed mail filter, a hook on a program that lacks one) all stage a pending proposal: the operator gets a card with an Approve button in this chat, and nothing is active until they approve it. Tell them that in those words. Rescheduling an existing cron, renaming, lateness edits, toggling, deleting, removing a trigger and rotating an existing hook apply directly. To pause or resume a program, use 'toggle' with op \"disable\" or \"enable\"; without op it flips the current state. 'review' re-posts a pending proposal's approval after a delivery failure. To change a new program that is still waiting, create it again with the waiting proposal's id in replaces: the old card is cancelled, so the operator sees one card. 'withdraw' with a proposal's id cancels a waiting request the operator no longer wants.",
		input: programInputSchema,
		policyContext: (raw) => {
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success || deps.target === undefined || appConversationOf(deps.target) === null) {
				return {};
			}
			if (parsed.data.action === "create") return { approvalOnly: true };
			if (parsed.data.action !== "update") return {};
			const current = ops.get(parsed.data.id);
			if (current === null) return {};
			const patch: EditableProgramPatch = {
				...(parsed.data.name === undefined ? {} : { name: parsed.data.name }),
				...(parsed.data.charter === undefined ? {} : { charter: parsed.data.charter }),
				...(parsed.data.cron === undefined ? {} : { cron: parsed.data.cron }),
				...(parsed.data.maxLatenessMinutes === undefined
					? {}
					: { maxLatenessMinutes: parsed.data.maxLatenessMinutes }),
				...(parsed.data.mailFilter === undefined ? {} : { mailFilter: parsed.data.mailFilter }),
				...(parsed.data.runIn === undefined ? {} : { runMode: parsed.data.runIn }),
			};
			return requiresApproval(current, patch) ? { approvalOnly: true } : {};
		},
		execute: async (raw, options) => {
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const where =
					issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
				return {
					error: `invalid arguments — ${where}${issue?.message ?? "does not match any action"}`,
				};
			}
			const input = parsed.data;
			const address =
				deps.target !== undefined
					? { target: deps.target }
					: deps.chatId !== undefined
						? { chatId: deps.chatId, threadId: deps.threadId ?? null }
						: undefined;
			// The staging turn's stop signal fences the approval posting —
			// carried through every staging op below.
			const signal = options?.abortSignal;
			switch (input.action) {
				case "report": {
					if (options?.abortSignal?.aborted || !deps.ownsScheduledRun?.(input.runId)) {
						return { error: "This scheduled run does not belong to the active turn." };
					}
					if (input.outcome !== "no_change" && input.reason === undefined) {
						return { error: "Give a brief reason for this outcome." };
					}
					if (input.message !== undefined) {
						const run = deps.programs.runs.get(input.runId);
						if (run === null || run.conversationId === null) {
							return { error: "The message is for fresh runs only; the report should go without it." };
						}
					}
					if (input.message !== undefined && input.message.length >= REPORT_MESSAGE_LIMIT) {
						log.warn("scheduled message refused at its limit", { runId: input.runId });
						return {
							error: `The message reached the ${REPORT_MESSAGE_LIMIT}-character limit and may be cut off. Nothing was recorded. Report again with a shorter, complete message.`,
						};
					}
					const accepted = deps.programs.runs.report(input.runId, input.outcome, input.reason ?? null, new Date((deps.now ?? Date.now)()), input.message?.trim() ?? null);
					if (!accepted) return { error: "Run already reported, closed, or disabled." };
					log.info("scheduled outcome reported", { runId: input.runId, outcome: input.outcome });
					return { reported: input.outcome, runId: input.runId };
				}
				case "list":
					if (input.id !== undefined) {
						const program = ops.get(input.id);
						if (program === null) return { error: "program not found" };
						return {
							program: programView(program),
							scheduled_executions: deps.programs.runs.recent(program.id).map(executionView),
						};
					}
					return {
						programs: ops.list().map((program) => {
							const run = deps.programs.runs.latest(program.id);
							if (run === null) return programView(program);
							return {
								...programView(program),
								last_scheduled_execution: executionView(run),
							};
						}),
						proposals: ops.pendingProposals().map(proposalView),
					};
				case "create": {
					if (deps.programRunId != null) {
						return {
							error: "Create programs from the operator's chat, not from a scheduled run's chat.",
						};
					}
					if (address === undefined) {
						return {
							error:
								"no destination — this turn has no conversation address",
						};
					}
					const appTarget =
						"target" in address && appConversationOf(address.target) !== null;
					return opResult(
						await ops.create(
							{
								name: input.name,
								charter: input.charter,
								cron: input.cron ?? null,
								maxLatenessMinutes: input.maxLatenessMinutes ?? null,
								hook: input.hook === true,
								mailFilter: input.mailFilter ?? null,
								runMode: input.runIn ?? (appTarget ? "fresh" : "chat"),
							},
							address,
							signal,
							input.replaces,
						),
					);
				}
				case "update": {
					const patch: {
						name?: string;
						charter?: string;
						cron?: string | null;
						maxLatenessMinutes?: number | null;
						mailFilter?: string | null;
						runMode?: "chat" | "fresh";
					} = {};
					if (input.name !== undefined) patch.name = input.name;
					if (input.charter !== undefined) patch.charter = input.charter;
					if (input.cron !== undefined) patch.cron = input.cron;
					if (input.maxLatenessMinutes !== undefined)
						patch.maxLatenessMinutes = input.maxLatenessMinutes;
					if (input.mailFilter !== undefined) patch.mailFilter = input.mailFilter;
					if (input.runIn !== undefined) patch.runMode = input.runIn;
					// No address gate here: direct edits apply without a
					// destination; ops.update refuses only the grant-shaped
					// patches that would have to stage one.
					return opResult(await ops.update(input.id, patch, address, signal));
				}
				case "delete":
					return opResult(ops.remove(input.id));
				case "toggle":
					return opResult(ops.toggle(input.id, input.op === undefined ? undefined : input.op === "enable"));
				case "hook": {
					const before = ops.get(input.id);
					if (
						before !== null &&
						before.hookHash !== null &&
						input.op !== "disable" &&
						deps.sendPrivate === undefined
					) {
						return {
							error:
								"telegram channel is disabled — rotate or reveal the hook from Programs in the app instead",
						};
					}
					if (address === undefined) {
						return { error: "no destination — this turn has no conversation address" };
					}
					const result = await ops.hook(input.id, input.op, address, signal);
					if (result.kind !== "rotated") return opResult(result);
					const current = deps.programs.get(input.id);
					if (current === null) return { error: `no program ${input.id}` };
					const err = await sendHookUrl(deps, current, result.url);
					if (err !== null) {
						return {
							error: `hook rotated but the URL delivery failed: ${err} — run hook/rotate to resend`,
						};
					}
					return { hook: "rotated", url_sent: true };
				}
				case "review": {
					return reviewResult(await ops.review(input.id, signal));
				}
				case "withdraw":
					return withdrawResult(ops.withdraw(input.id));
			}
		},
	});
};

function opResult(result: ProgramOpResult): Record<string, unknown> {
	switch (result.kind) {
		case "program":
			return { program: programView(result.program) };
		case "deleted":
			return { deleted: result.id };
		case "proposal":
			return stagedResult(result);
		case "error":
			return { error: result.message };
		case "rotated":
			throw new Error("hook rotation reached a public tool result");
	}
}

function withdrawResult(result: ReturnType<ProgramOps["withdraw"]>): Record<string, unknown> {
	return result.kind === "error"
		? { error: result.message }
		: { withdrawn: result.id, status: "cancelled before approval: it was never active and its card can no longer be approved" };
}

function reviewResult(result: ProgramOpResult): Record<string, unknown> {
	if (result.kind === "proposal" && result.proposal.state !== "pending") {
		return {
			proposal: proposalView(result.proposal),
			status: `already ${result.proposal.state}`,
		};
	}
	return opResult(result);
}

function stagedResult(result: ProgramStaged): Record<string, unknown> {
	if (!result.posted) return { proposal: proposalView(result.proposal), error: result.error };
	return {
		proposal: proposalView(result.proposal),
		status: "pending approval: the operator has a card with an Approve button in this chat; nothing is active until they approve it",
	};
}

async function sendHookUrl(
	deps: ProgramToolDeps,
	program: Program,
	url: string,
): Promise<string | null> {
	try {
		if (deps.sendPrivate === undefined) return "telegram channel is disabled";
		await deps.sendPrivate(
			`Webhook for program ${program.name}: ${url}\nKeep it secret; rotate via goblin if it leaks.`,
		);
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}
