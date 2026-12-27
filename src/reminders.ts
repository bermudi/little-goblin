import type { Database } from "bun:sqlite";
import { z } from "zod";
import { makeAppRollDestination } from "./conversation-app-rolling.ts";
import { log } from "./log.ts";
import { checkNewCron } from "./programs.ts";
import { latestInRhythm, nextInRhythm } from "./reminder-rhythm.ts";
import type { Rhythm } from "./reminder-rhythm.ts";
import { openSources } from "./sources.ts";
import { reserveSiblingRowId } from "./sqlite.ts";
import type { Watches } from "./watches.ts";

export const MIN_GAP_MS = 15 * 60_000;
const HORIZON_MS = 366 * 24 * 60 * 60_000;
const MAX_FIRES_CHECKED = 4_000;
export const LATE_NOTE_AFTER_MS = 60 * 60_000;
export const MAX_ACTIVE_PER_CHAT = 32;

export type ReminderState = "active" | "ended" | "cancelled";

export interface Reminder {
	id: number;
	conversationId: string;
	cron: string;
	text: string;
	until: string | null;
	everyDays: number | null;
	everyWeeks: number | null;
	anchor: string;
	nextFire: string;
	state: ReminderState;
	createdAt: string;
	lastFiredAt: string | null;
	outsideOrigins: string[] | null;
}

const rowSchema = z.object({
	id: z.number(),
	conversation_id: z.string(),
	cron: z.string(),
	text: z.string(),
	until: z.string().nullable(),
	every_days: z.number().int().positive().nullable(),
	every_weeks: z.number().int().positive().nullable(),
	anchor: z.string(),
	next_fire: z.string(),
	state: z.enum(["active", "ended", "cancelled"]),
	created_at: z.string(),
	last_fired_at: z.string().nullable(),
	outside_origins: z.string().nullable(),
});
const originsSchema = z.array(z.string());

function parseRow(row: unknown): Reminder {
	const r = rowSchema.parse(row);
	return {
		id: r.id,
		conversationId: r.conversation_id,
		cron: r.cron,
		text: r.text,
		until: r.until,
		everyDays: r.every_days,
		everyWeeks: r.every_weeks,
		anchor: r.anchor,
		nextFire: r.next_fire,
		state: r.state,
		createdAt: r.created_at,
		lastFiredAt: r.last_fired_at,
		outsideOrigins: r.outside_origins === null ? null : originsSchema.parse(JSON.parse(r.outside_origins)),
	};
}

export class ReminderRefusal extends Error {}

export interface ReminderDelivery {
	chatFor(conversationId: string): string | null;
	append(conversationId: string, text: string, outsideOrigins: readonly string[] | null): void;
}

export interface FiredReminder {
	id: number;
	conversationId: string;
	scheduledFor: string;
}

export interface Reminders {
	add(input: {
		conversationId: string;
		writtenIn?: string;
		cron: string;
		text: string;
		from?: string | null;
		until: string | null;
		everyDays?: number | null;
		everyWeeks?: number | null;
	}): Reminder;
	get(id: number): Reminder | null;
	active(): Reminder[];
	forConversation(conversationId: string): Reminder[];
	cancel(id: number, conversationId: string): boolean;
	cancelAny(id: number): boolean;
	deliverDue(delivery: ReminderDelivery): FiredReminder[];
}

function clock(at: Date): string {
	return at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function dueNote(scheduledFor: Date, now: Date): string {
	if (now.getTime() - scheduledFor.getTime() <= LATE_NOTE_AFTER_MS) return "";
	const today = scheduledFor.toDateString() === now.toDateString();
	const day = today ? "" : `${scheduledFor.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, `;
	return ` (was due ${day}${clock(scheduledFor)})`;
}

export function reminderNotice(text: string, scheduledFor: Date, now: Date): string {
	return `Reminder: ${text}${dueNote(scheduledFor, now)}`;
}

function when(at: Date): string {
	return `${at.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${clock(at)}`;
}

function closePair(cron: string, rhythm: Rhythm, first: Date, until: Date | null): [Date, Date] | null {
	const stop = Math.min(first.getTime() + HORIZON_MS, until?.getTime() ?? Infinity);
	for (let before = first, checked = 0; checked < MAX_FIRES_CHECKED; checked++) {
		const after = nextInRhythm(cron, rhythm, before);
		if (after === null || after.getTime() > stop) return null;
		if (after.getTime() - before.getTime() < MIN_GAP_MS) return [before, after];
		before = after;
	}
	return null;
}

export function checkSchedule(cron: string, until: string | null, now: Date, from: string | null = null, every: Omit<Rhythm, "anchor"> = { everyDays: null, everyWeeks: null }): { first: Date } {
	const start = from === null ? now : new Date(Math.max(now.getTime(), Date.parse(from) - 1));
	let first: Date;
	let pair: [Date, Date] | null;
	try {
		first = checkNewCron(cron, start);
		pair = closePair(cron, { ...every, anchor: first.toISOString() }, first, until === null ? null : new Date(until));
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new ReminderRefusal(`That schedule is not valid: ${detail}. Use five fields: minute hour day month weekday.`);
	}
	if (pair !== null) {
		throw new ReminderRefusal(
			`That repeats more often than every 15 minutes: it would fire at ${when(pair[0])} and again at ${when(pair[1])}. Pick a slower schedule, or use a program for frequent work.`,
		);
	}
	if (until !== null) {
		const end = Date.parse(until);
		if (!(end > now.getTime())) throw new ReminderRefusal("The end time is in the past. Pick a time that has not passed yet.");
		if (first.getTime() > end) throw new ReminderRefusal("This schedule has no reminder before the end time. Pick a later end time or an earlier schedule.");
	}
	return { first };
}

export function makeReminders(db: Database, watches: Pick<Watches, "forConversation">, now: () => Date): Reminders {
	const sources = openSources(db);
	let destination: ReturnType<typeof makeAppRollDestination> | undefined;
	function sameChat(left: string, right: string): boolean {
		if (left === right) return true;
		destination ??= makeAppRollDestination(db);
		return destination(left) === destination(right);
	}
	const activeRows = db.query<{ id: number }, []>("SELECT * FROM repeating_reminders WHERE state = 'active' ORDER BY id");
	const byId = db.query<unknown, [number]>("SELECT * FROM repeating_reminders WHERE id = ?");
	const dueRows = db.query<{ id: number }, [string]>(
		"SELECT * FROM repeating_reminders WHERE state = 'active' AND next_fire <= ? ORDER BY next_fire, id",
	);
	const active = () => activeRows.all().flatMap((row) => {
		try {
			return [parseRow(row)];
		} catch (err) {
			log.error("unreadable repeating reminder skipped", err, { reminder: row.id });
			return [];
		}
	});
	const inChat = (conversationId: string) => active().filter((r) => sameChat(r.conversationId, conversationId));

	function add(input: Parameters<Reminders["add"]>[0]): Reminder {
		const at = now();
		const every = { everyDays: input.everyDays ?? null, everyWeeks: input.everyWeeks ?? null };
		const { first } = checkSchedule(input.cron, input.until, at, input.from ?? null, every);
		const rhythm: Rhythm = { ...every, anchor: first.toISOString() };
		if (nextInRhythm(input.cron, rhythm, first) === null) {
			throw new ReminderRefusal("That schedule and that number of days or weeks never meet again. Change one of them.");
		}
		return db.transaction(() => {
			const used = watches.forConversation(input.conversationId).length + inChat(input.conversationId).length;
			if (used >= MAX_ACTIVE_PER_CHAT) {
				throw new ReminderRefusal(`This chat already has ${MAX_ACTIVE_PER_CHAT} reminders and watches. Cancel one first.`);
			}
			const id = reserveSiblingRowId(db, "watches");
			const writer = input.writtenIn ?? input.conversationId;
			const outside = sources.isMarked(writer) ? JSON.stringify(sources.originsOf(writer)) : null;
			const row = db.query<unknown, [number, string, string, string, string | null, number | null, number | null, string, string, string, string | null]>(
				`INSERT INTO repeating_reminders (id, conversation_id, cron, text, until, every_days, every_weeks, anchor, next_fire, state, created_at, outside_origins)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING *`,
			).get(id, input.conversationId, input.cron, input.text, input.until, rhythm.everyDays, rhythm.everyWeeks, rhythm.anchor, rhythm.anchor, at.toISOString(), outside);
			const reminder = parseRow(row);
			log.info("repeating reminder added", { reminder: id, conversation: input.conversationId, nextFire: reminder.nextFire, outside: outside !== null });
			return reminder;
		}).immediate();
	}

	function cancelRow(id: number, at: Date, conversationId: string | null): boolean {
		return db.transaction(() => {
			const row = byId.get(id);
			if (row === null) return false;
			const reminder = parseRow(row);
			if (reminder.state !== "active") return false;
			if (conversationId !== null && !sameChat(reminder.conversationId, conversationId)) return false;
			const changed = db.query("UPDATE repeating_reminders SET state='cancelled', cancelled_at=? WHERE id=? AND state='active'")
				.run(at.toISOString(), id).changes > 0;
			if (changed) log.info("repeating reminder cancelled", { reminder: id });
			return changed;
		}).immediate();
	}

	function deliverOne(reminder: Reminder, delivery: ReminderDelivery, at: Date): FiredReminder | null {
		return db.transaction(() => {
			const fresh = byId.get(reminder.id);
			if (fresh === null) return null;
			const current = parseRow(fresh);
			if (current.state !== "active" || Date.parse(current.nextFire) > at.getTime()) return null;
			const end = current.until === null ? null : Date.parse(current.until);
			const through = end !== null && end < at.getTime() ? new Date(end) : at;
			const firstDue = new Date(current.nextFire);
			if (firstDue.getTime() > through.getTime()) {
				db.query("UPDATE repeating_reminders SET state='ended', ended_at=? WHERE id=?").run(at.toISOString(), current.id);
				log.info("repeating reminder ended — past its end time", { reminder: current.id });
				return null;
			}
			const scheduled = latestInRhythm(current.cron, current, firstDue, through);
			let upcoming = nextInRhythm(current.cron, current, at);
			while (upcoming !== null && upcoming.getTime() - scheduled.getTime() < MIN_GAP_MS) {
				log.warn("repeating reminder skipped a fire under 15 minutes after the one before", {
					reminder: current.id,
					previous: scheduled.toISOString(),
					skipped: upcoming.toISOString(),
				});
				upcoming = nextInRhythm(current.cron, current, upcoming);
			}
			const next = upcoming !== null && (end === null || upcoming.getTime() <= end) ? upcoming : null;
			const finished = next === null;
			const target = delivery.chatFor(current.conversationId);
			if (target === null) {
				db.query("UPDATE repeating_reminders SET state='cancelled', cancelled_at=? WHERE id=?").run(at.toISOString(), current.id);
				log.warn("repeating reminder cancelled — its chat is gone", { reminder: current.id, conversation: current.conversationId });
				return null;
			}
			delivery.append(target, reminderNotice(current.text, scheduled, at), current.outsideOrigins);
			if (finished) {
				db.query("UPDATE repeating_reminders SET state='ended', ended_at=?, last_fired_at=? WHERE id=?")
					.run(at.toISOString(), at.toISOString(), current.id);
			} else {
				db.query("UPDATE repeating_reminders SET next_fire=?, last_fired_at=? WHERE id=?")
					.run(next.toISOString(), at.toISOString(), current.id);
			}
			log.info("repeating reminder delivered", {
				reminder: current.id,
				conversation: target,
				scheduledFor: scheduled.toISOString(),
				ended: finished,
			});
			return { id: current.id, conversationId: target, scheduledFor: scheduled.toISOString() };
		}).immediate();
	}

	return {
		add,
		get(id) {
			const row = byId.get(id);
			return row === null ? null : parseRow(row);
		},
		active,
		forConversation: inChat,
		cancel: (id, conversationId) => cancelRow(id, now(), conversationId),
		cancelAny: (id) => cancelRow(id, now(), null),
		deliverDue(delivery) {
			const at = now();
			const fired: FiredReminder[] = [];
			for (const row of dueRows.all(at.toISOString())) {
				try {
					const result = deliverOne(parseRow(row), delivery, at);
					if (result !== null) fired.push(result);
				} catch (err) {
					log.error("repeating reminder pending until next scan", err, { reminder: row.id });
				}
			}
			return fired;
		},
	};
}
