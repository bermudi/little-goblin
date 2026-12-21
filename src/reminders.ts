import type { Database } from "bun:sqlite";
import { z } from "zod";
import { makeAppRollDestination } from "./conversation-app-rolling.ts";
import { log } from "./log.ts";
import { latestFireAtOrBefore, nextFire } from "./programs.ts";
import { reserveSiblingRowId } from "./sqlite.ts";
import type { Watches } from "./watches.ts";

export const MIN_GAP_MS = 15 * 60_000;
export const LATE_NOTE_AFTER_MS = 60 * 60_000;
export const MAX_ACTIVE_PER_CHAT = 32;

export type ReminderState = "active" | "ended" | "cancelled";

export interface Reminder {
	id: number;
	conversationId: string;
	cron: string;
	text: string;
	until: string | null;
	nextFire: string;
	state: ReminderState;
	createdAt: string;
	lastFiredAt: string | null;
}

const rowSchema = z.object({
	id: z.number(),
	conversation_id: z.string(),
	cron: z.string(),
	text: z.string(),
	until: z.string().nullable(),
	next_fire: z.string(),
	state: z.enum(["active", "ended", "cancelled"]),
	created_at: z.string(),
	last_fired_at: z.string().nullable(),
});

function parseRow(row: unknown): Reminder {
	const r = rowSchema.parse(row);
	return {
		id: r.id,
		conversationId: r.conversation_id,
		cron: r.cron,
		text: r.text,
		until: r.until,
		nextFire: r.next_fire,
		state: r.state,
		createdAt: r.created_at,
		lastFiredAt: r.last_fired_at,
	};
}

export function ensureRemindersSchema(db: Database): void {
	db.run(`CREATE TABLE IF NOT EXISTS repeating_reminders (
		id INTEGER PRIMARY KEY,
		conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
		cron TEXT NOT NULL,
		text TEXT NOT NULL,
		until TEXT,
		next_fire TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('active','ended','cancelled')),
		created_at TEXT NOT NULL,
		last_fired_at TEXT,
		ended_at TEXT,
		cancelled_at TEXT
	)`);
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_state_next ON repeating_reminders(state, next_fire)");
	db.run("CREATE INDEX IF NOT EXISTS repeating_reminders_conversation_state ON repeating_reminders(conversation_id, state, id)");
}

export class ReminderRefusal extends Error {}

export interface ReminderDelivery {
	exists(conversationId: string): boolean;
	append(conversationId: string, text: string): void;
}

export interface FiredReminder {
	id: number;
	conversationId: string;
	scheduledFor: string;
}

export interface Reminders {
	add(input: { conversationId: string; cron: string; text: string; until: string | null }): Reminder;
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

export function checkSchedule(cron: string, until: string | null, now: Date): { first: Date } {
	let first: Date;
	let second: Date;
	try {
		first = nextFire(cron, now);
		second = nextFire(cron, first);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new ReminderRefusal(`That schedule is not valid: ${detail}. Use five fields: minute hour day month weekday.`);
	}
	if (second.getTime() - first.getTime() < MIN_GAP_MS) {
		throw new ReminderRefusal("That repeats more often than every 15 minutes. Pick a slower schedule, or use a program for frequent work.");
	}
	if (until !== null) {
		const end = Date.parse(until);
		if (!(end > now.getTime())) throw new ReminderRefusal("The end time is in the past. Pick a time that has not passed yet.");
		if (first.getTime() > end) throw new ReminderRefusal("This schedule has no reminder before the end time. Pick a later end time or an earlier schedule.");
	}
	return { first };
}

export function makeReminders(db: Database, watches: Pick<Watches, "forConversation">, now: () => Date): Reminders {
	let destination: ReturnType<typeof makeAppRollDestination> | undefined;
	function sameChat(left: string, right: string): boolean {
		if (left === right) return true;
		destination ??= makeAppRollDestination(db);
		return destination(left) === destination(right);
	}
	const activeRows = db.query<unknown, []>("SELECT * FROM repeating_reminders WHERE state = 'active' ORDER BY id");
	const byId = db.query<unknown, [number]>("SELECT * FROM repeating_reminders WHERE id = ?");
	const dueRows = db.query<unknown, [string]>(
		"SELECT * FROM repeating_reminders WHERE state = 'active' AND next_fire <= ? ORDER BY next_fire, id",
	);
	const active = () => activeRows.all().map(parseRow);
	const inChat = (conversationId: string) => active().filter((r) => sameChat(r.conversationId, conversationId));

	function add(input: Parameters<Reminders["add"]>[0]): Reminder {
		const at = now();
		const { first } = checkSchedule(input.cron, input.until, at);
		return db.transaction(() => {
			const used = watches.forConversation(input.conversationId).length + inChat(input.conversationId).length;
			if (used >= MAX_ACTIVE_PER_CHAT) {
				throw new ReminderRefusal(`This chat already has ${MAX_ACTIVE_PER_CHAT} reminders and watches. Cancel one first.`);
			}
			const id = reserveSiblingRowId(db, "watches");
			const row = db.query<unknown, [number, string, string, string, string | null, string, string]>(
				`INSERT INTO repeating_reminders (id, conversation_id, cron, text, until, next_fire, state, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'active', ?) RETURNING *`,
			).get(id, input.conversationId, input.cron, input.text, input.until, first.toISOString(), at.toISOString());
			const reminder = parseRow(row);
			log.info("repeating reminder added", { reminder: id, conversation: input.conversationId, nextFire: reminder.nextFire });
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
			const scheduled = latestFireAtOrBefore(current.cron, firstDue, through);
			const upcoming = nextFire(current.cron, at);
			const finished = end !== null && upcoming.getTime() > end;
			const target = makeAppRollDestination(db)(current.conversationId);
			if (!delivery.exists(target)) {
				db.query("UPDATE repeating_reminders SET state='cancelled', cancelled_at=? WHERE id=?").run(at.toISOString(), current.id);
				log.warn("repeating reminder cancelled — its chat is gone", { reminder: current.id, conversation: current.conversationId });
				return null;
			}
			delivery.append(target, reminderNotice(current.text, scheduled, at));
			if (finished) {
				db.query("UPDATE repeating_reminders SET state='ended', ended_at=?, last_fired_at=? WHERE id=?")
					.run(at.toISOString(), at.toISOString(), current.id);
			} else {
				db.query("UPDATE repeating_reminders SET next_fire=?, last_fired_at=? WHERE id=?")
					.run(upcoming.toISOString(), at.toISOString(), current.id);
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
				const reminder = parseRow(row);
				try {
					const result = deliverOne(reminder, delivery, at);
					if (result !== null) fired.push(result);
				} catch (err) {
					log.error("repeating reminder pending until next scan", err, { reminder: reminder.id });
				}
			}
			return fired;
		},
	};
}
