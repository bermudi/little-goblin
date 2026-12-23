import { useEffect, useRef, useState } from "react";
import { cssVars } from "./cssVars.ts";
import { cronWords } from "../../src/cron-words.ts";
import type { AppReminderItem } from "../../src/http/app-wire.ts";
import { cancelReminder } from "./api.ts";
import { describe, tzAbbrev } from "./opsShared.tsx";
import { useLive } from "./useLive.tsx";

const REMINDER_COLS = cssVars({ "--dt-cols": "minmax(0, 2fr) minmax(0, 2fr) 6rem" });

function dayKey(at: Date, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).formatToParts(at);
	const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
	return `${part("year")}-${part("month")}-${part("day")}`;
}

function dayWords(at: Date, now: number, timeZone: string, weekday: boolean): string {
	const year = (date: Date) => date.toLocaleDateString("en-US", { year: "numeric", timeZone });
	return at.toLocaleDateString("en-US", {
		...(weekday ? { weekday: "short" as const } : {}),
		month: "short",
		day: "numeric",
		...(year(at) === year(new Date(now)) ? {} : { year: "numeric" as const }),
		timeZone,
	});
}

function clockWords(at: Date, timeZone: string): string {
	return at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone });
}

function nextDayKey(key: string): string {
	const [year = 0, month = 1, day = 1] = key.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export function momentWords(iso: string, now: number, timeZone: string): string {
	const at = new Date(iso);
	const today = dayKey(new Date(now), timeZone);
	const key = dayKey(at, timeZone);
	const day =
		key === today
			? "Today"
			: key === nextDayKey(today)
				? "Tomorrow"
				: dayWords(at, now, timeZone, true);
	return `${day} at ${clockWords(at, timeZone)}`;
}

function repeatWords(item: AppReminderItem, cron: string): string {
	const words = cronWords(cron) ?? cron;
	if (item.everyWeeks !== null) {
		return `${item.everyWeeks === 2 ? "Every other week" : `Every ${item.everyWeeks} weeks`}: ${words}`;
	}
	if (item.everyDays !== null) {
		return `${item.everyDays === 2 ? "Every other day" : `Every ${item.everyDays} days`}: ${words.replace(/^Daily /, "")}`;
	}
	return words;
}

export function scheduleWords(item: AppReminderItem, now: number, timeZone: string): { main: string; next: string | null } {
	if (item.cron === null) return { main: momentWords(item.at, now, timeZone), next: null };
	const zone = tzAbbrev(timeZone, new Date(item.at));
	const until = item.until === null
		? ""
		: `, until ${dayWords(new Date(item.until), now, timeZone, false)}`;
	return { main: `${repeatWords(item, item.cron)} ${zone}${until}`, next: `Next: ${momentWords(item.at, now, timeZone)}` };
}

function CancelButton({ item, token, onDone }: { item: AppReminderItem; token: string | null; onDone: () => void }) {
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const cancel = async () => {
		if (busy) return;
		setBusy(true);
		setErr(null);
		try {
			await cancelReminder(token, item.id);
		} catch (e) {
			setErr(describe(e));
		} finally {
			setBusy(false);
			onDone();
		}
	};
	return (
		<>
			<button
				type="button"
				className="ghost danger"
				aria-label={`${busy ? "Cancelling" : "Cancel"} reminder: ${item.text}`}
				aria-disabled={busy}
				onClick={() => void cancel()}
			>
				{busy ? "Cancelling…" : "Cancel"}
			</button>
			{err !== null && <span className="error" role="alert">{err}</span>}
		</>
	);
}

export function RemindersSection({ token, now }: { token: string | null; now: number }) {
	const { data, error, refresh } = useLive("reminders");
	const heading = useRef<HTMLHeadingElement>(null);
	const cancelled = useRef<number | null>(null);
	useEffect(() => {
		const id = cancelled.current;
		if (id === null || data === null || data.reminders.some((item) => item.id === id)) return;
		cancelled.current = null;
		if (document.activeElement === null || document.activeElement === document.body) heading.current?.focus();
	}, [data]);
	const failed = error === null ? null : <p className="error" role="alert">{describe(error)}</p>;
	if (data === null || data.reminders.length === 0) {
		return failed === null ? null : (
			<>
				<h2 className="ops-h2">Reminders</h2>
				{failed}
			</>
		);
	}
	const reload = () => void refresh();
	return (
		<>
			<h2 className="ops-h2" ref={heading} tabIndex={-1}>Reminders ({data.reminders.length})</h2>
			{failed}
			<div className="dtable reminders-table" style={REMINDER_COLS}>
				<div className="dt-head" aria-hidden="true">
					<span>Reminder</span>
					<span>When</span>
					<span />
				</div>
				{data.reminders.map((item) => {
					const words = scheduleWords(item, now, data.serverTimeZone);
					return (
						<div className="dt-row dt-static" key={item.id}>
							<span className="dt-cell dt-main">{item.text}</span>
							<span className="dt-cell" data-label="When">
								<span>{words.main}</span>
								{words.next !== null && <small>{words.next}</small>}
							</span>
							<span className="dt-cell dt-status">
								<CancelButton
									item={item}
									token={token}
									onDone={() => {
										cancelled.current = item.id;
										reload();
									}}
								/>
							</span>
						</div>
					);
				})}
			</div>
		</>
	);
}
