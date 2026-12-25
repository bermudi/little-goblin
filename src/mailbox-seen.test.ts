import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, readFileSync } from "node:fs";
import { mailboxHash } from "./mailbox.ts";
import { openMailboxSeen } from "./mailbox-seen.ts";
import { tmpDb } from "./testkit.ts";

test("seen identities survive restart, trim after 90 days, and ignore an interrupted final write", () => {
	const path = tmpDb("mailbox-seen-");
	const old = mailboxHash("old");
	const recent = mailboxHash("recent");
	let now = Date.parse("2026-01-01");
	const time = () => now;
	const first = openMailboxSeen(path, time);
	first.record(old);
	first.checkpoint({ validity: "100", uid: 10 });
	now += 91 * 86_400_000;
	first.record(recent);
	appendFileSync(`${path}.jsonl`, '{"identity":"the last write was cut');
	const second = openMailboxSeen(path, time);
	expect(second.cursor()).toEqual({ validity: "100", uid: 10 });
	expect(second.has(old)).toBe(false);
	expect(second.has(recent)).toBe(true);
	expect(readFileSync(`${path}.jsonl`, "utf8")).toBe(`${JSON.stringify({ identity: recent, handledAt: now })}\n`);
});

test("a handled mail is remembered for 89 days, and a cut-off write does not spoil the next record", () => {
	const path = tmpDb("mailbox-seen-torn-");
	let now = Date.parse("2026-01-01");
	const time = () => now;
	openMailboxSeen(path, time).record(mailboxHash("first"));
	now += 89 * 86_400_000;
	appendFileSync(`${path}.jsonl`, '{"identity":"the last write was cut');
	openMailboxSeen(path, time).record(mailboxHash("second"));
	const reopened = openMailboxSeen(path, time);
	expect([reopened.has(mailboxHash("first")), reopened.has(mailboxHash("second"))]).toEqual([true, true]);
});

test("a record cut short by a full disk does not spoil the records after it", () => {
	const path = tmpDb("mailbox-seen-full-");
	const time = () => Date.parse("2026-01-01");
	const seen = openMailboxSeen(path, time);
	seen.record(mailboxHash("first"));
	const write = fs.writeSync;
	const full = spyOn(fs, "writeSync").mockImplementation((fd: number, data: string | NodeJS.ArrayBufferView) =>
		typeof data === "string" ? write(fd, data) : write(fd, data, 0, 10));
	try {
		expect(() => seen.record(mailboxHash("second"))).toThrow("durable");
	} finally {
		full.mockRestore();
	}
	seen.record(mailboxHash("third"));
	const reopened = openMailboxSeen(path, time);
	expect(["first", "second", "third"].map((id) => reopened.has(mailboxHash(id)))).toEqual([true, false, true]);
});
