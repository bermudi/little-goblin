import { expect, test } from "bun:test";
import { dirname } from "node:path";
import { mailboxTool } from "./agent/tools/mailbox.ts";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import { mailboxHash, type Inbox, type MailboxMessage, type MailboxReader } from "./mailbox.ts";
import type { MailboxFault } from "./mailbox-fault.ts";
import { MailboxError } from "./mailbox-fault.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { openMailboxSeen } from "./mailbox-seen.ts";
import { startMailboxWatcher } from "./mailbox-watcher.ts";
import { System1Error } from "./system1.ts";
import { deferred, sleep, tmpDb, waitUntil } from "./testkit.ts";
import { openWakeStore } from "./wake-store.ts";
import { makeWatches } from "./watches.ts";

function fixture(
	pollMs = 60_000,
	gate?: Parameters<typeof startMailboxWatcher>[0]["gate"],
	noticeAfterMs = 10 * 60_000,
) {
	const db = tmpDb("goblin-mailbox-watch-");
	const store = openStore(db);
	const wakes = openWakeStore(store.db);
	const conv = store.resolve(appAddress("mail-test"), "/tmp");
	const stateDir = dirname(db);
	let now = Date.parse("2026-12-09T01:00:00Z");
	const watches = makeWatches(store.db, () => new Date(now));
	let validity = "101";
	let messages: MailboxMessage[] = [];
	let active: { close(): void; arrival?: () => void } | null = null;
	let offline = false;
	let openError: Error = new MailboxError("IMAP connection refused", "network");
	let noticeFails = false;
	let attempts = 0;
	let hanging: { promise: Promise<void>; started: PromiseWithResolvers<void>; release(): void } | null = null;
	let configured = true;
	let holdCatchUp: (() => Promise<void>) | undefined;
	let holdWatchScan: (() => Promise<void>) | undefined;
	let listingForWatch: (() => void) | undefined;
	let reportsUidNext = true;
	const scans: number[] = [];
	const notices: string[] = [];
	let reader: MailboxReader = {
		address: "goblin@example.test",
		id: mailboxHash("test-inbox"),
		async open(signal, arrival) {
			attempts += 1;
			if (offline) throw openError;
			if (hanging !== null) {
				const current = hanging;
				hanging = null;
				current.started.resolve();
				await new Promise<void>((resolve, reject) => {
					if (signal?.aborted === true) {
						reject(new Error("IMAP connection aborted"));
						return;
					}
					const abort = () => reject(new Error("IMAP connection aborted"));
					signal?.addEventListener("abort", abort, { once: true });
					void current.promise.then(() => {
						signal?.removeEventListener("abort", abort);
						resolve();
					});
				});
			}
			const { promise: closed, resolve } = Promise.withResolvers<void>();
			const generation = messages;
			const inbox: Inbox = {
				validity,
				uidNext: reportsUidNext ? Math.max(0, ...generation.map((item) => item.uid)) + 1 : null,
				closed,
				close() { resolve(); if (active === connection) active = null; },
				async uids({ after = 0 }) {
					scans.push(after);
					if (arrival !== undefined) await holdWatchScan?.();
					else listingForWatch?.();
					return generation.filter((m) => m.uid > after).map((m) => m.uid);
				},
				async headers(uids) {
					if (arrival === undefined) await holdCatchUp?.();
					return generation.filter((m) => uids.includes(m.uid));
				},
				async read() { return null; },
			};
			const connection = { close: inbox.close, ...(arrival ? { arrival } : {}) };
			if (arrival !== undefined) active = connection;
			return inbox;
		},
	};
	const start = () => startMailboxWatcher({
		reader: () => configured ? reader : null, stateDir, watches, wakes, pump() {}, now: () => now,
		notice: (text) => { if (noticeFails) throw new Error("notice delivery failed"); notices.push(text); },
		...(gate ? { gate } : {}),
	}, { pollMs, retryMs: 5, maxRetryMs: 10, noticeAfterMs });
	const register = async (owner: ReturnType<typeof start>, subject: string, abortSignal?: AbortSignal) => {
		const tool = mailboxTool({
			reader: () => configured ? reader : null, conversationId: conv.id, addWatch: owner.addWatch,
			async requestDraft() { throw new Error("unexpected draft"); },
			async withdrawDraft() { throw new Error("unexpected cancel"); },
			waitingDrafts() { throw new Error("unexpected waiting"); },
		});
		return tool.execute({ action: "watch", filter: { subject }, reason: "notify me" },
			{ toolCallId: "watch", ...(abortSignal === undefined ? {} : { abortSignal }) });
	};
	const watch = (subject: string) => watches.add({
		conversationId: conv.id,
		target: { kind: "mailbox", mailbox: reader.address, mailboxId: reader.id, filter: { subject } },
		reason: "notify me",
		baseline: null,
	}).id;
	const add = (uid: number, subject: string, identity: string, push = true, arrivedAt?: string, elapsedMs = 1000) => {
		now += elapsedMs;
		messages.push({
			uid, subject, identity: mailboxHash(identity),
			arrivedAt: arrivedAt ?? new Date(now).toISOString(),
			from: "sender@example.test", to: reader.address, cc: "", date: "",
		});
		if (push) active?.arrival?.();
	};
	const seen = () => openMailboxSeen(`${stateDir}/mailbox-${reader.id}`, () => now);
	return {
		start, watch, add, seen, notices, scans, watches, wakes, store, register,
		attempts: () => attempts,
		failWith(error: Error) { openError = error; },
		read: () => mailboxTool({
			reader: () => reader, conversationId: conv.id,
			async addWatch() { throw new Error("unexpected watch"); },
			async requestDraft() { throw new Error("unexpected draft"); },
			async withdrawDraft() { throw new Error("unexpected cancel"); },
			waitingDrafts() { throw new Error("unexpected waiting"); },
		}).execute({ action: "search" }, { toolCallId: "search" }),
		failNotice(value: boolean) { noticeFails = value; },
		hangOpen() {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			hanging = { promise: release.promise, started, release: release.resolve };
			return { started: started.promise, release: () => release.resolve() };
		},
		changeAccount() { reader = { ...reader, address: "replacement@example.test", id: mailboxHash("replacement") }; },
		disable() { configured = false; },
		reader: () => reader,
		onWatchListing(run: () => void) { listingForWatch = run; },
		omitUidNext() { reportsUidNext = false; },
		holdCatchUp(hold: () => Promise<void>) { holdCatchUp = hold; },
		holdWatchScan(hold: () => Promise<void>) { holdWatchScan = hold; },
		advance(elapsedMs: number) { now += elapsedMs; },
		reset(next: string) { validity = next; messages = []; active?.close(); },
		drop() { active?.close(); },
		online(value: boolean) { offline = !value; if (!value) active?.close(); },
	};
}

test("a new mailbox watch skips unscanned mail and fires for new mail in the same second", async () => {
	const f = fixture();
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		const second = "2026-12-09T01:00:00.000Z";
		f.add(3, "report", "before", false, second, 100);
		const watch = await f.register(owner, "report");
		expect(watch).toMatchObject({ state: "active" });
		f.add(4, "report", "after", true, second, 100);
		await waitUntil(() => f.seen().cursor()?.uid === 4, "mail scanned");
		expect(f.wakes.pending().map((wake) => wake.text)).toEqual([expect.stringContaining(`"id": "${mailboxHash("test-inbox")}:101:4"`)]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("mail that lands during watch catch-up survives a reset before the next scan", async () => {
	const catchingUp = deferred<void>();
	const release = deferred<void>();
	const resumeWatchScan = deferred<void>();
	const f = fixture();
	f.holdCatchUp(() => { catchingUp.resolve(); return release.promise; });
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		f.holdWatchScan(() => resumeWatchScan.promise);
		const second = "2026-12-09T01:00:00.000Z";
		f.add(1, "report", "existing", false, second, 100);
		const registration = f.register(owner, "report");
		await Promise.race([catchingUp.promise, registration.then(() => { throw new Error("watch saved before catch-up"); })]);
		f.add(2, "report", "after snapshot", true, second, 100);
		f.advance(1000);
		expect(f.watches.active()).toEqual([]);
		release.resolve();
		expect(await registration).toMatchObject({ state: "active" });
		f.reset("102");
		f.add(1, "report", "existing", false, second);
		f.add(2, "report", "after snapshot", false, second);
		resumeWatchScan.resolve();
		await waitUntil(() => f.seen().cursor()?.validity === "102" && f.seen().cursor()?.uid === 2, "reset scanned");
		expect(f.wakes.pending().map((wake) => wake.text)).toEqual([expect.stringContaining(`"id": "${mailboxHash("test-inbox")}:102:2"`)]);
	} finally {
		release.resolve();
		resumeWatchScan.resolve();
		await owner.stop();
		f.store.close();
	}
});

test("a watch is not created while the inbox is unavailable", async () => {
	const f = fixture();
	f.online(false);
	const owner = f.start();
	try {
		expect(await f.register(owner, "report")).toMatchObject({ error: expect.stringContaining("retry") });
		expect(f.watches.active()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test.each(["at boot", "on refresh"] as const)("a different account %s cancels old mailbox watches with a notice", async (when) => {
	const f = fixture();
	const watch = f.watch("report");
	const old = f.watches.get(watch)!;
	const timer = f.watches.add({
		conversationId: old.conversationId, target: { kind: "time", at: old.createdAt },
		reason: "unrelated", baseline: { at: old.createdAt },
	});
	if (when === "at boot") f.changeAccount();
	const owner = f.start();
	try {
		if (when === "on refresh") {
			await waitUntil(() => f.scans.length > 0, "old inbox scanned");
			f.changeAccount();
			owner.refresh();
		}
		f.add(1, "report", "from the other account");
		await waitUntil(() => f.seen().cursor()?.uid === 1, "different inbox scanned");
		expect(f.watches.get(watch)?.state).toBe("cancelled");
		expect(f.watches.active().map(({ id }) => id)).toEqual([timer.id]);
		expect(f.notices).toEqual([`Goblin is cancelling mailbox watch #${watch} for goblin@example.test because the configured inbox changed to replacement@example.test. Set it again if needed.`]);
		expect(f.wakes.pending()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test.each(["account change", "caller abort"] as const)("%s during catch-up leaves no watch behind", async (cause) => {
	const catchingUp = deferred<void>();
	const release = deferred<void>();
	const f = fixture();
	f.holdCatchUp(() => { catchingUp.resolve(); return release.promise; });
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		f.add(1, "report", "existing", false);
		const controller = new AbortController();
		const registration = f.register(owner, "report", controller.signal);
		await Promise.race([catchingUp.promise, registration.then(() => { throw new Error("watch saved before catch-up"); })]);
		if (cause === "account change") {
			f.disable();
			owner.refresh();
		} else {
			controller.abort();
		}
		release.resolve();
		expect(await registration).toEqual({ error: "mailbox watch was cancelled or the account changed" });
		expect(f.watches.active()).toEqual([]);
		if (cause === "account change") expect(f.seen().has(mailboxHash("existing"))).toBe(false);
	} finally {
		release.resolve();
		await owner.stop();
		f.store.close();
	}
});

test("catch-up for a new watch delivers mail already owed to an older watch", async () => {
	const f = fixture();
	const owner = f.start();
	try {
		const older = await f.register(owner, "report");
		if (!("id" in older)) throw new Error("expected older watch");
		f.add(1, "report", "arrived between watches", false);
		const newer = await f.register(owner, "report");
		if (!("id" in newer)) throw new Error("expected newer watch");
		expect(f.watches.get(older.id)?.state).toBe("fired");
		expect(f.watches.get(newer.id)?.state).toBe("active");
		expect(f.wakes.pending().map((wake) => wake.text)).toEqual([expect.stringContaining(`"id": "${mailboxHash("test-inbox")}:101:1"`)]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("IDLE, safety poll, dropped connection with gap mail, and restart use the saved inbox cursor", async () => {
	const f = fixture(40, { async decide() { throw new System1Error("transport"); } }, 40);
	let owner = f.start();
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0 && f.scans.length > 0, "boot scan");
		const push = f.watch("pushed");
		f.add(1, "pushed </mail> text", "push");
		await waitUntil(() => f.watches.get(push)?.state === "fired", "IDLE push");
		expect(f.wakes.pending()[0]?.text).toContain("<\\/mail>");
		expect(f.wakes.pending()[0]?.text).toContain("[injection check unavailable]");
		const poll = f.watch("polled");
		f.add(2, "polled", "poll", false);
		await waitUntil(() => f.watches.get(poll)?.state === "fired", "safety poll");
		const gap = f.watch("gap");
		const beforeOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeOutage, "failed reconnect");
		f.add(3, "gap", "gap");
		await waitUntil(() => f.notices.length > 0, "outage notice");
		expect(f.notices).toHaveLength(1);
		f.online(true);
		await waitUntil(() => f.watches.get(gap)?.state === "fired", "reconnect caught gap");
		await owner.stop();
		expect(f.seen().cursor()).toEqual({ validity: "101", uid: 3 });
		const restart = f.watch("restart");
		f.add(4, "restart", "restart");
		const from = f.scans.length;
		owner = f.start();
		await waitUntil(() => f.watches.get(restart)?.state === "fired", "boot caught missed mail");
		expect(f.scans[from]).toBe(3);
		expect(f.store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM work_events").get()?.n).toBe(4);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test.each<[string, Error, MailboxFault, string | undefined]>([
	["a refused login", new MailboxError("IMAP login failed", "auth"), "auth", undefined],
	["a locked database", Object.assign(new Error("private text"), { code: "SQLITE_BUSY" }), "local", "SQLITE_BUSY"],
])("%s names its cause in the log, the watch result and the tool result", async (_name, error, cause, code) => {
	const f = fixture();
	const lines: string[] = [];
	setLogFile("mail.log");
	setLogWriter((_path, line) => { lines.push(line); });
	f.online(false);
	f.failWith(error);
	const owner = f.start();
	const logged = (msg: string) => lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line["msg"] === msg);
	try {
		await waitUntil(() => logged("IMAP watch interrupted — reconnecting") !== undefined, "interrupted watch logged");
		expect(await f.register(owner, "any")).toMatchObject({ error: expect.stringContaining("no mailbox watch was created"), cause });
		expect(await f.read()).toMatchObject({ error: expect.stringContaining("could not read the dedicated inbox"), cause });
		for (const msg of [
			"IMAP watch interrupted — reconnecting",
			"could not prepare the dedicated inbox for a watch",
			"dedicated mailbox tool could not read INBOX",
		]) expect([msg, logged(msg)?.["cause"], logged(msg)?.["code"]]).toEqual([msg, cause, code]);
		expect(lines.join("")).not.toContain("private text");
	} finally {
		await owner.stop();
		f.store.close();
		setLogFile(null);
		setLogWriter(null);
	}
});

test("a short outage posts no notice and recovery catches up gap mail", async () => {
	const f = fixture(60_000, undefined, 5_000);
	const owner = f.start();
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0, "boot scan");
		const gap = f.watch("gap");
		const beforeOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeOutage, "first failed reconnect");
		f.add(1, "gap", "gap");
		await waitUntil(() => f.attempts() >= beforeOutage + 4, "several failed reconnects");
		f.online(true);
		await waitUntil(() => f.watches.get(gap)?.state === "fired", "reconnect caught gap");
		expect(f.notices.filter((text) => text.includes("temporarily unavailable"))).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("a long outage posts one notice even when the error changes, and a new outage posts a new notice", async () => {
	const f = fixture(60_000, undefined, 40);
	const owner = f.start();
	const outageNotices = () => f.notices.filter((text) => text.includes("temporarily unavailable"));
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0, "boot scan");
		const beforeOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeOutage, "first failed reconnect");
		f.failWith(new MailboxError("IMAP TLS connection failed", "tls"));
		await waitUntil(() => f.attempts() >= beforeOutage + 3, "failures with the new error");
		await waitUntil(() => outageNotices().length === 1, "outage notice");
		await waitUntil(() => f.attempts() >= beforeOutage + 6, "more failures after the notice");
		expect(outageNotices()).toHaveLength(1);
		const scans = f.scans.length;
		f.online(true);
		await waitUntil(() => f.scans.length > scans, "recovered");
		const beforeSecondOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeSecondOutage, "second outage failure");
		await waitUntil(() => outageNotices().length === 2, "second outage notice");
		expect(outageNotices()).toHaveLength(2);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("an outage notice fires while a reconnect attempt hangs, and recovery posts no second notice", async () => {
	const f = fixture(60_000, undefined, 40);
	const owner = f.start();
	const outageNotices = () => f.notices.filter((text) => text.includes("temporarily unavailable"));
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0, "boot scan");
		const hung = f.hangOpen();
		const beforeOutage = f.attempts();
		f.drop();
		await hung.started;
		expect(f.attempts()).toBeGreaterThan(beforeOutage);
		await waitUntil(() => outageNotices().length === 1, "notice while attempt hangs", 1_000);
		const scans = f.scans.length;
		hung.release();
		await waitUntil(() => f.scans.length > scans, "recovered");
		await sleep(60);
		expect(outageNotices()).toHaveLength(1);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("a failing notice does not turn reconnects into a hot loop and is retried", async () => {
	const f = fixture(60_000, undefined, 40);
	f.failNotice(true);
	const owner = f.start();
	const outageNotices = () => f.notices.filter((text) => text.includes("temporarily unavailable"));
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0, "boot scan");
		const beforeOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeOutage, "first failed reconnect");
		await sleep(100);
		const attempts = f.attempts();
		await sleep(100);
		expect(f.attempts() - attempts).toBeLessThanOrEqual(25);
		expect(f.notices).toEqual([]);
		f.failNotice(false);
		await waitUntil(() => outageNotices().length === 1, "retried notice");
		await sleep(100);
		expect(outageNotices()).toHaveLength(1);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("stopping during an outage before the deadline posts no notice", async () => {
	const f = fixture(60_000, undefined, 100);
	const owner = f.start();
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 0, "boot scan");
		const beforeOutage = f.attempts();
		f.online(false);
		await waitUntil(() => f.attempts() > beforeOutage, "failed reconnect");
		await owner.stop();
		await sleep(150);
		expect(f.notices).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("UIDVALIDITY reset fires for creation-second gap mail once and skips pre-existing and old restored mail", async () => {
	const f = fixture();
	f.add(20, "duplicate", "previous", false);
	const owner = f.start();
	try {
		await waitUntil(() => f.seen().cursor()?.uid === 20, "initial history recorded with no watches");
		expect(f.seen().has(mailboxHash("previous"))).toBe(true);
		const duplicate = await f.register(owner, "duplicate");
		const second = "2026-12-09T01:00:01Z";
		f.add(21, "restored", "unscanned", false, second, 100);
		const restored = await f.register(owner, "restored");
		const gap = await f.register(owner, "gap");
		if (!("id" in duplicate && "id" in restored && "id" in gap)) throw new Error("expected watches");
		f.reset("102");
		f.add(1, "duplicate", "previous");
		f.add(2, "restored", "old-unknown", false, "2025-01-01T00:00:00Z");
		f.add(3, "restored", "unscanned", false, second, 100);
		f.add(4, "gap", "new", true, second, 100);
		await waitUntil(() => f.seen().cursor()?.validity === "102" && f.seen().cursor()?.uid === 4, "UID reset rescan");
		expect(f.scans).toContain(0);
		expect(f.notices.filter((text) => text.includes("reset"))).toHaveLength(1);
		expect(f.watches.get(duplicate.id)?.state).toBe("active");
		expect(f.watches.get(restored.id)?.state).toBe("active");
		expect(f.watches.get(gap.id)?.state).toBe("fired");
		const next = f.watch("gap");
		f.add(5, "gap", "new");
		await waitUntil(() => f.seen().cursor()?.uid === 5, "duplicate handled");
		expect(f.watches.get(next)?.state).toBe("active");
		expect(f.wakes.pending().length).toBe(1);
		f.add(6, "gap", "different");
		await waitUntil(() => f.watches.get(next)?.state === "fired", "distinct mail fires");
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("cancelling a watch during scoring wins over the pending wake", async () => {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<never>();
	const f = fixture(60_000, { decide() { entered.resolve(); return resume.promise; } });
	const watch = f.watch("report");
	const owner = f.start();
	try {
		f.add(1, "report", "race");
		await entered.promise;
		const row = f.watches.get(watch)!;
		expect(f.watches.cancel(watch, row.conversationId)).toBe(true);
		resume.reject(new System1Error("transport"));
		await waitUntil(() => f.seen().cursor()?.uid === 1, "mail handled");
		expect(f.wakes.pending()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("mail that lands while a new watch is catching up still wakes that watch", async () => {
	const f = fixture();
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		f.onWatchListing(() => f.add(1, "report", "lands during catch-up", true));
		expect(await f.register(owner, "report")).toMatchObject({ state: "active" });
		await waitUntil(() => f.wakes.pending().length === 1, "the late mail wakes the new watch");
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("an inbox that cannot say where new mail starts gets no watch", async () => {
	const f = fixture();
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		f.omitUidNext();
		expect(await f.register(owner, "report")).toMatchObject({ error: expect.stringContaining("retry") });
		expect(f.watches.active()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("a watch keeps its handover, and a watch with no saved position fires only for later mail", async () => {
	const f = fixture();
	const legacy = f.watch("report");
	const owner = f.start();
	try {
		f.add(1, "report", "from before the watch", true, "2026-12-09T00:00:00.000Z");
		await waitUntil(() => f.seen().cursor()?.uid === 1, "old mail scanned");
		expect(f.watches.get(legacy)?.state).toBe("active");
		f.add(2, "report", "after the watch");
		await waitUntil(() => f.watches.get(legacy)?.state === "fired", "later mail fires");
		const { conversationId } = f.watches.get(legacy)!;
		await owner.addWatch(f.reader(), { conversationId, filter: {}, reason: "report back", handoverRoots: ["watch:1"] });
		expect(f.store.db.query("SELECT handover_roots_json AS roots FROM mailbox_watches WHERE state = 'active'").all()).toEqual([{ roots: '["watch:1"]' }]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("mail scored while the account changes wakes nothing", async () => {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<never>();
	const f = fixture(60_000, { decide() { entered.resolve(); return resume.promise; } });
	f.watch("report");
	const owner = f.start();
	try {
		f.add(1, "report", "race");
		await entered.promise;
		f.changeAccount();
		owner.refresh();
		resume.reject(new System1Error("transport"));
		await waitUntil(() => f.notices.length === 1, "old watches cancelled");
		expect(f.wakes.pending()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("a long outage keeps retrying at a bounded pace, and the next account gets its own notice", async () => {
	const f = fixture(60_000, undefined, 20);
	f.online(false);
	const owner = f.start();
	try {
		await waitUntil(() => f.attempts() >= 25, "steady reconnect attempts", 2_000);
		expect(f.notices).toHaveLength(1);
		f.changeAccount();
		owner.refresh();
		await waitUntil(() => f.notices.length === 2, "notice for the new account", 2_000);
		expect(f.notices[1]).toContain("replacement@example.test");
	} finally {
		await owner.stop();
		f.store.close();
	}
});

test("a settings reload keeps the connection, and stopping abandons a watch that is still connecting", async () => {
	const f = fixture();
	const owner = f.start();
	try {
		await waitUntil(() => f.scans.length > 0, "initial scan");
		const connected = f.attempts();
		owner.refresh();
		f.add(1, "report", "after reload");
		await waitUntil(() => f.seen().cursor()?.uid === 1, "mail scanned");
		expect(f.attempts()).toBe(connected);
		const hang = f.hangOpen();
		const registration = f.register(owner, "report");
		await hang.started;
		await owner.stop();
		expect(await registration).toEqual({ error: "mailbox watch was cancelled or the account changed" });
		expect(f.watches.active()).toEqual([]);
	} finally {
		await owner.stop();
		f.store.close();
	}
});
