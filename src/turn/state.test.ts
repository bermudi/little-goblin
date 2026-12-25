import { describe, expect, test } from "bun:test";
import type { System1Client } from "../system1.ts";
import { LOOP_DETECT_CUT, LOOP_DETECT_WARN } from "../loop-detect.ts";
import { LOOP_WINDOW } from "../loop-watchdog.ts";
import { holdsZeroEffectError, TurnState, type LoopTurnState } from "./state.ts";

const deps = { convId: "c1", watchdog: null, request: "do the thing" };

const loopOf = (over: Partial<LoopTurnState>): LoopTurnState => ({
	detector: { records: [], warned: [] },
	watchdogRing: [],
	watchdogStrikes: 0,
	completedCalls: 0,
	modelCalls: 0,
	warnings: [],
	cutKind: null,
	forcedKind: null,
	...over,
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const decision = (stuck: number) => ({ answers: { stuck }, inputTokens: 0, cost: 0 });

describe("restore and snapshot", () => {
	test("restores every whitelisted field, snapshot round-trips", () => {
		const loop = loopOf({
			detector: { records: [], warned: ["abc:def"] },
			watchdogRing: [{ tool: "bash", args: "a", result: "r", ok: true }],
			watchdogStrikes: 1,
			completedCalls: 41,
			modelCalls: 7,
			warnings: ["warned once"],
			cutKind: "repeat",
			forcedKind: "repeat",
		});
		expect(new TurnState(deps, loop).snapshot()).toEqual(loop);
		expect(new TurnState(deps, undefined).snapshot()).toEqual(loopOf({}));
	});

	test("restore copies — attempts off one snapshot are independent of it and each other", () => {
		const snap = new TurnState(deps, loopOf({ warnings: ["w"], completedCalls: 3 })).snapshot();
		const a = new TurnState(deps, snap);
		const b = new TurnState(deps, snap);
		a.noteContextLanding(900, 1000, false);
		a.issueLanding();
		expect(a.decidedCut()).toBe("context");
		expect(a.forcedCompletion()).toBe("context");
		expect(b.decidedCut()).toBeNull();
		snap.warnings.push("late mutation of the snapshot");
		expect(b.drainWarnings()).toStrictEqual(["w"]);
	});

	test("a sent warning is not sent again by the next attempt — only unsent ones carry over", () => {
		const first = new TurnState(deps, loopOf({ warnings: ["w"] }));
		expect(first.drainWarnings()).toStrictEqual(["w"]);
		expect(first.drainWarnings()).toStrictEqual([]);
		const second = new TurnState(deps, first.snapshot());
		expect(second.drainWarnings()).toStrictEqual([]);
	});

	test("snapshot copies — a verdict landing after the snapshot is void", async () => {
		let release: (stuck: number) => void = () => {};
		const gate = new Promise<number>((resolve) => {
			release = resolve;
		});
		const decide: System1Client["decide"] = () => gate.then(decision);
		const state = new TurnState(
			{ convId: "c1", watchdog: { decide, every: 1 }, request: "r" },
			loopOf({ warnings: ["carried"] }),
		);
		state.noteCompletedCall("t", 1, "x", false);
		const snap = state.snapshot();
		release(0.99);
		await tick();
		expect(state.drainWarnings()).toHaveLength(2);
		expect(snap.warnings).toStrictEqual(["carried"]);
	});
});

describe("landings", () => {
	test("input at the fill line cuts, below it does not, and an earlier cut keeps ownership", () => {
		const at = new TurnState(deps);
		at.noteContextLanding(850, 1000, false);
		expect(at.decidedCut()).toBe("context");
		const below = new TurnState(deps);
		below.noteContextLanding(849, 1000, false);
		expect(below.decidedCut()).toBeNull();
		const unset = new TurnState(deps);
		unset.noteContextLanding(900, undefined, false);
		expect(unset.decidedCut()).toBeNull();
		const owned = new TurnState(deps, loopOf({ cutKind: "repeat", forcedKind: "repeat" }));
		owned.noteContextLanding(900, 1000, false);
		expect(owned.decidedCut()).toBe("repeat");
	});

	test("the landing waits for the compaction trigger when that sits above 85%", () => {
		const below = new TurnState(deps);
		below.noteContextLanding(183_615, 200_000, false);
		expect(below.decidedCut()).toBeNull();
		const at = new TurnState(deps);
		at.noteContextLanding(183_616, 200_000, false);
		expect(at.decidedCut()).toBe("context");
		const capped = new TurnState(deps);
		capped.noteContextLanding(935_000, 1_100_000, false);
		expect(capped.decidedCut()).toBe("context");
		const uncapped = new TurnState(deps);
		uncapped.noteContextLanding(935_000, 1_100_000, true);
		expect(uncapped.decidedCut()).toBeNull();
	});

	test("issueLanding fires once per attempt and stamps forcedKind", () => {
		const state = new TurnState(deps);
		state.noteContextLanding(850, 1000, false);
		expect(state.forcedCompletion()).toBeNull();
		expect(state.issueLanding()).toBe("context");
		expect(state.forcedCompletion()).toBe("context");
		expect(state.isLandingIssued()).toBe(true);
		expect(state.issueLanding()).toBeNull();
	});

	test("an action request forces one approval landing", () => {
		const state = new TurnState(deps);
		state.noteActionRequested();
		expect(state.decidedCut()).toBe("approval");
		expect(state.issueLanding()).toBe("approval");
		expect(state.drainWarnings()).toEqual([]);
	});

	test("a cut the failed attempt decided re-issues in the resume", () => {
		const failed = new TurnState(deps);
		for (let i = 0; i < LOOP_DETECT_CUT; i++) failed.noteCompletedCall("t", 1, "same", false);
		expect(failed.decidedCut()).toBe("repeat");
		const resumed = new TurnState(deps, failed.snapshot());
		expect(resumed.isLandingIssued()).toBe(false);
		expect(resumed.issueLanding()).toBe("repeat");
	});
});

describe("noteCompletedCall", () => {
	test("identical call+result pairs warn at the threshold, cut at the cut", () => {
		const state = new TurnState(deps);
		for (let i = 0; i < LOOP_DETECT_WARN; i++) state.noteCompletedCall("t", 1, "same", false);
		const warnings = state.drainWarnings();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.startsWith("Loop check:")).toBe(true);
		for (let i = LOOP_DETECT_WARN; i < LOOP_DETECT_CUT; i++) {
			state.noteCompletedCall("t", 1, "same", false);
		}
		expect(state.drainWarnings()).toStrictEqual([]);
		expect(state.decidedCut()).toBe("repeat");
	});

	test("same call with changing results never warns — progress is not a loop", () => {
		const state = new TurnState(deps);
		for (let i = 0; i < LOOP_DETECT_CUT; i++) state.noteCompletedCall("t", 1, `out ${i}`, false);
		expect(state.drainWarnings()).toStrictEqual([]);
		expect(state.decidedCut()).toBeNull();
	});

	test("timed-out results count as failures for the failed-cycle check", () => {
		const state = new TurnState(deps);
		const call = (i: number) => {
			const command = i % 2 === 0 ? "sleep 60" : "sleep 61";
			state.noteCompletedCall(
				"bash",
				{ command },
				{ exit_code: null, timed_out: true, output: `timed out: ${command}` },
				false,
			);
		};
		for (let i = 0; i < 6; i++) call(i);
		const warnings = state.drainWarnings();
		expect(warnings.some((w) => w.includes("same sequence of 2 failed tool calls"))).toBe(true);
		expect(state.decidedCut()).toBeNull();
		for (let i = 6; i < 10; i++) call(i);
		expect(state.decidedCut()).toBe("repeat");
	});

	test("zero-exit successes stay successes", () => {
		const state = new TurnState(deps);
		for (let i = 0; i < 10; i++) {
			const command = i % 2 === 0 ? "true" : "echo ok";
			state.noteCompletedCall("bash", { command }, { exit_code: 0, output: command }, false);
		}
		expect(state.drainWarnings()).toStrictEqual([]);
		expect(state.decidedCut()).toBeNull();
	});

	test("the watchdog ring is bounded and shaped per call", () => {
		const decide: System1Client["decide"] = async () => decision(0);
		const state = new TurnState({ convId: "c1", watchdog: { decide, every: 1000 }, request: "r" });
		for (let i = 0; i < LOOP_WINDOW + 4; i++) {
			state.noteCompletedCall("t", i, `r${i}`, false);
		}
		state.noteCompletedCall("t", "x", undefined, false);
		state.noteCompletedCall("t", "y", "boom", true);
		const ring = state.snapshot().watchdogRing;
		expect(ring).toHaveLength(LOOP_WINDOW);
		expect(ring.at(-2)).toMatchObject({ result: "(no result)", ok: true });
		expect(ring.at(-1)).toMatchObject({ result: "boom", ok: false });
	});
});

describe("watchdog cadence", () => {
	test("checks fire on the cadence, carrying the counter and the request", async () => {
		const seen: { request: string; totalToolCalls: number }[] = [];
		const decide: System1Client["decide"] = async (state) => {
			const s = state as { operatorRequest: string; totalToolCalls: number };
			seen.push({ request: s.operatorRequest, totalToolCalls: s.totalToolCalls });
			return decision(0);
		};
		const state = new TurnState(
			{ convId: "c1", watchdog: { decide, every: 2 }, request: "fix the mail" },
			loopOf({ completedCalls: 3 }),
		);
		state.noteCompletedCall("t", 1, "a", false);
		state.noteCompletedCall("t", 2, "b", false);
		await tick();
		state.noteCompletedCall("t", 3, "c", false);
		await tick();
		expect(seen).toStrictEqual([
			{ request: "fix the mail", totalToolCalls: 4 },
			{ request: "fix the mail", totalToolCalls: 6 },
		]);
	});

	test("one check in flight at a time", () => {
		let dispatched = 0;
		const decide: System1Client["decide"] = () => {
			dispatched++;
			return new Promise(() => {});
		};
		const state = new TurnState({ convId: "c1", watchdog: { decide, every: 1 }, request: "r" });
		state.noteCompletedCall("t", 1, "a", false);
		state.noteCompletedCall("t", 2, "b", false);
		state.noteCompletedCall("t", 3, "c", false);
		expect(dispatched).toBe(1);
	});

	test("two consecutive stuck verdicts cut — the first warns", async () => {
		const decide: System1Client["decide"] = async () => decision(0.9);
		const state = new TurnState({ convId: "c1", watchdog: { decide, every: 1 }, request: "r" });
		state.noteCompletedCall("t", 1, "a", false);
		await tick();
		expect(state.decidedCut()).toBeNull();
		const warned = state.drainWarnings();
		expect(warned).toHaveLength(1);
		expect(warned[0]?.startsWith("Progress check:")).toBe(true);
		state.noteCompletedCall("t", 2, "b", false);
		await tick();
		expect(state.decidedCut()).toBe("watchdog");
		expect(state.issueLanding()).toBe("watchdog");
	});

	test("a sub-threshold check resets the escalation — no cut", async () => {
		const scores = [0.9, 0.1, 0.9];
		let i = 0;
		const decide: System1Client["decide"] = async () => decision(scores[i++] ?? 0);
		const state = new TurnState({ convId: "c1", watchdog: { decide, every: 1 }, request: "r" });
		for (let j = 0; j < 3; j++) {
			state.noteCompletedCall("t", j, `r${j}`, false);
			await tick();
		}
		expect(state.decidedCut()).toBeNull();
		expect(state.drainWarnings()).toHaveLength(2);
	});

	test("an unavailable system1 fails open — the cadence continues", async () => {
		let dispatched = 0;
		const decide: System1Client["decide"] = async () => {
			dispatched++;
			throw new Error("system1 down");
		};
		const state = new TurnState({ convId: "c1", watchdog: { decide, every: 1 }, request: "r" });
		state.noteCompletedCall("t", 1, "a", false);
		await tick();
		state.noteCompletedCall("t", 2, "b", false);
		await tick();
		expect(dispatched).toBe(2);
		expect(state.decidedCut()).toBeNull();
	});
});

describe("holdsZeroEffectError", () => {
	test("holds only when the runtime asked, no model call landed, and recovery is not already holding", () => {
		const fresh = new TurnState(deps, loopOf({ modelCalls: 0 }));
		const spent = new TurnState(deps, loopOf({ modelCalls: 1 }));
		expect(holdsZeroEffectError(true, fresh, false)).toBe(true);
		expect(holdsZeroEffectError(true, spent, false)).toBe(false);
		expect(holdsZeroEffectError(false, fresh, false)).toBe(false);
		expect(holdsZeroEffectError(undefined, fresh, false)).toBe(false);
		expect(holdsZeroEffectError(true, fresh, true)).toBe(false);
	});
});

describe("a decided landing", () => {
	test("is not undone when a fold makes room, unless the fold's reason was room", () => {
		const approval = new TurnState(deps);
		approval.noteActionRequested();
		approval.retractContextLanding();
		expect(approval.decidedCut()).toBe("approval");
		const full = new TurnState(deps);
		full.noteContextLanding(900, 1000, false);
		full.retractContextLanding();
		expect(full.decidedCut()).toBeNull();
	});
});
