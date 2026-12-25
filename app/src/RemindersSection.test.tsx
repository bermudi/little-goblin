import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppReminderItem } from "../../src/http/app-wire.ts";
import { ProgramsView } from "./ProgramsView.tsx";
import { momentWords, scheduleWords } from "./RemindersSection.tsx";
import { withLive } from "./testkit.ts";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const ZONE = "UTC";

function item(over: Partial<AppReminderItem>): AppReminderItem {
	return { id: 1, kind: "once", conversationId: "app/main", text: "Water the plants", at: "2026-12-22T08:00:00Z", cron: null, until: null, everyDays: null, everyWeeks: null, ...over };
}

test("one-time reminders read as a day and a time", () => {
	expect(momentWords("2026-12-21T18:30:00Z", NOW, ZONE)).toBe("Today at 18:30");
	expect(momentWords("2026-12-22T08:00:00Z", NOW, ZONE)).toBe("Tomorrow at 08:00");
	expect(momentWords("2026-12-30T08:00:00Z", NOW, ZONE)).toBe("Wed, Dec 30 at 08:00");
	expect(scheduleWords(item({}), NOW, ZONE)).toEqual({ main: "Tomorrow at 08:00", next: null });
});

test("tomorrow is the next calendar day in the server's zone, even when a clock change makes today 23 hours long", () => {
	const eve = Date.parse("2026-03-08T04:30:00Z");
	const zone = "America/New_York";
	expect(momentWords("2026-03-08T12:00:00Z", eve, zone)).toBe("Tomorrow at 08:00");
	expect(momentWords("2026-03-09T12:00:00Z", eve, zone)).toBe("Mon, Mar 9 at 08:00");
});

test("day words do not depend on how the browser writes a date", () => {
	const spy = spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date) {
		return this.getUTCMonth() + 1 + "/" + this.getUTCDate() + "/" + this.getUTCFullYear();
	});
	try {
		expect(momentWords("2026-12-21T18:30:00Z", NOW, ZONE)).toBe("Today at 18:30");
		expect(momentWords("2026-12-22T08:00:00Z", NOW, ZONE)).toBe("Tomorrow at 08:00");
	} finally {
		spy.mockRestore();
	}
});

test("a repeating reminder shows the zone name of its next time, not of today", () => {
	const summer = item({ kind: "repeating", cron: "0 9 * * *", at: "2027-07-05T13:00:00Z" });
	expect(scheduleWords(summer, NOW, "America/New_York").main).toBe("Daily 09:00 EDT");
	const winter = item({ kind: "repeating", cron: "0 9 * * *", at: "2026-12-22T14:00:00Z" });
	expect(scheduleWords(winter, NOW, "America/New_York").main).toBe("Daily 09:00 EST");
});

test("a day in another year names the year, for a start far ahead and for an end date", () => {
	expect(momentWords("2028-02-14T08:00:00Z", NOW, ZONE)).toBe("Mon, Feb 14, 2028 at 08:00");
	const later = item({ id: 3, kind: "repeating", cron: "0 8 * * 1-5", until: "2027-03-01T23:59:00Z", at: "2027-01-04T08:00:00Z" });
	expect(scheduleWords(later, NOW, ZONE)).toEqual({ main: "Weekdays 08:00 UTC, until Mar 1, 2027", next: "Next: Mon, Jan 4, 2027 at 08:00" });
});

test("repeating reminders read as their schedule, the end date and the next time", () => {
	const weekdays = item({ id: 2, kind: "repeating", cron: "0 8 * * 1-5", until: "2026-12-31T23:59:00Z", at: "2026-12-22T08:00:00Z" });
	expect(scheduleWords(weekdays, NOW, ZONE)).toEqual({ main: "Weekdays 08:00 UTC, until Dec 31", next: "Next: Tomorrow at 08:00" });
	expect(scheduleWords(item({ cron: "7 3 5 2 *" }), NOW, ZONE).main).toBe("Every year on Feb 5, 03:07 UTC");
	expect(scheduleWords(item({ cron: "7 3 5 2 1" }), NOW, ZONE).main).toBe("7 3 5 2 1 UTC");
});

test("a reminder for every other week or every few days says so", () => {
	const hours = item({ kind: "repeating", cron: "0 9 * * 5", everyWeeks: 2, at: "2026-12-25T09:00:00Z" });
	expect(scheduleWords(hours, NOW, ZONE)).toEqual({ main: "Every other week: Fridays 09:00 UTC", next: "Next: Fri, Dec 25 at 09:00" });
	expect(scheduleWords(item({ cron: "0 9 * * 5", everyWeeks: 3 }), NOW, ZONE).main).toBe("Every 3 weeks: Fridays 09:00 UTC");
	expect(scheduleWords(item({ cron: "0 9 * * *", everyDays: 3 }), NOW, ZONE).main).toBe("Every 3 days: 09:00 UTC");
	expect(scheduleWords(item({ cron: "0 8,20 * * *", everyDays: 2 }), NOW, ZONE).main).toBe("Every other day: 08:00 and 20:00 UTC");
});

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	win = new Window({ url: "http://localhost/app" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLButtonElement", win.HTMLButtonElement],
		["HTMLSelectElement", win.HTMLSelectElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["HTMLMeterElement", win.HTMLMeterElement],
		["HTMLOutputElement", win.HTMLOutputElement],
		["HTMLProgressElement", win.HTMLProgressElement],
		["getComputedStyle", win.getComputedStyle],
		["Event", win.Event],
		["MouseEvent", win.MouseEvent],
		["KeyboardEvent", win.KeyboardEvent],
		["CustomEvent", win.CustomEvent],
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	for (const [name, descriptor] of globals) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	globals.clear();
});

function fakeServer(reminders: AppReminderItem[], cancelled: number[], gone: Set<number> = new Set(), failing = { list: false }) {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/programs") return Response.json({ programs: [], serverTimeZone: ZONE });
			if (url.pathname === "/api/app/approvals") return Response.json({ programs: [], bots: [], actions: [], mail: [], serverTimeZone: ZONE });
			if (url.pathname === "/api/app/reminders") {
				if (failing.list) return Response.json({ error: "the list could not be read" }, { status: 500 });
				return Response.json({ reminders: reminders.filter((r) => !gone.has(r.id)), serverTimeZone: ZONE });
			}
			const match = /^\/api\/app\/reminders\/(\d+)$/.exec(url.pathname);
			if (match !== null && init?.method === "DELETE") {
				const id = Number(match[1]);
				cancelled.push(id);
				const at = reminders.findIndex((r) => r.id === id);
				if (gone.has(id) || at < 0) return Response.json({ error: "That reminder is already cancelled or has finished." }, { status: 404 });
				reminders.splice(at, 1);
				return Response.json({ cancelled: id });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
}

const buttons = () => [...container.querySelectorAll<HTMLButtonElement>(".reminders-table button")];

test("the section lists every reminder with its words and a Cancel that removes the row", async () => {
	const cancelled: number[] = [];
	fakeServer([item({}), item({ id: 2, kind: "repeating", text: "Take your pills", cron: "0 8 * * 1-5", until: "2026-12-31T23:59:00Z" })], cancelled);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	expect(container.querySelector(".ops-h2")?.textContent).toContain("Pending approvals");
	const heading = [...container.querySelectorAll(".ops-h2")].find((h) => h.textContent?.startsWith("Reminders"));
	expect(heading?.textContent).toBe("Reminders (2)");
	const rows = [...container.querySelectorAll(".reminders-table .dt-row")];
	expect(rows.map((r) => r.querySelector(".dt-main")?.textContent)).toEqual(["Water the plants", "Take your pills"]);
	expect(rows[0]?.textContent).toContain("Tomorrow at 08:00");
	expect(rows[1]?.textContent).toContain("Weekdays 08:00 UTC, until Dec 31");
	expect(rows[1]?.textContent).toContain("Next: Tomorrow at 08:00");

	await act(async () => buttons()[1]?.click());
	expect(cancelled).toEqual([2]);
	expect([...container.querySelectorAll(".reminders-table .dt-row .dt-main")].map((n) => n.textContent)).toEqual(["Water the plants"]);
});

test("Cancel on a reminder the chat already cancelled refreshes the list, so the row goes", async () => {
	const cancelled: number[] = [];
	const gone = new Set<number>();
	const listed: string[] = [];
	fakeServer([item({ id: 7 })], cancelled, gone);
	const served = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).endsWith("/api/app/reminders")) listed.push(String(input));
			return served(input, init);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	expect(buttons()).toHaveLength(1);
	const before = listed.length;
	gone.add(7);
	await act(async () => buttons()[0]?.click());
	expect(cancelled).toEqual([7]);
	expect(listed.length).toBeGreaterThan(before);
	expect(buttons()).toEqual([]);
	expect(container.querySelector(".reminders-table")).toBeNull();
});

test("each Cancel is named after its reminder, and the keyboard is left on the list heading", async () => {
	const cancelled: number[] = [];
	fakeServer([item({}), item({ id: 2, text: "Take your pills" })], cancelled);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(["Cancel reminder: Water the plants", "Cancel reminder: Take your pills"]);
	buttons()[0]?.focus();
	await act(async () => buttons()[0]?.click());
	expect(cancelled).toEqual([1]);
	expect(win.document.activeElement?.textContent).toBe("Reminders (1)");
});

test("a list that cannot be read says so instead of looking empty", async () => {
	fakeServer([item({})], [], new Set(), { list: true });
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	const heading = [...container.querySelectorAll(".ops-h2")].find((h) => h.textContent?.startsWith("Reminders"));
	expect(heading?.nextElementSibling?.className).toBe("error");
	expect(heading?.nextElementSibling?.textContent).toContain("the list could not be read");
});

test("a failed refresh keeps the reminders on screen and shows the error above them", async () => {
	const failing = { list: false };
	fakeServer([item({}), item({ id: 2, text: "Take your pills" })], [], new Set(), failing);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	failing.list = true;
	await act(async () => buttons()[1]?.click());
	expect(container.querySelector(".reminders-table .dt-main")?.textContent).toBe("Water the plants");
	expect(container.querySelector(".reminders-table")?.previousElementSibling?.className).toBe("error");
});

test("there is no Reminders section when there is nothing to remind", async () => {
	fakeServer([], []);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	expect(container.querySelector(".reminders-table")).toBeNull();
	expect([...container.querySelectorAll(".ops-h2")].some((h) => h.textContent?.startsWith("Reminders"))).toBe(false);
});

test("tomorrow is the first of the next month", () => {
	const eve = Date.parse("2026-11-30T12:00:00Z");
	expect(momentWords("2026-12-01T08:00:00Z", eve, ZONE)).toBe("Tomorrow at 08:00");
});

test("a Cancel pressed again while it runs is not sent twice, and its error goes on the next try", async () => {
	const cancelled: number[] = [];
	let answer: ((response: Response) => void) | undefined;
	fakeServer([item({})], cancelled);
	const served = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method !== "DELETE") return served(input, init);
			cancelled.push(1);
			return new Promise<Response>((resolve) => { answer = resolve; });
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(async () => buttons()[0]?.click());
	await act(async () => buttons()[0]?.click());
	expect(cancelled).toHaveLength(1);
	await act(async () => {
		answer?.(Response.json({ error: "the clock is stopped" }, { status: 503 }));
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	});
	const alert = () => container.querySelector('.reminders-table [role="alert"]');
	expect(alert()?.textContent).toContain("he clock is stopped");
	await act(async () => buttons()[0]?.click());
	expect(cancelled).toHaveLength(2);
	expect(alert()).toBeNull();
});

test("a Cancel that lands after the keyboard moved elsewhere leaves it there", async () => {
	fakeServer([item({}), item({ id: 2, text: "Take your pills" })], []);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	buttons()[1]?.focus();
	await act(async () => buttons()[0]?.click());
	expect(win.document.activeElement?.getAttribute("aria-label")).toBe("Cancel reminder: Take your pills");
});
