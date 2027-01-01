import { describe, expect, test } from "bun:test";
import type { Message } from "../message.ts";
import { INSERTS_PART } from "./turn-inserts.ts";
import {
	STEER_PART,
	projectSteerParts,
	steerPartDataSchema,
} from "./steer-parts.ts";
import type { SteerTarget } from "./steer-parts.ts";

const target = (messageId: string, createdAt = "2026-12-30T10:00:00.000Z"): SteerTarget => ({
	messageId,
	createdAt,
});

const lookup = (targets: Record<number, SteerTarget>) => (seq: number) => targets[seq] ?? null;

describe("projectSteerParts", () => {
	test("projects data-inserts steer items at their step boundary and drops the inserts part", () => {
		const reply: Message = {
			id: "a1",
			role: "assistant",
			parts: [
				{
					type: INSERTS_PART,
					data: {
						inserts: [
							{
								step: 1,
								items: [
									{ kind: "text", text: "context note" },
									{ kind: "steer", seq: 7 },
								],
							},
						],
					},
				},
				{ type: "step-start" },
				{ type: "text", text: "first step" },
				{ type: "step-start" },
				{ type: "text", text: "second step" },
			],
		};
		const parts = projectSteerParts(
			reply,
			lookup({ 7: target("u7", "2026-12-30T09:59:00.000Z") }),
		);
		expect(parts).toEqual([
			{ type: "step-start" },
			{ type: "text", text: "first step" },
			{
				type: STEER_PART,
				id: "u7",
				data: { messageId: "u7", at: "2026-12-30T09:59:00.000Z" },
			},
			{ type: "step-start" },
			{ type: "text", text: "second step" },
		]);
		expect(parts.some((part) => part.type === INSERTS_PART)).toBe(false);
		expect(JSON.stringify(parts)).not.toContain("context note");
	});

	test("projects metadata.steers at its recorded step", () => {
		const reply: Message = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "one" },
				{ type: "step-start" },
				{ type: "text", text: "two" },
			],
			metadata: {
				model: "claude/claude-sonnet-4-5",
				steers: [{ step: 1, seq: 4 }],
			},
		};
		const parts = projectSteerParts(reply, lookup({ 4: target("u4") }));
		expect(parts).toEqual([
			{ type: "step-start" },
			{ type: "text", text: "one" },
			{ type: STEER_PART, id: "u4", data: { messageId: "u4", at: "2026-12-30T10:00:00.000Z" } },
			{ type: "step-start" },
			{ type: "text", text: "two" },
		]);
	});

	test("places a steer past the last step at the end", () => {
		const reply: Message = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "only" },
				{
					type: INSERTS_PART,
					data: { inserts: [{ step: 2, items: [{ kind: "steer", seq: 9 }] }] },
				},
			],
		};
		const parts = projectSteerParts(reply, lookup({ 9: target("u9") }));
		expect(parts.map((part) => part.type)).toEqual(["step-start", "text", STEER_PART]);
	});

	test("skips a missing target and reports it", () => {
		const missing: Array<{ messageId: string; seq: number }> = [];
		const reply: Message = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "one" },
				{ type: "step-start" },
				{ type: "text", text: "two" },
			],
			metadata: { steers: [{ step: 1, seq: 404 }] },
		};
		const parts = projectSteerParts(
			reply,
			lookup({}),
			(info) => missing.push(info),
		);
		expect(parts).toEqual([
			{ type: "step-start" },
			{ type: "text", text: "one" },
			{ type: "step-start" },
			{ type: "text", text: "two" },
		]);
		expect(missing).toEqual([{ messageId: "a1", seq: 404 }]);
	});

	test("keeps same-step steer order", () => {
		const reply: Message = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "one" },
				{ type: "step-start" },
				{ type: "text", text: "two" },
			],
			metadata: { steers: [{ step: 1, seq: 4 }, { step: 1, seq: 5 }] },
		};
		const parts = projectSteerParts(
			reply,
			lookup({ 4: target("u4"), 5: target("u5") }),
		);
		expect(parts.filter((part) => part.type === STEER_PART).map((part) => (part as { id?: string }).id)).toEqual([
			"u4",
			"u5",
		]);
	});

	test("the steer part schema rejects malformed data", () => {
		expect(steerPartDataSchema.safeParse({ messageId: "u1", at: "2026-12-30T10:00:00.000Z" }).success).toBe(true);
		expect(steerPartDataSchema.safeParse({ messageId: "", at: "x" }).success).toBe(false);
		expect(steerPartDataSchema.safeParse({ messageId: "u1", at: 12 }).success).toBe(false);
		expect(steerPartDataSchema.safeParse({ messageId: "u1", at: "x", extra: true }).success).toBe(false);
	});
});
