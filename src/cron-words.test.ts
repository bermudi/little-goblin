import { expect, test } from "bun:test";
import { cronWords } from "./cron-words.ts";

test("common shapes read as plain words", () => {
	expect(cronWords("0 7 * * *")).toBe("Daily 07:00");
	expect(cronWords("30 6 * * 1-5")).toBe("Weekdays 06:30");
	expect(cronWords("0 9 * * 0,6")).toBe("Weekends 09:00");
	expect(cronWords("0 9 * * 1")).toBe("Mondays 09:00");
	expect(cronWords("0 9 * * 1,3")).toBe("Monday, Wednesday 09:00");
	expect(cronWords("15 8 1 * *")).toBe("Monthly on day 1, 08:15");
	expect(cronWords("*/15 * * * *")).toBe("Every 15 minutes");
	expect(cronWords("0 * * * *")).toBe("Hourly");
	expect(cronWords("0 */6 * * *")).toBe("Every 6 hours");
	expect(cronWords("*/1 * * * *")).toBe("Every minute");
	expect(cronWords("0 */1 * * *")).toBe("Hourly");
	expect(cronWords("0 9 * * 1-3")).toBe("Monday to Wednesday 09:00");
	expect(cronWords("0 8,20 * * *")).toBe("Daily 08:00 and 20:00");
	expect(cronWords("0 8,14,20 * * 1-5")).toBe("Weekdays 08:00, 14:00 and 20:00");
	expect(cronWords("0 9 1,15 * *")).toBe("Monthly on days 1 and 15, 09:00");
	expect(cronWords("0 9 L * *")).toBe("Monthly on the last day, 09:00");
	expect(cronWords("0 9 15,L * *")).toBe("Monthly on day 15 and the last day, 09:00");
	expect(cronWords("0 9 14 9 *")).toBe("Every year on Sep 14, 09:00");
	expect(cronWords("0 8 22-26 12 *")).toBe("Dec 22 to 26, 08:00");
	expect(cronWords("0 9 29 2 *")).toBe("Every leap year on Feb 29, 09:00");
	expect(cronWords("0 9 28 2 *")).toBe("Every year on Feb 28, 09:00");
});

test("shapes it does not cover return null so the caller shows the raw cron", () => {
	expect(cronWords("0 9 * 6 *")).toBeNull();
	expect(cronWords("0 9 1 * 1")).toBeNull();
	expect(cronWords("0 25 * * *")).toBeNull();
	expect(cronWords("0 9 14 9 1")).toBeNull();
	expect(cronWords("0 9 14 13 *")).toBeNull();
	expect(cronWords("0 8,25 * * *")).toBeNull();
	expect(cronWords("0 9 * * 3-1")).toBeNull();
	expect(cronWords("nonsense")).toBeNull();
});

test("a step that does not divide the hour or the day is not called even", () => {
	expect(cronWords("*/45 * * * *")).toBeNull();
	expect(cronWords("*/90 * * * *")).toBeNull();
	expect(cronWords("*/25 * * * *")).toBeNull();
	expect(cronWords("0 */5 * * *")).toBeNull();
	expect(cronWords("*/20 * * * *")).toBe("Every 20 minutes");
	expect(cronWords("0 */8 * * *")).toBe("Every 8 hours");
});
