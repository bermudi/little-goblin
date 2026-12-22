import { describe, expect, test } from "bun:test";
import { messagePartSchema } from "./message-schema.ts";
import type { MessagePart } from "./message.ts";

const stored: MessagePart[] = [
	{ type: "text", text: "" },
	{ type: "reasoning", text: "r", state: "done" },
	{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" },
	{ type: "reasoning-file", mediaType: "image/png", url: "data:image/png;base64,AA==" },
	{ type: "custom", kind: "openai.compaction" },
	{ type: "source-url", sourceId: "s", url: "https://example.com" },
	{ type: "source-document", sourceId: "s", mediaType: "text/plain", title: "t" },
	{ type: "tool-bash", toolCallId: "c", state: "input-streaming" },
	{ type: "tool-bash", toolCallId: "c", state: "input-available", input: {} },
	{ type: "tool-bash", toolCallId: "c", state: "approval-requested", input: {}, approval: { id: "a" } },
	{ type: "tool-bash", toolCallId: "c", state: "approval-responded", input: {}, approval: { id: "a", approved: true } },
	{ type: "tool-bash", toolCallId: "c", state: "output-available", input: {}, output: null },
	{ type: "tool-bash", toolCallId: "c", state: "output-error", input: undefined, errorText: "e" },
	{ type: "tool-bash", toolCallId: "c", state: "output-denied", input: {}, approval: { id: "a", approved: false } },
	{ type: "dynamic-tool", toolName: "x", toolCallId: "c", state: "output-available", input: {}, output: 1 },
	{ type: "data-attachment", data: { path: "p" } },
	{ type: "steering-message", id: "s", parts: [{ type: "text", text: "go" }] },
	{ type: "step-start" },
];

describe("message part fields", () => {
	test.each(stored.map((part) => [JSON.stringify(part), part] as const))("accepts %s", (_name, part) => {
		expect(messagePartSchema.safeParse(JSON.parse(JSON.stringify(part))).success).toBe(true);
	});

	test("accepts a well-formed part type it does not know", () => {
		expect(messagePartSchema.safeParse({ type: "hologram", frames: 3 }).success).toBe(true);
	});

	test.each([
		{ type: "text" },
		{ type: "reasoning", text: 1 },
		{ type: "file", url: "data:," },
		{ type: "source-url", sourceId: "s" },
		{ type: "tool-bash", state: "input-available" },
		{ type: "tool-bash", toolCallId: "c", state: "nonsense" },
		{ type: "tool-bash", toolCallId: "c", state: "output-error" },
		{ type: "tool-bash", toolCallId: "c", state: "approval-requested" },
		{ type: "dynamic-tool", toolCallId: "c", state: "input-available" },
		{ type: "steering-message", id: "s", parts: [{ type: "text" }] },
	])("refuses %j", (part) => {
		expect(messagePartSchema.safeParse(part).success).toBe(false);
	});
});
