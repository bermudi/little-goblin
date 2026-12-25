// Several stores open the one state file as separate connections in a
// single thread; WAL keeps readers off writers, so contention is only
// another writer — an operator's sqlite3 session, a checkpoint.

import type { Database } from "bun:sqlite";

// How long a write waits for a foreign write lock before SQLITE_BUSY.
// Without it bun:sqlite's default is zero and the first contended
// statement fails outright (the inbox insert that precedes a Telegram
// ack included). Kept short on purpose: a busy wait blocks the event
// loop, and a nested write across two of this process's own connections
// (always a bug) must still fail loud within seconds rather than hang.
export const SQLITE_BUSY_TIMEOUT_MS = 2_000;

export function lockOnBegin(db: Database): void {
	const transaction = db.transaction.bind(db);
	db.transaction = <A extends unknown[], T>(work: (...args: A) => T) => {
		const { deferred, immediate, exclusive } = transaction(work);
		return Object.assign((...args: A) => immediate(...args), { deferred, immediate, exclusive });
	};
}

export function reserveSiblingRowId(db: Database, legacyTable: "mail_outbox" | "watches"): number {
	const next = db.query<{ seq: number }, [string]>(
		"UPDATE sqlite_sequence SET seq = seq + 1 WHERE name = ? RETURNING seq",
	).get(legacyTable);
	if (next !== null) return next.seq;
	db.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, 1)", [legacyTable]);
	return 1;
}
