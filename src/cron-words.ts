// Plain-words schedule for the operator-facing diff ("Daily 07:00"). Covers
// the shapes programs use in practice; anything else returns null and the
// caller shows the raw cron. Pure, dependency-free (the app imports it).

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function joined(items: readonly (string | null)[]): string {
	return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;
}

const num = /^\d+$/;

function clock(minute: string, hour: string): string | null {
	if (!num.test(minute) || !num.test(hour)) return null;
	const m = Number(minute);
	const h = Number(hour);
	if (m > 59 || h > 23) return null;
	return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function dayName(d: string): string | null {
	if (!num.test(d)) return null;
	const n = Number(d) % 7; // 7 is Sunday too
	return Number(d) > 7 ? null : (DAYS[n] ?? null);
}

function days(dow: string): string | null {
	if (dow === "1-5") return "Weekdays";
	if (dow === "0,6" || dow === "6,0" || dow === "6,7") return "Weekends";
	const span = /^([1-6])-([2-7])$/.exec(dow);
	if (span && Number(span[1]) < Number(span[2])) return `${dayName(span[1] ?? "") ?? ""} to ${dayName(span[2] ?? "") ?? ""}`;
	const parts = dow.split(",").map(dayName);
	const names = parts.filter((p): p is string => p !== null);
	if (names.length !== parts.length) return null;
	return `${names.join(", ")}`;
}

/** "Daily 07:00", "Weekdays 06:30", "Mondays 09:00"… or null when the shape is not covered. */
export function cronWords(cron: string): string | null {
	const f = cron.trim().split(/\s+/);
	if (f.length !== 5) return null;
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- length check above guarantees five fields
	const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];

	if (mon !== "*") {
		const at = clock(min, hour);
		const month = num.test(mon) ? MONTHS[Number(mon) - 1] : undefined;
		if (at === null || month === undefined || dow !== "*") return null;
		const span = /^(\d+)-(\d+)$/.exec(dom);
		if (span) return `${month} ${span[1]} to ${span[2]}, ${at}`;
		if (!num.test(dom)) return null;
		const every = month === "Feb" && Number(dom) === 29 ? "Every leap year" : "Every year";
		return `${every} on ${month} ${Number(dom)}, ${at}`;
	}

	const every = /^\*\/(\d+)$/;
	if (hour === "*" && dom === "*" && dow === "*") {
		if (min === "*") return "Every minute";
		const n = every.exec(min);
		if (n) return 60 % Number(n[1]) !== 0 ? null : n[1] === "1" ? "Every minute" : `Every ${n[1]} minutes`;
		if (num.test(min) && Number(min) <= 59)
			return min === "0" ? "Hourly" : `Hourly at :${min.padStart(2, "0")}`;
		return null;
	}
	if (min === "0" && dom === "*" && dow === "*") {
		const n = every.exec(hour);
		if (n) return 24 % Number(n[1]) !== 0 ? null : n[1] === "1" ? "Hourly" : `Every ${n[1]} hours`;
	}

	const times = hour.split(",").map((h) => clock(min, h));
	if (times.length > 4 || times.includes(null)) return null;
	const at = joined(times);

	if (dom === "*" && dow === "*") return `Daily ${at}`;
	if (dom === "*") {
		const d = days(dow);
		if (d === null) return null;
		const plural = /^[A-Za-z]+day$/.test(d) ? `${d}s` : d;
		return `${plural} ${at}`;
	}
	if (dow === "*" && num.test(dom) && Number(dom) >= 1 && Number(dom) <= 31) {
		return `Monthly on day ${dom}, ${at}`;
	}
	if (dow === "*" && dom === "L") return `Monthly on the last day, ${at}`;
	if (dow === "*" && /^\d+(,\d+){1,3}$/.test(dom)) return `Monthly on days ${joined(dom.split(","))}, ${at}`;
	const withLast = /^(\d+),L$/.exec(dom);
	if (dow === "*" && withLast) return `Monthly on day ${withLast[1]} and the last day, ${at}`;
	return null;
}

/** Short zone label ("CST") for an IANA name; falls back to the name itself. */
export function tzAbbrev(timeZone: string, at?: Date): string {
	try {
		const part = new Intl.DateTimeFormat("en-US", {
			hour: "2-digit",
			timeZone,
			timeZoneName: "short",
		})
			.formatToParts(at)
			.find((p) => p.type === "timeZoneName");
		return part?.value ?? timeZone;
	} catch {
		return timeZone;
	}
}
