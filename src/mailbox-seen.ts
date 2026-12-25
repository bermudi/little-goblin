import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { durableWriteFile, fsyncDirectory } from "./durable.ts";
import { log } from "./log.ts";
import { uidSchema, validitySchema } from "./mailbox.ts";
import { isErrno } from "./errno.ts";

const DAY_MS = 86_400_000;
const RETENTION_MS = 90 * DAY_MS;
const recordSchema = z.strictObject({
	identity: z.string().regex(/^[a-f0-9]{64}$/),
	handledAt: z.number().int().nonnegative(),
});
const cursorSchema = z.strictObject({ validity: validitySchema, uid: uidSchema.or(z.literal(0)) });
type Cursor = z.infer<typeof cursorSchema>;

function readState(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return null;
		throw new Error(`mailbox could not read state ${file}`, { cause: err });
	}
}

function cutBack(fd: number, size: number): void {
	try {
		ftruncateSync(fd, size);
	} catch (err) {
		log.error("mailbox seen record could not be cut back after a failed write", err);
	}
}

export function openMailboxSeen(prefix: string, now: () => number) {
	const seenFile = `${prefix}.jsonl`;
	const cursorFile = `${prefix}.cursor.json`;
	const raw = readState(seenFile);
	const records = new Map<string, number>();
	const lines = (raw ?? "").split("\n");
	const incomplete = lines.pop() !== "";
	for (const line of lines) {
		const record = recordSchema.parse(JSON.parse(line));
		records.set(record.identity, record.handledAt);
	}
	if (incomplete) log.warn("mailbox seen record has an incomplete final write — recovering");
	const savedCursor = readState(cursorFile);
	let cursor = savedCursor === null ? null : cursorSchema.parse(JSON.parse(savedCursor));
	let compacted = now() - DAY_MS;
	let exists = raw !== null;
	function compact(force = false): void {
		const time = now();
		if (!force && time - compacted < DAY_MS) return;
		const expired = [...records].filter(([, handledAt]) => handledAt < time - RETENTION_MS);
		if (force || expired.length > 0) {
			const kept = [...records].filter(([, handledAt]) => handledAt >= time - RETENTION_MS);
			durableWriteFile(seenFile, kept.map(([identity, handledAt]) => `${JSON.stringify({ identity, handledAt })}\n`).join(""), 0o600);
			for (const [identity] of expired) records.delete(identity);
			exists = true;
			log.info("mailbox seen record compacted", { removed: expired.length });
		}
		compacted = time;
	}
	compact(incomplete);
	return {
		cursor: () => cursor,
		checkpoint(next: Cursor) {
			durableWriteFile(cursorFile, JSON.stringify(next), 0o600);
			cursor = next;
		},
		has: (identity: string) => records.has(identity),
		record(identity: string) {
			const handledAt = now();
			const line = Buffer.from(`${JSON.stringify({ identity, handledAt })}\n`);
			const fd = openSync(seenFile, "a", 0o600);
			let size: number | null = null;
			try {
				size = fstatSync(fd).size;
				if (writeSync(fd, line) !== line.length) throw new Error("short mailbox seen-record append");
				fsyncSync(fd);
				if (!exists) fsyncDirectory(dirname(seenFile));
			} catch (err) {
				if (size !== null) cutBack(fd, size);
				throw new Error("could not make mailbox seen record durable", { cause: err });
			} finally {
				closeSync(fd);
			}
			records.set(identity, handledAt);
			exists = true;
		},
		compact,
	};
}
