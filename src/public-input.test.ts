import { describe, expect, test } from "bun:test";
import type { Message, MessagePart } from "./message.ts";
import { CONTEXT_PART } from "./message-context.ts";
import { checkPublicAdmission, PublicInputError, publicBriefText, publicModelEntries } from "./public-input.ts";
import { sha256, type ConversationAccess } from "./sources.ts";

const BRIEF = "look up the widget price";
const contextPart: MessagePart = { type: CONTEXT_PART, data: { at: "2026-01-01 00:00 +00:00", surface: "app" } };

const userMessage = (parts: Message["parts"], id = "brief-1"): Message => ({ id, role: "user", parts });
const briefEntry = (text = BRIEF) => ({
	seq: 3,
	message: userMessage([{ type: "text", text }, contextPart]),
});
const assistantEntry = (seq: number) => ({
	seq,
	message: { id: `a-${seq}`, role: "assistant" as const, parts: [{ type: "text" as const, text: "working" }] },
});
const access: ConversationAccess = {
	kind: "public",
	active: true,
	parentConversationId: "app/parent",
	briefSha256: sha256(BRIEF),
	briefSeq: 3,
};

function throwsPublicInput(fn: () => unknown): void {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(PublicInputError);
		return;
	}
	throw new Error("expected PublicInputError");
}

describe("publicBriefText", () => {
	test("accepts one text part with a data-context stamp", () => {
		expect(publicBriefText(userMessage([{ type: "text", text: BRIEF }, contextPart]))).toBe(BRIEF);
		expect(publicBriefText(userMessage([{ type: "text", text: BRIEF }]))).toBe(BRIEF);
		expect(publicBriefText(userMessage([contextPart, { type: "text", text: BRIEF }]))).toBe(BRIEF);
	});

	test("rejects anything beyond text and data-context parts", () => {
		expect(publicBriefText(userMessage([
			{ type: "text", text: BRIEF },
			{ type: "text", text: "second" },
		]))).toBeNull();
		expect(publicBriefText(userMessage([
			{ type: "text", text: BRIEF },
			{ type: "file", mediaType: "text/plain", url: "file:///tmp/x" },
		]))).toBeNull();
		expect(publicBriefText(userMessage([
			{ type: "text", text: BRIEF },
			{ type: "data-other", data: {} },
		]))).toBeNull();
		expect(publicBriefText(userMessage([contextPart]))).toBeNull();
		expect(publicBriefText({ id: "a", role: "assistant", parts: [{ type: "text", text: BRIEF }] })).toBeNull();
	});
});

describe("checkPublicAdmission", () => {
	test("admits exactly the approved brief entry", () => {
		const entry = briefEntry();
		expect(() => checkPublicAdmission([entry], access, 3, "brief-1")).not.toThrow();
	});

	test("refuses an extra entry, wrong seq, wrong message id, changed bytes, extra parts and a revoked grant", () => {
		const entry = briefEntry();
		throwsPublicInput(() => checkPublicAdmission([entry, assistantEntry(4)], access, 3, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([entry], access, 4, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([entry], access, 3, "other-id"));
		throwsPublicInput(() => checkPublicAdmission([briefEntry("changed bytes")], access, 3, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([{
			seq: 3,
			message: userMessage([
				{ type: "text", text: BRIEF },
				{ type: "file", mediaType: "text/plain", url: "file:///tmp/x" },
			]),
		}], access, 3, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([entry], { ...access, kind: "public", active: false }, 3, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([entry], { kind: "private-action" }, 3, "brief-1"));
		throwsPublicInput(() => checkPublicAdmission([], access, 3, "brief-1"));
	});
});

describe("publicModelEntries", () => {
	test("strips the data-context part and keeps trailing assistant rows", () => {
		const entries = [briefEntry(), assistantEntry(4), assistantEntry(5)];
		const before = JSON.stringify(entries);
		const out = publicModelEntries(entries, access);
		expect(out).toHaveLength(3);
		expect(out[0]!.message.parts).toEqual([{ type: "text", text: BRIEF }]);
		expect(out[0]!.message).not.toBe(entries[0]!.message);
		expect(out[1]).toBe(entries[1]);
		expect(JSON.stringify(entries)).toBe(before);
	});

	test("refuses a trailing user row, a changed brief, a revoked grant and an empty list", () => {
		throwsPublicInput(() => publicModelEntries([briefEntry(), { seq: 4, message: userMessage([{ type: "text", text: "injected" }], "u-4") }], access));
		throwsPublicInput(() => publicModelEntries([briefEntry("changed")], access));
		throwsPublicInput(() => publicModelEntries([{ ...briefEntry(), seq: 9 }], access));
		throwsPublicInput(() => publicModelEntries([briefEntry()], { ...access, kind: "public", active: false }));
		throwsPublicInput(() => publicModelEntries([], access));
		throwsPublicInput(() => publicModelEntries([briefEntry()], { kind: "private-analysis", origins: [] }));
	});
});

test("the same text sent again is not the approved brief", () => {
	const again = { ...briefEntry(), seq: 7 };
	throwsPublicInput(() => checkPublicAdmission([again], access, 7, again.message.id));
});
