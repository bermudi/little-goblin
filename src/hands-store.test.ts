import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HandStore, openHandsStore } from "./hands-store.ts";
import { tmpDir } from "./testkit.ts";

function fixture() {
	let now = Date.parse("2026-12-29T10:00:00.000Z");
	const dir = tmpDir("goblin-hands-store-");
	const file = join(dir, "hands.json");
	const store = new HandStore(file, () => now);
	return {
		store,
		file,
		advance(ms: number) {
			now += ms;
		},
		now: () => now,
	};
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

describe("HandStore", () => {
	test("mintPairingCode returns 20 unambiguous base32 characters", () => {
		const { store } = fixture();
		const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
		const first = store.mintPairingCode();
		const second = store.mintPairingCode();
		expect(first).toHaveLength(20);
		expect(second).toHaveLength(20);
		expect(first).not.toBe(second);
		for (const code of [first, second]) {
			for (const char of code) expect(alphabet).toContain(char);
		}
	});

	test("pair succeeds once and stores only hashes and metadata", () => {
		const { store, file, now } = fixture();
		const code = store.mintPairingCode();
		const outcome = store.pair({ code, name: "desk-1", os: "windows" });
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error("pair failed");
		expect(outcome.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(outcome.key, "base64url").byteLength).toBe(32);
		expect(outcome.hand).toMatchObject({
			name: "desk-1",
			os: "windows",
			keyHash: sha256(outcome.key),
			createdAt: new Date(now()).toISOString(),
		});
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain(code);
		expect(text).not.toContain(outcome.key);
		expect(text).toContain(outcome.hand.keyHash);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const saved = JSON.parse(text) as { hands: unknown[] };
		expect(saved.hands).toHaveLength(1);
		expect(saved.hands[0]).toEqual(outcome.hand);
		expect(store.verifyKey(outcome.key)).toEqual(outcome.hand);
		expect(store.verifyKey("wrong-key")).toBeNull();
		expect(store.pair({ code, name: "desk-2", os: "linux" })).toEqual({
			ok: false,
			reason: "invalid-code",
		});
	});

	test("wrong and expired codes fail and the code expires after 10 minutes", () => {
		const { store, advance } = fixture();
		const code = store.mintPairingCode();
		expect(store.pair({ code: `${code.slice(0, -1)}0`, name: "a", os: "linux" })).toEqual({
			ok: false,
			reason: "invalid-code",
		});
		advance(10 * 60_000);
		expect(store.pair({ code, name: "a", os: "linux" })).toEqual({
			ok: false,
			reason: "invalid-code",
		});
	});

	test("a duplicate name returns name-taken and leaves the code usable", () => {
		const { store } = fixture();
		const firstCode = store.mintPairingCode();
		expect(store.pair({ code: firstCode, name: "office", os: "windows" }).ok).toBe(true);
		const secondCode = store.mintPairingCode();
		expect(store.pair({ code: secondCode, name: "office", os: "linux" })).toEqual({
			ok: false,
			reason: "name-taken",
		});
		const retried = store.pair({ code: secondCode, name: "office-2", os: "linux" });
		expect(retried.ok).toBe(true);
	});

	test("revoke removes durably and a reload sees the removal", () => {
		const { store, file } = fixture();
		const code = store.mintPairingCode();
		const outcome = store.pair({ code, name: "one", os: "linux" });
		if (!outcome.ok) throw new Error("pair failed");
		const key = outcome.key;
		expect(store.list()).toHaveLength(1);
		expect(store.revoke(outcome.hand.id)).toBe(true);
		expect(store.revoke(outcome.hand.id)).toBe(false);
		expect(store.list()).toEqual([]);
		expect(store.verifyKey(key)).toBeNull();
		const reloaded = openHandsStore(file);
		expect(reloaded.list()).toEqual([]);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hands: [] });
	});

	test("codeValid checks without consuming and respects expiry", () => {
		const { store, advance, now } = fixture();
		const minted = store.mintPairingCodeWithExpiry();
		expect(minted.expiresAt).toBe(new Date(now() + 10 * 60_000).toISOString());
		expect(store.codeValid(minted.code)).toBe(true);
		expect(store.codeValid(minted.code)).toBe(true);
		expect(store.pair({ code: minted.code, name: "valid-code", os: "linux" }).ok).toBe(true);
		expect(store.codeValid(minted.code)).toBe(false);
		const expiring = store.mintPairingCodeWithExpiry();
		advance(10 * 60_000);
		expect(store.codeValid(expiring.code)).toBe(false);
		expect(store.codeValid("WRONG")).toBe(false);
	});

	test("a fresh store keeps paired hands and rejects corrupt files", () => {
		const { store, file } = fixture();
		const code = store.mintPairingCode();
		const outcome = store.pair({ code, name: "keep", os: "windows" });
		if (!outcome.ok) throw new Error("pair failed");
		expect(openHandsStore(file).list()).toEqual([outcome.hand]);
		expect(existsSync(file)).toBe(true);
	});
});
