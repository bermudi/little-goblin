import { join } from "node:path";
import { log } from "./log.ts";
import { fenceMailbox, mailboxSummary, matchesMailboxFilter } from './mailbox.ts';
import type { Inbox, MailboxFilter, MailboxMessage, MailboxPosition, MailboxReader } from './mailbox.ts';
import { FAULT_HINTS, MailboxError, localFault, mailboxFault } from "./mailbox-fault.ts";
import { openMailboxSeen } from "./mailbox-seen.ts";
import type { System1Client } from "./system1.ts";
import { after, every, sleep } from "./timing.ts";
import type { Timer } from "./timing.ts";
import type { WakeStore } from "./wake-store.ts";
import type { Watches } from "./watches.ts";

interface WatcherDeps {
	reader(): MailboxReader | null;
	stateDir: string;
	watches: Watches;
	wakes: WakeStore;
	pump(): void;
	notice(text: string): void;
	gate?: Pick<System1Client, "decide">;
	now?: () => number;
}

export function startMailboxWatcher(
	deps: WatcherDeps,
	{ pollMs = 5 * 60_000, retryMs = 5_000, maxRetryMs = 5 * 60_000, noticeAfterMs = 10 * 60_000 } = {},
) {
	let stopped = false;
	let reader: MailboxReader | null = null;
	let cycle = new AbortController();
	let signalled = false;
	let awake = Promise.withResolvers<void>();
	let outage = false;
	let noticeTimer: Timer | null = null;
	let backoff = retryMs;
	const shutdown = new AbortController();
	let pending = Promise.resolve();
	let journal: { mailboxId: string; seen: ReturnType<typeof openMailboxSeen> } | null = null;
	const now = deps.now ?? Date.now;
	const poke = () => {
		signalled = true;
		awake.resolve();
	};
	const refresh = () => {
		if (stopped || reader === deps.reader()) return;
		cycle.abort();
		poke();
	};
	const ticker = every(pollMs, "IMAP catch-up poll", poke);
	const clearOutage = () => {
		noticeTimer?.cancel();
		noticeTimer = null;
		outage = false;
	};
	function fireNotice(source: MailboxReader) {
		noticeTimer = null;
		if (stopped || deps.reader() !== source) return;
		try {
			deps.notice(`Mail watch for ${source.address} is temporarily unavailable. Goblin will reconnect and check for missed mail.`);
		} catch (noticeError) {
			log.warn("IMAP outage notice failed", noticeError);
			noticeTimer = after(maxRetryMs, "IMAP outage notice", () => fireNotice(source));
		}
	}
	function startOutage(source: MailboxReader) {
		if (outage) return;
		outage = true;
		noticeTimer = after(noticeAfterMs, "IMAP outage notice", () => fireNotice(source));
	}

	function serial<T>(work: () => Promise<T>): Promise<T> {
		const result = pending.then(work);
		pending = result.then(() => {}, () => { journal = null; });
		return result;
	}

	const isCurrent = (source: MailboxReader, signal: AbortSignal) =>
		!stopped && !signal.aborted && deps.reader() === source;

	function cancelOldAccountWatches(source: MailboxReader) {
		const stale = deps.watches.active().flatMap((watch) =>
			watch.target.kind === "mailbox" && watch.target.mailboxId !== source.id
				? [{ id: watch.id, conversationId: watch.conversationId, address: watch.target.mailbox }]
				: [],
		);
		if (stale.length === 0) return;
		const ids = stale.map(({ id }) => `#${id}`).join(", ");
		const addresses = [...new Set(stale.map(({ address }) => address))].join(", ");
		const one = stale.length === 1;
		deps.notice(`Goblin is cancelling mailbox ${one ? "watch" : "watches"} ${ids} for ${addresses} because the configured inbox changed to ${source.address}. Set ${one ? "it" : "them"} again if needed.`);
		for (const { id, conversationId } of stale) deps.watches.cancel(id, conversationId);
	}

	function seenFor(source: MailboxReader) {
		if (journal?.mailboxId !== source.id) {
			journal = { mailboxId: source.id, seen: openMailboxSeen(join(deps.stateDir, `mailbox-${source.id}`), now) };
		}
		return journal.seen;
	}

	function selectGeneration(source: MailboxReader, inbox: Inbox) {
		const seen = seenFor(source);
		const previous = seen.cursor();
		if (previous !== null && previous.validity !== inbox.validity) {
			deps.notice(`The inbox for ${source.address} reset. Goblin is checking it again and will skip mail it already handled.`);
			log.warn("IMAP UIDVALIDITY reset — rescanning", { previous: previous.validity, current: inbox.validity });
		}
		if (previous?.validity !== inbox.validity) seen.checkpoint({ validity: inbox.validity, uid: 0 });
		return seen;
	}

	async function addWatch(
		source: MailboxReader,
		input: { conversationId: string; filter: MailboxFilter; reason: string; handoverRoots?: readonly string[] },
		callerSignal?: AbortSignal,
	) {
		const signal = callerSignal === undefined ? shutdown.signal : AbortSignal.any([shutdown.signal, callerSignal]);
		const cancelled = "mailbox watch was cancelled or the account changed";
		try {
			return await serial(async () => {
				if (!isCurrent(source, signal)) return { error: cancelled };
				const snapshotStartedAt = now();
				let inbox: Inbox | undefined;
				let baseline: MailboxPosition;
				try {
					cancelOldAccountWatches(source);
					inbox = await source.open(signal);
					let disconnected = false;
					void inbox.closed.then(() => { disconnected = true; });
					const check = () => {
						if (!isCurrent(source, signal)) throw new Error(cancelled);
						if (disconnected) throw new MailboxError("IMAP connection dropped", "network");
					};
					check();
					if (inbox.uidNext === null) throw new MailboxError("IMAP INBOX did not report UIDNEXT", "server");
					const seen = selectGeneration(source, inbox);
					await scan(inbox, source, seen, check, inbox.uidNext);
					check();
					baseline = { validity: inbox.validity, uidNext: inbox.uidNext, snapshotStartedAt };
				} catch (err) {
					journal = null;
					if (!isCurrent(source, signal)) return { error: cancelled };
					const cause = mailboxFault(err);
					log.warn("could not prepare the dedicated inbox for a watch", { mailbox: source.address },
						{ reason: err instanceof MailboxError ? err.message : "local watch setup failed", cause, ...localFault(err) });
					return { error: `no mailbox watch was created: ${FAULT_HINTS[cause]}`, cause };
				} finally {
					inbox?.close();
				}
				if (!isCurrent(source, signal)) return { error: cancelled };
				const { conversationId, filter, reason, handoverRoots } = input;
				const watch = deps.watches.add({
					conversationId, reason, baseline,
					target: { kind: "mailbox", mailbox: source.address, mailboxId: source.id, filter },
					...(handoverRoots === undefined ? {} : { handoverRoots }),
				});
				return { id: watch.id, mailbox: source.address, state: watch.state };
			});
		} finally {
			poke();
		}
	}

	async function deliver(inbox: Inbox, source: MailboxReader, check: () => void, headers: MailboxMessage) {
		const watches = deps.watches.active().filter(({ target, baseline, createdAt }) => {
			if (target.kind !== "mailbox" || target.mailboxId !== source.id) return false;
			const position = baseline !== null && "uidNext" in baseline ? baseline : null;
			const arrivedSecond = Math.floor(Date.parse(headers.arrivedAt) / 1000);
			const isNew = position?.validity === inbox.validity
				? headers.uid >= position.uidNext
				: position?.snapshotStartedAt !== undefined
					? arrivedSecond >= Math.floor(position.snapshotStartedAt / 1000)
					: arrivedSecond > Math.floor(Date.parse(createdAt) / 1000);
			return isNew && matchesMailboxFilter(target.filter, headers);
		});
		if (watches.length === 0) return;
		const mail = mailboxSummary(source.id, inbox.validity, headers);
		const text = await fenceMailbox(JSON.stringify(mail, null, 2), deps.gate);
		check();
		let fired = false;
		for (const watch of watches) {
			fired = deps.watches.fire(watch.id, deps.wakes, {
				conversationId: watch.conversationId,
				text: `[watch #${watch.id} fired] Mail arrived in ${source.address}: ${watch.reason}\n\n${text}`,
				facts: { mailbox: source.address, id: mail.id },
				origin: "watch",
			}) || fired;
		}
		if (fired) deps.pump();
	}

	async function scan(
		inbox: Inbox, source: MailboxReader, seen: ReturnType<typeof openMailboxSeen>, check: () => void, before?: number,
	) {
		seen.compact();
		// oxlint-disable-next-line typescript/no-non-null-assertion -- both scan callers checkpoint or verify a cursor before calling (selectGeneration, and the session loop's validity check)
		const cursor = seen.cursor()!.uid;
		const listed = await inbox.uids({ after: cursor });
		check();
		const uids = before === undefined ? listed : listed.filter((uid) => uid < before);
		for (let offset = 0; offset < uids.length; offset += 100) {
			const batch = uids.slice(offset, offset + 100);
			const headers = await inbox.headers(batch);
			check();
			const byUid = new Map(headers.map((item) => [item.uid, item]));
			for (const uid of batch) {
				const item = byUid.get(uid);
				if (item === undefined) {
					if (before !== undefined) throw new MailboxError("IMAP INBOX changed during watch catch-up", "server");
					continue;
				}
				if (seen.has(item.identity)) continue;
				await deliver(inbox, source, check, item);
				check();
				seen.record(item.identity);
			}
			// oxlint-disable-next-line typescript/no-non-null-assertion -- offset < uids.length bounds the slice, so batch is non-empty
			seen.checkpoint({ validity: inbox.validity, uid: batch.at(-1)! });
		}
		// oxlint-disable-next-line typescript/no-non-null-assertion -- the before path only runs after selectGeneration checkpointed a cursor
		if (before !== undefined && before - 1 > seen.cursor()!.uid) {
			seen.checkpoint({ validity: inbox.validity, uid: before - 1 });
		}
		log.debug("IMAP catch-up complete", { count: uids.length, validity: inbox.validity, beforeUid: before ?? null });
	}

	async function session(source: MailboxReader, controller: AbortController) {
		const { signal } = controller;
		const inbox = await serial(async () => {
			if (!isCurrent(source, signal)) return null;
			cancelOldAccountWatches(source);
			const selected = await source.open(signal, poke);
			try {
				if (!isCurrent(source, signal)) {
					selected.close();
					return null;
				}
				selectGeneration(source, selected);
				return selected;
			} catch (err) {
				selected.close();
				throw err;
			}
		});
		if (inbox === null) return;
		let disconnected = false;
		void inbox.closed.then(() => { disconnected = true; poke(); });
		const check = () => {
			if (!isCurrent(source, signal) || disconnected) throw new MailboxError("IMAP connection dropped", "network");
		};
		try {
			poke();
			while (!signal.aborted && !disconnected) {
				if (!signalled) await awake.promise;
				awake = Promise.withResolvers<void>();
				signalled = false;
				if (signal.aborted || disconnected) break;
				const scanned = await serial(async () => {
					check();
					const seen = seenFor(source);
					if (seen.cursor()?.validity !== inbox.validity) return false;
					await scan(inbox, source, seen, check);
					return true;
				});
				if (!scanned) return;
				backoff = retryMs;
				if (outage) log.info("IMAP watch recovered");
				clearOutage();
			}
			if (!signal.aborted) throw new MailboxError("IMAP connection dropped", "network");
		} finally {
			inbox.close();
		}
	}

	const running = (async () => {
		while (!stopped) {
			const next = deps.reader();
			if (next !== reader) {
				reader = next;
				clearOutage();
				backoff = retryMs;
			}
			if (next === null) {
				awake = Promise.withResolvers<void>();
				await awake.promise;
				continue;
			}
			cycle = new AbortController();
			try {
				await session(next, cycle);
			} catch (err) {
				if (cycle.signal.aborted || stopped) continue;
				const reason = err instanceof MailboxError ? err.message : "local inbox processing failed";
				log.warn("IMAP watch interrupted — reconnecting", undefined, { reason, cause: mailboxFault(err), ...localFault(err) });
				startOutage(next);
				await sleep(backoff, cycle.signal);
				backoff = Math.min(backoff * 2, maxRetryMs);
			}
		}
	})();
	return {
		addWatch,
		refresh,
		async stop() {
			stopped = true;
			clearOutage();
			shutdown.abort();
			ticker.cancel();
			cycle.abort();
			poke();
			await running;
			await pending;
		},
	};
}
