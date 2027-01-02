import { expect, test } from "bun:test";
import { ACTIVATION_MS, HOLD_SLACK_MS, ShapeTap, TAP_WINDOW_MS } from "./shapeTap.ts";

function clock() {
	let t = 1000;
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

test("no activation is refused", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	expect(tap.decide({ parentActive: false, frameActive: null })).toBe("refuse");
	expect(tap.decide({ parentActive: false, frameActive: true })).toBe("refuse");
});

test("an app click lets the page ask only through a hold, then is refused", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	expect(tap.decide({ parentActive: true, frameActive: false })).toBe("refuse");
	c.advance(1000);
	const held = tap.decide({ parentActive: true, frameActive: null });
	expect(held).toEqual({ holdMs: TAP_WINDOW_MS - 1000 });
	c.advance(TAP_WINDOW_MS - 1000);
	expect(tap.decide({ parentActive: false, frameActive: null })).toBe("refuse");
});

test("a tap in the frame one second after an app click acts, or holds then acts without a frame signal", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	c.advance(1000);
	expect(tap.decide({ parentActive: true, frameActive: true })).toBe("act");
	const held = tap.decide({ parentActive: true, frameActive: null });
	expect(held).toEqual({ holdMs: TAP_WINDOW_MS - 1000 });
	c.advance(TAP_WINDOW_MS - 1000);
	expect(tap.decide({ parentActive: true, frameActive: null })).toBe("act");
});

test("a dismissal holds the next ask until its window passes", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	c.advance(1000);
	tap.dismissed();
	c.advance(100);
	expect(tap.decide({ parentActive: true, frameActive: true })).toEqual({
		holdMs: TAP_WINDOW_MS - 100,
	});
	expect(tap.decide({ parentActive: true, frameActive: null })).toEqual({
		holdMs: TAP_WINDOW_MS - 100,
	});
	c.advance(TAP_WINDOW_MS - 100);
	expect(tap.decide({ parentActive: true, frameActive: null })).toBe("act");
});

test("a new app input during a hold keeps the request held, so it is dropped", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	c.advance(1000);
	const held = tap.decide({ parentActive: true, frameActive: null });
	expect(held).toEqual({ holdMs: TAP_WINDOW_MS - 1000 });
	c.advance(1000);
	tap.appInput();
	c.advance(TAP_WINDOW_MS - 2000);
	expect(tap.decide({ parentActive: true, frameActive: null })).toEqual({ holdMs: 2000 });
});

test("a frame tap long after the app click acts without waiting", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	c.advance(TAP_WINDOW_MS);
	expect(tap.decide({ parentActive: true, frameActive: null })).toBe("act");
	tap.appInput();
	expect(tap.decide({ parentActive: true, frameActive: true })).toBe("act");
});

test("without a frame signal, a quick tap in the frame still counts when its hold ends", () => {
	const c = clock();
	const tap = new ShapeTap(c.now);
	const appInputAt = c.now();
	c.advance(100);
	const frameTapAt = c.now();
	const held = tap.decide({ parentActive: true, frameActive: null });
	if (typeof held === "string") throw new Error(`expected a hold, got ${held}`);
	c.advance(held.holdMs + HOLD_SLACK_MS);
	expect(c.now() - appInputAt).toBeGreaterThan(ACTIVATION_MS);
	const stillActive = c.now() - frameTapAt < ACTIVATION_MS;
	expect(stillActive).toBe(true);
	expect(tap.decide({ parentActive: stillActive, frameActive: null })).toBe("act");
});
