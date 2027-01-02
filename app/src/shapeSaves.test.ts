import { expect, test } from "bun:test";
import { ApiError } from "./api.ts";
import { KEEPALIVE_BODY_MAX, ShapeSaves } from "./shapeSaves.ts";
import type { ShapeSaveBody, ShapeSaveNotes } from "./shapeSaves.ts";

const wait = (ms = 320) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function failure(status: number, message: string): Error {
	return new ApiError(status, message);
}

function rig(sendImpl?: (body: ShapeSaveBody) => Promise<{ savedVersion: number }>) {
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
			return { savedVersion: savedVersion.value };
		},
		onNotes: (next) => notes.push(next),
		onRead: () => { reads += 1; },
	});
	return { saves, sent, notes, reads: () => reads };
}

test("a refused single change is dropped with a note, a later small tap saves, and the note stays", async () => {
	const { saves, sent, notes, reads } = rig(async (body) => {
		if ("big" in body.saved) throw failure(413, "what this shape saved is 200 KiB; the limit is 128 KiB");
		return { savedVersion: 1 };
	});
	saves.tap({ big: "x".repeat(200_000) });
	await wait();
	expect(sent.map((s) => s.body.saved)).toEqual([{ big: "x".repeat(200_000) }]);
	expect(saves.tooBig()).toBe("what this shape saved is 200 KiB; the limit is 128 KiB");
	expect(saves.saveError()).toBeNull();
	expect(reads()).toBe(1);
	expect(saves.overlay()).toEqual({});
	saves.tap({ small: 1 });
	await wait();
	expect(sent.map((s) => s.body.saved)).toEqual([{ big: "x".repeat(200_000) }, { small: 1 }]);
	expect(saves.tooBig()).toBe("what this shape saved is 200 KiB; the limit is 128 KiB");
	expect(saves.saveError()).toBeNull();
	expect(saves.overlay()).toEqual({});
	saves.dismissTooBig();
	expect(saves.tooBig()).toBeNull();
	expect(notes.at(-1)).toEqual({ saveError: null, tooBig: null });
});

test("a refused batch is split key by key, deletions first, and the small keys are kept", async () => {
	const { saves, sent, reads } = rig(async (body) => {
		const keys = Object.keys(body.saved);
		if (keys.length > 1 || "big" in body.saved) {
			throw failure(413, "what this shape saved is 200 KiB; the limit is 128 KiB");
		}
		return { savedVersion: 1 };
	});
	const big = "x".repeat(50_000);
	saves.tap({ small: 1, big, gone: null });
	await wait(700);
	expect(sent.map((s) => s.body.saved)).toEqual([
		{ small: 1, big, gone: null },
		{ gone: null },
		{ small: 1 },
		{ big },
	]);
	expect(saves.tooBig()).toBe("what this shape saved is 200 KiB; the limit is 128 KiB");
	expect(saves.saveError()).toBeNull();
	expect(reads()).toBe(1);
	expect(saves.overlay()).toEqual({});
});

test("a transient failure keeps the taps for a retry or a later tap", async () => {
	let fail = true;
	const { saves, sent } = rig(async () => {
		if (fail) throw new ApiError(500, "network down");
		return { savedVersion: 1 };
	});
	saves.tap({ a: 1 });
	await wait();
	expect(saves.saveError()).toBe("network down");
	expect(saves.overlay()).toEqual({ a: 1 });
	fail = false;
	saves.tap({ b: 2 });
	await wait();
	expect(sent.at(-1)?.body.saved).toEqual({ a: 1, b: 2 });
	expect(saves.saveError()).toBeNull();
	expect(saves.overlay()).toEqual({});
});

test("leaving during an in-flight save sends the rest at once, with increasing seq", async () => {
	const gates: ((value: { savedVersion: number }) => void)[] = [];
	const { saves, sent } = rig(() => new Promise((resolve) => gates.push(resolve)));
	saves.tap({ a: 1 });
	await wait();
	expect(sent.map((s) => s.body.saved)).toEqual([{ a: 1 }]);
	saves.tap({ b: 2 });
	await wait();
	expect(sent.length).toBe(1);
	saves.leave();
	expect(sent.map((s) => s.body.saved)).toEqual([{ a: 1 }, { b: 2 }]);
	expect(sent.map((s) => s.body.seq)).toEqual([1, 2]);
	const screen = sent[0]!.body.screen;
	expect(screen).toBeTruthy();
	expect(sent.map((s) => s.body.screen)).toEqual([screen, screen]);
	expect(sent.map((s) => s.body.createdAt)).toEqual([
		"2026-12-29T08:00:00.000Z",
		"2026-12-29T08:00:00.000Z",
	]);
	gates[1]!({ savedVersion: 2 });
	gates[0]!({ savedVersion: 1 });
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
		expect(first?.[1]).toEqual({ shape: "feed", seq: 1, status: 500 });

		saves.tap({ b: 2 });
		await wait();
		saves.dispose();
		rejections[1]!(new ApiError(404, "gone"));
		await wait(10);
		const logged = errors.filter((args) => args[0] === "shape save failed");
		expect(logged.at(-1)?.[1]).toEqual({ shape: "feed", seq: 2, status: 404 });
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
	sent.map((s) => [Object.keys(s.body.saved), s.keepalive]);

test("a big save that breaks on leaving does not take a later small tap with it", async () => {
	const gates: ((err: Error) => void)[] = [];
	const { saves, sent } = rig(() => new Promise((_resolve, reject) => gates.push(reject)));
	saves.tap({ big: "y".repeat(90_000) });
	await wait();
	saves.tap({ tick: true });
	await wait();
	expect(sent.length).toBe(1);
	gates[0]!(new TypeError("Failed to fetch"));
	await wait(10);
	saves.leave();
	expect(shape(sent.slice(1))).toEqual([
		[["tick"], true],
		[["big", "tick"], false],
	]);
	expect(sent.map((s) => s.body.seq)).toEqual([1, 2, 3]);
});

test("with the page open, one save call over the limit stays whole", async () => {
	const { saves, sent } = rig();
	saves.tap({ log: "L".repeat(70_000), archive: "A".repeat(40_000) });
	await wait();
	expect(shape(sent)).toEqual([[["log", "archive"], false]]);
	expect(saves.overlay()).toEqual({});
});

test("leaving never sends part of one save call", async () => {
	const { saves, sent } = rig();
	saves.tap({ log: "L".repeat(70_000), archive: "A".repeat(40_000) });
	saves.leave();
	expect(shape(sent)).toEqual([[["log", "archive"], false]]);
});

test("leaving sends the small taps again when they are in a big save on its way", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ tick: 1, mode: "a" });
	saves.tap({ big: "y".repeat(90_000), mode: "b" });
	await wait();
	expect(shape(sent)).toEqual([[["tick", "mode", "big"], false]]);
	saves.leave();
	expect(sent.slice(1).map((s) => [s.body.saved, s.keepalive])).toEqual([[{ tick: 1 }, true]]);
});

test("a refused batch is split by tap first, so one save call is not torn", async () => {
	const { saves, sent } = rig(async (body) => {
		if ("huge" in body.saved) throw failure(413, "too big");
		return { savedVersion: 1 };
	});
	saves.tap({ archive: 2, log: 1 });
	saves.tap({ huge: 3 });
	await wait();
	expect(sent.map((s) => s.body.saved)).toEqual([{ archive: 2, log: 1, huge: 3 }, { archive: 2, log: 1 }, { huge: 3 }]);
	expect(saves.tooBig()).toBe("too big");
});

test("a refused extra copy on leaving is not reported as too big", async () => {
	const { saves, sent } = rig(async (body) => {
		if (!("big" in body.saved)) throw failure(413, "too big");
		return { savedVersion: 1 };
	});
	saves.tap({ tick: 1 });
	saves.tap({ big: "y".repeat(90_000) });
	saves.leave();
	await wait(10);
	expect(shape(sent)).toEqual([[["tick"], true], [["tick", "big"], false]]);
	expect(saves.tooBig()).toBeNull();
	expect(saves.saveError()).toBeNull();
	expect(saves.overlay()).toEqual({});
});

test("saves sent on leaving share one keepalive budget", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ a: "y".repeat(40_000) });
	await wait();
	saves.tap({ b: "y".repeat(30_000) });
	saves.tap({ c: 1 });
	saves.leave();
	expect(shape(sent)).toEqual([[["a"], true], [["c"], true], [["b", "c"], false]]);
});

test("an in-flight save just under the limit leaves room for a small tap", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ a: "y".repeat(KEEPALIVE_BODY_MAX - 200) });
	await wait();
	saves.tap({ tick: true });
	saves.leave();
	expect(sent.map((s) => [Object.keys(s.body.saved), s.keepalive])).toEqual([
		[["a"], true],
		[["tick"], true],
	]);
});

test("taps that a later tap replaced are not kept or sent", async () => {
	const { saves, sent } = rig(async (body) => {
		if (Object.keys(body.saved).length > 1) throw failure(413, "too big");
		return { savedVersion: 1 };
	});
	for (let n = 0; n < 50; n += 1) saves.tap({ n });
	saves.tap({ other: 1 });
	await wait();
	expect(sent.map((s) => s.body.saved)).toEqual([{ n: 49, other: 1 }, { n: 49 }, { other: 1 }]);
});

test("a small tap that leaves by itself is sent once", async () => {
	const { saves, sent } = rig(() => new Promise(() => {}));
	saves.tap({ big: "y".repeat(90_000) });
	await wait();
	saves.tap({ tick: 1 });
	saves.leave();
	expect(shape(sent)).toEqual([[["big"], false], [["tick"], true]]);
});
