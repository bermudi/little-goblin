import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeHandChunk } from "../src/hand-protocol.ts";
import type { HandReply } from "../src/hand-protocol.ts";
import { tmpDir } from "../src/testkit.ts";
import { HandTransfers } from "./transfer.ts";

const MIB = 1024 * 1024;

function openCount(file: string): number {
	return readdirSync("/proc/self/fd").filter((fd) => {
		try {
			return readlinkSync(`/proc/self/fd/${fd}`) === file;
		} catch (err) {
			void err;
			return false;
		}
	}).length;
}

function rig(size: number) {
	const home = tmpDir("goblin-hand-transfer-");
	const file = join(home, "a.bin");
	const bytes = Buffer.alloc(size, 5);
	writeFileSync(file, bytes);
	const sent: HandReply[] = [];
	const done: string[] = [];
	const transfers = new HandTransfers((_kind, id) => done.push(id), home);
	return { file, bytes, sent, done, transfers, send: (frame: HandReply) => void sent.push(frame) };
}

describe.skipIf(process.platform !== "linux")("copies from a hand", () => {
	for (const size of [0, 1, MIB, MIB + 1, 2 * MIB]) {
		test(`a ${size}-byte file is read one chunk at a time and closed at the end`, () => {
			const r = rig(size);
			r.transfers.getStart({ type: "get", id: "g", path: "a.bin" }, r.send);
			for (let index = 0; index * MIB < size; index++) {
				expect(r.sent).toHaveLength(index + 1);
				expect(openCount(r.file)).toBe(1);
				r.transfers.getAck({ type: "get_ack", id: "g", index }, r.send);
			}
			const chunks = r.sent.flatMap((frame) =>
				frame.type === "get_chunk" ? [Buffer.from(decodeHandChunk(frame.data))] : [],
			);
			expect(Buffer.concat(chunks).equals(r.bytes)).toBe(true);
			expect(r.sent.at(-1)).toEqual({
				type: "get_done",
				id: "g",
				size,
				sha256: createHash("sha256").update(r.bytes).digest("hex"),
			});
			expect(openCount(r.file)).toBe(0);
			expect(r.done).toEqual(["g"]);
		});
	}

	test("a shortened file, a cancel, a bad ack and a lost connection each close the file", () => {
		const r = rig(3 * MIB);
		const start = (id: string) => r.transfers.getStart({ type: "get", id, path: "a.bin" }, r.send);
		start("cancel");
		r.transfers.cancel("cancel", r.send);
		expect(r.sent.at(-1)).toEqual({ type: "error", id: "cancel", message: "cancelled" });
		start("bad");
		r.transfers.getAck({ type: "get_ack", id: "bad", index: 4 }, r.send);
		expect(r.sent.at(-1)).toEqual({ type: "error", id: "bad", message: "unexpected get_ack" });
		start("lost");
		r.transfers.closeAll();
		expect(openCount(r.file)).toBe(0);
		start("short");
		truncateSync(r.file, MIB);
		r.transfers.getAck({ type: "get_ack", id: "short", index: 0 }, r.send);
		expect(r.sent.at(-1)).toMatchObject({ type: "error", id: "short" });
		expect(openCount(r.file)).toBe(0);
		expect(r.done).toEqual(["cancel", "bad", "lost", "short"]);
	});
});
