import { describe, expect, test } from "bun:test";
import { continuedDurationMs, replySteerMarkers, segmentDraws, splitReply } from "./steers.ts";

describe("steers helpers", () => {
	test("continuedDurationMs skips missing, unreadable and negative times", () => {
		expect(continuedDurationMs("2026-12-30T10:00:00.000Z", "2026-12-30T10:00:12.000Z")).toBe(12_000);
		expect(continuedDurationMs("2026-12-30T10:00:00.000Z", null)).toBeNull();
		expect(continuedDurationMs("2026-12-30T10:00:00.000Z", undefined)).toBeNull();
		expect(continuedDurationMs("not-a-date", "2026-12-30T10:00:12.000Z")).toBeNull();
		expect(continuedDurationMs("2026-12-30T10:00:02.000Z", "2026-12-30T10:00:00.000Z")).toBeNull();
	});

	test("splitReply drops malformed markers and keeps the parts reference when none exist", () => {
		const plain = [{ type: "text", text: "hi" }];
		const same = splitReply(plain);
		expect(same.markers).toEqual([]);
		expect(same.segments).toHaveLength(1);
		expect(same.segments[0]).toBe(plain);
		const mixed = [
			{ type: "text", text: "one" },
			{ type: "data-steer", id: "bad", data: { messageId: 1 } },
			{ type: "text", text: "two" },
			{ type: "data-steer", id: "u7", data: { messageId: "u7", at: "2026-12-30T10:00:00.000Z" } },
			{ type: "text", text: "three" },
		];
		const split = splitReply(mixed);
		expect(split.markers).toEqual([{ messageId: "u7", at: "2026-12-30T10:00:00.000Z" }]);
		expect(split.segments.map((segment) => segment.map((part) => part.type))).toEqual([
			["text", "text"],
			["text"],
		]);
		expect(replySteerMarkers(mixed)).toHaveLength(1);
		expect(segmentDraws([{ type: "step-start" }])).toBe(false);
		expect(segmentDraws([{ type: "step-start" }, { type: "tool-x" }])).toBe(true);
	});
});
