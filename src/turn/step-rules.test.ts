import { describe, expect, test } from "bun:test";
import type { PromptMessage } from "../prompt-message.ts";
import { TurnState } from "./state.ts";
import { openStepRules, type StepRulesInit } from "./step-rules.ts";

const socketReset = new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
const filtered = new Error(
	"[System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content.]",
);
const midStream = { step: 0, midStream: true };

function rules(over: Partial<StepRulesInit> = {}) {
	return openStepRules({
		convId: "c1",
		epoch: 1,
		model: "fake-1",
		state: new TurnState({ convId: "c1", watchdog: null, request: "run the thing" }),
		signal: new AbortController().signal,
		contextWindow: 10_000,
		priorInputTokens: null,
		filterRetryUsed: false,
		maxRetries: undefined,
		transientRetryDelayMs: 0,
		overflowRecoverable: true,
		assertAuthority: () => {},
		holdsAuthority: () => true,
		...over,
	});
}

const says = (text: string): PromptMessage => ({ role: "user", content: text });

describe("step rules", () => {
	test("a turn that lost authority never starts a fold", () => {
		let consulted = 0;
		const r = rules({
			holdsAuthority: () => false,
			preemptCheck: () => {
				consulted++;
				return "pressure";
			},
		});
		expect(r.beforeCall(0, [says("hello")])).toBeNull();
		expect(consulted).toBe(0);
	});

	test("the size projected for the next call counts what was added since the last measured one", () => {
		const projected: (number | null)[] = [];
		const r = rules({
			preemptCheck: (info) => {
				projected.push(info.projectedInputTokens);
				return null;
			},
		});
		const first = [says("hello")];
		r.beforeCall(0, first);
		r.afterCall({ inputTokens: 100, failed: false });
		r.beforeCall(1, [...first, says("x".repeat(40_000))]);
		expect(projected[0]).toBeNull();
		expect(projected[1]).toBeGreaterThanOrEqual(10_100);
		expect(projected[1]).toBeLessThan(10_200);
	});

	test("one step gets one retry, even when it then fails a different way", async () => {
		const r = rules();
		expect(await r.callFailed(socketReset, midStream)).toBe(true);
		expect(await r.callFailed(filtered, midStream)).toBe(false);
		expect(r.filterRetryUsed()).toBe(false);
	});

	test("a stop during the retry wait ends the step", async () => {
		const stop = new AbortController();
		const r = rules({ signal: stop.signal, transientRetryDelayMs: 60_000 });
		const retry = r.callFailed(socketReset, midStream);
		stop.abort();
		expect(await retry).toBe(false);
	});

	test("a call that failed before any output is left to the provider's own retries", async () => {
		expect(await rules().callFailed(socketReset, { step: 0, midStream: false })).toBe(false);
	});
});
