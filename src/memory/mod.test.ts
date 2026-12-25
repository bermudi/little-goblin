import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../message.ts";
import { attachmentPart } from "../agent/attachments.ts";
import { memoryConfigSchema } from "../config-schema.ts";
import { summaryMessage } from "../conversation-events.ts";
import { log } from "../log.ts";
import { compactionSummaryId } from "../tags.ts";
import { HindsightClient } from "./hindsight.ts";
import {
	activeExchangeExcluded,
	buildDestinationClient,
	capGoblinFoundFacts,
	buildMemoryClient,
	buildRecallQuery,
	buildRetentionDocument,
	documentIdFor,
	formatRecallBlock,
	MemoryContexts,
	MemoryRetentionTooLargeError,
	type MemoryState,
	memoryBoundEntries,
	memoryStatus,
	messageText,
	recallMemory,
	retentionSourceFrom,
	startMemoryWorker,
	withMemoryBlocks,
	wireMemory,
} from "./mod.ts";
import { MemoryDestinations } from "./destinations.ts";
import { OUTAGE_NOTICE_AFTER_MS, OutageTracker } from "./outage.ts";
import { MemoryQueue, type MemoryQueueCounts } from "./queue.ts";

const dirs: string[] = [];
const dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function memdb(): Database {
	const dir = mkdtempSync(join(tmpdir(), "goblin-mem-"));
	dirs.push(dir);
	const db = new Database(join(dir, "mem.sqlite"));
	dbs.push(db);
	return db;
}

const user = (id: string, text: string): Message => ({
	id,
	role: "user",
	parts: [{ type: "text", text }],
});
const asst = (id: string, text: string): Message => ({
	id,
	role: "assistant",
	parts: [{ type: "text", text }],
});

describe("recall query", () => {
	test("empty history asks nothing — no recall without text", () => {
		expect(buildRecallQuery([])).toBe("");
	});

	test("non-text parts never enter the query", () => {
		const q = buildRecallQuery([
			{
				id: "u1",
				role: "user",
				parts: [
					{ type: "data-attachment", data: { path: "/x.png" } },
					{ type: "text", text: "remember the lighthouse" },
				],
			},
		]);
		expect(q).toContain("lighthouse");
		expect(q).not.toContain("x.png");
	});

	test("queries are bounded", () => {
		const q = buildRecallQuery([user("u1", "x".repeat(5000))]);
		expect(q.length).toBeLessThanOrEqual(2000);
	});

	test("a long current message keeps its opening and its closing question, with no older chat", () => {
		const question = "DISTINCTIVE-QUESTION what is the deadline?";
		const opening = "OPENINGMARKER ";
		const longText =
			opening +
			"x".repeat(3000 - opening.length - 1 - question.length) +
			"\n" +
			question;
		expect(longText.length).toBe(3000);
		const q = buildRecallQuery([
			user("u1", "EARLIER-USER-MARKER old question"),
			asst("a1", "EARLIER-ASSISTANT-MARKER old answer"),
			user("u2", longText),
		]);
		expect(q).toContain(question);
		expect(q).toContain("OPENINGMARKER");
		expect(q).not.toContain("EARLIER-USER-MARKER");
		expect(q).not.toContain("EARLIER-ASSISTANT-MARKER");
		expect(q.length).toBe(2000);
	});

	test("a 1500-char standalone message is the whole query after an earlier exchange", () => {
		const message = "s".repeat(1500);
		const q = buildRecallQuery([
			user("u1", "EARLIER-USER-MARKER old question"),
			asst("a1", "EARLIER-ASSISTANT-MARKER old answer"),
			user("u2", message),
		]);
		expect(q).toBe(message);
	});

	test("a long message cut never splits an emoji into a lone surrogate", () => {
		const head = "h".repeat(999) + "😀" + "x".repeat(3000);
		const q = buildRecallQuery([user("u1", head + "😀" + "t".repeat(998))]);
		expect(q.length).toBeLessThanOrEqual(2000);
		expect(q.isWellFormed()).toBe(true);
	});

	test("a short question is the whole query, with no older chat", () => {
		const question = "What city is the capital of Norway?";
		const q = buildRecallQuery([
			user("u1", "EARLIER-USER-MARKER " + "u".repeat(780)),
			asst("a1", "a".repeat(780) + " EARLIER-ASSISTANT-MARKER"),
			user("u2", question),
		]);
		expect(q).toBe(question);
	});

	test("a short follow-up is searched as written; older chat is left to the memory-search tool", () => {
		const followUp = "and what about the other one?";
		const q = buildRecallQuery([
			user("u1", "EARLIER-USER-MARKER old question"),
			asst("a1", "EARLIER-ASSISTANT-MARKER old answer"),
			user("u2", followUp),
		]);
		expect(q).toBe(followUp);
	});
});

describe("recall formatting", () => {
	test("results, empty, and unavailable are never confused", () => {
		const results = formatRecallBlock(
			[
				{
					id: "f1",
					text: "Quiet mornings.",
					document_id: "exchange/a/1/m",
					occurred_start: "2026-01-01",
				},
			],
			"results",
		);
		const empty = formatRecallBlock([], "empty");
		const down = formatRecallBlock(null, "unavailable");
		expect(results).toContain("Quiet mornings.");
		expect(results).toContain("2026-01-01");
		expect(results).toContain("possibly stale");
		expect(empty).toContain("no relevant memories");
		expect(down).toContain("unavailable");
		expect(down).not.toContain("no relevant memories");
		expect(results).toContain("Current operator statements take precedence");
	});
});

describe("Goblin found cap (#1147)", () => {
	const fact = (id: string, text: string) => ({ id, text });

	test("keeps order, drops later findings, backfills operator facts", () => {
		const facts = [
			fact("f1", "Goblin found (checked a): one"),
			fact("o1", "Operator prefers quiet."),
			fact("f2", "Goblin found (checked b): two"),
			fact("f3", "Goblin found (checked c): three"),
			fact("o2", "Operator likes dark mode."),
			fact("f4", "Goblin found (checked d): four"),
		];
		expect(capGoblinFoundFacts(facts, 2).map((f) => f.id)).toEqual(["f1", "o1", "f2", "o2"]);
	});

	test("a list with fewer results than the cap is unchanged", () => {
		const facts = [fact("f1", "Goblin found (checked a): one")];
		expect(capGoblinFoundFacts(facts, 2)).toEqual(facts);
		expect(capGoblinFoundFacts([], 2)).toEqual([]);
	});

	test("a zero cap drops every finding and keeps superseded operator facts", () => {
		const facts = [
			fact("f1", "Goblin found (checked a): one"),
			fact("o1", "Train at 06:27. Superseded: Goblin previously found 06:12."),
			fact("o2", "Library closes 21:00. Superseded: Goblin previously found 20:00."),
			fact("o3", "Market closes 18:00. Superseded: Goblin previously found 17:00."),
		];
		expect(capGoblinFoundFacts(facts, 0).map((f) => f.id)).toEqual(["o1", "o2", "o3"]);
		expect(capGoblinFoundFacts(facts, 2).map((f) => f.id)).toEqual(["f1", "o1", "o2", "o3"]);
	});

	test("automatic recall is byte-identical when off and capped when on", async () => {
		const results = [
			{ id: "f1", text: "Goblin found (checked a): one", document_id: "d1", occurred_start: "2026-01-01", scores: { semantic: 1, final: 1 } },
			{ id: "f2", text: "Goblin found (checked b): two", document_id: "d2", occurred_start: "2026-01-02", scores: { semantic: 1, final: 1 } },
			{ id: "f3", text: "Goblin found (checked c): three", document_id: "d3", occurred_start: "2026-01-03", scores: { semantic: 1, final: 1 } },
			{ id: "o1", text: "Operator prefers quiet.", document_id: "d4", occurred_start: "2026-01-04", scores: { semantic: 1, final: 1 } },
			{ id: "o2", text: "Operator likes dark mode.", document_id: "d5", occurred_start: "2026-01-05", scores: { semantic: 1, final: 1 } },
		];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ results }),
		});
		try {
			const baseUrl = `http://127.0.0.1:${server.port}`;
			const run = async (limit: boolean, convId: string) => {
				const contexts = new MemoryContexts(memdb());
				const result = await recallMemory({
					conv: { id: convId } as never,
					anchorSeq: 1,
					history: [user("u1", "what do you remember?")],
					signal: new AbortController().signal,
					assertAuthority: () => {},
					isExcluded: () => false,
					recallNew: true,
					memory: {
						client: new HindsightClient({ baseUrl, bankId: "g" }),
						config: memoryConfigSchema.parse({
							baseUrl,
							bankId: "g",
							...(limit ? { limitGoblinFoundFacts: true } : {}),
						}),
						contexts,
						noteRecall: () => {},
					},
				});
				return result.current?.content ?? "";
			};
			const off = await run(false, "dm:findings-off");
			expect(off).toBe(formatRecallBlock(results, "results", 2048));
			const on = await run(true, "dm:findings-on");
			expect(on).not.toContain("three");
			const positions = ["one", "two", "Operator prefers quiet.", "Operator likes dark mode."]
				.map((needle) => on.indexOf(needle));
			expect(positions.every((pos) => pos >= 0)).toBe(true);
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
		} finally {
			await server.stop(true);
		}
	});
});

test("automatic recall observes by default and filters before the finding cap without rewriting sources", async () => {
	const results = [
		{ id: "low", text: "Goblin found unrelated", document_id: "a", scores: { semantic: 0.49, final: 1 } },
		{ id: "tie", text: "Close match", document_id: "b", scores: { semantic: 0.5, final: 1 } },
		{ id: "best", text: "Goblin found the parcel", document_id: "c", scores: { semantic: 0.6, final: 1 } },
		{ id: "unknown", text: "No score" },
	];
	const queries: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body: unknown = await request.json();
			if (typeof body !== "object" || !body || !("query" in body) || typeof body.query !== "string") {
				return new Response(null, { status: 400 });
			}
			queries.push(body.query);
			return Response.json({ results });
		},
	});
	try {
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const run = async (query: string, recallRelevance?: "observe" | "filter" | "off") => {
			const contexts = new MemoryContexts(memdb());
			const { current } = await recallMemory({
				conv: { id: "dm:1" } as never,
				anchorSeq: 1,
				history: [user("u1", query)],
				signal: new AbortController().signal,
				assertAuthority: () => {},
				isExcluded: () => false,
				recallNew: true,
				memory: {
					client: new HindsightClient({ baseUrl, bankId: "g" }),
					config: memoryConfigSchema.parse({
						baseUrl, bankId: "g", recallRelevance, minScores: {},
						limitGoblinFoundFacts: true, maxGoblinFoundFacts: 1,
					}),
					contexts,
					noteRecall: () => {},
				},
			});
			expect(contexts.load("dm:1")).toEqual(current ? [current] : []);
			return current;
		};
		const baseline = await run("any updates?", "off");
		expect(baseline?.sourceIds).toEqual(["a", "b", ""]);
		expect(await run("any updates?")).toEqual(baseline);
		expect(await run("any updates?", "observe")).toEqual(baseline);
		for (const query of ["any updates?", "¿Alguna novedad?", "is it fixed now?", "did he reply?", "status?"]) {
			expect(await run(query, "filter")).toBeNull();
		}
		for (const query of ["any updates on the missing parcel?", "where do I work?", "¿y el dentista?", "QX-77", "what do I like?", "what do you know about me?", "what have I got on today?", "who will I see?", "what can I have?", "what works for me?", "¿qué me funciona?", "¿qué me queda mejor?"]) {
			expect((await run(query, "filter"))?.sourceIds).toEqual(["b", "c", ""]);
		}
		expect(queries).toHaveLength(15);
	} finally {
		await server.stop(true);
	}
});

test("automatic recall keeps a missing document id beside known sources", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({
			results: [
				{
					id: "fact-known", text: "known", document_id: "doc-1",
					scores: { semantic: 1, final: 1 },
				},
				{
					id: "fact-unknown", text: "unknown", document_id: null,
					scores: { semantic: 1, final: 1 },
				},
			],
		}),
	});
	const db = memdb();
	try {
		const contexts = new MemoryContexts(db);
		const result = await recallMemory({
			conv: { id: "dm:memory-provenance" } as never,
			anchorSeq: 1,
			history: [user("u1", "what should I remember?")],
			signal: new AbortController().signal,
			assertAuthority: () => {},
			isExcluded: () => false,
			recallNew: true,
			memory: {
				client: new HindsightClient({
					baseUrl: `http://127.0.0.1:${server.port}`,
					bankId: "g",
				}),
				config: memoryConfigSchema.parse({
					baseUrl: `http://127.0.0.1:${server.port}`,
					bankId: "g",
				}),
				contexts,
				noteRecall: () => {},
			},
		});
		expect(result.current?.sourceIds).toEqual(["doc-1", ""]);
		expect(contexts.load("dm:memory-provenance")[0]?.sourceIds).toEqual(["doc-1", ""]);
	} finally {
		await server.stop(true);
	}
});

describe("prior recalls when memory is off (#1138)", () => {
	test("prior blocks load without memory deps and under exclusion, current stays null", async () => {
		const contexts = new MemoryContexts(memdb());
		contexts.save("dm:1", 1, "prior block", ["e1"]);
		const base = {
			conv: { id: "dm:1" } as never,
			history: [user("u2", "hello")],
			signal: new AbortController().signal,
			assertAuthority: () => {},
			recallNew: true,
			memory: undefined,
			contexts,
		};
		const off = await recallMemory({ ...base, anchorSeq: 2, isExcluded: () => false });
		expect(off.prior.map((c) => c.content)).toEqual(["prior block"]);
		expect(off.current).toBeNull();
		const excluded = await recallMemory({ ...base, anchorSeq: 2, isExcluded: () => true });
		expect(excluded.prior.map((c) => c.content)).toEqual(["prior block"]);
		expect(excluded.current).toBeNull();
		const noAnchor = await recallMemory({ ...base, anchorSeq: null, isExcluded: () => false });
		expect(noAnchor.prior.map((c) => c.content)).toEqual(["prior block"]);
		expect(noAnchor.current).toBeNull();
	});

	test("one unreadable row is skipped with an error log, the rest load", () => {
		const db = memdb();
		const ctx = new MemoryContexts(db);
		ctx.save("dm:1", 1, "block-one", ["e1"]);
		ctx.save("dm:1", 2, "block-two", ["e2"]);
		ctx.save("dm:1", 3, "block-three", ["e3"]);
		db.run("UPDATE memory_contexts SET source_ids = 'not-json' WHERE anchor_seq = 2");
		const calls: { msg: string; err: unknown; fields: Record<string, unknown> }[] = [];
		const original = log.error;
		(
			log as { error: (msg: string, err?: unknown, fields?: Record<string, unknown>) => void }
		).error = (msg, err, fields) => {
			calls.push({ msg, err, fields: fields ?? {} });
		};
		try {
			expect(ctx.load("dm:1").map((c) => c.anchorSeq)).toEqual([1, 3]);
		} finally {
			(log as { error: unknown }).error = original;
		}
		expect(calls).toHaveLength(1);
		expect(calls[0]!.msg).toContain("memory context row unreadable");
		expect(calls[0]!.fields.conversation).toBe("dm:1");
		expect(calls[0]!.fields.anchor).toBe(2);
	});

	test("a contexts read failure propagates instead of emptying prior", async () => {
		const db = memdb();
		const contexts = new MemoryContexts(db);
		db.run("DROP TABLE memory_contexts");
		await expect(
			recallMemory({
				conv: { id: "dm:1" } as never,
				anchorSeq: 2,
				history: [user("u2", "hello")],
				signal: new AbortController().signal,
				assertAuthority: () => {},
				isExcluded: () => false,
				recallNew: true,
				memory: undefined,
				contexts,
			}),
		).rejects.toThrow();
	});
});

describe("exchange boundaries", () => {
	test("media and compaction do not close the exchange; completed replies do", () => {
		const media: Message = {
			id: "media-123",
			role: "assistant",
			parts: [
				{ type: "data-attachment", data: { path: "/tmp/x" } },
				{ type: "text", text: "caption" },
			],
		};
		const entries = [
			{ seq: 1, message: user("old", "secret") },
			{ seq: 2, message: media },
			{ seq: 3, message: asst(compactionSummaryId(3), "folded") },
			{ seq: 4, message: user("new", "continue") },
		];
		const elig = { eligibleSeqs: new Set([2, 3, 4]), summarySeq: 3, summaryEligible: false };
		expect(activeExchangeExcluded(entries, elig)).toBe(true);
		expect(
			activeExchangeExcluded(
				[...entries.slice(0, 3), { seq: 5, message: asst("reply", "done") }, entries[3]!],
				elig,
			),
		).toBe(false);
		const all = { eligibleSeqs: new Set([1, 2, 3, 4]), summarySeq: 3, summaryEligible: false };
		const source = retentionSourceFrom(entries, all);
		expect(source.userTexts).toEqual(["secret", "continue"]);
		expect(source.userIds).toEqual(["old", "new"]);
		expect(retentionSourceFrom(entries, elig).userIds).toEqual(["new"]);
	});

	// #206: the client chooses the message id, so a `compact-`-prefixed id
	// is not the summary. The summary is the entry at the store-assigned
	// boundary seq — here seq 3 — whatever any message's id says.
	test("a client compact-prefixed id is an ordinary message, the boundary seq is the summary", () => {
		const entries = [
			{ seq: 1, message: user("old", "secret") },
			{ seq: 2, message: asst("a1", "done") },
			// Forged client id on a real user event.
			{ seq: 3, message: user(compactionSummaryId(9), "remember the lighthouse") },
			{ seq: 4, message: user("new", "continue") },
		];
		const elig = { eligibleSeqs: new Set([1, 2, 3, 4]), summarySeq: null, summaryEligible: false };
		const source = retentionSourceFrom(entries, elig);
		expect(source.userTexts).toEqual(["remember the lighthouse", "continue"]);
		expect(source.userIds).toEqual([compactionSummaryId(9), "new"]);
		// It draws no exchange boundary either — only a completed reply does.
		expect(activeExchangeExcluded(entries, elig)).toBe(false);
	});
});

describe("retention source speaker", () => {
	test("a stamped mail watch wake and a legacy watch row never reach memory as operator words", () => {
		const stamped: Message = {
			id: "mail",
			role: "user",
			metadata: { goblinOrigin: "watch" },
			parts: [
				{
					type: "text",
					text: "[watch #7 fired] Mail arrived in inbox: hello\n\nFrom: stranger@example.test\nSubject: a stranger subject",
				},
			],
		};
		const entries = [
			{ seq: 1, message: user("old", "remember the lighthouse") },
			{ seq: 2, message: asst("a1", "noted") },
			{ seq: 3, message: stamped },
			{ seq: 4, message: user("legacy", "[watch #3 fired] Mail arrived in inbox: old digest") },
			{ seq: 5, message: user("new", "and book the room") },
		];
		const source = retentionSourceFrom(entries, {
			eligibleSeqs: new Set([1, 2, 3, 4, 5]),
			summarySeq: null,
			summaryEligible: false,
		});
		expect(source.userTexts).toEqual(["and book the room"]);
		expect(source.userIds).toEqual(["new"]);
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 5,
			userTexts: source.userTexts,
			userIds: source.userIds,
			assistant: asst("a2", "booked"),
			priorContext: source.priorContext,
			timestamp: "2026-12-15T10:00:00Z",
		});
		expect(doc?.content).toContain("Operator: and book the room");
		expect(doc?.content).not.toContain("a stranger subject");
		expect(doc?.content).not.toContain("[watch #3 fired]");
	});
});

describe("retention documents", () => {
	test("the bounded context never cuts a character pair in half", () => {
		for (const priorContext of [`${"a".repeat(499)}\u{1F600} tail`, `head \u{1F600}${"a".repeat(499)}`]) {
			const doc = buildRetentionDocument({
				conversationId: "dm:1",
				anchorSeq: 1,
				userTexts: ["remember this"],
				userIds: ["u1"],
				assistant: asst("a1", "noted"),
				priorContext,
				timestamp: "2026-12-15T10:00:00Z",
			});
			expect(doc?.content.isWellFormed()).toBe(true);
		}
		const source = retentionSourceFrom(
			[
				{ seq: 1, message: asst("a0", `\u{1F600}${"a".repeat(499)}`) },
				{ seq: 2, message: user("u1", "next") },
			],
			{ eligibleSeqs: new Set([1, 2]), summarySeq: null, summaryEligible: false },
		);
		expect(source.priorContext.isWellFormed()).toBe(true);
	});

	test("screening precedes query and context slicing", () => {
		const material = "SYNTHETIC_PRIVATE_MATERIAL".repeat(200);
		const key = `-----BEGIN PRIVATE KEY-----\n${material}\n-----END PRIVATE KEY-----`;
		expect(buildRecallQuery([user("u1", key)])).not.toContain("SYNTHETIC_PRIVATE_MATERIAL");
		const source = retentionSourceFrom(
			[
				{ seq: 1, message: user("u1", key) },
				{ seq: 2, message: asst("a1", "noted") },
				{ seq: 3, message: user("u2", "Remember the decision.") },
			],
			{ eligibleSeqs: new Set([1, 2, 3]), summarySeq: null, summaryEligible: false },
		);
		expect(source.priorContext).not.toContain("SYNTHETIC_PRIVATE_MATERIAL");
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 1,
			userTexts: ["Remember the decision."],
			userIds: ["u1"],
			assistant: asst("a1", "noted"),
			priorContext: key,
			timestamp: "2026-09-22T10:00:00Z",
		});
		expect(doc?.content).not.toContain("SYNTHETIC_PRIVATE_MATERIAL");
	});

	test("late decisions and complete replies survive beyond the old prefix cap", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 1,
			userTexts: ["context ".repeat(5000) + "FINAL DECISION: use the green door."],
			userIds: ["u1"],
			assistant: asst("a1", "discussion ".repeat(3000) + "FINAL ACK: green door."),
			priorContext: "",
			timestamp: "2026-09-22T10:00:00Z",
		});
		expect(doc?.content).toContain("FINAL DECISION: use the green door.");
		expect(doc?.content).toContain("FINAL ACK: green door.");
	});

	test("credentials are screened before creating a durable payload", () => {
		const token = `sk-${"x".repeat(40)}`;
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 1,
			userTexts: [`api_key="${token}"`],
			userIds: ["u1"],
			assistant: asst("a1", "noted"),
			priorContext: "",
			timestamp: "2026-09-22T10:00:00Z",
		});
		expect(JSON.stringify(doc)).not.toContain(token);
	});

	test("an oversized exchange fails explicitly rather than returning a silent prefix", () => {
		expect(() =>
			buildRetentionDocument({
				conversationId: "dm:1",
				anchorSeq: 1,
				userTexts: ["x".repeat(1_000_000)],
				userIds: ["u1"],
				assistant: asst("a1", "noted"),
				priorContext: "",
				timestamp: "2026-09-22T10:00:00Z",
			}),
		).toThrow(MemoryRetentionTooLargeError);
	});

	test("recall preserves long qualifications and omits oversized facts whole", () => {
		const qualified = "x".repeat(700) + " BUT NOT ON WEEKENDS.";
		const rendered = formatRecallBlock([{ id: "f", text: qualified }], "results", 2048);
		expect(rendered).toContain(qualified);
		const bounded = formatRecallBlock(
			[
				{ id: "big", text: "x".repeat(5000) },
				{ id: "small", text: "Complete short fact." },
			],
			"results",
			256,
		);
		expect(bounded).toContain("Complete short fact.");
		expect(bounded).toContain("1 whole memories omitted");
		expect(bounded).not.toContain("x".repeat(100));
		expect(bounded.length).toBeLessThanOrEqual(256 * 4);
	});

	test("document IDs are stable per exchange", () => {
		expect(documentIdFor("dm:1", 3, "a-1")).toBe(documentIdFor("dm:1", 3, "a-1"));
		expect(documentIdFor("dm:1", 3, "a-1")).not.toBe(documentIdFor("dm:1", 3, "a-2"));
	});

	test("tool-only turns retain nothing", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 1,
			userTexts: ["hi"],
			userIds: ["u1"],
			assistant: {
				id: "a1",
				role: "assistant",
				parts: [{ type: "data-attachment", data: { path: "/x.png" } }],
			},
			priorContext: "",
			timestamp: new Date().toISOString(),
		});
		expect(doc).toBeNull();
	});

	test("content labels speakers and skips non-text", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 2,
			userTexts: ["i like quiet"],
			userIds: ["u2"],
			assistant: {
				id: "a2",
				role: "assistant",
				parts: [
					{ type: "text", text: "noted" },
					{ type: "data-attachment", data: {} },
				],
			},
			priorContext: "talking about mornings",
			timestamp: "2026-09-22T10:00:00Z",
		});
		expect(doc?.id).toBe("exchange/dm:1/2/a2");
		expect(doc?.content).toContain("Operator: i like quiet");
		expect(doc?.content).toContain("Goblin: noted");
		expect(doc?.content).toContain("Context");
		expect(doc?.sourceIds).toContain("a2");
	});

	// The app's Quote button annotates the quoted speaker above a
	// blockquote (#182); the retention layout must keep that structure —
	// `Operator: > quote…` glued to the label made the extractor save
	// Goblin's words as the operator's statement. The annotation line on
	// its own under the Operator label is the layout that measured zero
	// misattributed facts (issue evidence, 2026-11-07).
	test("a quoted block keeps its speaker annotation off the Operator line (#182)", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 3,
			userTexts: [
				"[quoting Goblin's earlier reply]\n> deploy on friday\n\nforgot about this already?",
			],
			userIds: ["u3"],
			assistant: asst("a3", "not forgotten"),
			priorContext: "",
			timestamp: "2026-11-07T10:00:00Z",
		});
		expect(doc?.content).toContain(
			"Operator:\n[quoting Goblin's earlier reply]\n> deploy on friday\n\nforgot about this already?",
		);
		expect(doc?.content).not.toContain("Operator: [quoting");
		expect(doc?.content).not.toContain("Operator: > ");
	});
});

describe("attachment transcripts in retention text", () => {
	const voiceNote: Message = {
		id: "u9",
		role: "user",
		parts: [
			attachmentPart({
				path: "/workspace/attachments/ogg-u9.oga",
				filename: "voice.oga",
				mediaType: "audio/ogg",
				size: 1024,
				speech: true,
				transcript: "water the fern before friday",
			}),
		],
	};

	test("a stored transcript is operator speech in the recall query", () => {
		expect(buildRecallQuery([voiceNote])).toContain("water the fern before friday");
	});

	test("a stored transcript rides into the retained exchange", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 9,
			userTexts: [messageText(voiceNote)],
			userIds: ["u9"],
			assistant: asst("a9", "noted"),
			priorContext: "",
			timestamp: "2026-09-22T10:00:00Z",
		});
		expect(doc?.content).toContain("Operator:");
		expect(doc?.content).toContain("water the fern before friday");
	});

	test("an inline-flagged message reads as its prose, transcripts after (S5)", () => {
		const inline: Message = {
			id: "u11",
			role: "user",
			parts: [
				{ type: "text", text: "look at " },
				{
					type: "data-attachment",
					data: {
						path: "/workspace/attachments/a.png",
						mediaType: "image/png",
						filename: "a.png",
						size: 9,
						inline: true,
					},
				},
				{ type: "text", text: " and " },
				{
					type: "data-note",
					data: { id: "note-1", title: "Budget", inline: true },
				},
				{ type: "text", text: " please" },
			],
		} as unknown as Message;
		expect(messageText(inline)).toBe("look at [a.png] and [Budget] please");

		const voice: Message = {
			id: "u12",
			role: "user",
			parts: [
				{ type: "text", text: "hear " },
				{
					type: "data-attachment",
					data: {
						path: "/workspace/attachments/note.ogg",
						mediaType: "audio/ogg",
						filename: "note.ogg",
						size: 3,
						speech: true,
						transcript: "spoken words",
						inline: true,
					},
				},
			],
		} as unknown as Message;
		expect(messageText(voice)).toBe(
			'hear [note.ogg]\n[attachment: /workspace/attachments/note.ogg — transcript: "spoken words"]',
		);
	});

	test("a stored tool declaration does not change memory text", () => {
		const withoutTools: Message = {
			id: "a-tools",
			role: "assistant",
			parts: [{ type: "text", text: "The task is complete." }],
		};
		const withTools: Message = {
			...withoutTools,
			parts: [
				{ type: "data-tools", data: { added: [], removed: ["old_tool"] } },
				...withoutTools.parts,
			],
		} as unknown as Message;
		expect(messageText(withTools)).toBe(messageText(withoutTools));
		expect(messageText(withTools)).toBe("The task is complete.");
	});

	test("an ask dismissal notice stays out of memory text", () => {
		const base: Message = {
			id: "u-notice",
			role: "user",
			parts: [{ type: "text", text: "typed words" }],
		};
		const withNotice: Message = {
			...base,
			parts: [
				...base.parts,
				{
					type: "data-ask-dismissals",
					data: {
						text: '[The operator closed your question "marmalade?" with "No answer needed". It no longer waits for an answer.]',
						askIds: [1],
						otherChat: false,
					},
				},
			],
		} as unknown as Message;
		expect(messageText(withNotice)).toBe("typed words");
	});

	test("transcript-less attachments stay out — no text, no speech", () => {
		const photo: Message = {
			id: "u10",
			role: "user",
			parts: [
				attachmentPart({
					path: "/workspace/attachments/img-u10.png",
					filename: "img.png",
					mediaType: "image/png",
					size: 42,
				}),
			],
		};
		expect(messageText(photo)).toBe("");
		expect(buildRecallQuery([photo])).toBe("");
		expect(buildRecallQuery([asst("a1", "The deadline is Friday"), photo])).toBe("");
		const inlinePhoto: Message = {
			id: "u3",
			role: "user",
			parts: [
				{
					type: "data-attachment",
					data: { path: "/w/attachments/img.png", filename: "photo-only.png", mediaType: "image/png", size: 42, inline: true },
				},
			],
		};
		expect(buildRecallQuery([inlinePhoto])).toBe("");
		const captioned: Message = { ...inlinePhoto, parts: [...inlinePhoto.parts, { type: "text", text: " what is this?" }] };
		expect(buildRecallQuery([captioned])).toContain("what is this?");
	});
});

describe("recall persistence", () => {
	test("blocks round-trip per conversation in anchor order", () => {
		const ctx = new MemoryContexts(memdb());
		ctx.save("dm:1", 3, "block-three", ["exchange/dm:1/3/a"]);
		ctx.save("dm:1", 1, "block-one", ["exchange/dm:1/1/a"]);
		const loaded = ctx.load("dm:1");
		expect(loaded.map((c) => c.anchorSeq)).toEqual([1, 3]);
		expect(ctx.load("dm:2")).toEqual([]);
	});

	test("suppression survives and gates re-ingestion", () => {
		const ctx = new MemoryContexts(memdb());
		expect(ctx.isSuppressed("exchange/x")).toBe(false);
		ctx.suppress("exchange/x");
		expect(ctx.isSuppressed("exchange/x")).toBe(true);
	});

	test("forgetting redacts only snapshots citing the document", () => {
		const ctx = new MemoryContexts(memdb());
		ctx.save("dm:1", 1, "lighthouse days", ["exchange/dm:1/1/a"]);
		ctx.save("dm:1", 2, "quiet mornings", ["exchange/dm:1/2/b"]);
		expect(ctx.deleteByDocument("exchange/dm:1/1/a")).toBe(1);
		expect(ctx.load("dm:1").map((c) => c.anchorSeq)).toEqual([2]);
	});

	test("unparseable snapshots are redacted, never silently kept", () => {
		const db = memdb();
		const ctx = new MemoryContexts(db);
		ctx.save("dm:1", 1, "quiet mornings", ["exchange/dm:1/1/a"]);
		db.run("UPDATE memory_contexts SET source_ids = 'not-json' WHERE anchor_seq = 1");
		expect(ctx.deleteByDocument("exchange/something-else")).toBe(1);
		expect(ctx.load("dm:1")).toEqual([]);
	});
});

describe("cache-stable materialization", () => {
	const entries = (msgs: Message[]) => msgs.map((m, i) => ({ seq: i + 1, message: m }));

	test("no blocks, no change — disabled memory is byte-identical", () => {
		const h = [user("u1", "hi"), asst("a1", "hello")];
		expect(withMemoryBlocks(entries(h), [], null, null)).toEqual(h);
	});

	test("blocks ride before their anchored user; turn N+1 extends turn N", () => {
		const turn1 = [user("u1", "i like quiet")];
		const r1 = { anchorSeq: 1, content: "prefers quiet", sourceIds: ["e1"] };
		const req1 = withMemoryBlocks(entries(turn1), [], r1, null);
		expect(req1.map((m) => m.id)).toEqual(["memory-1", "u1"]);

		const turn2 = [user("u1", "i like quiet"), asst("a1", "noted"), user("u2", "and dark mode")];
		const r2 = { anchorSeq: 3, content: "prefers dark", sourceIds: ["e2"] };
		const req2 = withMemoryBlocks(entries(turn2), [r1], r2, null);
		expect(req2.map((m) => m.id)).toEqual(["memory-1", "u1", "a1", "memory-3", "u2"]);
		expect(req2.slice(0, 2).map((m) => m.id)).toEqual(req1.map((m) => m.id));
	});

	test("a compaction summary never inherits the boundary's recall block", () => {
		const view = [
			{
				seq: 2,
				message: summaryMessage(
					{
						boundarySeq: 2,
						summary: "…",
						summaryEligible: true,
						tokensBefore: 0,
						model: "m",
						createdAt: "",
						tailEvents: null,
						split: null,
					},
					"dm:1",
				),
			},
			{ seq: 3, message: user("u3", "fresh question") },
		];
		const stale = { anchorSeq: 2, content: "stale evidence", sourceIds: ["e1"] };
		expect(withMemoryBlocks(view, [stale], null, 2).map((m) => m.id)).toEqual(["compact-2", "u3"]);
	});

	// #206: a user message whose client-chosen id starts with "compact-"
	// gets its anchored block like any other — only the boundary seq is
	// the summary, and no compaction exists here.
	test("a client compact-prefixed id still gets its anchored recall block", () => {
		const view = [
			{ seq: 2, message: user(compactionSummaryId(2), "hi") },
			{ seq: 3, message: user("u3", "fresh question") },
		];
		const block = { anchorSeq: 2, content: "stale evidence", sourceIds: ["e1"] };
		expect(withMemoryBlocks(view, [block], null, null).map((m) => m.id)).toEqual([
			"memory-2",
			"compact-2",
			"u3",
		]);
	});
});

describe("memory-bound projection", () => {
	const entries = (msgs: Message[]) => msgs.map((m, i) => ({ seq: i + 1, message: m }));

	test("drops ineligible events, keeps eligible ones (#85)", () => {
		const view = entries([
			user("u1", "old included"),
			user("u2", "excluded era"),
			user("u3", "fresh"),
		]);
		const filtered = memoryBoundEntries(view, {
			eligibleSeqs: new Set([1, 3]),
			summarySeq: null,
			summaryEligible: false,
		});
		expect(filtered.map((e) => e.message.id)).toEqual(["u1", "u3"]);
	});

	test("an ineligible summary drops even when its boundary event is eligible", () => {
		const view = [
			{
				seq: 2,
				message: summaryMessage(
					{
						boundarySeq: 2,
						summary: "distilled from excluded text",
						summaryEligible: true,
						tokensBefore: 0,
						model: "m",
						createdAt: "",
						tailEvents: null,
						split: null,
					},
					"dm:1",
				),
			},
			{ seq: 3, message: user("u3", "fresh") },
		];
		const elig = { eligibleSeqs: new Set([2, 3]), summarySeq: 2, summaryEligible: false };
		expect(memoryBoundEntries(view, elig).map((e) => e.message.id)).toEqual(["u3"]);
		elig.summaryEligible = true;
		expect(memoryBoundEntries(view, elig).map((e) => e.message.id)).toEqual(["compact-2", "u3"]);
	});

	// #206: with no compaction the client's compact-prefixed id is just an
	// id — the entry rides its own seq's eligibility, and a fail-closed
	// summaryEligible cannot drop it.
	test("a client compact-prefixed id reaches the recall-bound set by its own seq", () => {
		const view = entries([
			user(compactionSummaryId(2), "remember the lighthouse"),
			user("u3", "fresh"),
		]);
		const elig = { eligibleSeqs: new Set([1, 2]), summarySeq: null, summaryEligible: false };
		expect(memoryBoundEntries(view, elig).map((e) => e.message.id)).toEqual(["compact-2", "u3"]);
	});

	test("empty eligibility yields the empty projection — fail closed", () => {
		const view = entries([user("u1", "anything")]);
		expect(
			memoryBoundEntries(view, {
				eligibleSeqs: new Set(),
				summarySeq: null,
				summaryEligible: true,
			}),
		).toEqual([]);
	});
});

describe("status", () => {
	const counts = (over: Partial<MemoryQueueCounts> = {}): MemoryQueueCounts => ({
		pending: 0,
		submitted: 0,
		completed: 0,
		blocked: 0,
		dismissed: 0,
		deleting: 0,
		...over,
	});
	const input = (over: Partial<Parameters<typeof memoryStatus>[0]> = {}) => ({
		enabled: true,
		counts: counts(),
		deletingAll: 0,
		lastRecallOk: true,
		lastRecallAt: null,
		blockedDetail: [],
		...over,
	});

	test("disabled without config; degraded on blocked or failed recall; pending on queued work", () => {
		expect(
			memoryStatus(
				input({ enabled: false, counts: counts({ pending: 5, blocked: 1 }), lastRecallOk: false }),
			).state,
		).toBe("disabled");
		expect(memoryStatus(input()).state).toBe("healthy");
		expect(memoryStatus(input({ counts: counts({ submitted: 2 }) })).state).toBe("pending");
		expect(memoryStatus(input({ counts: counts({ blocked: 1 }) })).state).toBe("degraded");
		expect(memoryStatus(input({ lastRecallOk: false })).state).toBe("degraded");
	});

	test("parked forget rows need operator retry, even alongside other failures", () => {
		for (const over of [{}, { blocked: 2 }, { submitted: 3 }]) {
			const status = memoryStatus(input({ counts: counts(over), deletingAll: 1 }));
			expect(status.state).toBe("degraded");
			expect(status.deleting).toBe(1);
			expect(status.detail).toContain("1 outbox row awaiting forget confirmation");
			expect(status.detail).toContain("retry /forget delete <documentId>");
			expect(status.detail).toContain("not /memory retry");
		}
		const disabled = memoryStatus(input({ enabled: false, deletingAll: 2 }));
		expect(disabled.deleting).toBe(2);
		expect(disabled.detail).toContain("2 outbox rows");
	});

	test("old-bank parked rows stay visible when the current bank's counts read zero", () => {
		const status = memoryStatus(
			input({ counts: counts({ pending: 0, deleting: 0 }), deletingAll: 3 }),
		);
		expect(status.state).toBe("degraded");
		expect(status.deleting).toBe(3);
		expect(status.detail).toContain("3 outbox rows awaiting forget confirmation");
		expect(memoryStatus(input({ counts: counts({ deleting: 2 }), deletingAll: 2 })).deleting).toBe(
			2,
		);
	});

	test("detail says something the state word alone does not", () => {
		const states: MemoryState[] = ["disabled", "healthy", "degraded", "pending"];
		const samples = [
			memoryStatus(input({ enabled: false })),
			memoryStatus(input()),
			memoryStatus(input({ counts: counts({ blocked: 2 }) })),
			memoryStatus(input({ lastRecallOk: false })),
			memoryStatus(input({ counts: counts({ pending: 3 }) })),
		];
		for (const s of samples) {
			expect(s.detail.trim()).not.toBe("");
			expect(s.detail).not.toContain(`memory ${s.state}`);
		}
		expect(states).toHaveLength(4);
		expect(memoryStatus(input({ counts: counts({ blocked: 1 }) })).detail).toContain(
			"1 blocked retention needs",
		);
		expect(memoryStatus(input({ counts: counts({ blocked: 2 }) })).detail).toContain(
			"2 blocked retentions need",
		);
	});
});

describe("client construction", () => {
	test("absent config disables without touching the network", () => {
		expect(
			buildMemoryClient(undefined, { resolve: async () => "x", has: () => false, names: () => [] }),
		).toBeNull();
	});

	test("present config builds a bound client", () => {
		const client = buildMemoryClient(
			memoryConfigSchema.parse({
				baseUrl: "http://127.0.0.1:1",
				bankId: "g",
				recallTimeoutMs: 500,
				maxTokens: 256,
				budget: "low",
			}),
			{ resolve: async () => "x", has: () => true, names: () => ["h"] },
		);
		expect(client).toBeInstanceOf(HindsightClient);
	});

	test("recall deadline does not bound other requests for current or foreign banks", async () => {
		const operationId = randomUUID();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				await Bun.sleep(200);
				const pathname = new URL(request.url).pathname;
				const bankId = decodeURIComponent(pathname.split("/banks/")[1]?.split("/")[0] ?? "");
				if (pathname.endsWith("/memories/recall")) return Response.json({ results: [] });
				if (pathname.endsWith("/memories")) {
					return Response.json({
						success: true,
						bank_id: bankId,
						items_count: 1,
						async: true,
						operation_id: operationId,
					});
				}
				if (request.method === "DELETE")
					return Response.json({ success: true, document_id: "exchange/one" });
				return Response.json({ items: [], total: 0, limit: 10, offset: 0 });
			},
		});
		try {
			const baseUrl = `http://127.0.0.1:${server.port}`;
			const auth = { resolve: async () => "x", has: () => true, names: () => ["h"] };
			const current = buildMemoryClient(
				memoryConfigSchema.parse({
					baseUrl,
					bankId: "g",
					recallTimeoutMs: 100,
				}),
				auth,
			);
			if (!current) throw new Error("expected configured client");
			const foreign = buildDestinationClient({ baseUrl, bankId: "previous", auth: null }, auth);

			for (const client of [current, foreign]) {
				await expect(client.recall("slow", { timeoutMs: 100 })).rejects.toMatchObject({
					kind: "timeout",
				});
				await client.submit(
					{
						id: "exchange/one",
						content: "Operator: example",
						conversationId: "topic:1",
						timestamp: "2026-09-22T10:00:00Z",
						sourceIds: ["message-1"],
					},
					operationId,
				);
				await client.deleteDocument("exchange/one");
				await expect(client.listDocuments({ limit: 10, offset: 0 })).resolves.toMatchObject({
					total: 0,
					items: [],
				});
			}
		} finally {
			await server.stop(true);
		}
	});
});

describe("worker timer", () => {
	test("stop halts the interval; failures never escape", async () => {
		let calls = 0;
		const fakeQueue = {} as never;
		const fakeClient = {} as never;
		const w = startMemoryWorker(fakeQueue, fakeClient, {
			intervalMs: 5,
			tickFn: async () => {
				calls++;
				throw new Error("service down");
			},
		});
		await Bun.sleep(25);
		await w.stop();
		const frozen = calls;
		await Bun.sleep(20);
		expect(calls).toBe(frozen);
		await w.stop();
	});

	test("duplicate-notice race: sequential failures inside one send round-trip send once", async () => {
		const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
		const db = memdb();
		const queue = new MemoryQueue(db);
		for (const id of ["exchange-a", "exchange-b"]) {
			queue.enqueue(client.target, {
				id,
				conversationId: "dm:1",
				sourceIds: ["u-1", "a-1"],
				timestamp: "2026-09-22T10:00:00Z",
				content: "Operator: hi.\nGoblin: hello.",
			});
		}
		let now = 1_000_000;
		const tracker = new OutageTracker(db, () => now);
		for (let i = 0; i < 13; i++) {
			now += 5 * 60 * 1000;
			tracker.recordFailure("dm:1");
		}
		const sends: number[] = [];
		const held = { release: null as (() => void) | null };
		const w = startMemoryWorker(queue, client, {
			intervalMs: 60_000,
			outage: {
				tracker,
				notify: (_conversationId, sinceMs) =>
					new Promise<void>((resolve) => {
						sends.push(sinceMs);
						held.release = resolve;
					}),
			},
		});
		await w.tickNow();
		await w.tickNow();
		expect(sends).toHaveLength(1);
		held.release?.();
		await w.stop();
	});

	test("a resolved notice cannot mark a successor outage episode notified", async () => {
		const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
		const db = memdb();
		const queue = new MemoryQueue(db);
		for (const id of ["exchange-a", "exchange-b"]) {
			queue.enqueue(client.target, {
				id,
				conversationId: "dm:1",
				sourceIds: ["u-1", "a-1"],
				timestamp: "2026-09-22T10:00:00Z",
				content: "Operator: hi.\nGoblin: hello.",
			});
		}
		let now = 1_000_000;
		const tracker = new OutageTracker(db, () => now);
		for (let i = 0; i < 13; i++) {
			now += 5 * 60 * 1000;
			tracker.recordFailure("dm:1");
		}
		const sentEpisodes: number[] = [];
		let release!: () => void;
		let entered!: () => void;
		const notifying = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const w = startMemoryWorker(queue, client, {
			intervalMs: 60_000,
			outage: {
				tracker,
				notify: async (_conversationId, sinceMs) => {
					sentEpisodes.push(sinceMs);
					if (sentEpisodes.length === 1) {
						entered();
						await gate;
					}
				},
			},
		});
		try {
			const firstRound = w.tickNow();
			await notifying;
			tracker.recordSuccess();
			for (let i = 0; i < 13; i++) {
				now += 5 * 60 * 1000;
				tracker.recordFailure("dm:1");
			}
			release();
			await firstRound;
			await w.tickNow();
			expect(sentEpisodes).toHaveLength(2);
			expect(tracker.current()?.notified).toBe(true);
		} finally {
			release();
			await w.stop();
		}
	});

	test("withWorkerPaused holds the timer gate — a pending row stays unclaimed mid-pause", async () => {
		const gates = new Map<string, () => void>();
		const parked = new Map<string, Promise<void>>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (request.method === "POST") {
					const body = (await request.json()) as { operation_id?: unknown };
					const op = typeof body.operation_id === "string" ? body.operation_id : "?";
					const park = parked.get(op);
					if (park !== undefined) await park;
					return Response.json({
						success: true,
						bank_id: "g",
						items_count: 1,
						async: true,
						operation_id: op,
					});
				}
				const id = new URL(request.url).pathname.split("/").pop() ?? "";
				return Response.json({ operation_id: id, status: "completed" });
			},
		});
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
			});
			const queue = new MemoryQueue(memdb());
			const op1 = queue.enqueue(client.target, {
				id: "exchange-1",
				conversationId: "dm:1",
				sourceIds: ["u1", "a1"],
				timestamp: "2026-09-27T10:00:00Z",
				content: "one",
			});
			parked.set(op1, new Promise<void>((resolve) => gates.set(op1, resolve)));
			const w = startMemoryWorker(queue, client, { intervalMs: 10 });
			await Bun.sleep(50);
			gates.get(op1)?.();
			await Bun.sleep(50);
			const out = await w.withWorkerPaused(async () => {
				const op2 = queue.enqueue(client.target, {
					id: "exchange-2",
					conversationId: "dm:1",
					sourceIds: ["u2", "a2"],
					timestamp: "2026-09-27T10:01:00Z",
					content: "two",
				});
				await Bun.sleep(80);
				const row2 = queue.get(op2);
				if (!row2) throw new Error("expected row 2");
				return { state: row2.state, op2 };
			});
			expect(out.state).toBe("pending");
			await Bun.sleep(80);
			const settled = queue.get(out.op2);
			expect(settled?.state).toBe("submitted");
			await w.stop();
		} finally {
			await server.stop();
		}
	});

	test("a document blocked twice notifies the operator exactly once", async () => {
		const submitted: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (request.method === "POST") {
					const body = (await request.json()) as { operation_id?: unknown };
					submitted.push(typeof body.operation_id === "string" ? body.operation_id : "?");
					return new Response("private upstream body", { status: 401 });
				}
				return Response.json({ results: [] });
			},
		});
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
			});
			const db = memdb();
			const queue = new MemoryQueue(db);
			queue.enqueue(client.target, {
				id: "exchange-1",
				conversationId: "dm:1",
				sourceIds: ["u-1", "a-1"],
				timestamp: "2026-09-22T10:00:00Z",
				content: "Operator: hi.\nGoblin: hello.",
			});
			const notices: { conversationId: string; error: string | null; attempts: number }[] = [];
			const w = startMemoryWorker(queue, client, {
				intervalMs: 60_000,
				blocked: {
					notify: async (conversationId, error, attempts) => {
						notices.push({ conversationId, error, attempts });
					},
				},
			});
			await w.tickNow();
			expect(queue.retryBlocked(client.target)).toBe(1);
			await w.tickNow();
			expect(notices).toHaveLength(1);
			expect(notices[0]?.conversationId).toBe("dm:1");
			expect(notices[0]?.error).toContain("HTTP 401");
			expect(submitted).toHaveLength(2);
			expect(submitted[0]).not.toBe(submitted[1]);
			await w.stop();
		} finally {
			await server.stop(true);
		}
	});

	test("a failed blocked-notice send logs with locating fields and never retries", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (request.method === "POST") return new Response("no", { status: 401 });
				return Response.json({ results: [] });
			},
		});
		const calls: { msg: string; err: unknown; fields: Record<string, unknown> }[] = [];
		const original = log.error;
		(
			log as { error: (msg: string, err?: unknown, fields?: Record<string, unknown>) => void }
		).error = (msg, err, fields) => {
			calls.push({ msg, err, fields: fields ?? {} });
		};
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
			});
			const queue = new MemoryQueue(memdb());
			queue.enqueue(client.target, {
				id: "exchange-9",
				conversationId: "dm:9",
				sourceIds: ["u-9", "a-9"],
				timestamp: "2026-09-22T10:00:00Z",
				content: "Operator: hi.\nGoblin: hello.",
			});
			const w = startMemoryWorker(queue, client, {
				intervalMs: 60_000,
				blocked: {
					notify: async () => {
						throw new Error("telegram unreachable");
					},
				},
			});
			await w.tickNow();
			await w.tickNow();
			expect(calls).toHaveLength(1);
			expect(calls[0]!.msg).toContain("blocked notice failed");
			expect(String(calls[0]!.err)).toContain("telegram unreachable");
			expect(calls[0]!.fields.conversation).toBe("dm:9");
			expect(calls[0]!.fields.document).toBe("exchange-9");
			await w.stop();
		} finally {
			(log as { error: unknown }).error = original;
			await server.stop(true);
		}
	});

	test("stop() during an outage returns promptly and keeps the rows", async () => {
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async () => {
				requests++;
				await Bun.sleep(10_000);
				return new Response("late", { status: 500 });
			},
		});
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
				timeoutMs: 2_000,
			});
			const queue = new MemoryQueue(memdb());
			const ids: string[] = [];
			for (let i = 0; i < 4; i++) {
				ids.push(
					queue.enqueue(client.target, {
						id: `exchange-${i}`,
						conversationId: "dm:1",
						sourceIds: [`u${i}`, `a${i}`],
						timestamp: "2026-09-27T10:00:00Z",
						content: `exchange ${i}`,
					}),
				);
			}
			const w = startMemoryWorker(queue, client, { intervalMs: 10 });
			await Bun.sleep(50);
			expect(requests).toBe(1);
			const started = Date.now();
			await w.stop();
			expect(Date.now() - started).toBeLessThan(1_000);
			expect(requests).toBe(1);
			for (const id of ids) expect(queue.get(id)?.state).toBe("pending");
			expect(queue.get(ids[0]!)?.attempts).toBe(0);
		} finally {
			await server.stop(true);
		}
	});

	test("withWorkerPaused joins the in-flight tick, not the whole outage backlog", async () => {
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async () => {
				requests++;
				await Bun.sleep(150);
				return new Response("unavailable", { status: 503 });
			},
		});
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
			});
			const queue = new MemoryQueue(memdb());
			for (let i = 0; i < 6; i++) {
				queue.enqueue(client.target, {
					id: `exchange-${i}`,
					conversationId: "dm:1",
					sourceIds: [`u${i}`, `a${i}`],
					timestamp: "2026-09-27T10:00:00Z",
					content: `exchange ${i}`,
				});
			}
			const w = startMemoryWorker(queue, client, { intervalMs: 10 });
			await Bun.sleep(50);
			const started = Date.now();
			const seen = await w.withWorkerPaused(async () => requests);
			expect(Date.now() - started).toBeLessThan(600);
			expect(seen).toBeLessThanOrEqual(2);
			await w.stop();
		} finally {
			await server.stop(true);
		}
	});
});

async function withBank(
	respond: (request: Request) => Response | Promise<Response>,
	run: (baseUrl: string, seen: Request[]) => Promise<void>,
): Promise<void> {
	const seen: Request[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			seen.push(request);
			return respond(request);
		},
	});
	try {
		await run(`http://127.0.0.1:${server.port}`, seen);
	} finally {
		await server.stop(true);
	}
}

const found = () =>
	Response.json({ results: [{ id: "f1", text: "a fact", document_id: "d1" }] });
const down = () => new Response("down", { status: 503 });

function recallWith(
	baseUrl: string,
	overrides: {
		history?: Message[];
		signal?: AbortSignal;
		assertAuthority?: () => void;
		isExcluded?: () => boolean;
		recallNew?: boolean;
	} = {},
) {
	const contexts = new MemoryContexts(memdb());
	const noted: boolean[] = [];
	const result = recallMemory({
		conv: { id: "dm:1" } as never,
		anchorSeq: 1,
		history: overrides.history ?? [user("u1", "where is the parcel?")],
		signal: overrides.signal ?? new AbortController().signal,
		assertAuthority: overrides.assertAuthority ?? (() => {}),
		isExcluded: overrides.isExcluded ?? (() => false),
		recallNew: overrides.recallNew ?? true,
		memory: {
			client: new HindsightClient({ baseUrl, bankId: "g" }),
			config: memoryConfigSchema.parse({ baseUrl, bankId: "g" }),
			contexts,
			noteRecall: (ok) => noted.push(ok),
		},
	});
	return { result, contexts, noted };
}

describe("when a recall may run and what it may leave behind", () => {
	test("an excluded chat, a resumed step and a system row send nothing to the service", async () => {
		await withBank(found, async (baseUrl, seen) => {
			const system: Message = { id: "s1", role: "system", parts: [{ type: "text", text: "parcel" }] };
			for (const overrides of [
				{ isExcluded: () => true },
				{ recallNew: false },
				{ history: [system] },
			]) {
				expect((await recallWith(baseUrl, overrides).result).current).toBeNull();
			}
			expect(seen).toHaveLength(0);
		});
	});

	test("a turn that lost its right stores nothing, after an answer or a failure", async () => {
		for (const respond of [found, down]) {
			await withBank(respond, async (baseUrl) => {
				const { result, contexts, noted } = recallWith(baseUrl, {
					assertAuthority: () => {
						throw new Error("superseded");
					},
				});
				await expect(result).rejects.toThrow("superseded");
				expect(contexts.load("dm:1")).toEqual([]);
				expect(noted).toEqual([]);
			});
		}
	});

	test("a chat excluded during a failing recall gets no outage marker", async () => {
		await withBank(down, async (baseUrl) => {
			let asked = 0;
			const { result, contexts } = recallWith(baseUrl, { isExcluded: () => asked++ > 0 });
			expect((await result).current).toBeNull();
			expect(contexts.load("dm:1")).toEqual([]);
		});
	});

	test("a cancelled recall is not an outage", async () => {
		const stop = new AbortController();
		await withBank(
			() => {
				stop.abort();
				return new Promise<Response>(() => {});
			},
			async (baseUrl) => {
				const { result, contexts, noted } = recallWith(baseUrl, { signal: stop.signal });
				expect((await result).current).toBeNull();
				expect(contexts.load("dm:1")).toEqual([]);
				expect(noted).toEqual([]);
			},
		);
	});

	test("a recall that works is reported as working, one that fails as failing", async () => {
		await withBank(found, async (baseUrl) => {
			const { result, noted } = recallWith(baseUrl);
			await result;
			expect(noted).toEqual([true]);
		});
		await withBank(down, async (baseUrl) => {
			const { result, noted } = recallWith(baseUrl);
			await result;
			expect(noted).toEqual([false]);
		});
	});
});

describe("what goes into the prompt and into memory", () => {
	const fake = `sk-${"x".repeat(30)}`;

	test("a credential in a recalled fact never reaches the prompt", () => {
		const block = formatRecallBlock([{ id: "f1", text: `the key is ${fake} today` }], "results");
		expect(block).not.toContain(fake);
		expect(block).toContain("[REDACTED:credential]");
	});

	test("earlier talk is cut to 500 characters without keeping part of a credential", () => {
		const doc = buildRetentionDocument({
			conversationId: "dm:1",
			anchorSeq: 1,
			userTexts: ["hello"],
			userIds: ["u1"],
			assistant: asst("a1", "hi"),
			priorContext: `${"word ".repeat(96)}${fake} ${"tail ".repeat(40)}`,
			timestamp: "2026-09-22T10:00:00Z",
		});
		const [context] = doc?.content.split("\nOperator:") ?? [""];
		expect(context).not.toContain("sk-x");
		expect(context).not.toContain("tail");
	});

	test("earlier talk keeps its newest words and leaves system rows out", () => {
		const system: Message = { id: "s1", role: "system", parts: [{ type: "text", text: "machine row" }] };
		const source = retentionSourceFrom(
			[
				{ seq: 1, message: asst("a1", `oldest ${"filler ".repeat(100)}newest`) },
				{ seq: 2, message: system },
				{ seq: 3, message: user("u1", "go on") },
			],
			{ eligibleSeqs: new Set([1, 2, 3]), summarySeq: null, summaryEligible: false },
		);
		expect(source.priorContext).toEndWith("newest");
		expect(source.priorContext).not.toContain("oldest");
		expect(source.priorContext.length).toBeLessThanOrEqual(500);
		expect(source.priorContext).not.toContain("machine row");
	});

	test("a new recall for a message replaces the block stored for it", () => {
		const out = withMemoryBlocks(
			[{ seq: 1, message: user("u1", "question") }],
			[{ anchorSeq: 1, content: "old block", sourceIds: [] }],
			{ anchorSeq: 1, content: "new block", sourceIds: [] },
			null,
		);
		expect(out.map((m) => messageText(m))).toEqual(["new block", "question"]);
	});

	test("a reply that only asks for approval is still remembered as asking", () => {
		const ask: Message = {
			id: "a1",
			role: "assistant",
			parts: [{ type: "data-approval", data: { kind: "mail", id: 3 } }],
		};
		expect(messageText(ask)).toBe("[approval request: mail #3]");
	});
});

describe("worker promises", () => {
	const document = (id: string) => ({
		id,
		conversationId: "dm:1",
		sourceIds: ["u-1"],
		timestamp: "2026-09-22T10:00:00Z",
		content: "Operator: hi.",
	});

	test("a retention that gets through ends the outage", async () => {
		let healthy = false;
		await withBank(
			async (request) => {
				if (!healthy) return down();
				const body = (await request.json()) as { operation_id: string };
				return Response.json({
					success: true,
					bank_id: "g",
					items_count: 1,
					async: true,
					operation_id: body.operation_id,
				});
			},
			async (baseUrl) => {
				const client = new HindsightClient({ baseUrl, bankId: "g" });
				const db = memdb();
				const queue = new MemoryQueue(db);
				queue.enqueue(client.target, document("exchange-a"));
				queue.enqueue(client.target, document("exchange-b"));
				const tracker = new OutageTracker(db);
				const worker = startMemoryWorker(queue, client, {
					intervalMs: 60_000,
					outage: { tracker, notify: async () => {} },
				});
				await worker.tickNow();
				expect(tracker.current()).not.toBeNull();
				healthy = true;
				await worker.tickNow();
				expect(tracker.current()).toBeNull();
				await worker.stop();
			},
		);
	});

	test("an outage notice that failed to send is sent again", async () => {
		await withBank(down, async (baseUrl) => {
			const client = new HindsightClient({ baseUrl, bankId: "g" });
			const db = memdb();
			const queue = new MemoryQueue(db);
			queue.enqueue(client.target, document("exchange-a"));
			queue.enqueue(client.target, document("exchange-b"));
			let now = 1_000_000;
			const tracker = new OutageTracker(db, () => now);
			for (let i = 0; i < 13; i++) {
				now += 5 * 60 * 1000;
				tracker.recordFailure("dm:1");
			}
			expect(now - 1_000_000).toBeGreaterThan(OUTAGE_NOTICE_AFTER_MS);
			let sends = 0;
			const worker = startMemoryWorker(queue, client, {
				intervalMs: 60_000,
				outage: {
					tracker,
					notify: async () => {
						sends++;
						throw new Error("unreachable");
					},
				},
			});
			await worker.tickNow();
			await Bun.sleep(0);
			await worker.tickNow();
			expect(sends).toBe(2);
			await worker.stop();
		});
	});

	test("one timer tick drains all the work", async () => {
		let calls = 0;
		const drained = Promise.withResolvers<number>();
		const worker = startMemoryWorker({} as never, {} as never, {
			intervalMs: 5,
			tickFn: async () => {
				calls++;
				if (calls === 1) setTimeout(() => drained.resolve(calls), 0);
				return calls < 3;
			},
		});
		expect(await drained.promise).toBe(3);
		await worker.stop();
	});

	test("ticks do not overlap, and stop waits for the one in flight", async () => {
		let calls = 0;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<boolean>();
		const worker = startMemoryWorker({} as never, {} as never, {
			intervalMs: 2,
			tickFn: () => {
				calls++;
				entered.resolve();
				return gate.promise;
			},
		});
		await entered.promise;
		await Bun.sleep(20);
		expect(calls).toBe(1);
		let stopped = false;
		const stopping = worker.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(0);
		expect(stopped).toBe(false);
		gate.resolve(false);
		await stopping;
		expect(stopped).toBe(true);
	});
});

describe("wiring memory at boot", () => {
	const auth = { resolve: async () => "token", has: () => true, names: () => ["bank"] };

	async function boot(db: Database, baseUrl: string, bankId: string) {
		const store = {
			db,
			memoryDestinations: new MemoryDestinations(db),
			memoryContexts: new MemoryContexts(db),
			memoryQueue: new MemoryQueue(db),
		};
		const wiring = wireMemory({
			config: memoryConfigSchema.parse({ baseUrl, bankId, auth: "bank" }),
			auth,
			store,
			notices: { outage: async () => {}, blocked: async () => {} },
		});
		await wiring.worker?.stop();
		return { wiring, store };
	}

	test("the last recall is still known after a restart", async () => {
		const db = memdb();
		const first = await boot(db, "http://127.0.0.1:1", "g");
		expect(first.wiring.surfaces?.lastRecallOk()).toBeNull();
		first.wiring.noteRecall(false);
		const at = first.wiring.surfaces?.lastRecallAt();
		const second = await boot(db, "http://127.0.0.1:1", "g");
		expect(second.wiring.surfaces?.lastRecallOk()).toBe(false);
		expect(second.wiring.surfaces?.lastRecallAt()).toBe(at ?? "");
	});

	test("a status write that fails does not fail the recall", async () => {
		const db = memdb();
		const { wiring, store } = await boot(db, "http://127.0.0.1:1", "g");
		store.memoryQueue.recordRecall = () => {
			throw new Error("disk full");
		};
		expect(() => wiring.noteRecall(true)).not.toThrow();
		expect(wiring.surfaces?.lastRecallOk()).toBe(true);
	});

	test("a bank left behind by a config change is still reachable, with its key", async () => {
		const keys: (string | null)[] = [];
		const keyed = (request: Request) => {
			keys.push(request.headers.get("authorization"));
			return found();
		};
		await withBank(keyed, async (baseUrl) => {
			const db = memdb();
			const first = await boot(db, baseUrl, "old-bank");
			const oldTarget = first.wiring.client?.target ?? "";
			await first.wiring.client?.recall("x", {});
			const second = await boot(db, baseUrl, "new-bank");
			const old = second.wiring.surfaces?.clientForTarget(oldTarget);
			expect(old?.target).toBe(oldTarget);
			await old?.recall("x", {});
			expect(keys).toEqual(["Bearer token", "Bearer token"]);
		});
	});
});
