import { describe, expect, test } from "bun:test";
import { appAddress } from "../conversation-address.ts";
import type { AppReminderCancelResponse, AppRemindersResponse } from "./app-wire.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";

const NOW = new Date("2026-12-21T09:00:00.000Z");

function wired() {
	const rig = setup({ token: APP_TOKEN_NAME, reminders: { now: () => NOW } });
	const conv = rig.store.resolve(appAddress("main"), "/tmp");
	const telegram = rig.store.resolve({ kind: "dm", chatId: 15 }, "/tmp");
	const at = "2026-12-22T08:00:00.000Z";
	return { ...rig, conv, telegram, at };
}

describe("app reminders routes", () => {
	test("the list holds every active reminder, one-time and repeating, soonest first", async () => {
		const r = wired();
		try {
			const soonest = "2026-12-21T09:01:00.000Z";
			const second = "2026-12-21T09:02:00.000Z";
			r.watches.add({ conversationId: r.conv.id, reason: "Water the plants", target: { kind: "time", at: second }, baseline: { at: second } });
			r.watches.add({ conversationId: r.telegram.id, reason: "From Telegram", target: { kind: "time", at: soonest }, baseline: { at: "x" } });
			r.watches.add({ conversationId: r.conv.id, reason: "not a reminder", target: { kind: "thread", thread: "t" }, baseline: { status: "idle", latestRunId: null, itemCount: 0 } });
			const repeating = r.reminders.add({ conversationId: r.conv.id, cron: "30 * * * *", text: "Take your pills", until: "2026-12-31T23:00:00Z" });
			const res = await r.call("/api/app/reminders");
			expect(res.status).toBe(200);
			const body = (await res.json()) as AppRemindersResponse;
			expect(body.reminders.map((item) => [item.kind, item.text])).toEqual([
				["once", "From Telegram"],
				["once", "Water the plants"],
				["repeating", "Take your pills"],
			]);
			expect(body.reminders[0]).toMatchObject({ conversationId: r.telegram.id });
			expect(body.reminders[1]).toMatchObject({ conversationId: r.conv.id });
			expect(body.reminders[2]).toMatchObject({ id: repeating.id, conversationId: r.conv.id, cron: "30 * * * *", until: "2026-12-31T23:00:00Z", at: repeating.nextFire });
			expect(typeof body.serverTimeZone).toBe("string");
		} finally {
			r.http.stop();
		}
	});

	test("a repeating reminder that starts later is listed with its first time on or after the start", async () => {
		const r = wired();
		try {
			const from = "2027-02-01T09:00:00Z";
			const added = r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * 1-5", text: "Back to work", from, until: null });
			const body = (await (await r.call("/api/app/reminders")).json()) as AppRemindersResponse;
			expect(body.reminders).toHaveLength(1);
			expect(body.reminders[0]).toMatchObject({ id: added.id, kind: "repeating", at: added.nextFire });
			expect(Date.parse(body.reminders[0]!.at)).toBeGreaterThanOrEqual(Date.parse(from));
			expect(Date.parse(body.reminders[0]!.at)).toBeGreaterThan(NOW.getTime() + 30 * 24 * 60 * 60_000);
		} finally {
			r.http.stop();
		}
	});

	test("cancel works for both kinds at once, and a second click gets a plain 404", async () => {
		const r = wired();
		try {
			const once = r.watches.add({ conversationId: r.conv.id, reason: "Water the plants", target: { kind: "time", at: r.at }, baseline: { at: r.at } });
			const repeating = r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * *", text: "Pills", until: null });
			const first = await r.call(`/api/app/reminders/${repeating.id}`, { method: "DELETE" });
			expect(first.status).toBe(200);
			expect((await first.json()) as AppReminderCancelResponse).toEqual({ cancelled: repeating.id });
			const second = await r.call(`/api/app/reminders/${repeating.id}`, { method: "DELETE" });
			expect(second.status).toBe(404);
			expect(await second.json()).toEqual({ error: "That reminder is already cancelled or has finished." });
			expect((await r.call(`/api/app/reminders/${once.id}`, { method: "DELETE" })).status).toBe(200);
			expect(r.watches.get(once.id)?.state).toBe("cancelled");
			expect(r.reminders.active()).toEqual([]);
			const body = (await (await r.call("/api/app/reminders")).json()) as AppRemindersResponse;
			expect(body.reminders).toEqual([]);
		} finally {
			r.http.stop();
		}
	});

	test("a watch that is not a reminder cannot be cancelled here, and bad ids and methods get plain errors", async () => {
		const r = wired();
		try {
			const thread = r.watches.add({ conversationId: r.conv.id, reason: "follow", target: { kind: "thread", thread: "t" }, baseline: { status: "idle", latestRunId: null, itemCount: 0 } });
			expect((await r.call(`/api/app/reminders/${thread.id}`, { method: "DELETE" })).status).toBe(404);
			expect(r.watches.get(thread.id)?.state).toBe("active");
			expect((await r.call("/api/app/reminders/abc", { method: "DELETE" })).status).toBe(404);
			expect((await r.call("/api/app/reminders", { method: "POST" })).status).toBe(405);
			expect((await r.call("/api/app/reminders/1", { method: "GET" })).status).toBe(405);
			expect((await r.call("/api/app/reminders", {}, "wrong-token")).status).toBe(401);
		} finally {
			r.http.stop();
		}
	});

	test("without the reminder wiring the list answers 503", async () => {
		const rig = setup({ reminders: false });
		try {
			expect((await rig.call("/api/app/reminders")).status).toBe(503);
		} finally {
			rig.http.stop();
		}
	});

	test("the live feed announces a new version when the chat adds a reminder", async () => {
		const r = wired();
		try {
			const sub = r.appDeps.live.subscribe(() => {});
			const before = sub.versions.reminders;
			r.reminders.add({ conversationId: r.conv.id, cron: "0 9 * * *", text: "Pills", until: null });
			const second = r.appDeps.live.subscribe(() => {});
			expect(second.versions.reminders).not.toBe(before);
			second.unsubscribe();
			sub.unsubscribe();
		} finally {
			r.http.stop();
		}
	});
});
