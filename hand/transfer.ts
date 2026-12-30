import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	openSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
	decodeHandChunk,
	encodeHandChunk,
	HAND_CHUNK_BYTES,
	HAND_MAX_TRANSFER_BYTES,
} from "../src/hand-protocol.ts";
import type {
	HandGet,
	HandGetAck,
	HandPutChunk,
	HandPutEnd,
	HandPutStart,
	HandReply,
} from "../src/hand-protocol.ts";

type Send = (frame: HandReply) => void;

interface PutState {
	id: string;
	target: string;
	tmp: string;
	fd: number | null;
	size: number;
	sha256: string;
	received: number;
	nextIndex: number;
	hash: ReturnType<typeof createHash>;
}

interface GetState {
	id: string;
	fd: number;
	size: number;
	hash: ReturnType<typeof createHash>;
	sentIndex: number;
}

interface Started {
	kind: "put" | "get";
	at: number;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isNotFound(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export function resolveRemotePath(
	path: string,
	home: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const p = platform === "win32" ? win32 : posix;
	if (path === "~") return p.resolve(home);
	if (path.startsWith("~/") || path.startsWith("~\\")) {
		const rest = path.slice(2).replaceAll("\\", "/");
		return p.resolve(home, rest);
	}
	return p.resolve(home, path.replaceAll("\\", "/"));
}

export class HandTransfers {
	private readonly puts = new Map<string, PutState>();
	private readonly gets = new Map<string, GetState>();
	private readonly started = new Map<string, Started>();
	private readonly onDone: (kind: "put" | "get", id: string, startedAt: number) => void;
	private readonly home: string;
	private readonly platform: NodeJS.Platform;

	constructor(
		onDone: (kind: "put" | "get", id: string, startedAt: number) => void,
		home: string,
		platform: NodeJS.Platform = process.platform,
	) {
		this.onDone = onDone;
		this.home = home;
		this.platform = platform;
	}

	private begin(id: string, kind: "put" | "get"): void {
		if (!this.started.has(id)) this.started.set(id, { kind, at: Date.now() });
	}

	private finish(id: string): void {
		const entry = this.started.get(id);
		if (entry === undefined) return;
		this.started.delete(id);
		this.onDone(entry.kind, id, entry.at);
	}

	private cleanupPut(state: PutState): void {
		if (state.fd !== null) {
			try {
				closeSync(state.fd);
			} catch (err) {
				void err;
			}
			state.fd = null;
		}
		if (state.tmp !== "") {
			try {
				unlinkSync(state.tmp);
			} catch (err) {
				void err;
			}
			state.tmp = "";
		}
	}

	private failPut(id: string, message: string, send: Send): void {
		const state = this.puts.get(id);
		if (state !== undefined) {
			this.cleanupPut(state);
			this.puts.delete(id);
		}
		send({ type: "error", id, message });
		this.finish(id);
	}

	putStart(frame: HandPutStart, send: Send): void {
		const existing = this.puts.get(frame.id);
		if (existing !== undefined) this.cleanupPut(existing);
		this.puts.delete(frame.id);
		this.begin(frame.id, "put");
		const target = resolveRemotePath(frame.path, this.home, this.platform);
		const tmp = join(
			dirname(target),
			`.${basename(target)}.goblin-hand-${randomBytes(6).toString("hex")}.tmp`,
		);
		let existingMode: number | null = null;
		try {
			existingMode = statSync(target).mode & 0o777;
		} catch (err) {
			if (!isNotFound(err)) {
				send({ type: "error", id: frame.id, message: errorMessage(err) });
				this.finish(frame.id);
				return;
			}
		}
		let fd: number;
		try {
			fd = openSync(
				tmp,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
				existingMode ?? 0o666,
			);
		} catch (err) {
			send({ type: "error", id: frame.id, message: errorMessage(err) });
			this.finish(frame.id);
			return;
		}
		if (existingMode !== null) {
			try {
				fchmodSync(fd, existingMode);
			} catch (err) {
				try {
					closeSync(fd);
				} catch (closeErr) {
					void closeErr;
				}
				try {
					unlinkSync(tmp);
				} catch (unlinkErr) {
					void unlinkErr;
				}
				send({ type: "error", id: frame.id, message: errorMessage(err) });
				this.finish(frame.id);
				return;
			}
		}
		this.puts.set(frame.id, {
			id: frame.id,
			target,
			tmp,
			fd,
			size: frame.size,
			sha256: frame.sha256,
			received: 0,
			nextIndex: 0,
			hash: createHash("sha256"),
		});
	}

	putChunk(frame: HandPutChunk, send: Send): void {
		const state = this.puts.get(frame.id);
		if (state === undefined) return;
		if (frame.index !== state.nextIndex) {
			this.failPut(frame.id, "chunk out of order", send);
			return;
		}
		let bytes: Buffer;
		try {
			bytes = Buffer.from(decodeHandChunk(frame.data));
		} catch (err) {
			this.failPut(frame.id, errorMessage(err), send);
			return;
		}
		if (bytes.byteLength > HAND_CHUNK_BYTES || state.received + bytes.byteLength > state.size) {
			this.failPut(frame.id, "chunk exceeds declared size", send);
			return;
		}
		if (state.fd === null) {
			this.failPut(frame.id, "transfer is not open", send);
			return;
		}
		try {
			let offset = 0;
			while (offset < bytes.byteLength) {
				const written = writeSync(state.fd, bytes, offset, bytes.byteLength - offset);
				if (written === 0) throw new Error("write wrote 0 bytes");
				offset += written;
			}
		} catch (err) {
			this.failPut(frame.id, errorMessage(err), send);
			return;
		}
		state.hash.update(bytes);
		state.received += bytes.byteLength;
		state.nextIndex += 1;
		send({ type: "put_ack", id: frame.id, index: frame.index });
	}

	putEnd(frame: HandPutEnd, send: Send): void {
		const state = this.puts.get(frame.id);
		if (state === undefined) return;
		if (state.received !== state.size) {
			this.failPut(frame.id, "size mismatch before rename", send);
			return;
		}
		if (state.hash.digest("hex") !== state.sha256) {
			this.failPut(frame.id, "sha256 mismatch before rename", send);
			return;
		}
		try {
			if (state.fd !== null) {
				fsyncSync(state.fd);
				closeSync(state.fd);
				state.fd = null;
			}
		} catch (err) {
			this.failPut(frame.id, errorMessage(err), send);
			return;
		}
		try {
			renameSync(state.tmp, state.target);
			state.tmp = "";
		} catch (err) {
			this.failPut(frame.id, errorMessage(err), send);
			return;
		}
		this.puts.delete(frame.id);
		send({ type: "put_done", id: frame.id });
		this.finish(frame.id);
	}

	getStart(frame: HandGet, send: Send): void {
		this.begin(frame.id, "get");
		this.closeGet(frame.id);
		const file = resolveRemotePath(frame.path, this.home, this.platform);
		let fd: number | null = null;
		try {
			if (!statSync(file).isFile()) throw new Error("not a regular file");
			fd = openSync(file, "r");
			const stat = fstatSync(fd);
			if (!stat.isFile()) throw new Error("not a regular file");
			if (stat.size > HAND_MAX_TRANSFER_BYTES) throw new Error("file exceeds the 100 MiB cap");
			this.gets.set(frame.id, {
				id: frame.id,
				fd,
				size: stat.size,
				hash: createHash("sha256"),
				sentIndex: -1,
			});
		} catch (err) {
			if (fd !== null) closeSync(fd);
			send({ type: "error", id: frame.id, message: errorMessage(err) });
			this.finish(frame.id);
			return;
		}
		this.sendNext(frame.id, send);
	}

	private closeGet(id: string): void {
		const state = this.gets.get(id);
		if (state === undefined) return;
		this.gets.delete(id);
		try {
			closeSync(state.fd);
		} catch (err) {
			void err;
		}
	}

	private failGet(id: string, message: string, send: Send): void {
		this.closeGet(id);
		send({ type: "error", id, message });
		this.finish(id);
	}

	private sendNext(id: string, send: Send): void {
		const state = this.gets.get(id);
		if (state === undefined) return;
		const index = state.sentIndex + 1;
		const start = index * HAND_CHUNK_BYTES;
		if (start >= state.size) {
			this.closeGet(id);
			send({ type: "get_done", id, size: state.size, sha256: state.hash.digest("hex") });
			this.finish(id);
			return;
		}
		const bytes = Buffer.alloc(Math.min(HAND_CHUNK_BYTES, state.size - start));
		try {
			let offset = 0;
			while (offset < bytes.byteLength) {
				const read = readSync(state.fd, bytes, offset, bytes.byteLength - offset, start + offset);
				if (read === 0) throw new Error("the file got shorter while it was copied; try again");
				offset += read;
			}
		} catch (err) {
			this.failGet(id, errorMessage(err), send);
			return;
		}
		state.hash.update(bytes);
		state.sentIndex = index;
		send({ type: "get_chunk", id, index, data: encodeHandChunk(bytes) });
	}

	getAck(frame: HandGetAck, send: Send): void {
		const state = this.gets.get(frame.id);
		if (state === undefined) return;
		if (frame.index !== state.sentIndex) {
			this.failGet(frame.id, "unexpected get_ack", send);
			return;
		}
		this.sendNext(frame.id, send);
	}

	cancel(id: string, send: Send): void {
		const put = this.puts.get(id);
		if (put !== undefined) {
			this.cleanupPut(put);
			this.puts.delete(id);
			send({ type: "error", id, message: "cancelled" });
			this.finish(id);
			return;
		}
		if (this.gets.has(id)) {
			this.failGet(id, "cancelled", send);
			return;
		}
		this.started.delete(id);
	}

	closeAll(): void {
		for (const state of this.puts.values()) this.cleanupPut(state);
		this.puts.clear();
		for (const id of [...this.gets.keys()]) this.closeGet(id);
		for (const id of [...this.started.keys()]) this.finish(id);
	}
}
