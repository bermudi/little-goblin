import { describe, expect, test } from "bun:test";
import { checkInjection } from "./injection.ts";
import { loopState } from "./loop-watchdog.ts";
import { buildGateState, MAX_OPERATOR_CHARS, MAX_REPLY_CHARS } from "./reviewer-gate.ts";
import { summarize } from "./reviewer-evidence.ts";
import { reviewPrompt } from "./reviewer.ts";
import { titleDigest } from "./http/app-conversations.ts";
import { checkState, projectRollText } from "./rolling.ts";
import { makeT3, T3Error } from "./t3.ts";
import type { Message } from "./conversation.ts";

const headAt = (limit: number) => `${"a".repeat(limit - 1)}😀 rest`;
const tailAt = (limit: number) => `start 😀${"a".repeat(limit - 1)}`;
const whole = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
const said = (text: string): Message => ({ id: "m", role: "user", parts: [{ type: "text", text }] });

describe("text sent to a model is cut between characters", () => {
	test("the review gate's state", () => {
		whole(buildGateState({ operatorTexts: [tailAt(MAX_OPERATOR_CHARS)], replyText: headAt(MAX_REPLY_CHARS), toolNames: [] }));
	});

	test("the review prompt and its earlier turn", () => {
		const turn = {
			conversationId: "c",
			turnSeq: 1,
			operatorTexts: [tailAt(MAX_OPERATOR_CHARS)],
			replyText: headAt(MAX_REPLY_CHARS),
			toolNames: [],
			toolDigest: [],
			toolInventory: [],
		};
		whole(reviewPrompt({ ...turn, operatorTexts: ["hi"], replyText: headAt(12_000 - 30) }, undefined, []));
		whole(reviewPrompt(turn, { operatorTexts: [tailAt(4_000)], replyText: headAt(6_000), toolDigest: [] }, []));
	});

	test("a tool call in the review digest", () => {
		whole(summarize(headAt(200), 200));
	});

	test("the new-chat check", () => {
		whole(projectRollText(said(headAt(2_000)).parts));
		const older = [said(headAt(600)), said("newest")];
		whole(checkState(older, 1, headAt(2_000)));
	});

	test("the injection check", async () => {
		let state = "";
		await checkInjection(
			{
				decide: (text) => {
					state = String(text);
					return Promise.resolve({ answers: {}, inputTokens: null, cost: null });
				},
			},
			headAt(8_000),
		);
		whole(state);
		expect(state.length).toBeGreaterThan(7_000);
	});

	test("the mid-turn progress check", () => {
		whole(loopState(headAt(600), 1, []));
	});

	test("the title request", () => {
		whole(titleDigest([said(headAt(500))]));
	});

	test("a failed T3 call", async () => {
		const t3 = makeT3(() => Promise.resolve({ code: 3, stdout: "", stderr: headAt(200), timedOut: false }));
		const failed = await t3.showThread("thread-1", 1).catch((err: unknown) => err);
		expect(failed).toBeInstanceOf(T3Error);
		whole(failed instanceof Error ? failed.message : "");
	});
});
