import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { asSchema } from "ai";
import { mergeFrozenDeclarations, persistableToolSet, toToolSet } from "../../turn/ai-sdk-tools.ts";
import { mailInputSchema, mailTool, type MailDraftInput, type MailToolDeps } from "./mail.ts";

// The gate's request closure is a passthrough unless a test overrides
// it — send-path behavior lives in the gate's tests.
function toolFor(requestDraft?: MailToolDeps["requestDraft"], withdrawDraft?: MailToolDeps["withdrawDraft"]) {
	return mailTool({
		requestDraft:
			requestDraft ?? (async () => ({ queued: 1, status: "awaiting operator approval" })),
		withdrawDraft: withdrawDraft ?? (async (id) => ({ cancelled: id, status: "cancelled" })),
		waitingDrafts: () => ({ drafts: [] }),
	});
}

const exec = (t: ReturnType<typeof mailTool>, input: unknown) =>
	// the tool's execute is the boundary under test
	(t as unknown as { execute: (i: unknown) => Promise<unknown> }).execute(input);

describe("mail tool", () => {
	test("bad action arguments return the friendly error shape", async () => {
		expect(await exec(toolFor(), {})).toMatchObject({
			error: expect.stringContaining("invalid arguments —"),
		});
	});

	test("provider sees an object schema admitting only send, cancel and waiting", () => {
		const wire = z.toJSONSchema(mailInputSchema);
		expect(wire.type).toBe("object");
		expect(wire.properties?.action).toEqual({ type: "string", enum: ["send", "cancel", "waiting"] });
		expect(wire.required).toContain("action");
		expect(mailInputSchema.safeParse({}).success).toBe(false);
		expect(mailInputSchema.safeParse({ action: "send", body: "hello" }).success).toBe(false);
		expect(
			mailInputSchema.safeParse({ action: "send", to: ["a@x.com"], body: "hello" }).success,
		).toBe(true);
		expect(mailInputSchema.safeParse({ action: "cancel" }).success).toBe(false);
		expect(mailInputSchema.safeParse({ action: "cancel", id: 3 }).success).toBe(true);
		// No read surface: search/read actions are rejected at the schema.
		expect(mailInputSchema.safeParse({ action: "search", q: "in:inbox" }).success).toBe(false);
		expect(mailInputSchema.safeParse({ action: "read", id: "m1" }).success).toBe(false);
	});

	// Header injection is closed at the schema, not by encodeSubject's
	// accident (CR/LF happens to force the encoded-word branch) — the
	// raw text must never reach the approval draft or the wire.
	test("a subject containing CR/LF fails validation at the boundary", () => {
		for (const subject of ["hi\r\nBcc: x@evil.com", "hi\rBcc: x@evil.com", "hi\nBcc: x@evil.com"]) {
			expect(
				mailInputSchema.safeParse({ action: "send", to: ["a@x.com"], body: "hello", subject })
					.success,
			).toBe(false);
		}
		// The remaining legal inputs still pass: plain and non-ASCII text.
		expect(
			mailInputSchema.safeParse({ action: "send", to: ["a@x.com"], body: "hello", subject: "hi" })
				.success,
		).toBe(true);
		expect(
			mailInputSchema.safeParse({
				action: "send",
				to: ["a@x.com"],
				body: "hello",
				subject: "Hellóz ☕",
			}).success,
		).toBe(true);
	});

	test("the description does not advertise the disabled mail CLI", () => {
		const t = toolFor();
		const desc = (t as unknown as { description: string }).description;
		expect(desc).not.toContain("goblin-mail");
		expect(desc).not.toContain("gws skill");
	});

	test("send hands the draft to the gate and relays the verdict", async () => {
		const asked: MailDraftInput[] = [];
		const t = toolFor(async (input) => {
			asked.push(input);
			return {
				queued: 7,
				status: "awaiting operator approval — the draft is in Telegram with Send/Cancel buttons",
			};
		});
		const out = (await exec(t, {
			action: "send",
			to: ["a@x.com"],
			cc: ["b@y.com"],
			subject: "hi",
			body: "hello",
			replyToId: "m9",
		})) as { queued: number; status: string };
		// The verdict is the gate's, relayed verbatim — the model reads
		// the same words the operator's tap will answer.
		expect(out.queued).toBe(7);
		expect(out.status).toContain("awaiting operator approval");
		expect(asked[0]).toEqual({
			to: ["a@x.com"],
			cc: ["b@y.com"],
			subject: "hi",
			body: "hello",
			replyToId: "m9",
		});
	});

	test("cancel hands the draft number to the gate and never queues a draft", async () => {
		const cancelled: number[] = [];
		const t = toolFor(
			async () => { throw new Error("unexpected draft"); },
			async (id) => {
				cancelled.push(id);
				return { cancelled: id, status: "cancelled and never sent" };
			},
		);
		expect(await exec(t, { action: "cancel", id: 7 })).toEqual({ cancelled: 7, status: "cancelled and never sent" });
		expect(await exec(t, { action: "cancel" })).toMatchObject({ error: expect.stringContaining("id") });
		expect(cancelled).toEqual([7]);
	});

	test("an omitted subject queues as empty; a gate error verdict passes through", async () => {
		const asked: unknown[] = [];
		const t = toolFor(async (input) => {
			asked.push(input);
			return {
				error:
					"posting the draft to Telegram failed — the draft was cancelled; retry the send when delivery recovers",
			};
		});
		const out = (await exec(t, { action: "send", to: ["a@x.com"], body: "hello" })) as {
			error: string;
		};
		expect(out.error).toContain("posting the draft to Telegram failed");
		expect(asked[0]).toEqual({ to: ["a@x.com"], subject: "", body: "hello" });
	});

	test("a non-send action fails validation, never the gate", async () => {
		let called = false;
		const t = toolFor(async () => {
			called = true;
			return { queued: 1, status: "x" };
		});
		expect(await exec(t, { action: "search", q: "x" })).toMatchObject({
			error: expect.stringContaining("invalid arguments —"),
		});
		expect(called).toBe(false);
	});
});

test("replaces reaches the approval owner as a positive whole number", async () => {
	const drafts: MailDraftInput[] = [];
	const tool = toolFor(async (input) => {
		drafts.push(input);
		return { queued: 8, status: "awaiting operator approval" };
	});
	const input = { action: "send", to: ["a@x.com"], body: "hello" };
	await exec(tool, { ...input, replaces: 7 });
	await exec(tool, input);
	expect(drafts.map((draft) => draft.replaces)).toEqual([7, undefined]);
	for (const replaces of [0, -1, 1.5, "7"]) {
		expect(await exec(tool, { ...input, replaces })).toMatchObject({ error: expect.stringContaining("replaces") });
	}
	expect(drafts).toHaveLength(2);
});

test("a chat frozen before replaces keeps its declaration bytes", async () => {
	const live = { mail: toolFor() };
	const old = { mail: { ...live.mail, description: "Old wording", input: z.object({ action: z.literal("send") }) } };
	const frozen = await persistableToolSet(old);
	if (!("json" in frozen)) throw new Error("unpersistable");
	const merged = mergeFrozenDeclarations(frozen.json, toToolSet(live));
	expect(await declaration(merged)).toEqual(await declaration(toToolSet(old)));
});

async function declaration(tools: ReturnType<typeof toToolSet>): Promise<string> {
	const mail = tools.mail;
	if (mail === undefined || mail.type === "provider") throw new Error("mail tool missing");
	return JSON.stringify([mail.description, await asSchema(mail.inputSchema).jsonSchema]);
}
