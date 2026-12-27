// Each enabled mail filter runs since its history-id cursor and hands
// new matches to the program firing owner's entry point — which owns
// the checkpoint; the watcher never writes program state. Outbox
// draft expiry is the approval gate's job.

import { compareHistoryIds, HistoryExpiredError, mailCheckpoint, readMailCheckpoint } from './mail.ts';
import type { MailHistory, MailHit, MailPoller } from './mail.ts';
import type { Program, ProgramsStore } from "./programs.ts";
import { log } from "./log.ts";
import { appConversationOf } from "./targets.ts";
import { every } from "./timing.ts";

export interface MailWatcherDeps {
	programs: ProgramsStore;
	/** Live poll client, or null when mail is unconfigured. */
	reader(): MailPoller | null;
	/** The firing owner's mail entry point (scheduler.ts's fireMail) —
	 *  owns the fire and the checkpoint policy. Async: the injection
	 *  check scores the event before the turn lands. */
	fire(program: Program, hits: MailHit[], checkpoint: string, now: Date): Promise<void>;
	notify(program: Program, cause: string): Promise<void>;
	/** Test door for the poll clock. */
	now?(): Date;
}

export interface MailWatcher {
	/** One scan now; after stop this only joins existing work (or is a no-op). */
	tick(): Promise<void>;
	/** Stops the timer and returns the in-flight scan, if any, so
	 *  shutdown can join it: a scan parked in a Gmail call must not come
	 *  back after the drain and fire into a closed runtime. */
	stop(): Promise<void>;
}

export interface MailNoticeRouting {
	/** The Telegram send for chat-pinned programs. */
	sendTelegram(address: { chatId: number; threadId: number | null }, text: string): Promise<void>;
	postApp(programId: number, say: (label: string) => string): void;
}

export function makeMailNoticeRouter(
	routing: MailNoticeRouting,
): (program: Program, cause: string) => Promise<void> {
	return async (program, cause) => {
		const say = (label: string) =>
			`⚠️ mail check for ${label} is failing (${cause}) — new matching mail won't wake it until this clears.`;
		if (appConversationOf(program.target) !== null) return routing.postApp(program.id, say);
		await routing.sendTelegram({ chatId: program.chatId, threadId: program.threadId }, say(`"${program.name}"`));
	};
}

const TICK_MS = 5 * 60_000;
const NOTICE_AFTER_MS = 10 * 60_000;

interface Outage {
	since: number;
	message: string;
	told: boolean;
}

const activeWatchers = new WeakSet<object>();

type Poll =
	| { kind: "baseline" }
	| { kind: "expired" }
	| { kind: "failed"; error: unknown }
	| { kind: "history"; history: MailHistory };

/** One ticker per store object; duplicate starts fail until the old owner stops. */
export function startMailWatcher(deps: MailWatcherDeps, tickMs = TICK_MS): MailWatcher {
	if (activeWatchers.has(deps.programs))
		throw new Error("startMailWatcher already active for this store");
	activeWatchers.add(deps.programs);
	let stopped = false;
	let stopping: Promise<void> | null = null;
	const failing = new Map<number, Outage>();
	// Ticks must not overlap — Gmail calls are async, so a slow pass
	// would stack another scan on top.
	let current: Promise<void> | null = null;

	const scan = (): Promise<void> => {
		if (current !== null) return current;
		if (stopped) return Promise.resolve();
		// Assign the .finally wrapper, not the work promise: a body that
		// finishes without awaiting (mail unconfigured, or no enabled
		// filters) would run its cleanup before the assignment lands,
		// wedging `current` on a resolved promise — every later tick then
		// returns the dead promise and the watcher silently never scans
		// again.
		const work = (async () => {
			const now = deps.now?.() ?? new Date();
			let gmail: MailPoller | null;
			let programs: Program[];
			try {
				gmail = deps.reader();
				programs = gmail === null ? [] : deps.programs.withMailFilter();
			} catch (err) {
				log.error("mail scan failed", err, {});
				return;
			}
			for (const id of failing.keys()) {
				if (!programs.some((program) => program.id === id)) failing.delete(id);
			}
			if (gmail === null) {
				log.debug("mail watcher idle — mail is not configured");
				return;
			}
			const polls = await planPolls(gmail, programs);
			for (const { program, poll } of polls) {
				try {
					await check(deps, failing, gmail, program, poll, now);
				} catch (err) {
					// One bad row must not take the scan down — but
					// it surfaces as an error line, never a swallow.
					// (check() handles its own Gmail failures; this
					// is for store throws and programming errors.)
					log.error("mail check failed", err, {
						program: program.id,
						name: program.name,
					});
				}
			}
		})();
		current = work.finally(() => {
			current = null;
		});
		return current;
	};
	const ticker = every(tickMs, "mail watcher tick", scan, { immediate: true }); // boot catch-up: the cursor persisted, missed mail fires
	return {
		tick: scan,
		stop: () => {
			if (stopping !== null) return stopping;
			stopped = true;
			ticker.cancel();
			stopping = (current ?? Promise.resolve()).finally(() => {
				activeWatchers.delete(deps.programs);
			});
			return stopping;
		},
	};
}

async function planPolls(
	gmail: MailPoller,
	programs: Program[],
): Promise<Array<{ program: Program; poll: Poll }>> {
	const polls = new Map<Program, Poll>();
	const ordered: Array<{ program: Program; cursor: string }> = [];
	for (const program of programs) {
		const checkpoint = program.mailHistoryId;
		const cursor = checkpoint === null ? null : readMailCheckpoint(checkpoint).historyId;
		if (cursor === null) {
			polls.set(program, { kind: "baseline" });
		} else if (!/^\d+$/.test(cursor)) {
			polls.set(program, {
				kind: "failed",
				error: new Error(`stored mail cursor is not a Gmail history id: ${cursor}`),
			});
		} else {
			ordered.push({ program, cursor });
		}
	}
	ordered.sort((a, b) => compareHistoryIds(a.cursor, b.cursor));
	for (let i = 0; i < ordered.length; ) {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- i < ordered.length bounds the index
		const { cursor } = ordered[i]!;
		let end = i + 1;
		// oxlint-disable-next-line typescript/no-non-null-assertion -- end < ordered.length bounds the index
		while (end < ordered.length && compareHistoryIds(ordered[end]!.cursor, cursor) === 0) end++;
		try {
			const history = await gmail.history(cursor);
			for (let j = i; j < ordered.length; j++) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- j < ordered.length bounds the index
				polls.set(ordered[j]!.program, { kind: "history", history });
			}
			break;
		} catch (err) {
			const poll: Poll =
				err instanceof HistoryExpiredError ? { kind: "expired" } : { kind: "failed", error: err };
			for (let j = i; j < end; j++) {
				// oxlint-disable-next-line typescript/no-non-null-assertion -- j < end and end <= ordered.length bounds the index
				polls.set(ordered[j]!.program, poll);
			}
		}
		i = end;
	}
	// oxlint-disable-next-line typescript/no-non-null-assertion -- every program gets a poll set above (baseline/failed, or in the ordered loop)
	return programs.map((program) => ({ program, poll: polls.get(program)! }));
}

async function check(
	deps: MailWatcherDeps,
	failing: Map<number, Outage>,
	gmail: MailPoller,
	program: Program,
	poll: Poll,
	now: Date,
): Promise<void> {
	// oxlint-disable-next-line typescript/no-non-null-assertion -- check only runs on withMailFilter() programs, whose query requires mail_filter IS NOT NULL
	const filter = program.mailFilter!;
	try {
		if (poll.kind === "baseline") {
			// New filter: baseline at the current head — the mailbox's
			// backlog is history, not arrivals, so it never fires.
			const head = await gmail.profileHistoryId();
			if (deps.programs.baselineMail(program, head)) {
				log.info("mail filter baselined", { program: program.id, name: program.name, filter });
			} else {
				log.info("mail baseline lost to a mid-poll program edit — cursor skipped", {
					program: program.id,
					filter,
				});
			}
			recovered(deps, failing, program);
			return;
		}
		if (poll.kind === "expired") {
			// Google forgot the cursor — re-baseline like a new filter.
			// Mail between the old cursor and now may fire late or not
			// at all; the log says which.
			const head = await gmail.profileHistoryId();
			if (deps.programs.baselineMail(program, head)) {
				log.info("mail cursor expired — re-baselined", {
					program: program.id,
					name: program.name,
				});
			} else {
				log.info("mail baseline lost to a mid-poll program edit — cursor skipped", {
					program: program.id,
					filter,
				});
			}
			recovered(deps, failing, program);
			return;
		}
		if (poll.kind === "failed") {
			await failed(deps, failing, program, poll.error, now);
			return;
		}
		// oxlint-disable-next-line typescript/no-non-null-assertion -- a history poll is only planned when mailHistoryId is a valid numeric cursor (planPolls)
		const { hits, historyId, fired } = await gmail.matches(poll.history, filter, program.mailHistoryId!);
		// The row can change while the poll is in flight — a disable,
		// delete, or filter edit that landed mid-poll wins over this
		// poll's snapshot. A stale charter must not fire, and
		// setMailHistory must not clobber the null cursor a filter edit
		// just wrote to force re-baselining.
		const fresh = deps.programs.get(program.id);
		if (fresh === null) {
			// Deleted mid-poll — nothing to write, nothing to fire; the
			// episode key dies with the row.
			failing.delete(program.id);
			log.info("mail program deleted mid-poll — nothing fired", {
				program: program.id,
				name: program.name,
			});
			return;
		}
		const stillMine = fresh.mailFilter === filter && fresh.mailRevision === program.mailRevision;
		const cursorUntouched = fresh.mailHistoryId === program.mailHistoryId;
		if (stillMine && cursorUntouched) {
			// The entry point owns what happens next: an empty or disabled
			// poll consumes the checkpoint, a failed fire holds it, a landed
			// fire advances it.
			await deps.fire(fresh, hits, mailCheckpoint(historyId, fired), now);
		} else {
			// The edit won: no cursor write (it would clobber the null a
			// filter edit just wrote), no fire under a stale charter/filter.
			log.info("mail poll lost to a mid-poll program edit — cursor and fire skipped", {
				program: program.id,
				name: program.name,
			});
		}
		recovered(deps, failing, program);
	} catch (err) {
		await failed(deps, failing, program, err, now);
	}
}

function recovered(deps: MailWatcherDeps, failing: Map<number, Outage>, program: Program): void {
	if (!failing.has(program.id)) return;
	failing.delete(program.id);
	log.info("mail check recovered", { program: program.id, name: program.name });
}

async function failed(
	deps: MailWatcherDeps,
	failing: Map<number, Outage>,
	program: Program,
	err: unknown,
	now: Date,
): Promise<void> {
	const message = err instanceof Error ? err.message : String(err);
	const prior = failing.get(program.id);
	const outage = prior ?? { since: now.getTime(), message, told: false };
	failing.set(program.id, outage);
	if (prior === undefined || prior.message !== message) {
		outage.message = message;
		log.warn("mail check failing", err, { program: program.id, name: program.name });
	} else {
		log.debug("mail check still failing", { program: program.id, name: program.name });
	}
	if (outage.told || now.getTime() - outage.since < NOTICE_AFTER_MS) return;
	try {
		const fresh = deps.programs.get(program.id);
		if (fresh?.enabled !== true || fresh.mailFilter === null) return;
		await deps.notify(fresh, message.replace(/\s+/g, " ").slice(0, 150));
		outage.told = true;
		log.info("mail outage notice sent", { program: program.id, target: fresh.target });
	} catch (notifyErr) {
		log.warn("mail outage notice failed — retrying next tick", notifyErr, { program: program.id });
	}
}
