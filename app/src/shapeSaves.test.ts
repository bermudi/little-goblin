import { expect, test } from "bun:test";
import { ApiError } from "./api.ts";
import { KEEPALIVE_BODY_MAX, ShapeSaves } from "./shapeSaves.ts";
import type { KeepaliveBudget, ShapeSaveBody, ShapeSaveNotes } from "./shapeSaves.ts";

type Answer = { savedVersion: number; tooBig: string | null };

const wait = (ms = 320) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function failure(status: number, message: string): Error {
	return new ApiError(status, message);
}

function rig(sendImpl?: (body: ShapeSaveBody) => Promise<Answer>, budget: KeepaliveBudget = { used: 0 }) {
	const sent: { body: ShapeSaveBody; keepalive: boolean }[] = [];
	const notes: ShapeSaveNotes[] = [];
	let reads = 0;
	const savedVersion = { value: 0 };
	const saves = new ShapeSaves({
		shapeId: "feed",
		createdAt: "2026-12-29T08:00:00.000Z",
		send: async (body, options) => {
			sent.push({ body, keepalive: options.keepalive });
			if (sendImpl !== undefined) return sendImpl(body);
			savedVersion.value += 1;
			return { savedVersion: savedVersion.value, tooBig: null };
		},
		onNotes: (next) => notes.push(next),
		onRead: () => { reads += 1; },
		budget,
	});
	return { saves, sent, notes, reads: () => reads };
}

test("a transient failure keeps the taps for a retry or a later tap", async () => {
	let fail = true;
	const { saves, sent } = rig(async () => {
		if (fail) throw new ApiError(500, "network down");
		return { savedVersion: 1, tooBig: null };
	});
	saves.tap({ a: 1 });
	await wait();
	expect(saves.saveError()).toBe("network down");
	expect(saves.overlay()).toEqual({ a: 1 });
	fail = false;
	saves.tap({ b: 2 });
	await wait();
	expect(sent.at(-1)?.body.saves).toEqual([{ a: 1 }, { b: 2 }]);
	expect(saves.saveError()).toBeNull();
	expect(saves.overlay()).toEqual({});
});

test("leaving during an in-flight save sends the rest at once, with increasing seq", async () => {
	const gates: ((value: Answer) => void)[] = [];
	const { saves, sent } = rig(() => new Promise((resolve) => gates.push(resolve)));
	saves.tap({ a: 1 });
	await wait();
	expect(sent.map((s) => s.body.saves)).toEqual([[{ a: 1 }]]);
	saves.tap({ b: 2 });
	await wait();
	expect(sent.length).toBe(1);
	saves.leave();
	expect(sent.map((s) => s.body.saves)).toEqual([[{ a: 1 }], [{ b: 2 }]]);
	expect(sent.map((s) => s.body.seq)).toEqual([2, 4]);
	const screen = sent[0]!.body.screen;
	expect(screen).toBeTruthy();
	expect(sent.map((s) => s.body.screen)).toEqual([screen, screen]);
	expect(sent.map((s) => s.body.createdAt)).toEqual([
		"2026-12-29T08:00:00.000Z",
		"2026-12-29T08:00:00.000Z",
	]);
	gates[1]!({ savedVersion: 2, tooBig: null });
	gates[0]!({ savedVersion: 1, tooBig: null });
	await wait(10);
	expect(saves.overlay()).toEqual({});
});

test("each ShapeSaves gets its own screen id", async () => {
	const first = rig();
	const second = rig();
	first.saves.tap({ a: 1 });
	second.saves.tap({ a: 1 });
	await wait();
	expect(first.sent[0]!.body.screen).toBeTruthy();
	expect(second.sent[0]!.body.screen).toBeTruthy();
	expect(first.sent[0]!.body.screen).not.toBe(second.sent[0]!.body.screen);
});

test("every failed save is logged with shape, seq and status, even after unmount", async () => {
	const errors: unknown[][] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args);
	};
	try {
		const rejections: ((err: unknown) => void)[] = [];
		const { saves } = rig(() => new Promise((_, reject) => rejections.push(reject)));
		saves.tap({ a: 1 });
		await wait();
		rejections[0]!(new ApiError(500, "down"));
		await wait(10);
		const first = errors.find((args) => args[0] === "shape save failed");
		expect(first?.[1]).toEqual({ shape: "feed", seq: 2, status: 500 });

		saves.tap({ b: 2 });
		await wait();
		saves.dispose();
		rejections[1]!(new ApiError(404, "gone"));
		await wait(10);
		const logged = errors.filter((args) => args[0] === "shape save failed");
		expect(logged.at(-1)?.[1]).toEqual({ shape: "feed", seq: 4, status: 404 });
	} finally {
		console.error = original;
	}
});

test("keepalive is used only up to the body limit", async () => {
	const { saves, sent } = rig();
	saves.tap({ a: 1 });
	await wait();
	const small = sent[0]!;
	const smallBytes = new TextEncoder().encode(JSON.stringify(small.body)).byteLength;
	expect(smallBytes).toBeLessThanOrEqual(KEEPALIVE_BODY_MAX);
	expect(small.keepalive).toBe(true);
	const bigText = "x".repeat(KEEPALIVE_BODY_MAX);
	saves.tap({ big: bigText });
	await wait();
	const big = sent[1]!;
	expect(new TextEncoder().encode(JSON.stringify(big.body)).byteLength).toBeGreaterThan(KEEPALIVE_BODY_MAX);
	expect(big.keepalive).toBe(false);
});

const shape = (sent: { body: ShapeSaveBody; keepalive: boolean }[]) =>
	sent.map((s) => [s.body.saves.map((tap) => Object.keys(tap).join("+")), s.keepalive]);
const text = (bytes: number) => "y".repeat(bytes);

test("a save the server dropped for size shows a note and reads the shape again", async () => {
	let answer: Answer = { savedVersion: 1, tooBig: "what this shape saved is 200 KiB; the limit is 128 KiB" };
	const { saves, sent, notes, reads } = rig(async () => answer);
	saves.tap({ big: text(100_000) });
	saves.tap({ small: 1 });
	await wait();
	expect(shape(sent)).toEqual([[["big", "small"], false]]);
	expect(saves.tooBig()).toBe(answer.tooBig);
	expect(saves.saveError()).toBeNull();
	expect(reads()).toBe(1);
	expect(saves.overlay()).toEqual({});
	answer = { savedVersion: 2, tooBig: null };
	saves.tap({ small: 2 });
	await wait();
	expect(saves.tooBig()).not.toBeNull();
	saves.dismissTooBig();
	expect(notes.at(-1)).toEqual({ saveError: null, tooBig: null });
});

test("a big save that breaks on leaving does not take a later small tap with it", async () => {
	const gates: ((err: Error) => void)[] = [];
	const { saves, sent } = rig(() => new Promise((_resolve, reject) => gates.push(reject)));
	saves.tap({ big: text(90_000) });
	await wait();
	saves.tap({ tick: true });
	await wait();
	expect(sent.length).toBe(1);
	gates[0]!(new TypeError("Failed to fetch"));
	await wait(10);
	saves.leave();
	expect(shape(sent.slice(1))).toEqual([[["tick"], true], [["big", "tick"], false]]);
	expect(sent.map((s) => s.body.seq)).toEqual([2, 3, 4]);
});

test("leaving sends the small taps again when a big save on its way holds them, once", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ tick: 1 });
	saves.tap({ big: text(90_000) });
	await wait();
	saves.leave();
	saves.dispose();
	expect(shape(sent)).toEqual([[["tick", "big"], false], [["tick"], true]]);
	expect(sent.map((s) => s.body.seq)).toEqual([2, 1]);
});

test("leaving never sends part of one save call, even when a later tap replaces a key", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ inbox: text(70_000), archive: "" });
	saves.tap({ inbox: text(70_001) });
	saves.leave();
	expect(shape(sent)).toEqual([[["inbox+archive", "inbox"], false]]);
});

test("a small tap that leaves by itself is sent once, and fits beside a save on its way", async () => {
	for (const size of [90_000, KEEPALIVE_BODY_MAX - 200]) {
		const { saves, sent } = rig(() => new Promise(() => {}));
		saves.tap({ big: text(size) });
		await wait();
		saves.tap({ tick: 1 });
		saves.leave();
		expect(shape(sent)).toEqual([[["big"], size < KEEPALIVE_BODY_MAX], [["tick"], true]]);
	}
});

test("saves sent on leaving share one keepalive budget", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ a: text(40_000) });
	await wait();
	saves.tap({ b: text(30_000) });
	saves.tap({ c: 1 });
	saves.leave();
	expect(shape(sent)).toEqual([[["a"], true], [["c"], true], [["b", "c"], false]]);
});

test("taps that a later tap replaced in full are not sent", async () => {
	const { saves, sent } = rig();
	for (let n = 0; n < 50; n += 1) saves.tap({ n });
	saves.tap({ other: 1 });
	await wait();
	expect(sent.map((s) => s.body.saves)).toEqual([[{ n: 49 }, { other: 1 }]]);
});

test("a call that can never fit is dropped with a note at once, and the others are sent", async () => {
	const { saves, sent, reads } = rig();
	saves.tap({ note: "fits" });
	saves.tap({ note: text(200_000) });
	saves.tap({ tick: 1 });
	expect(saves.tooBig()).toBe("what this shape saved is 195 KiB; the limit is 128 KiB");
	expect(reads()).toBe(1);
	await wait();
	expect(sent.map((s) => s.body.saves)).toEqual([[{ note: "fits" }, { tick: 1 }]]);
});

test("many large calls go in requests the server can read", async () => {
	const { saves, sent } = rig();
	for (let n = 0; n < 30; n += 1) saves.tap({ [`k${n}`]: text(100_000) });
	await wait();
	expect(sent.length).toBe(3);
	expect(sent.flatMap((s) => s.body.saves.flatMap((tap) => Object.keys(tap)))).toEqual(Array.from({ length: 30 }, (_, n) => `k${n}`));
	expect(Math.max(...sent.map((s) => JSON.stringify(s.body).length))).toBeLessThan(1_100_000);
});

test("a screen opened again counts what the last one still sends", async () => {
	const budget = { used: 0 };
	const first = rig(() => new Promise(() => {}), budget);
	first.saves.tap({ a: text(50_000) });
	first.saves.dispose();
	const second = rig(undefined, budget);
	second.saves.tap({ b: text(20_000) });
	await wait();
	expect([first.sent[0]?.keepalive, second.sent[0]?.keepalive]).toEqual([true, false]);
	expect(second.saves.saveError()).toBeNull();
});
