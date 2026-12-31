import { describe, expect, test } from "bun:test";
import {
	clampHandTimeout,
	decodeHandChunk,
	encodeHandChunk,
	HAND_CHUNK_BYTES,
	HAND_DEFAULT_TIMEOUT_MS,
	HAND_MAX_TIMEOUT_MS,
	handClientFrameSchema,
	handHelloSchema,
	handPairRequestSchema,
	handPairResponseSchema,
	handReplySchema,
	handScreenActInputSchema,
	handScreenActSchema,
	handScreenDecideSchema,
	handScreenLookResultSchema,
	handScreenLookSchema,
	handScreenStartSchema,
	handScreenStateSchema,
	handScreenStopSchema,
	handServerFrameSchema,
} from "./hand-protocol.ts";

describe("hand protocol", () => {
	test("chunks encode and decode binary within the 1 MiB limit", () => {
		const bytes = new Uint8Array(HAND_CHUNK_BYTES);
		for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
		const encoded = encodeHandChunk(bytes);
		expect(encoded.length).toBe(Math.ceil(HAND_CHUNK_BYTES / 3) * 4);
		expect(Buffer.from(decodeHandChunk(encoded))).toEqual(Buffer.from(bytes));
		expect(() => decodeHandChunk(encodeHandChunk(new Uint8Array(HAND_CHUNK_BYTES + 1)))).toThrow(
			"1 MiB",
		);
	});

	test("pair request rejects bad names and extra keys", () => {
		expect(handPairRequestSchema.safeParse({ code: "ABC", name: "desk-1", os: "linux" }).success).toBe(
			true,
		);
		expect(handPairRequestSchema.safeParse({ code: "ABC", name: "Desk 1", os: "linux" }).success).toBe(
			false,
		);
		expect(
			handPairRequestSchema.safeParse({ code: "ABC", name: "desk", os: "linux", extra: true })
				.success,
		).toBe(false);
		expect(
			handPairRequestSchema.safeParse({
				code: "ABC",
				name: "desk",
				os: "linux",
				replaces: "old-key",
			}).success,
		).toBe(true);
		expect(
			handPairRequestSchema.safeParse({
				code: "ABC",
				name: "desk",
				os: "linux",
				replaces: "x".repeat(257),
			}).success,
		).toBe(false);
		expect(
			handPairRequestSchema.safeParse({ code: "ABC", name: "desk", os: "linux", replaces: "" })
				.success,
		).toBe(false);
	});

	test("pair response carries the final name", () => {
		expect(handPairResponseSchema.safeParse({ id: "h1", key: "k", name: "desk" }).success).toBe(
			true,
		);
		expect(handPairResponseSchema.safeParse({ id: "h1", key: "k" }).success).toBe(false);
		expect(
			handPairResponseSchema.safeParse({ id: "h1", key: "k", name: "Bad Name" }).success,
		).toBe(false);
	});

	test("hello requires protocol 1 and every field", () => {
		const hello = {
			type: "hello",
			protocol: 1,
			os: "linux",
			user: "dan",
			hostname: "desk",
			home: "/home/dan",
		};
		expect(handHelloSchema.safeParse(hello).success).toBe(true);
		expect(handHelloSchema.safeParse({ ...hello, screen: true }).success).toBe(true);
		expect(handHelloSchema.safeParse({ ...hello, screen: "yes" }).success).toBe(false);
		expect(handHelloSchema.safeParse({ ...hello, protocol: 2 }).success).toBe(false);
		const { home: _home, ...missing } = hello;
		expect(handHelloSchema.safeParse(missing).success).toBe(false);
	});

	test("screen frames are strict and bounded", () => {
		expect(
			handScreenStartSchema.safeParse({
				type: "screen_start",
				sessionId: "s1",
				reason: "x".repeat(200),
			}).success,
		).toBe(true);
		expect(
			handScreenStartSchema.safeParse({
				type: "screen_start",
				sessionId: "s1",
				reason: "x".repeat(201),
			}).success,
		).toBe(false);
		expect(
			handScreenStartSchema.safeParse({
				type: "screen_start",
				sessionId: "s1",
				reason: "look",
				extra: 1,
			}).success,
		).toBe(false);
		expect(handScreenDecideSchema.safeParse({ type: "screen_decide", sessionId: "s1", action: "allow" }).success).toBe(true);
		expect(handScreenDecideSchema.safeParse({ type: "screen_decide", sessionId: "s1", action: "stop" }).success).toBe(false);
		expect(handScreenStopSchema.safeParse({ type: "screen_stop", sessionId: "s1" }).success).toBe(true);
		expect(handScreenLookSchema.safeParse({ type: "screen_look", sessionId: "s1", monitor: 0 }).success).toBe(true);
		expect(handScreenLookSchema.safeParse({ type: "screen_look", sessionId: "s1", monitor: 16 }).success).toBe(false);
		expect(handScreenStateSchema.safeParse({ type: "screen_state", sessionId: "s1", state: "asking" }).success).toBe(true);
		expect(handScreenStateSchema.safeParse({ type: "screen_state", sessionId: "s1", state: "ended" }).success).toBe(false);
		expect(
			handScreenStateSchema.safeParse({
				type: "screen_state",
				sessionId: "s1",
				state: "ended",
				cause: "stopped",
			}).success,
		).toBe(true);
		expect(
			handScreenStateSchema.safeParse({
				type: "screen_state",
				sessionId: "s1",
				state: "active",
				cause: "stopped",
			}).success,
		).toBe(false);
		expect(handScreenActInputSchema.safeParse({ action: "click", x: 1, y: 2, count: 3 }).success).toBe(true);
		expect(handScreenActInputSchema.safeParse({ action: "click", x: 1, y: 2, count: 4 }).success).toBe(false);
		expect(handScreenActInputSchema.safeParse({ action: "type", text: "x".repeat(10_001) }).success).toBe(false);
		expect(handScreenActInputSchema.safeParse({ action: "key", keys: "ctrl+s" }).success).toBe(true);
		expect(handScreenActInputSchema.safeParse({ action: "key", keys: "ctrl+nope" }).success).toBe(false);
		expect(handScreenActInputSchema.safeParse({ action: "wait", ms: 10_001 }).success).toBe(false);
		expect(
			handScreenActSchema.safeParse({
				type: "screen_act",
				sessionId: "s1",
				observationId: "o1",
				act: { action: "move", x: 1, y: 2 },
			}).success,
		).toBe(true);
		expect(
			handScreenLookResultSchema.safeParse({
				type: "screen_look_result",
				sessionId: "s1",
				png: Buffer.from("png").toString("base64"),
				size: { width: 100, height: 50 },
				monitors: [{ index: 0, left: 0, top: 0, width: 100, height: 50, primary: true }],
				scale: 1,
			}).success,
		).toBe(true);
		expect(
			handScreenLookResultSchema.safeParse({
				type: "screen_look_result",
				sessionId: "s1",
				png: "not base64!!",
				size: { width: 100, height: 50 },
				monitors: [],
				scale: 1,
			}).success,
		).toBe(false);
		expect(
			handServerFrameSchema.safeParse({ type: "screen_start", sessionId: "s1", reason: "ok" }).success,
		).toBe(true);
		expect(
			handReplySchema.safeParse({
				type: "screen_act_result",
				sessionId: "s1",
				png: Buffer.from("png").toString("base64"),
				size: { width: 100, height: 50 },
				monitors: [{ index: 0, left: 0, top: 0, width: 100, height: 50, primary: true }],
				scale: 0.5,
			}).success,
		).toBe(true);
	});

	test("frames validate direction, shape, and extra keys", () => {
		expect(
			handServerFrameSchema.safeParse({
				type: "run",
				id: "c1",
				command: "echo hi",
				timeoutMs: 1000,
			}).success,
		).toBe(true);
		expect(
			handServerFrameSchema.safeParse({
				type: "run",
				id: "c1",
				command: "echo hi",
				timeoutMs: 1000,
				extra: 1,
			}).success,
		).toBe(false);
		expect(
			handReplySchema.safeParse({
				type: "result",
				id: "c1",
				exitCode: 0,
				output: "hi\n",
				timedOut: false,
				truncated: null,
			}).success,
		).toBe(true);
		expect(
			handReplySchema.safeParse({
				type: "result",
				id: "c1",
				exitCode: 0,
				output: "hi\n",
				timedOut: false,
				truncated: "cap",
			}).success,
		).toBe(true);
		expect(
			handReplySchema.safeParse({
				type: "result",
				id: "c1",
				exitCode: 0,
				output: "hi\n",
				timedOut: false,
				truncated: "pipe-held",
			}).success,
		).toBe(true);
		expect(
			handReplySchema.safeParse({
				type: "result",
				id: "c1",
				exitCode: 0,
				output: "hi\n",
				timedOut: false,
				truncated: false,
			}).success,
		).toBe(false);
		expect(handReplySchema.safeParse({ type: "pong" }).success).toBe(true);
		expect(handServerFrameSchema.safeParse({ type: "ping" }).success).toBe(true);
		expect(
			handReplySchema.safeParse({
				type: "put_chunk",
				id: "c1",
				index: 0,
				data: "",
			}).success,
		).toBe(false);
		expect(handClientFrameSchema.safeParse({ type: "hello", protocol: 1 }).success).toBe(false);
	});

	test("timeout clamps to the bash defaults and maximum", () => {
		expect(clampHandTimeout(undefined)).toBe(HAND_DEFAULT_TIMEOUT_MS);
		expect(clampHandTimeout(500)).toBe(500);
		expect(clampHandTimeout(99 * 60_000)).toBe(HAND_MAX_TIMEOUT_MS);
		expect(clampHandTimeout(0)).toBe(HAND_DEFAULT_TIMEOUT_MS);
	});
});
