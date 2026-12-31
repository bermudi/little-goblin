import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { durableWriteFile } from "./durable.ts";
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

	test("a verifying replaces key updates the record in place and consumes the new code", () => {
		const { store, file, advance } = fixture();
		const first = store.pair({
			code: store.mintPairingCode(),
			name: "desk",
			os: "windows",
		});
		if (!first.ok) throw new Error("pair failed");
		const createdAt = first.hand.createdAt;
		const firstKey = first.key;
		advance(60_000);
		const code = store.mintPairingCode();
		const resumed = store.pair({
			code,
			name: "desk",
			os: "linux",
			replaces: firstKey,
		});
		expect(resumed.ok).toBe(true);
		if (!resumed.ok) throw new Error("replacement failed");
		expect(resumed.hand.id).toBe(first.hand.id);
		expect(resumed.hand.createdAt).toBe(createdAt);
		expect(resumed.hand.name).toBe("desk");
		expect(resumed.hand.os).toBe("linux");
		expect(resumed.hand.keyHash).toBe(sha256(resumed.key));
		expect(resumed.key).not.toBe(firstKey);
		expect(store.verifyKey(firstKey)).toBeNull();
		expect(store.verifyKey(resumed.key)).toEqual(resumed.hand);
		expect(store.list()).toEqual([resumed.hand]);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hands: [resumed.hand] });
		expect(
			store.pair({ code, name: "again", os: "linux", replaces: resumed.key }).ok,
		).toBe(false);
	});

	test("replacement can change the name, but an unknown replaces key falls back to a new pair", () => {
		const { store } = fixture();
		const first = store.pair({ code: store.mintPairingCode(), name: "desk", os: "windows" });
		if (!first.ok) throw new Error("pair failed");
		const renamed = store.pair({
			code: store.mintPairingCode(),
			name: "desk-two",
			os: "windows",
			replaces: first.key,
		});
		expect(renamed.ok).toBe(true);
		if (!renamed.ok) throw new Error("rename failed");
		expect(renamed.hand.id).toBe(first.hand.id);
		expect(renamed.hand.name).toBe("desk-two");

		const second = store.pair({
			code: store.mintPairingCode(),
			name: "fresh",
			os: "linux",
			replaces: "unknown-replaces-key",
		});
		expect(second.ok).toBe(true);
		if (!second.ok) throw new Error("unknown replaces failed");
		expect(second.hand.id).not.toBe(renamed.hand.id);
		expect(store.verifyKey(renamed.key)).toEqual(renamed.hand);
		expect(store.list()).toHaveLength(2);
	});

	test("a replacement name clash with a different record leaves the code and old key valid", () => {
		const { store } = fixture();
		const first = store.pair({ code: store.mintPairingCode(), name: "one", os: "windows" });
		const second = store.pair({ code: store.mintPairingCode(), name: "two", os: "linux" });
		if (!first.ok || !second.ok) throw new Error("pair failed");
		const code = store.mintPairingCode();
		expect(
			store.pair({ code, name: "two", os: "windows", replaces: first.key }),
		).toEqual({ ok: false, reason: "name-taken" });
		expect(store.codeValid(code)).toBe(true);
		expect(store.verifyKey(first.key)).toEqual(first.hand);
		expect(store.verifyKey(second.key)).toEqual(second.hand);
		const wrongKeyCode = store.mintPairingCode();
		expect(
			store.pair({ code: wrongKeyCode, name: "one", os: "linux", replaces: "wrong-key" }),
		).toEqual({ ok: false, reason: "name-taken" });
		expect(store.codeValid(wrongKeyCode)).toBe(true);
		const retried = store.pair({
			code: wrongKeyCode,
			name: "three",
			os: "linux",
			replaces: "wrong-key",
		});
		expect(retried.ok).toBe(true);
		if (retried.ok) expect(retried.hand.id).not.toBe(first.hand.id);
		expect(store.list()).toHaveLength(3);
	});

	test("a failed save keeps the old key and the code valid", () => {
		const { store, file } = fixture();
		const first = store.pair({ code: store.mintPairingCode(), name: "keep", os: "windows" });
		if (!first.ok) throw new Error("pair failed");
		rmSync(file);
		mkdirSync(file);
		const code = store.mintPairingCode();
		expect(() =>
			store.pair({ code, name: "keep", os: "linux", replaces: first.key }),
		).toThrow();
		expect(store.verifyKey(first.key)).toEqual(first.hand);
		expect(store.list()).toEqual([first.hand]);
		expect(store.codeValid(code)).toBe(true);
		rmSync(file, { recursive: true });
		const saved = store.pair({ code, name: "keep", os: "linux", replaces: first.key });
		expect(saved.ok).toBe(true);
		if (!saved.ok) throw new Error("retry failed");
		expect(store.verifyKey(first.key)).toBeNull();
		expect(store.verifyKey(saved.key)).toEqual(saved.hand);
	});

	test("a save that fails after it replaced the file puts the old records back", () => {
		const { file } = fixture();
		let failures = 0;
		const store = new HandStore(file, Date.now, (path, data, mode) => {
			durableWriteFile(path, data, mode);
			if (failures > 0) {
				failures -= 1;
				throw new Error("directory sync failed");
			}
		});
		const first = store.pair({ code: store.mintPairingCode(), name: "keep", os: "windows" });
		if (!first.ok) throw new Error("pair failed");
		for (const count of [1, 2]) {
			failures = count;
			expect(() =>
				store.pair({ code: store.mintPairingCode(), name: "keep", os: "linux", replaces: first.key }),
			).toThrow("directory sync failed");
			expect(store.verifyKey(first.key)).toEqual(first.hand);
			expect(openHandsStore(file).verifyKey(first.key)).toEqual(first.hand);
		}
		failures = 1;
		expect(() => store.revoke(first.hand.id)).toThrow("directory sync failed");
		expect(openHandsStore(file).list()).toEqual(store.list());
	});

	test.each([
		["holds broken text", (path: string) => writeFileSync(path, "{")],
		[
			"cannot be opened",
			(path: string) => {
				rmSync(path);
				symlinkSync(path, path);
			},
		],
	])("after a failed save, nothing changes while the file %s", (_state, damage) => {
		const { file } = fixture();
		let breakAfter = false;
		let disk = "";
		const store = new HandStore(file, Date.now, (path, data, mode) => {
			durableWriteFile(path, data, mode);
			if (!breakAfter) return;
			breakAfter = false;
			disk = readFileSync(path, "utf8");
			damage(path);
			throw new Error("directory sync failed");
		});
		const first = store.pair({ code: store.mintPairingCode(), name: "one", os: "windows" });
		if (!first.ok) throw new Error("pair failed");
		breakAfter = true;
		expect(() => store.pair({ code: store.mintPairingCode(), name: "two", os: "windows" })).toThrow(
			"directory sync failed",
		);
		expect(() => store.revoke(first.hand.id)).toThrow();
		expect(() => store.pair({ code: store.mintPairingCode(), name: "three", os: "windows" })).toThrow();
		rmSync(file);
		writeFileSync(file, disk);
		expect(store.revoke(first.hand.id)).toBe(true);
		expect(store.list().map((hand) => hand.name)).toEqual(["two"]);
		expect(openHandsStore(file).list()).toEqual(store.list());
	});
});
