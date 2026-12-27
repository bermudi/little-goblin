import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { log } from "../../log.ts";
import { channelOf } from "../../conversation-address.ts";
import { ReminderRefusal } from "../../reminders.ts";
import type { Reminder, Reminders } from "../../reminders.ts";
import { localTime } from "../../local-time.ts";
import type { PrSnapshot, Watch, Watches, WatchTarget } from "../../watches.ts";
import { threadCursor } from "../../watch-observer.ts";
import type { T3ShowResult } from "../../t3.ts";

const MAX_AHEAD_MS = 5 * 366 * 24 * 60 * 60 * 1000;

const schema = z.object({
	action: z.enum(["add", "list", "cancel"]),
	thread: z.string().min(1).optional(),
	pr: z.object({ repository: z.string().min(1), number: z.number().int().positive() }).strict().optional(),
	at: z.string().datetime({ offset: true }).optional(),
	cron: z.string().min(1).max(100).optional(),
	from: z.string().datetime({ offset: true }).optional(),
	until: z.string().datetime({ offset: true }).optional(),
	everyDays: z.number().int().min(2).max(366).optional(),
	everyWeeks: z.number().int().min(2).max(52).optional(),
	reason: z.string().min(1).max(500).optional(),
	id: z.number().int().positive().optional(),
}).strict().superRefine((input, ctx) => {
	if (input.action === "add") {
		const count = Number(input.thread !== undefined) + Number(input.pr !== undefined) + Number(input.at !== undefined) + Number(input.cron !== undefined);
		if (count !== 1) ctx.addIssue({ code: "custom", message: "add needs exactly one target: thread, pr, at, or cron" });
		for (const key of ["from", "until", "everyDays", "everyWeeks"] as const) {
			if (input[key] !== undefined && input.cron === undefined) ctx.addIssue({ code: "custom", path: [key], message: `${key} only goes with cron` });
		}
		if (input.everyDays !== undefined && input.everyWeeks !== undefined) {
			ctx.addIssue({ code: "custom", path: ["everyWeeks"], message: "give everyDays or everyWeeks, not both" });
		}
		if (input.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "add needs a reason" });
	} else if (input.action === "cancel" && input.id === undefined) {
		ctx.addIssue({ code: "custom", path: ["id"], message: "cancel needs an id" });
	}
});

export interface WatchToolDeps {
	watches: Watches;
	reminders: Reminders;
	conversationId: string;
	writtenIn?: string;
	showThread(thread: string, messages: number): Promise<T3ShowResult | null>;
	readPr(repository: string, number: number): Promise<PrSnapshot>;
	now(): Date;
	handoverRoots?(): readonly string[];
	onlyOwnMade?(): boolean;
	made?: Set<number>;
}

function reminderItem(reminder: Reminder) {
	return {
		id: reminder.id,
		conversationId: reminder.conversationId,
		reason: reminder.text,
		state: reminder.state,
		createdAt: localTime(reminder.createdAt),
		target: cronTarget(reminder),
		nextFire: localTime(reminder.nextFire),
	};
}

function cronTarget(reminder: Reminder) {
	return {
		kind: "cron",
		cron: reminder.cron,
		...(reminder.everyDays === null ? {} : { everyDays: reminder.everyDays }),
		...(reminder.everyWeeks === null ? {} : { everyWeeks: reminder.everyWeeks }),
		until: reminder.until === null ? null : localTime(reminder.until),
	};
}

function watchItem(watch: Watch) {
	const { firedAt: _fired, cancelledAt: _cancelled, ...item } = watch;
	const createdAt = localTime(watch.createdAt);
	if (watch.target.kind !== "time") return { ...item, createdAt };
	const { baseline: _baseline, ...rest } = item;
	return { ...rest, createdAt, target: { kind: "time", at: localTime(watch.target.at) } };
}

export function watchTool(deps: WatchToolDeps) {
	const made = deps.made ?? new Set<number>();
	const reaches = (id: number): boolean => deps.onlyOwnMade?.() !== true || made.has(id);
	return defineTool({
		description: "Reminders, one-time or repeating, live here and need no approval. Anything that must look something up or do work each time is a program. Asked what is scheduled or which reminders exist, list both. Targets: a T3 Code thread (when its current run ends, it waits for input, or it is gone), a GitHub PR (when it merges or closes, or its checks finish with a different result), a time, or cron (app chats only: every time it matches, Goblin posts reason as the reminder with no model turn, so reason is the exact text the operator reads; cron is 5 fields in the operator's local time, with L as the day for the last day of the month, at most every 15 minutes; optional from is a start time and until an end time; for every other Friday or every 3 days, cron gives the weekday or the hour and everyWeeks: 2 or everyDays: 3 keeps only those weeks or days, counted from the first reminder; to pause one until a day, cancel it and add it again with from; to skip only some days, such as this weekend, cancel it and add it twice, once with until before those days and once with from after them). A cron reminder only posts its text. Other watches fire once, then end; the wake arrives as a [watch #id fired] message with your reason and what changed. Read the details yourself (t3 thread show, gh pr view). Times in results are already the operator's local time: say them as they are, without a time zone. Actions — add {thread | pr {repository, number} | at | cron [from, until, everyDays | everyWeeks], reason}; list {}; cancel {id}.",
		input: schema,
		execute: async (input, options) => {
			const parsed = schema.parse(input);
			if (parsed.action === "list") {
				const watches = deps.watches.forConversation(deps.conversationId).filter((watch) => reaches(watch.id));
				const reminders = deps.reminders.forConversation(deps.conversationId).filter((reminder) => reaches(reminder.id));
				const elsewhere = deps.watches.active().length + deps.reminders.active().length - watches.length - reminders.length;
				const listed = [...watches.map(watchItem), ...reminders.map(reminderItem)].sort((a, b) => a.id - b.id);
				return { watches: listed, ...(elsewhere > 0 ? { set_in_other_chats: elsewhere } : {}) };
			}
			if (parsed.action === "cancel") {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine rejects a cancel without an id at parse time above
				const id = parsed.id!;
				const cancelled = reaches(id) && (deps.watches.cancel(id, deps.conversationId) || deps.reminders.cancel(id, deps.conversationId));
				return cancelled ? { cancelled: id } : { error: "active watch not found in this conversation" };
			}
			if (parsed.cron !== undefined) {
				if (channelOf(deps.conversationId) !== "app") {
					return { error: "Repeating reminders work in the app only. In this chat, use a program for a repeating schedule." };
				}
				try {
					// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine rejects an add without a reason at parse time above
					const reminder = deps.reminders.add({ conversationId: deps.conversationId, writtenIn: deps.writtenIn ?? deps.conversationId, cron: parsed.cron, text: parsed.reason!, from: parsed.from ?? null, until: parsed.until ?? null, everyDays: parsed.everyDays ?? null, everyWeeks: parsed.everyWeeks ?? null });
					made.add(reminder.id);
					return { id: reminder.id, target: cronTarget(reminder), nextFire: localTime(reminder.nextFire) };
				} catch (err) {
					if (err instanceof ReminderRefusal) return { error: err.message };
					throw err;
				}
			}
			let target: WatchTarget;
			let baseline: unknown;
			try {
				if (parsed.thread !== undefined) {
					const show = await deps.showThread(parsed.thread, 1);
					if (show === null) return { error: `T3 thread ${parsed.thread} is gone` };
					target = { kind: "thread", thread: parsed.thread };
					baseline = threadCursor(show);
				} else if (parsed.pr !== undefined) {
					target = { kind: "pr", ...parsed.pr };
					const pr = await deps.readPr(parsed.pr.repository, parsed.pr.number);
					if (pr.state !== "OPEN" && !pr.checks.some((check) => check.status !== "COMPLETED")) {
						return { error: `${parsed.pr.repository}#${parsed.pr.number} is already ${pr.state.toLowerCase()}, so this watch would never fire` };
					}
					baseline = pr;
				} else {
					// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine requires exactly one target, and thread and pr are absent here
					const at = parsed.at!;
					const ms = Date.parse(at);
					if (ms <= deps.now().getTime()) return { error: "watch time must be in the future" };
					if (ms > deps.now().getTime() + MAX_AHEAD_MS) return { error: "watch time must be within 5 years. Check the year" };
					target = { kind: "time", at: new Date(ms).toISOString() };
					baseline = { at: target.at };
				}
			} catch (err) {
				log.warn("watch add baseline unavailable", err, { conversation: deps.conversationId });
				return { error: err instanceof Error ? err.message : String(err) };
			}
			if (options?.abortSignal?.aborted) {
				log.info("watch add dropped — turn stopped during its read", { conversation: deps.conversationId, target: target.kind });
				return { error: "the watch was cancelled because the turn was stopped" };
			}
			const watch = deps.watches.add({
				conversationId: deps.conversationId,
				target,
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema superRefine rejects an add without a reason at parse time above
				reason: parsed.reason!,
				baseline,
				...(deps.handoverRoots === undefined ? {} : { handoverRoots: deps.handoverRoots() }),
			});
			made.add(watch.id);
			if (watch.target.kind === "time") return { id: watch.id, target: { kind: "time", at: localTime(watch.target.at) } };
			return { id: watch.id, target: watch.target, baseline: watch.baseline };
		},
	});
}
