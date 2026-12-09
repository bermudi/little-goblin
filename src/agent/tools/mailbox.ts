import { z } from "zod";
import { log } from "../../log.ts";
import type { MailApproval } from "../../mail-approval.ts";
import {
	fenceMailbox, mailboxFilterSchema, mailboxMessageIdSchema, mailboxSummary, uidSchema, type Inbox, type MailboxReader,
} from "../../mailbox.ts";
import type { System1Client } from "../../system1.ts";
import { defineTool } from "../../tool.ts";
import type { Watches } from "../../watches.ts";

const schema = z.strictObject({
	action: z.enum(["search", "read", "watch", "draft"]),
	filter: mailboxFilterSchema.optional(),
	id: mailboxMessageIdSchema.optional(),
	limit: z.number().int().min(1).max(20).optional(),
	reason: z.string().trim().min(1).max(500).optional(),
	to: z.array(z.email().max(320)).min(1).max(10).optional(),
	cc: z.array(z.email().max(320)).max(10).optional(),
	subject: z.string().max(500).regex(/^[^\r\n\0]*$/).optional(),
	body: z.string().min(1).max(200_000).optional(),
});

export interface MailboxToolDeps {
	reader(): MailboxReader | null;
	conversationId: string;
	requestDraft: MailApproval["requestDraft"];
	watches: Watches;
	gate?: Pick<System1Client, "decide">;
}

export function mailboxTool(deps: MailboxToolDeps) {
	return defineTool({
		description: "Use Goblin's dedicated address, not Gmail. search: {filter?: {from?, subject?}, limit?} returns newest inbox headers. read: {id} opens the inline text and headers of an inbox message; use the exact id from search. watch: {filter?: {from?, subject?}, reason} wakes this app chat once when new matching mail arrives; list or cancel it with watch. From and subject filters match substrings; both must match if given. draft: {to, cc?, subject?, body} stages a plain-text message from Goblin's address. Only the operator can send by tapping Send on the app card. Never say a draft was sent.",
		input: schema,
		async execute(raw, { abortSignal }) {
			const args = schema.safeParse(raw);
			if (!args.success) return { error: "invalid mailbox arguments" };
			const input = args.data;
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
				}, { target: deps.conversationId });
			}
			if (input.action === "watch") {
				if (input.reason === undefined) return { error: "watch needs a reason" };
				const watch = deps.watches.add({
					conversationId: deps.conversationId,
					target: { kind: "mailbox", mailbox: reader.address, mailboxId: reader.id, filter: input.filter ?? {} },
					reason: input.reason,
					baseline: null,
				});
				return { id: watch.id, mailbox: reader.address, state: watch.state };
			}
			if (input.action === "read" && input.id === undefined) return { error: "read needs a message id from search" };
			let inbox: Inbox | undefined;
			let payload: string;
			try {
				inbox = await reader.open(abortSignal);
				if (input.action === "search") {
					const uids = await inbox.uids(input.filter ?? {});
					const headers = await inbox.headers(uids.slice(-(input.limit ?? 10)));
					headers.sort((a, b) => b.uid - a.uid);
					payload = JSON.stringify(headers.map((item) => mailboxSummary(inbox!.validity, item)), null, 2);
				} else {
					const [validity, rawUid] = input.id!.split(":");
					const uid = uidSchema.safeParse(Number(rawUid));
					if (validity !== inbox.validity || !uid.success) return { error: "message id is stale or invalid; search again" };
					const result = await inbox.read(uid.data);
					if (result === null) return { error: "message not found in INBOX" };
					payload = `${JSON.stringify(mailboxSummary(inbox.validity, result.headers), null, 2)}\n\n${result.text}`;
				}
			} catch {
				log.warn("dedicated mailbox tool could not read INBOX", { action: input.action });
				return { error: "could not read the dedicated inbox; check its settings and connection" };
			} finally {
				inbox?.close();
			}
			const text = await fenceMailbox(payload, deps.gate);
			if (abortSignal?.aborted || deps.reader() !== reader) return { error: "mailbox read was cancelled or the account changed" };
			return { mailbox: reader.address, text };
		},
	});
}
