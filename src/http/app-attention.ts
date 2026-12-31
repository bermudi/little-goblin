// Read-only attention projection over the durable owners. Items point at
// the surface that can resolve them; this module records no second state.

import { sendCheck } from "../mail-approval.ts";
import { listProposedSkills } from '../stateview.ts';
import type { ProposedSkillItem } from '../stateview.ts';
import { appConversationOf } from "../targets.ts";
import { conversationName } from "./operator-memory.ts";
import { changesSummary, programChanges } from "./app-program-diff.ts";
import { NO_STORE } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppAttentionItem, AppAttentionPage, AppAttentionResponse } from "./app-wire.ts";
import { versionedJson } from "./live-version.ts";

// What to do about a failed memory save, from the error text the queue
// stored (a Hindsight status code or a transport failure). Unknown text
// gets the honest generic answer.
function memoryFix(error: string | null): string {
	const text = error ?? "";
	if (/\b40[13]\b|unauthori[sz]ed|forbidden|api key|auth/i.test(text)) {
		return "Memory's model provider rejects its key. Update the key, restart memory, then try again.";
	}
	if (/\b429\b|rate.?limit|quota/i.test(text)) {
		return "The model provider is limiting memory's requests. Wait a while or check the plan, then try again.";
	}
	if (/\b5\d\d\b|ECONN|timed? ?out|fetch failed|unreachable/i.test(text)) {
		return "Memory's server failed or can't be reached. Check that it is running, then try again.";
	}
	return "Check the memory service log for the reason, fix it, then try again.";
}

function pageItem(
	item: Omit<AppAttentionItem, "target"> & { page: AppAttentionPage; skill?: string },
): AppAttentionItem {
	const { page, skill, ...rest } = item;
	return { ...rest, target: skill === undefined ? { kind: "page", page } : { kind: "page", page, skill } };
}

export function proposedSkills(
	deps: Pick<AppChannelDeps, "operator">,
): ProposedSkillItem[] | null {
	const sources = deps.operator?.skillSources;
	return sources === undefined
		? null
		: listProposedSkills(sources.skillsDir, sources.proposedDir);
}

export function attentionBody(
	deps: Pick<AppChannelDeps, "approvals" | "operator" | "asks" | "taskSecrets" | "browserSignins" | "hands">,
	proposed = proposedSkills(deps),
): AppAttentionResponse {
	const items: AppAttentionItem[] = [];
	const unavailable: string[] = [];
	const screens = deps.hands?.screenAttention() ?? [];

	if (deps.asks === undefined) {
		unavailable.push("asks");
	} else {
		for (const ask of deps.asks.openForAttention()) {
			items.push({
				id: `ask:${ask.id}`,
				kind: "ask",
				title: `Asks: ${ask.question}`,
				detail: ask.context ?? (ask.options.length ? ask.options.join(" / ") : "Waiting for your answer"),
				createdAt: ask.createdAt,
				conversationId: ask.conversationId,
				target: { kind: "conversation", conversationId: ask.conversationId },
			});
		}
	}

	for (const request of deps.taskSecrets?.attention() ?? []) {
		items.push({
			id: `task-secret:${request.id}`,
			kind: "task-secret",
			title: `API key: ${request.name}`,
			detail: request.state === "saving" ? "Saving to Proton Pass" :
				request.state === "uncertain" ? "Check Proton Pass for this item" : "Waiting for a private key submission",
			createdAt: request.created_at,
			conversationId: request.conversation_id,
			target: { kind: "conversation", conversationId: request.conversation_id },
		});
	}
	for (const request of deps.browserSignins?.attention() ?? []) {
		items.push({
			id: `browser-signin:${request.id}`,
			kind: "browser-signin",
			title: "Browser sign-in",
			detail: request.state === "filling" ? "Signing in" :
				request.state === "uncertain" ? "Sign-in result needs review" : "Waiting for a private sign-in choice",
			createdAt: request.createdAt,
			conversationId: request.parentConversationId,
			childConversationId: request.childConversationId,
			desktop: request.desktop,
			target: { kind: "conversation", conversationId: request.parentConversationId },
		});
	}
	for (const screen of screens) {
		if (screen.state !== "asking") continue;
		items.push({
			id: `hand-screen:${screen.sessionId}`,
			kind: "hand-screen",
			title: `Goblin wants to use the screen of ${screen.handName}`,
			detail: screen.reason,
			createdAt: screen.createdAt,
			conversationId: screen.conversationId,
			target: { kind: "conversation", conversationId: screen.conversationId },
		});
	}

	if (deps.approvals === undefined) {
		unavailable.push("approvals");
	} else {
		for (const proposal of deps.approvals.bot?.pending() ?? []) {
			items.push({
				id: `bot-approval:${proposal.id}`,
				kind: "bot-approval",
				title: `New bot — ${proposal.name}`,
				detail: "needs approval",
				createdAt: proposal.createdAt,
				conversationId: proposal.conversationId,
				target: { kind: "conversation", conversationId: proposal.conversationId },
			});
		}
		for (const proposal of deps.approvals.program.pending()) {
			const candidate = deps.approvals.program.candidate(proposal);
			const base = deps.approvals.program.base(proposal);
			items.push(
				pageItem({
					id: `program-approval:${proposal.id}`,
					kind: "program-approval",
					title:
						proposal.kind === "create"
							? `New program — ${candidate?.name ?? proposal.draft?.name ?? `#${proposal.id}`}`
							: `Program update — ${candidate?.name ?? `program ${proposal.targetId ?? proposal.id}`}`,
					detail:
						proposal.kind === "create"
							? "standing authority needs approval"
							: candidate !== null && base !== null
								? `needs approval — ${changesSummary(programChanges(base, candidate))}`
								: "standing-authority update needs approval",
					createdAt: proposal.createdAt,
					conversationId: appConversationOf(proposal.target),
					page: "programs",
				}),
			);
		}
		for (const draft of deps.approvals.mail.pending()) {
			items.push(
				pageItem({
					id: `mail-approval:${draft.id}`,
					kind: "mail-approval",
					title: draft.subject === "" ? `Mail draft #${draft.id}` : draft.subject,
					detail:
						draft.status === "sending"
							? `send outcome unresolved — ${sendCheck(draft, "unresolved")} — to ${draft.to.join(", ")}`
							: `send approval — to ${draft.to.join(", ")}`,
					createdAt: draft.createdAt,
					conversationId: appConversationOf(draft.target),
					page: "programs",
				}),
			);
		}
		for (const request of deps.approvals.action?.pending() ?? []) {
			items.push({
				id: `action-approval:${request.id}`,
				kind: "action-approval",
				title: `Action approval — ${request.tool}`,
				detail: "waiting for your approval in the app",
				createdAt: request.createdAt,
				conversationId: request.conversationId,
				target: { kind: "conversation", conversationId: request.conversationId },
			});
		}
	}

	const memory = deps.operator?.memory;
	if (memory === undefined) {
		unavailable.push("memory");
	} else {
		// The same durable states the Telegram notices ride: an open
		// outage row means the retain queue cannot drain; a failed last
		// recall means turns proceed without memory. Read-only — each
		// clears on its own when the service is healthy again.
		const outage = memory.outage?.() ?? null;
		if (outage !== null) {
			const counts = memory.counts();
			const queued = counts.pending + counts.submitted;
			items.push(
				pageItem({
					id: "memory-outage",
					kind: "memory-outage",
					title: "Memory can't reach its service",
					detail: `${queued} exchange${queued === 1 ? "" : "s"} queued locally, nothing lost — saves keep retrying on their own.`,
					createdAt: new Date(outage.startedAt).toISOString(),
					conversationId: null,
					page: "memory",
				}),
			);
		}
		if (memory.lastRecallOk() === false) {
			items.push(
				pageItem({
					id: "memory-recall",
					kind: "memory-recall",
					title: "Memory can't recall",
					detail:
						"The last recall failed — turns run without long-term memory until one succeeds.",
					createdAt: memory.lastRecallAt(),
					conversationId: null,
					page: "memory",
				}),
			);
		}
		const { queue, client } = memory;
		if (queue !== undefined && client !== undefined) {
			// One card per cause, not per exchange: the operator decides
			// about a failure, and its count comes from the whole queue.
			for (const cause of queue.blockedSummary(client.target).byCause) {
				items.push(
					pageItem({
						id: `memory-blocked:${cause.error ?? ""}`,
						kind: "memory-blocked",
						title:
							cause.count === 1
								? "Memory can't save 1 exchange"
								: `Memory can't save ${cause.count} exchanges`,
						detail: cause.error ?? "Saving failed; no error was recorded.",
						createdAt: cause.since,
						conversationId: null,
						page: "memory",
						memory: {
							error: cause.error,
							count: cause.count,
							conversations: cause.conversations.map((c) => ({
								...c,
								name: conversationName(memory, c.conversationId),
							})),
							fix: memoryFix(cause.error),
						},
					}),
				);
			}
		}
	}

	if (proposed === null) {
		unavailable.push("skills");
	} else {
		for (const skill of proposed) {
			const diff = skill.diff;
			const counts = (["changed", "added", "removed"] as const)
				.map((status) => [status, (diff?.files ?? []).filter((f) => f.status === status).length] as const)
				.filter(([, n]) => n > 0)
				.map(([status, n]) => `${n} ${status}`);
			items.push(
				pageItem({
					id: `skill-proposal:${skill.name}`,
					kind: "skill-proposal",
					title:
						diff === null
							? `Unreadable skill proposal — ${skill.name}`
							: diff.kind === "update"
								? `Skill update — ${skill.name}`
								: `New skill — ${skill.name}`,
					detail:
						diff === null
							? skill.unreadable
							: diff.kind === "update"
								? `${counts.length === 0 ? "no file differs from the installed copy" : counts.join(", ")} — review the diff, then install or discard`
								: `${skill.files.length} ${skill.files.length === 1 ? "file" : "files"} — review, then install or discard`,
					createdAt: skill.updatedAt,
					conversationId: null,
					page: "skills",
					skill: skill.name,
				}),
			);
		}
	}

	const delegations = deps.operator?.delegations;
	if (delegations == null) {
		unavailable.push("delegations");
	} else {
		for (const delegation of delegations.list()) {
			if (delegation.status !== "needs_input") continue;
			items.push({
				id: `delegation-input:${delegation.id}`,
				kind: "delegation-input",
				title: `Delegation needs input — ${delegation.name}`,
				detail: delegation.task,
				createdAt: delegation.promptedAt,
				conversationId: delegation.appConversation,
				target:
					delegation.appConversation === null
						? { kind: "page", page: "delegations" }
						: { kind: "conversation", conversationId: delegation.appConversation },
			});
		}
	}

	items.sort((a, b) => {
		const at = a.createdAt === null ? "" : a.createdAt;
		const bt = b.createdAt === null ? "" : b.createdAt;
		return at.localeCompare(bt) || a.id.localeCompare(b.id);
	});
	return { items, unavailable, ...(screens.length > 0 ? { screens } : {}) };
}

export async function handleAttentionRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	if (url.pathname !== "/api/app/attention") return null;
	if (req.method !== "GET") {
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}
	return versionedJson(attentionBody(deps));
}
