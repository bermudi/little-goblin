import { z } from "zod";
import { log } from "../../log.ts";
import type { MailApproval } from "../../mail-approval.ts";
import { FAULT_HINTS, localFault, mailboxFault } from "../../mailbox-fault.ts";
import { fenceMailbox, mailboxFilterSchema, mailboxMessageIdSchema, mailboxSummary, uidSchema } from '../../mailbox.ts';
import type { Inbox, MailboxReader } from '../../mailbox.ts';
import type { startMailboxWatcher } from "../../mailbox-watcher.ts";
import type { System1Client } from "../../system1.ts";
import { defineTool } from "../../tool.ts";

const schema = z.strictObject({
	action: z.enum(["search", "read", "watch", "draft", "cancel", "waiting"]),
	filter: mailboxFilterSchema.optional(),
	id: mailboxMessageIdSchema.optional(),
	limit: z.number().int().min(1).max(20).optional(),
	reason: z.string().trim().min(1).max(500).optional(),
	to: z.array(z.email().max(320)).min(1).max(10).optional(),
	cc: z.array(z.email().max(320)).max(10).optional(),
	subject: z.string().max(500).regex(/^[^\r\n\0]*$/).optional(),
	body: z.string().min(1).max(200_000).optional(),
	replaces: z.number().int().positive().optional(),
	draft: z.number().int().positive().optional(),
});

export interface MailboxToolDeps {
	reader(): MailboxReader | null;
	conversationId: string;
	requestDraft: MailApproval["requestDraft"];
	withdrawDraft: MailApproval["withdrawDraft"];
	waitingDrafts: MailApproval["waitingDrafts"];
	addWatch: ReturnType<typeof startMailboxWatcher>["addWatch"];
	gate?: Pick<System1Client, "decide">;
	handoverRoots?(): readonly string[];
}

export function mailboxTool(deps: MailboxToolDeps) {
	return defineTool({
		description: "Use Goblin's dedicated address, not Gmail. search: {filter?: {from?, subject?}, limit?} returns newest inbox headers. read: {id} opens the inline text and headers of an inbox message; use the exact id from search. watch: {filter?: {from?, subject?}, reason} wakes this app chat once when new matching mail arrives; list or cancel it with watch. From and subject filters match substrings; both must match if given. draft: {to, cc?, subject?, body, replaces?} stages a plain-text message from Goblin's address. The queued number in the result is the draft's number. To change a draft that is still waiting, pass that number in replaces: the old draft is cancelled and the new one waits for approval. cancel: {draft} withdraws a waiting draft the operator no longer wants. waiting: {} lists the drafts that still wait, with their numbers. Never guess a number. Only the operator can send by tapping Send on the app card. Never say a draft was sent.",
		input: schema,
		async execute(raw, { abortSignal }) {
			const args = schema.safeParse(raw);
			if (!args.success) return { error: "invalid mailbox arguments" };
			const input = args.data;
			if (input.action === "cancel") {
				if (input.draft === undefined) return { error: "cancel needs the draft number" };
				return deps.withdrawDraft(input.draft, "mailbox", { target: deps.conversationId });
			}
			if (input.action === "waiting") return deps.waitingDrafts("mailbox", { target: deps.conversationId });
			const reader = deps.reader();
			if (reader === null) return { error: "the dedicated mailbox is not configured" };
			if (input.action === "draft") {
				if (input.to === undefined || input.body === undefined) return { error: "draft needs to and body" };
				return deps.requestDraft({
					mailbox: true,
					to: input.to,
					...(input.cc === undefined ? {} : { cc: input.cc }),
					subject: input.subject ?? "",
					body: input.body,
					...(input.replaces === undefined ? {} : { replaces: input.replaces }),
				}, { target: deps.conversationId });
			}
			if (input.action === "watch") {
				if (input.reason === undefined) return { error: "watch needs a reason" };
				return deps.addWatch(reader, {
					conversationId: deps.conversationId,
					filter: input.filter ?? {},
					reason: input.reason,
					...(deps.handoverRoots === undefined ? {} : { handoverRoots: deps.handoverRoots() }),
				}, abortSignal);
			}
			const ref = input.action === "read" ? input.id?.split(":") : undefined;
			const [account, validity, rawUid] = ref ?? [];
			const uid = uidSchema.safeParse(Number(rawUid));
			const stale = { error: "message id is stale or invalid; search again" };
			if (input.action === "read") {
				if (ref === undefined) return { error: "read needs a message id from search" };
				if (account !== reader.id || !uid.success) return stale;
			}
			let inbox: Inbox | undefined;
			let payload: string;
			try {
				inbox = await reader.open(abortSignal);
			const openedInbox = inbox;
				if (input.action === "search") {
					const uids = await inbox.uids(input.filter ?? {});
					const headers = await inbox.headers(uids.slice(-(input.limit ?? 10)));
					headers.sort((a, b) => b.uid - a.uid);
					payload = JSON.stringify(headers.map((item) => mailboxSummary(reader.id, openedInbox.validity, item)), null, 2);
				} else {
					if (validity !== inbox.validity || !uid.success) return stale;
					const result = await inbox.read(uid.data);
					if (result === null) return { error: "message not found in INBOX" };
					payload = `${JSON.stringify(mailboxSummary(reader.id, inbox.validity, result.headers), null, 2)}\n\n${result.text}`;
				}
			} catch (err) {
				const cause = mailboxFault(err);
				log.warn("dedicated mailbox tool could not read INBOX", { action: input.action, cause, ...localFault(err) });
				return { error: `could not read the dedicated inbox: ${FAULT_HINTS[cause]}`, cause };
			} finally {
				inbox?.close();
			}
			const text = await fenceMailbox(payload, deps.gate);
			if (abortSignal?.aborted || deps.reader() !== reader) return { error: "mailbox read was cancelled or the account changed" };
			return { mailbox: reader.address, text };
		},
	});
}
