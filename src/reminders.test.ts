import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import type { Config } from "./config-schema.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { noticeMessage } from "./app-approvals.ts";
import { log } from "./log.ts";
import { nextFire, openPrograms } from "./programs.ts";
import { reminderDelivery } from "./reminder-chat.ts";
import { latestInRhythm, nextInRhythm } from "./reminder-rhythm.ts";
import { makeReminders, type ReminderDelivery } from "./reminders.ts";
import { openSources } from "./sources.ts";
import { tmpDb } from "./testkit.ts";
import { makeWatches } from "./watches.ts";

const appConfig = {
	model: "unused/m",
	thinking: "medium",
	providers: {},
	tts: false,
	favorites: [],
	modelFallbacks: [],
	operators: [],
	allowedUsers: [],
	telegram: { enabled: false, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
} as unknown as Config;

function inZone<T>(zone: string, fn: () => T): T {
	const effective = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = zone;
	try {
		expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
		return fn();
	} finally {
		process.env.TZ = effective;
	}
}

function rig(start: string) {
	const path = tmpDb("goblin-reminders-");
	const store = openStore(path);
	const clock = { at: new Date(start) };
	const now = () => clock.at;
	const watches = makeWatches(store.db, now);
	const reminders = makeReminders(store.db, watches, now);
	const conv = store.resolve(appAddress("main"), "/tmp");
	const sources = openSources(store.db);
	const delivery = reminderDelivery({ store, sources, config: () => appConfig });
	const texts = (id: string): string[] =>
		store.db
			.query<{ data: string }, [string]>("SELECT data FROM events WHERE conversation_id = ? ORDER BY seq")
			.all(id)
			.map((row) => (JSON.parse(row.data) as { message: { parts: { text: string }[] } }).message.parts[0]!.text);
	return { path, store, sources, clock, watches, reminders, conv, delivery, texts };
}

describe("repeating reminders", () => {
	test("a start date holds the first reminder back, and a past one changes nothing", () => {
		inZone("America/Chicago", () => {
			const r = rig("2026-12-21T22:00:00Z");
			const add = (from: string, until: string | null = null) =>
				r.reminders.add({ conversationId: r.conv.id, cron: "0 7 * * 1,3,5", text: "Run", from, until });
			expect(add("2026-12-28T00:00:00-06:00").nextFire).toBe("2026-12-28T13:00:00.000Z");
			expect(add("2026-12-28T07:00:00-06:00").nextFire).toBe("2026-12-28T13:00:00.000Z");
			expect(add("2026-01-01T00:00:00-06:00").nextFire).toBe("2026-12-23T13:00:00.000Z");
			expect(() => add("2026-12-28T00:00:00-06:00", "2026-12-25T00:00:00-06:00")).toThrow("no reminder before the end time");
			r.clock.at = new Date("2026-12-28T12:59:00Z");
			r.reminders.cancelAny(3);
			expect(r.reminders.deliverDue(r.delivery)).toEqual([]);
			r.clock.at = new Date("2026-12-28T13:00:10Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(2);
		});
	});

	test("one unreadable reminder does not hold back the others, and the log names it", () => {
		const r = rig("2026-12-21T09:00:00Z");
		const errors = spyOn(log, "error").mockImplementation(() => {});
		try {
			const add = (text: string) => r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text, until: null });
			const bad = add("broken");
			const good = add("water");
			r.store.db.run("UPDATE repeating_reminders SET text = x'00' WHERE id = ?", [bad.id]);
			r.clock.at = new Date("2026-12-23T09:00:00Z");
			expect(r.reminders.deliverDue(r.delivery).map(({ id }) => id)).toEqual([good.id]);
			expect(errors.mock.calls.map((call) => call[2])).toEqual([{ reminder: bad.id }]);
			expect(r.reminders.active().map(({ id }) => id)).toEqual([good.id]);
			expect(r.reminders.forConversation(r.conv.id).map(({ id }) => id)).toEqual([good.id]);
			expect(errors.mock.calls.every((call) => (call[2] as { reminder?: number }).reminder === bad.id)).toBe(true);
		} finally {
			errors.mockRestore();
			r.store.close();
		}
	});

	test("a weekday reminder posts its text each weekday and ends itself after until", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * 1-5", text: "Take your pills", until: "2026-12-24T23:00:00+01:00" });
			expect(added.nextFire).toBe("2026-12-22T07:00:00.000Z");
			r.clock.at = new Date("2026-12-22T07:00:10Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(0);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2026-12-23T07:00:00.000Z");
			r.clock.at = new Date("2026-12-23T07:00:10Z");
			r.reminders.deliverDue(r.delivery);
			r.clock.at = new Date("2026-12-24T07:00:10Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.reminders.get(added.id)!.state).toBe("ended");
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Take your pills", "Reminder: Take your pills", "Reminder: Take your pills"]);
			r.clock.at = new Date("2026-12-25T07:00:10Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(0);
			expect(r.reminders.active()).toEqual([]);
			r.store.close();
		});
	});

	test("an end time that falls exactly on a reminder still posts that reminder", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const once = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Only", until: "2026-12-22T08:00:00+01:00" });
			const twice = r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * *", text: "Twice", until: "2026-12-23T09:00:00+01:00" });
			r.clock.at = new Date("2026-12-22T07:00:10Z");
			r.reminders.deliverDue(r.delivery);
			r.clock.at = new Date("2026-12-22T08:00:10Z");
			r.reminders.deliverDue(r.delivery);
			r.clock.at = new Date("2026-12-23T08:00:10Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Only", "Reminder: Twice", "Reminder: Twice"]);
			expect(r.reminders.get(once.id)!.state).toBe("ended");
			expect(r.reminders.get(twice.id)!.state).toBe("ended");
			r.store.close();
		});
	});

	test("a weekend skips to Monday", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-25T09:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * 1-5", text: "Stand up", until: null });
			expect(added.nextFire).toBe("2026-12-28T07:00:00.000Z");
			r.store.close();
		});
	});

	test("every other Friday skips a week each time, also after a long downtime", () => {
		inZone("America/New_York", () => {
			const r = rig("2026-12-22T02:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * 5", text: "Submit your hours", until: null, everyWeeks: 2 });
			expect(added.nextFire).toBe("2026-12-25T14:00:00.000Z");
			r.clock.at = new Date("2026-12-25T14:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2027-01-08T14:00:00.000Z");
			r.clock.at = new Date("2027-01-01T14:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(0);
			r.clock.at = new Date("2027-03-20T12:00:00Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ scheduledFor: "2027-03-19T13:00:00.000Z" }]);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2027-04-02T13:00:00.000Z");
			expect(r.texts(r.conv.id)).toHaveLength(2);
			r.store.close();
		});
	});

	test("every other week keeps all its weekdays together, and every 3 days keeps both hours of a day", () => {
		inZone("Europe/Berlin", () => {
			const fires = (cron: string, rhythm: { everyDays?: number; everyWeeks?: number }) => {
				const r = rig("2026-12-22T12:00:00Z");
				const { id } = r.reminders.add({ conversationId: r.conv.id, cron, text: "x", until: null, ...rhythm });
				const days: string[] = [];
				for (let i = 0; i < 5; i++) {
					const next = r.reminders.get(id)!.nextFire;
					days.push(next.slice(5, 13));
					r.clock.at = new Date(Date.parse(next) + 1_000);
					r.reminders.deliverDue(r.delivery);
				}
				r.store.close();
				return days;
			};
			expect(fires("0 8 * * 1,3", { everyWeeks: 2 })).toEqual(["12-23T07", "01-04T07", "01-06T07", "01-18T07", "01-20T07"]);
			expect(fires("0 8,20 * * *", { everyDays: 3 })).toEqual(["12-22T19", "12-25T07", "12-25T19", "12-28T07", "12-28T19"]);
		});
	});

	test.each([
		["America/New_York", "30 1 * * *", { everyDays: 2, everyWeeks: null }],
		["America/New_York", "15 2,23 * * 0,6", { everyDays: null, everyWeeks: 3 }],
		["Pacific/Chatham", "0 */6 * * *", { everyDays: 5, everyWeeks: null }],
		["America/Santiago", "0 0 * * *", { everyDays: 4, everyWeeks: null }],
	])("the rhythm holds for two years of clock changes in %s, %s", (zone, cron, every) => {
		inZone(zone, () => {
			const start = new Date("2026-09-01T12:00:00Z");
			const first = nextFire(cron, start);
			const rhythm = { ...every, anchor: first.toISOString() };
			const day = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000;
			const monday = (at: Date) => Math.floor((day(at) + 3) / 7);
			const wanted: number[] = [];
			for (let at = first; at.getTime() < Date.parse("2028-09-01T00:00:00Z"); at = nextFire(cron, at)) {
				const passed = every.everyWeeks === null ? day(at) - day(first) : monday(at) - monday(first);
				if (passed % (every.everyWeeks ?? every.everyDays ?? 1) === 0) wanted.push(at.getTime());
			}
			const got: number[] = [];
			for (let at: Date | null = first; at !== null && got.length < wanted.length; at = nextInRhythm(cron, rhythm, at)) got.push(at.getTime());
			expect(got).toEqual(wanted);
			for (let i = 1; i < wanted.length; i += 7) {
				const through = new Date(wanted[i]! - 60_000);
				expect(latestInRhythm(cron, rhythm, first, through).getTime()).toBe(wanted[i - 1]!);
			}
		});
	});

	test("Fridays every 14 days are every other Friday", () => {
		inZone("Europe/Berlin", () => {
			const first = new Date("2026-12-25T08:00:00Z");
			const rhythm = { everyDays: 14, everyWeeks: null, anchor: first.toISOString() };
			expect(nextInRhythm("0 9 * * 5", rhythm, first)!.toISOString()).toBe("2027-01-08T08:00:00.000Z");
		});
	});

	test("the next fire follows local time across a daylight-saving change", () => {
		inZone("America/New_York", () => {
			const r = rig("2026-03-07T10:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Check in", until: null });
			expect(added.nextFire).toBe("2026-03-07T13:00:00.000Z");
			r.clock.at = new Date("2026-03-07T13:00:05Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2026-03-08T12:00:00.000Z");
			r.clock.at = new Date("2026-03-08T12:00:05Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2026-03-09T12:00:00.000Z");
			expect(r.texts(r.conv.id)).toHaveLength(2);
			r.store.close();
		});
	});

	test("a crash between the post and the advance neither loses nor repeats a reminder", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Hydrate", until: null });
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			const crashing: ReminderDelivery = {
				chatFor: r.delivery.chatFor,
				append: (id, text, outside) => {
					r.delivery.append(id, text, outside);
					throw new Error("process died after the post");
				},
			};
			expect(r.reminders.deliverDue(crashing)).toEqual([]);
			expect(r.texts(r.conv.id)).toEqual([]);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2026-12-22T07:00:00.000Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(0);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Hydrate"]);
			r.store.close();
		});
	});

	test("a reminder committed before a restart is not posted again after it", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Hydrate", until: null });
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			r.reminders.deliverDue(r.delivery);
			r.store.close();
			const again = openStore(r.path);
			const watches = makeWatches(again.db, () => r.clock.at);
			const reminders = makeReminders(again.db, watches, () => r.clock.at);
			expect(reminders.deliverDue({ chatFor: (id) => id, append: () => { throw new Error("posted twice"); } })).toEqual([]);
			again.close();
		});
	});

	test("downtime collapses many missed fires into one that says when it was due", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-01T09:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Take your pills", until: null });
			r.clock.at = new Date("2026-12-10T10:30:00Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Take your pills (was due 08:00)"]);
			expect(r.reminders.get(added.id)!.nextFire).toBe("2026-12-11T07:00:00.000Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(0);
			r.store.close();
		});
	});

	test("a fire from an earlier day names its date, and a fire under an hour late has no note", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-01T09:00:00Z");
			r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Pills", until: null });
			r.clock.at = new Date("2026-12-02T07:30:00Z");
			r.reminders.deliverDue(r.delivery);
			r.clock.at = new Date("2026-12-04T05:00:00Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Pills", "Reminder: Pills (was due Dec 3, 08:00)"]);
			r.store.close();
		});
	});

	test("a reminder whose end time passed while down posts once and ends", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-01T09:00:00Z");
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Pills", until: "2026-12-05T23:00:00+01:00" });
			r.clock.at = new Date("2026-12-20T10:00:00Z");
			expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Pills (was due Dec 5, 08:00)"]);
			expect(r.reminders.get(added.id)!.state).toBe("ended");
			r.store.close();
		});
	});

	test("a reminder follows the chat when it has rolled since it was set", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const first = r.store.rollApp(appConfig);
			r.reminders.add({ conversationId: first.id, cron: "0 8 * * *", text: "Pills", until: null });
			const second = r.store.rollApp(appConfig);
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			const fired = r.reminders.deliverDue(r.delivery);
			expect(fired.map((f) => f.conversationId)).toEqual([second.id]);
			expect(r.texts(second.id)).toEqual(["Reminder: Pills"]);
			expect(r.texts(first.id)).toEqual([]);
			expect(r.reminders.forConversation(second.id)).toHaveLength(1);
			r.store.close();
		});
	});

	test("a reminder set in a marked chat marks the chat it posts into, from that post on", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const first = r.store.rollApp(appConfig);
			r.sources.markConversation(first.id, ["web:example.com"]);
			r.reminders.add({ conversationId: first.id, cron: "0 8 * * *", text: "Words from a page", until: null });
			const second = r.store.rollApp(appConfig);
			const [before] = r.store.append(second.id, [noticeMessage("Earlier line")]);
			expect(r.sources.isMarked(second.id)).toBe(false);
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ conversationId: second.id }]);
			expect(r.sources.isMarked(second.id)).toBe(true);
			expect(r.sources.originsOf(second.id)).toEqual(["reminder", "web:example.com"]);
			expect(r.sources.historyTrusted(second.id, before!)).toBe(true);
			expect(r.sources.historyTrusted(second.id, before! + 1)).toBe(false);
			r.store.close();
		});
	});

	test("the mark follows the reminder's text after the chat that set it is deleted", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const first = r.store.rollApp(appConfig);
			r.sources.markConversation(first.id, ["web:example.com"]);
			r.reminders.add({ conversationId: first.id, cron: "0 8 * * *", text: "Words from a page", until: null });
			const second = r.store.rollApp(appConfig);
			r.store.deleteConversationTree(first.id);
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ conversationId: second.id }]);
			expect(r.sources.isMarked(second.id)).toBe(true);
			r.store.close();
		});
	});

	test("a reminder set before its chat was marked leaves the next chat clean", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const first = r.store.rollApp(appConfig);
			r.reminders.add({ conversationId: first.id, cron: "0 8 * * *", text: "Pills", until: null });
			r.sources.markConversation(first.id, ["web:example.com"]);
			const second = r.store.rollApp(appConfig);
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ conversationId: second.id }]);
			expect(r.sources.isMarked(second.id)).toBe(false);
			r.store.close();
		});
	});

	test("a reminder stored by an older release is marked when its chat may have been marked before it was set", () => {
		inZone("Europe/Berlin", () => {
			const r = rig(new Date(Date.now() + 60_000).toISOString());
			const marked = r.store.resolve(appAddress("marked"), "/tmp");
			r.store.append(marked.id, [noticeMessage("hello")]);
			r.sources.markConversation(marked.id, ["web:example.com"]);
			const after = r.reminders.add({ conversationId: marked.id, cron: "0 8 * * *", text: "After", until: null });
			const later = r.store.resolve(appAddress("later"), "/tmp");
			const before = r.reminders.add({ conversationId: later.id, cron: "0 8 * * *", text: "Before", until: null });
			r.store.db.run("UPDATE repeating_reminders SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", [before.id]);
			r.store.append(later.id, [noticeMessage("hello")]);
			r.sources.markConversation(later.id, ["web:example.com"]);
			const sameTurn = r.store.resolve(appAddress("same-turn"), "/tmp");
			r.store.append(sameTurn.id, [noticeMessage("hello")]);
			const unknown = r.reminders.add({ conversationId: sameTurn.id, cron: "0 8 * * *", text: "Unknown", until: null });
			r.sources.markConversation(sameTurn.id, ["web:example.com"]);
			r.store.db.run("ALTER TABLE repeating_reminders DROP COLUMN outside_origins");
			r.store.close();

			const again = openStore(r.path);
			const reminders = makeReminders(again.db, makeWatches(again.db, () => r.clock.at), () => r.clock.at);
			expect(reminders.get(after.id)!.outsideOrigins).toEqual(["web:example.com"]);
			expect(reminders.get(before.id)!.outsideOrigins).toBeNull();
			expect(reminders.get(unknown.id)!.outsideOrigins).toEqual(["web:example.com"]);
			again.close();
		});
	});

	test("a reminder whose chat is archived posts in the main chat, and goes back when it is unarchived", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const main = r.store.rollApp(appConfig);
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "Hydrate", until: null });
			r.store.setMeta(r.conv.id, { archived: true });
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ id: added.id, conversationId: main.id }]);
			expect(r.texts(main.id)).toEqual(["Reminder: Hydrate"]);
			expect(r.texts(r.conv.id)).toEqual([]);
			r.store.setMeta(r.conv.id, { archived: false });
			r.clock.at = new Date("2026-12-23T07:00:05Z");
			r.reminders.deliverDue(r.delivery);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Hydrate"]);
			r.store.close();
		});
	});

	test("a reminder already stored in a hidden program run posts in the program's chat", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const programs = openPrograms(r.path);
			const program = programs.create({ name: "Prices", charter: "look", cron: "0 9 * * *", address: { target: r.conv.id } }, r.clock.at);
			const run = programs.runs.start(program.id, r.clock.at, r.clock.at);
			const hidden = r.store.resolve(appAddress("hidden-run"), "/tmp");
			programs.runs.attachConversation(run, hidden.id);
			r.reminders.add({ conversationId: hidden.id, cron: "0 8 * * *", text: "Buy it", until: null });
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toMatchObject([{ conversationId: r.conv.id }]);
			expect(r.texts(r.conv.id)).toEqual(["Reminder: Buy it"]);
			expect(r.texts(hidden.id)).toEqual([]);
			programs.close();
			r.store.close();
		});
	});

	test("deleting the chat removes its reminders, and a stray row is cancelled instead of posted", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const doomed = r.store.resolve(appAddress("doomed"), "/tmp");
			r.reminders.add({ conversationId: doomed.id, cron: "0 8 * * *", text: "Pills", until: null });
			r.store.deleteConversation(doomed.id);
			expect(r.reminders.active()).toEqual([]);

			const stray = r.store.resolve(appAddress("stray"), "/tmp");
			const added = r.reminders.add({ conversationId: stray.id, cron: "0 8 * * *", text: "Pills", until: null });
			r.store.db.run("PRAGMA foreign_keys = OFF");
			r.store.db.run("DELETE FROM conversations WHERE id = ?", [stray.id]);
			r.store.db.run("PRAGMA foreign_keys = ON");
			r.clock.at = new Date("2026-12-22T07:00:05Z");
			expect(r.reminders.deliverDue(r.delivery)).toEqual([]);
			expect(r.reminders.get(added.id)!.state).toBe("cancelled");
			r.store.close();
		});
	});

	test("cancel works from the chat and from the app, and a second cancel does nothing", () => {
		const r = rig("2026-12-21T09:00:00Z");
		const other = r.store.resolve(appAddress("other"), "/tmp");
		const one = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "One", until: null });
		const two = r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * *", text: "Two", until: null });
		expect(r.reminders.cancel(one.id, other.id)).toBe(false);
		expect(r.reminders.cancel(one.id, r.conv.id)).toBe(true);
		expect(r.reminders.cancel(one.id, r.conv.id)).toBe(false);
		expect(r.reminders.cancelAny(two.id)).toBe(true);
		expect(r.reminders.cancelAny(two.id)).toBe(false);
		expect(r.reminders.active()).toEqual([]);
		r.clock.at = new Date("2026-12-23T12:00:00Z");
		expect(r.reminders.deliverDue(r.delivery)).toEqual([]);
		r.store.close();
	});

	test("a schedule that is not valid, too frequent, or ends before it starts is refused with a plain reason", () => {
		inZone("Europe/Berlin", () => {
			const r = rig("2026-12-21T09:00:00Z");
			const add = (cron: string, until: string | null = null) =>
				r.reminders.add({ conversationId: r.conv.id, cron, text: "x", until });
			expect(() => add("not a cron")).toThrow("not valid");
			expect(() => add("0 8 * *")).toThrow("five fields");
			expect(() => add("*/10 * * * *")).toThrow("every 15 minutes");
			expect(() => add("0,10 8 * * *")).toThrow("every 15 minutes");
			expect(() => add("0 8 * * *", "2026-12-20T00:00:00Z")).toThrow("in the past");
			expect(() => add("0 8 * * *", "2026-12-22T00:00:00+01:00")).toThrow("no reminder before the end time");
			r.clock.at = new Date("2026-12-21T08:52:00Z");
			expect(() => add("*/5 9 * * *")).toThrow("every 15 minutes");
			expect(add("*/15 * * * *").cron).toBe("*/15 * * * *");
			r.store.close();
		});
	});

	test("a short gap that only shows up months later is refused, but a schedule whose days never touch is fine", () => {
		inZone("UTC", () => {
			const r = rig("2026-03-02T09:00:00Z");
			const add = (cron: string) => r.reminders.add({ conversationId: r.conv.id, cron, text: "x", until: null });
			expect(() => add("0,50 0,12,23 1,28 * *")).toThrow("every 15 minutes");
			expect(() => add("0,50 0,23 * * *")).toThrow("every 15 minutes");
			expect(add("0,50 23 * * 1").cron).toBe("0,50 23 * * 1");
			expect(add("0,50 0,12,23 1,15 * *").cron).toBe("0,50 0,12,23 1,15 * *");
			r.store.close();
		});
	});

	test("a gap is judged on real fire times: daylight saving counts, and fires after the end date do not", () => {
		const attempt = (zone: string, start: string, cron: string, until: string | null) =>
			inZone(zone, () => {
				const r = rig(start);
				try {
					return r.reminders.add({ conversationId: r.conv.id, cron, text: "x", until });
				} finally {
					r.store.close();
				}
			});
		expect(() => attempt("America/New_York", "2026-03-01T00:00:00Z", "0,50 1,3 * * *", null)).toThrow(/every 15 minutes.*01:50.*03:00/);
		expect(() => attempt("UTC", "2026-03-02T09:00:00Z", "0,50 0,23 * * 1,2", "2026-03-03T06:00:00Z")).toThrow(/every 15 minutes.*23:50.*00:00/);
		expect(attempt("UTC", "2026-03-02T09:00:00Z", "0,50 0,23 * * 2,3", "2026-03-03T23:55:00Z").cron).toBe("0,50 0,23 * * 2,3");
		expect(attempt("UTC", "2026-03-02T09:00:00Z", "0,50 0,23 * * 1,2", "2026-03-02T23:55:00Z").cron).toBe("0,50 0,23 * * 1,2");
	});

	test("a gap is judged on the days the rhythm keeps", () => {
		inZone("UTC", () => {
		const r = rig("2026-12-22T18:00:00Z");
		try {
			const add = (cron: string, every: { everyDays?: number; everyWeeks?: number }) =>
				r.reminders.add({ conversationId: r.conv.id, cron, text: "x", until: null, ...every });
			expect(add("0,50 0,23 * * *", { everyDays: 2 }).state).toBe("active");
			expect(add("0,50 0,23 * * 0,1", { everyWeeks: 2 }).state).toBe("active");
			expect(() => add("0,50 0,23 * * 1,2", { everyWeeks: 2 })).toThrow("every 15 minutes");
			expect(() => add("0,10 9 * * *", { everyDays: 2 })).toThrow("every 15 minutes");
		} finally {
			r.store.close();
		}
		});
	});

	test("a busy schedule that is allowed is checked quickly", () => {
		inZone("America/New_York", () => {
			const r = rig("2026-03-01T00:00:00Z");
			const started = performance.now();
			r.reminders.add({ conversationId: r.conv.id, cron: "*/15 * * * *", text: "x", until: null });
			expect(performance.now() - started).toBeLessThan(1000);
			r.store.close();
		});
	});

	test("a fire under 15 minutes after the one before is skipped and logged, whatever the schedule says", () => {
		inZone("UTC", () => {
			const r = rig("2026-12-22T07:00:00Z");
			const row = r.store.db.query(
				`INSERT INTO repeating_reminders (id, conversation_id, cron, text, until, anchor, next_fire, state, created_at)
				 VALUES (900, ?, '0,10 8 * * *', 'x', NULL, '2026-12-22T08:00:00.000Z', '2026-12-22T08:00:00.000Z', 'active', 'now') RETURNING id`,
			).get(r.conv.id) as { id: number };
			const warn = spyOn(log, "warn").mockImplementation(() => {});
			try {
				r.clock.at = new Date("2026-12-22T08:00:30Z");
				expect(r.reminders.deliverDue(r.delivery)).toHaveLength(1);
				expect(r.reminders.get(row.id)?.nextFire).toBe("2026-12-23T08:00:00.000Z");
				expect(warn).toHaveBeenCalledTimes(1);
				expect(JSON.stringify(warn.mock.calls[0])).toContain("2026-12-22T08:10:00.000Z");
				expect(JSON.stringify(warn.mock.calls[0])).toContain("2026-12-22T08:00:00.000Z");
				r.clock.at = new Date("2026-12-22T08:11:00Z");
				expect(r.reminders.deliverDue(r.delivery)).toEqual([]);
				expect(r.texts(r.conv.id).filter((t) => t.startsWith("Reminder"))).toHaveLength(1);
			} finally {
				warn.mockRestore();
				r.store.close();
			}
		});
	});

	test("repeating reminders and watches share one cap of 32 per chat, and their ids never collide", () => {
		const r = rig("2026-12-21T09:00:00Z");
		const at = "2027-01-01T00:00:00.000Z";
		const seen = new Set<number>();
		for (let i = 0; i < 16; i++) {
			const reminder = r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: `r${i}`, until: null });
			const watch = r.watches.add({ conversationId: r.conv.id, reason: `w${i}`, target: { kind: "time", at }, baseline: { at } });
			seen.add(reminder.id);
			seen.add(watch.id);
		}
		expect(seen.size).toBe(32);
		expect(() => r.reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "one too many", until: null })).toThrow("32");
		expect(() => r.watches.add({ conversationId: r.conv.id, reason: "one too many", target: { kind: "time", at }, baseline: { at } })).toThrow("at most 32");
		r.store.close();
	});

	test("a database from before reminders opens, gains the table, and keeps its watches readable by the older release", () => {
		const r = rig("2026-12-21T09:00:00Z");
		const at = "2027-01-01T00:00:00.000Z";
		const watch = r.watches.add({ conversationId: r.conv.id, reason: "old", target: { kind: "time", at }, baseline: { at } });
		r.store.db.run("DROP TABLE repeating_reminders");
		r.store.close();

		const reopened = openStore(r.path);
		const table = reopened.db.query("SELECT name FROM sqlite_schema WHERE name = 'repeating_reminders'").get();
		expect(table).not.toBeNull();
		const reminders = makeReminders(reopened.db, makeWatches(reopened.db, () => r.clock.at), () => r.clock.at);
		const added = reminders.add({ conversationId: r.conv.id, cron: "0 8 * * *", text: "new", until: null });
		expect(added.id).toBeGreaterThan(watch.id);
		reopened.close();

		const older = new Database(r.path);
		try {
			const rows = older.query<{ id: number; reason: string }, []>("SELECT id, reason FROM watches WHERE state = 'active' ORDER BY id").all();
			expect(rows).toEqual([{ id: watch.id, reason: "old" }]);
			const next = older.query("INSERT INTO watches (conversation_id, target_json, reason, baseline_json, state, created_at) VALUES (?, '{\"kind\":\"time\",\"at\":\"x\"}', 'later', '{}', 'active', 'now') RETURNING id").get(r.conv.id) as { id: number };
			expect(next.id).toBeGreaterThan(added.id);
		} finally {
			older.close();
		}
	});
});
