import { join } from "node:path";
import { log } from "./log.ts";
import { fenceMailbox, mailboxSummary, matchesMailboxFilter, type Inbox, type MailboxFilter, type MailboxMessage, type MailboxReader } from "./mailbox.ts";
import { openMailboxSeen } from "./mailbox-seen.ts";
import type { System1Client } from "./system1.ts";
import { every, sleep } from "./timing.ts";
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
	{ pollMs = 5 * 60_000, retryMs = 5_000, maxRetryMs = 5 * 60_000 } = {},
) {
	let stopped = false;
	let reader: MailboxReader | null = null;
	let cycle = new AbortController();
	let signalled = false;
	let awake = Promise.withResolvers<void>();
	let outage: string | null = null;
	let backoff = retryMs;
	const registering = new Set<Promise<void>>();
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

	async function addWatch(
		source: MailboxReader,
		input: { conversationId: string; filter: MailboxFilter; reason: string },
		signal?: AbortSignal,
	) {
		const { promise, resolve } = Promise.withResolvers<void>();
		registering.add(promise);
		try {
			let baseline = null;
			try {
				const inbox = await source.open(signal);
				inbox.close();
				if (inbox.uidNext !== null) baseline = { validity: inbox.validity, uidNext: inbox.uidNext };
			} catch {
				if (!signal?.aborted) log.warn("could not open IMAP INBOX for the watch baseline", { mailbox: source.address });
			}
			if (stopped || signal?.aborted || deps.reader() !== source) {
				return { error: "mailbox watch was cancelled or the account changed" };
			}
			const { conversationId, filter, reason } = input;
			const watch = deps.watches.add({
				conversationId, reason, baseline,
				target: { kind: "mailbox", mailbox: source.address, mailboxId: source.id, filter },
			});
			return { id: watch.id, mailbox: source.address, state: watch.state };
		} finally {
			registering.delete(promise);
			resolve();
		}
	}

	async function deliver(inbox: Inbox, source: MailboxReader, signal: AbortSignal, headers: MailboxMessage) {
		while (registering.size > 0 && !signal.aborted) await Promise.all(registering);
		if (signal.aborted || deps.reader() !== source) return;
		const watches = deps.watches.active().filter(({ target, baseline, createdAt }) => {
			if (target.kind !== "mailbox" || target.mailboxId !== source.id) return false;
			const isNew = baseline !== null && "uidNext" in baseline && baseline.validity === inbox.validity
				? headers.uid >= baseline.uidNext
				: Math.floor(Date.parse(headers.arrivedAt) / 1000) > Math.floor(Date.parse(createdAt) / 1000);
			return isNew && matchesMailboxFilter(target.filter, headers);
		});
		if (watches.length === 0) return;
		const mail = mailboxSummary(inbox.validity, headers);
		const text = await fenceMailbox(JSON.stringify(mail, null, 2), deps.gate);
		if (signal.aborted || deps.reader() !== source) return;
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

	async function session(source: MailboxReader, controller: AbortController) {
		const { signal } = controller;
		const inbox = await source.open(signal, poke);
		let disconnected = false;
		void inbox.closed.then(() => { disconnected = true; poke(); });
		try {
			const seen = openMailboxSeen(join(deps.stateDir, `mailbox-${source.id}`), now);
			const previous = seen.cursor();
			if (previous !== null && previous.validity !== inbox.validity) {
				deps.notice(`The inbox for ${source.address} reset. Goblin is checking it again and will skip mail it already handled.`);
				log.warn("IMAP UIDVALIDITY reset — rescanning", { previous: previous.validity, current: inbox.validity });
			}
			if (previous?.validity !== inbox.validity) seen.checkpoint({ validity: inbox.validity, uid: 0 });
			poke();
			while (!signal.aborted && !disconnected) {
				if (!signalled) await awake.promise;
				awake = Promise.withResolvers<void>();
				signalled = false;
				if (signal.aborted || disconnected) break;
				seen.compact();
				const uids = await inbox.uids({ after: seen.cursor()!.uid });
				for (let offset = 0; offset < uids.length && !signal.aborted; offset += 100) {
					if (disconnected) throw new Error("IMAP connection dropped");
					const batch = uids.slice(offset, offset + 100);
					const headers = await inbox.headers(batch);
					if (disconnected) throw new Error("IMAP connection dropped");
					const byUid = new Map(headers.map((item) => [item.uid, item]));
					for (const uid of batch) {
						const item = byUid.get(uid);
						if (item === undefined || seen.has(item.identity)) continue;
						await deliver(inbox, source, signal, item);
						if (signal.aborted || deps.reader() !== source) return;
						seen.record(item.identity);
					}
					if (signal.aborted || deps.reader() !== source) return;
					seen.checkpoint({ validity: inbox.validity, uid: batch.at(-1)! });
				}
				backoff = retryMs;
				if (outage !== null) log.info("IMAP watch recovered");
				outage = null;
				log.debug("IMAP catch-up complete", { count: uids.length, validity: inbox.validity });
			}
			if (!signal.aborted) throw new Error("IMAP connection dropped");
		} finally {
			inbox.close();
		}
	}

	const running = (async () => {
		while (!stopped) {
			const next = deps.reader();
			if (next !== reader) {
				reader = next;
				outage = null;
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
				const error = err instanceof Error && err.message.startsWith("IMAP ") ? err.message : "local inbox processing failed";
				log.warn("IMAP watch interrupted — reconnecting", undefined, { reason: error });
				if (outage !== error) {
					try {
						deps.notice(`Mail watch for ${next.address} is temporarily unavailable. Goblin will reconnect and check for missed mail.`);
						outage = error;
					} catch (noticeError) {
						log.warn("IMAP outage notice failed", noticeError);
					}
				}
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
			ticker.cancel();
			cycle.abort();
			poke();
			await running;
		},
	};
}
