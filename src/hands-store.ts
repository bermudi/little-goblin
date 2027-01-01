import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { durableWriteFile } from "./durable.ts";
import { isErrno } from "./errno.ts";
import {
	HAND_PAIRING_CODE_LENGTH,
	handNameSchema,
} from "./hand-protocol.ts";
import { paths } from "./home-layout.ts";
import { log } from "./log.ts";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const HAND_PAIRING_CODE_TTL_MS = 10 * 60_000;

const handRecordSchema = z
	.object({
		id: z.string().min(1).max(128),
		name: handNameSchema,
		keyHash: z.string().regex(/^[0-9a-f]{64}$/),
		os: z.string().min(1).max(64),
		createdAt: z.iso.datetime(),
	})
	.strict();
export type HandRecord = z.infer<typeof handRecordSchema>;

const fileSchema = z.object({ hands: z.array(handRecordSchema) }).strict();

export type HandPairOutcome =
	| { ok: true; hand: HandRecord; key: string }
	| { ok: false; reason: "invalid-code" | "name-taken" };

function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function copyRecord(record: HandRecord): HandRecord {
	return { ...record };
}

export class HandStore {
	private readonly file: string;
	private readonly clock: () => number;
	private readonly writeFile: typeof durableWriteFile;
	private records: HandRecord[];
	private unsettled = false;
	private readonly codes = new Map<string, { expiresAt: number; pairingId: string }>();
	private readonly pairings = new Map<string, string>();

	constructor(
		file: string = paths.hands(),
		clock: () => number = Date.now,
		writeFile: typeof durableWriteFile = durableWriteFile,
	) {
		this.writeFile = writeFile;
		this.file = file;
		this.clock = clock;
		this.records = this.load() ?? [];
	}

	private load(): HandRecord[] | null {
		let raw: string;
		try {
			raw = readFileSync(this.file, "utf8");
		} catch (err) {
			if (isErrno(err) && err.code === "ENOENT") return null;
			throw err;
		}
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch (err) {
			throw new Error(`corrupt hands store at ${this.file}: not JSON`, { cause: err });
		}
		const parsed = fileSchema.safeParse(json);
		if (!parsed.success) {
			throw new Error(`corrupt hands store at ${this.file}: invalid records`);
		}
		return parsed.data.hands;
	}

	private save(records: HandRecord[]): void {
		const write = (hands: HandRecord[]) =>
			this.writeFile(this.file, `${JSON.stringify({ hands }, null, "\t")}\n`, 0o600);
		const matches = (hands: HandRecord[]) => JSON.stringify(hands) === JSON.stringify(this.records);
		try {
			write(records);
		} catch (err) {
			try {
				if (!matches(this.load() ?? [])) {
					try {
						write(this.records);
					} catch (undoErr) {
						log.warn("hands store undo failed after a failed save", undoErr);
						this.records = this.load() ?? [];
					}
				}
			} catch (readErr) {
				this.unsettled = true;
				log.warn("hands store unreadable after a failed save", readErr);
			}
			throw err;
		}
		this.records = records;
	}

	private settle(): void {
		if (!this.unsettled) return;
		this.records = this.load() ?? this.records;
		this.unsettled = false;
	}

	private purgeExpired(now: number): void {
		for (const [hash, { expiresAt }] of this.codes) {
			if (expiresAt <= now) this.codes.delete(hash);
		}
	}

	mintPairingCodeWithExpiry(): { code: string; expiresAt: string; pairingId: string } {
		const now = this.clock();
		this.purgeExpired(now);
		for (;;) {
			let code = "";
			for (let i = 0; i < HAND_PAIRING_CODE_LENGTH; i++) {
				code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
			}
			const hash = sha256Hex(code);
			if (this.codes.has(hash)) continue;
			const expiresAt = now + HAND_PAIRING_CODE_TTL_MS;
			const pairingId = randomUUID();
			this.codes.set(hash, { expiresAt, pairingId });
			return { code, expiresAt: new Date(expiresAt).toISOString(), pairingId };
		}
	}

	mintPairingCode(): string {
		return this.mintPairingCodeWithExpiry().code;
	}

	codeValid(code: string): boolean {
		const now = this.clock();
		this.purgeExpired(now);
		const expiresAt = this.codes.get(sha256Hex(code))?.expiresAt;
		return expiresAt !== undefined && expiresAt > now;
	}

	private recordForKey(key: string): HandRecord | null {
		const actual = createHash("sha256").update(key).digest();
		let matched: HandRecord | null = null;
		for (const record of this.records) {
			const expected = Buffer.from(record.keyHash, "hex");
			if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
				matched = record;
			}
		}
		return matched;
	}

	pair(input: { code: string; name: string; os: string; replaces?: string }): HandPairOutcome {
		this.settle();
		const now = this.clock();
		this.purgeExpired(now);
		const codeHash = sha256Hex(input.code);
		const issued = this.codes.get(codeHash);
		if (issued === undefined || issued.expiresAt <= now) {
			this.codes.delete(codeHash);
			return { ok: false, reason: "invalid-code" };
		}
		const replacement = input.replaces === undefined ? null : this.recordForKey(input.replaces);
		if (
			this.records.some(
				(record) => record.name === input.name && record.id !== replacement?.id,
			)
		) {
			return { ok: false, reason: "name-taken" };
		}
		const key = randomBytes(32).toString("base64url");
		let record: HandRecord;
		let records: HandRecord[];
		if (replacement !== null) {
			record = {
				id: replacement.id,
				name: input.name,
				keyHash: sha256Hex(key),
				os: input.os,
				createdAt: replacement.createdAt,
			};
			records = this.records.map((existing) =>
				existing.id === replacement.id ? record : existing,
			);
		} else {
			record = {
				id: randomUUID(),
				name: input.name,
				keyHash: sha256Hex(key),
				os: input.os,
				createdAt: new Date(now).toISOString(),
			};
			records = [...this.records, record];
		}
		this.save(records);
		this.codes.delete(codeHash);
		this.pairings.set(record.id, issued.pairingId);
		return { ok: true, hand: copyRecord(record), key };
	}

	revoke(id: string): boolean {
		this.settle();
		const next = this.records.filter((record) => record.id !== id);
		if (next.length === this.records.length) return false;
		this.save(next);
		this.pairings.delete(id);
		return true;
	}

	pairingOf(id: string): string | null {
		return this.pairings.get(id) ?? null;
	}

	list(): HandRecord[] {
		return this.records.map(copyRecord);
	}

	get(id: string): HandRecord | null {
		const record = this.records.find((candidate) => candidate.id === id);
		return record === undefined ? null : copyRecord(record);
	}

	findByName(name: string): HandRecord | null {
		const record = this.records.find((candidate) => candidate.name === name);
		return record === undefined ? null : copyRecord(record);
	}

	verifyKey(key: string): HandRecord | null {
		const record = this.recordForKey(key);
		return record === null ? null : copyRecord(record);
	}
}

export function openHandsStore(
	file: string = paths.hands(),
	clock: () => number = Date.now,
): HandStore {
	return new HandStore(file, clock);
}
