import { log } from "../log.ts";
import { fail, NO_STORE } from "./operator-http.ts";
import { versionedJson } from "./live-version.ts";
import type { AppChannelDeps } from "./app-shared.ts";
import type { AppReminderCancelResponse, AppReminderItem, AppRemindersResponse } from "./app-wire.ts";

type ReminderDeps = Pick<AppChannelDeps, "reminders">;

export function remindersBody(deps: ReminderDeps): AppRemindersResponse | null {
	const source = deps.reminders;
	if (source === undefined) return null;
	const once: AppReminderItem[] = source.watches.active().flatMap((watch) =>
		watch.target.kind === "time"
			? [{ id: watch.id, kind: "once" as const, conversationId: watch.conversationId, text: watch.reason, at: watch.target.at, cron: null, until: null, everyDays: null, everyWeeks: null }]
			: [],
	);
	const repeating: AppReminderItem[] = source.repeating.active().map((reminder) => ({
		id: reminder.id,
		kind: "repeating" as const,
		conversationId: reminder.conversationId,
		text: reminder.text,
		at: reminder.nextFire,
		cron: reminder.cron,
		until: reminder.until,
		everyDays: reminder.everyDays,
		everyWeeks: reminder.everyWeeks,
	}));
	const reminders = [...once, ...repeating].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id);
	return { reminders, serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export async function handleReminderRoutes(
	req: Request,
	url: URL,
	deps: ReminderDeps,
): Promise<Response | null> {
	const match = /^\/api\/app\/reminders(?:\/(\d{1,9}))?$/.exec(url.pathname);
	if (match === null) return null;
	const source = deps.reminders;
	if (source === undefined) return fail("reminders are not wired", 503);
	const idText = match[1];
	if (idText === undefined) {
		if (req.method !== "GET") return fail("use GET to list reminders", 405);
		const body = remindersBody(deps);
		return body === null ? fail("reminders are not wired", 503) : versionedJson(body);
	}
	if (req.method !== "DELETE") return fail("use DELETE to cancel a reminder", 405);
	const id = Number(idText);
	const watch = source.watches.get(id);
	const cancelled =
		watch !== null && watch.target.kind === "time" && watch.state === "active"
			? source.watches.cancel(id, watch.conversationId)
			: source.repeating.cancelAny(id);
	if (!cancelled) return fail("That reminder is already cancelled or has finished.", 404);
	log.info("reminder cancelled from the app", { reminder: id });
	const body: AppReminderCancelResponse = { cancelled: id };
	return Response.json(body, { headers: NO_STORE });
}
