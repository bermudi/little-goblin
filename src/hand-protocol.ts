import { z } from "zod";
import {
	HAND_SCREEN_PNG_BASE64_MAX,
	HAND_SCREEN_REASON_MAX,
	HAND_SCREEN_TYPE_MAX,
	HAND_SCREEN_WAIT_MAX_MS,
	parseKeyCombination,
	SCREEN_MODIFIER_NAMES,
} from "./hand-screens.ts";

export const HAND_PROTOCOL_VERSION = 1;
export const HAND_CHUNK_BYTES = 1024 * 1024;
export const HAND_MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
export const HAND_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const HAND_DEFAULT_TIMEOUT_MS = 60_000;
export const HAND_MAX_TIMEOUT_MS = 10 * 60_000;
export const HAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const HAND_NAME_MAX_LENGTH = 31;
export const HAND_PAIRING_CODE_LENGTH = 20;
export const HAND_MAX_FRAME_BYTES = 32 * 1024 * 1024;

const base64MaxChars = Math.ceil(HAND_CHUNK_BYTES / 3) * 4;

export const handNameSchema = z
	.string()
	.regex(HAND_NAME_PATTERN, "hand names are [a-z0-9-], 1-31 chars");
export const handCallIdSchema = z.string().min(1).max(128);
export const handRemotePathSchema = z.string().min(1).max(32_768);
export const handSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const handChunkDataSchema = z
	.string()
	.max(base64MaxChars)
	.regex(/^[A-Za-z0-9+/]*={0,2}$/);
export const handIndexSchema = z.number().int().min(0);

export const handPairRequestSchema = z
	.object({
		code: z.string().min(1).max(128),
		name: handNameSchema,
		os: z.string().trim().min(1).max(64),
		replaces: z.string().min(1).max(256).optional(),
	})
	.strict();
export type HandPairRequest = z.infer<typeof handPairRequestSchema>;

export const handPairResponseSchema = z
	.object({
		id: z.string().min(1).max(128),
		key: z.string().min(1).max(256),
		name: handNameSchema,
	})
	.strict();
export type HandPairResponse = z.infer<typeof handPairResponseSchema>;

export const handHelloSchema = z
	.object({
		type: z.literal("hello"),
		protocol: z.literal(HAND_PROTOCOL_VERSION),
		os: z.string().min(1).max(64),
		user: z.string().min(1).max(255),
		hostname: z.string().min(1).max(255),
		home: z.string().min(1).max(4096),
		screen: z.boolean().optional(),
	})
	.strict();
export type HandHello = z.infer<typeof handHelloSchema>;

export const HAND_SCREEN_SESSION_ID_MAX = 128;
export const HAND_SCREEN_OBSERVATION_ID_MAX = 128;
export const HAND_SCREEN_MONITORS_MAX = 16;
export const HAND_SCREEN_DIMENSION_MAX = 16_384;

const screenSessionIdSchema = z.string().min(1).max(HAND_SCREEN_SESSION_ID_MAX);
const screenObservationIdSchema = z.string().min(1).max(HAND_SCREEN_OBSERVATION_ID_MAX);
const screenReasonSchema = z
	.string()
	.min(1)
	.max(HAND_SCREEN_REASON_MAX)
	.refine((value) => value.trim().length > 0, "reason must not be blank");
const screenModifierSchema = z.enum(SCREEN_MODIFIER_NAMES);
const screenModifiersSchema = z
	.array(screenModifierSchema)
	.max(4)
	.refine((items) => new Set(items).size === items.length, "duplicate modifier");
const screenButtonSchema = z.enum(["left", "right", "middle"]);
const screenCoordinateSchema = z.number().int().min(0).max(1_000_000);
const screenCauseSchema = z.string().min(1).max(HAND_SCREEN_REASON_MAX);

export const handScreenActInputSchema = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("click"),
			x: screenCoordinateSchema,
			y: screenCoordinateSchema,
			button: screenButtonSchema.optional(),
			count: z.number().int().min(1).max(3).optional(),
			modifiers: screenModifiersSchema.optional(),
		})
		.strict(),
	z
		.object({
			action: z.literal("move"),
			x: screenCoordinateSchema,
			y: screenCoordinateSchema,
		})
		.strict(),
	z
		.object({
			action: z.literal("drag"),
			from_x: screenCoordinateSchema,
			from_y: screenCoordinateSchema,
			to_x: screenCoordinateSchema,
			to_y: screenCoordinateSchema,
			button: screenButtonSchema.optional(),
			modifiers: screenModifiersSchema.optional(),
		})
		.strict(),
	z
		.object({
			action: z.literal("scroll"),
			x: screenCoordinateSchema,
			y: screenCoordinateSchema,
			dx: z.number().int().min(-100).max(100),
			dy: z.number().int().min(-100).max(100),
		})
		.strict(),
	z
		.object({
			action: z.literal("type"),
			text: z.string().max(HAND_SCREEN_TYPE_MAX),
		})
		.strict(),
	z
		.object({
			action: z.literal("key"),
			keys: z
				.string()
				.min(1)
				.max(128)
				.refine((value) => parseKeyCombination(value).ok, "invalid key combination"),
		})
		.strict(),
	z
		.object({
			action: z.literal("wait"),
			ms: z.number().int().min(1).max(HAND_SCREEN_WAIT_MAX_MS),
		})
		.strict(),
]);
export type HandScreenActWire = z.infer<typeof handScreenActInputSchema>;

const screenSizeSchema = z
	.object({
		width: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		height: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
	})
	.strict();
export type HandScreenSizeWire = z.infer<typeof screenSizeSchema>;

const screenMonitorSchema = z
	.object({
		index: z.number().int().min(0).max(HAND_SCREEN_MONITORS_MAX - 1),
		left: z.number().int().min(-100_000).max(100_000),
		top: z.number().int().min(-100_000).max(100_000),
		width: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		height: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		primary: z.boolean(),
	})
	.strict();
export type HandScreenMonitorWire = z.infer<typeof screenMonitorSchema>;

const screenMonitorsSchema = z.array(screenMonitorSchema).min(1).max(HAND_SCREEN_MONITORS_MAX);
const screenPngSchema = z
	.string()
	.min(4)
	.max(HAND_SCREEN_PNG_BASE64_MAX)
	.regex(/^[A-Za-z0-9+/]+={0,2}$/, "invalid base64")
	.refine((value) => value.length % 4 === 0, "invalid base64 length");
const screenScaleSchema = z.number().positive().max(10);

export const handScreenStartSchema = z
	.object({
		type: z.literal("screen_start"),
		sessionId: screenSessionIdSchema,
		reason: screenReasonSchema,
	})
	.strict();
export type HandScreenStart = z.infer<typeof handScreenStartSchema>;

export const handScreenDecideSchema = z
	.object({
		type: z.literal("screen_decide"),
		sessionId: screenSessionIdSchema,
		action: z.enum(["allow", "deny", "continue"]),
	})
	.strict();
export type HandScreenDecide = z.infer<typeof handScreenDecideSchema>;

export const handScreenStopSchema = z
	.object({
		type: z.literal("screen_stop"),
		sessionId: screenSessionIdSchema,
	})
	.strict();
export type HandScreenStop = z.infer<typeof handScreenStopSchema>;

export const handScreenLookSchema = z
	.object({
		type: z.literal("screen_look"),
		sessionId: screenSessionIdSchema,
		monitor: z.number().int().min(0).max(HAND_SCREEN_MONITORS_MAX - 1).optional(),
	})
	.strict();
export type HandScreenLook = z.infer<typeof handScreenLookSchema>;

export const handScreenActSchema = z
	.object({
		type: z.literal("screen_act"),
		sessionId: screenSessionIdSchema,
		observationId: screenObservationIdSchema,
		act: handScreenActInputSchema,
	})
	.strict();
export type HandScreenActFrame = z.infer<typeof handScreenActSchema>;

export const handScreenStateSchema = z
	.object({
		type: z.literal("screen_state"),
		sessionId: screenSessionIdSchema,
		state: z.enum(["asking", "active", "paused", "ended"]),
		cause: screenCauseSchema.optional(),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (value.state === "ended" && value.cause === undefined) {
			ctx.addIssue({ code: "custom", path: ["cause"], message: "ended needs a cause" });
		}
		if (value.state !== "ended" && value.cause !== undefined) {
			ctx.addIssue({ code: "custom", path: ["cause"], message: "only ended carries a cause" });
		}
	});
export type HandScreenStateFrame = z.infer<typeof handScreenStateSchema>;

const screenResultFields = {
	sessionId: screenSessionIdSchema,
	png: screenPngSchema,
	size: screenSizeSchema,
	monitors: screenMonitorsSchema,
	scale: screenScaleSchema,
};

export const handScreenLookResultSchema = z
	.object({
		type: z.literal("screen_look_result"),
		...screenResultFields,
	})
	.strict();
export type HandScreenLookResult = z.infer<typeof handScreenLookResultSchema>;

export const handScreenActResultSchema = z
	.object({
		type: z.literal("screen_act_result"),
		...screenResultFields,
	})
	.strict();
export type HandScreenActResult = z.infer<typeof handScreenActResultSchema>;

export const handRunSchema = z
	.object({
		type: z.literal("run"),
		id: handCallIdSchema,
		command: z.string().min(1).max(1024 * 1024),
		timeoutMs: z.number().int().min(1).max(HAND_MAX_TIMEOUT_MS),
	})
	.strict();
export type HandRun = z.infer<typeof handRunSchema>;

export const handCancelSchema = z
	.object({ type: z.literal("cancel"), id: handCallIdSchema })
	.strict();
export type HandCancel = z.infer<typeof handCancelSchema>;

export const handPutStartSchema = z
	.object({
		type: z.literal("put"),
		id: handCallIdSchema,
		path: handRemotePathSchema,
		size: z.number().int().min(0).max(HAND_MAX_TRANSFER_BYTES),
		sha256: handSha256Schema,
	})
	.strict();
export type HandPutStart = z.infer<typeof handPutStartSchema>;

export const handPutChunkSchema = z
	.object({
		type: z.literal("put_chunk"),
		id: handCallIdSchema,
		index: handIndexSchema,
		data: handChunkDataSchema,
	})
	.strict();
export type HandPutChunk = z.infer<typeof handPutChunkSchema>;

export const handPutEndSchema = z
	.object({ type: z.literal("put_end"), id: handCallIdSchema })
	.strict();
export type HandPutEnd = z.infer<typeof handPutEndSchema>;

export const handGetSchema = z
	.object({
		type: z.literal("get"),
		id: handCallIdSchema,
		path: handRemotePathSchema,
	})
	.strict();
export type HandGet = z.infer<typeof handGetSchema>;

export const handGetAckSchema = z
	.object({ type: z.literal("get_ack"), id: handCallIdSchema, index: handIndexSchema })
	.strict();
export type HandGetAck = z.infer<typeof handGetAckSchema>;

export const handPingSchema = z.object({ type: z.literal("ping") }).strict();
export type HandPing = z.infer<typeof handPingSchema>;

export const handPongSchema = z.object({ type: z.literal("pong") }).strict();
export type HandPong = z.infer<typeof handPongSchema>;

export const handTruncatedSchema = z.enum(["cap", "pipe-held"]).nullable();
export type HandTruncated = z.infer<typeof handTruncatedSchema>;

export const handResultSchema = z
	.object({
		type: z.literal("result"),
		id: handCallIdSchema,
		exitCode: z.number().int().nullable(),
		output: z.string().max(HAND_MAX_OUTPUT_BYTES),
		timedOut: z.boolean(),
		truncated: handTruncatedSchema,
	})
	.strict();
export type HandResult = z.infer<typeof handResultSchema>;

export const handErrorSchema = z
	.object({
		type: z.literal("error"),
		id: handCallIdSchema,
		message: z.string().min(1).max(64 * 1024),
	})
	.strict();
export type HandError = z.infer<typeof handErrorSchema>;

export const handPutAckSchema = z
	.object({ type: z.literal("put_ack"), id: handCallIdSchema, index: handIndexSchema })
	.strict();
export type HandPutAck = z.infer<typeof handPutAckSchema>;

export const handPutDoneSchema = z
	.object({ type: z.literal("put_done"), id: handCallIdSchema })
	.strict();
export type HandPutDone = z.infer<typeof handPutDoneSchema>;

export const handGetChunkSchema = z
	.object({
		type: z.literal("get_chunk"),
		id: handCallIdSchema,
		index: handIndexSchema,
		data: handChunkDataSchema,
	})
	.strict();
export type HandGetChunk = z.infer<typeof handGetChunkSchema>;

export const handGetDoneSchema = z
	.object({
		type: z.literal("get_done"),
		id: handCallIdSchema,
		size: z.number().int().min(0).max(HAND_MAX_TRANSFER_BYTES),
		sha256: handSha256Schema,
	})
	.strict();
export type HandGetDone = z.infer<typeof handGetDoneSchema>;

export const handServerFrameSchema = z.discriminatedUnion("type", [
	handRunSchema,
	handCancelSchema,
	handPutStartSchema,
	handPutChunkSchema,
	handPutEndSchema,
	handGetSchema,
	handGetAckSchema,
	handPingSchema,
	handScreenStartSchema,
	handScreenDecideSchema,
	handScreenStopSchema,
	handScreenLookSchema,
	handScreenActSchema,
]);
export type HandServerFrame = z.infer<typeof handServerFrameSchema>;

export const handReplySchema = z.discriminatedUnion("type", [
	handResultSchema,
	handErrorSchema,
	handPutAckSchema,
	handPutDoneSchema,
	handGetChunkSchema,
	handGetDoneSchema,
	handPongSchema,
	handScreenStateSchema,
	handScreenLookResultSchema,
	handScreenActResultSchema,
]);
export type HandReply = z.infer<typeof handReplySchema>;

export const handClientFrameSchema = z.discriminatedUnion("type", [
	handHelloSchema,
	handResultSchema,
	handErrorSchema,
	handPutAckSchema,
	handPutDoneSchema,
	handGetChunkSchema,
	handGetDoneSchema,
	handPongSchema,
	handScreenStateSchema,
	handScreenLookResultSchema,
	handScreenActResultSchema,
]);
export type HandClientFrame = z.infer<typeof handClientFrameSchema>;

export function clampHandTimeout(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return HAND_DEFAULT_TIMEOUT_MS;
	}
	return Math.min(Math.floor(timeoutMs), HAND_MAX_TIMEOUT_MS);
}

export function encodeHandChunk(data: Uint8Array): string {
	return Buffer.from(data).toString("base64");
}

export function decodeHandChunk(data: string): Uint8Array {
	const buf = Buffer.from(data, "base64");
	if (buf.byteLength > HAND_CHUNK_BYTES) {
		throw new Error("hand chunk exceeds 1 MiB");
	}
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
