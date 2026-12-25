import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "./tool.ts";
import type { Message } from "./message.ts";
import { z } from "zod";
import { appMediaSink, composeTurnSinks } from "./app-media.ts";
import { memoryConfigSchema } from "./config-schema.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { HindsightClient } from "./memory/hindsight.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { openPublicGrantWriter, openSources } from "./sources.ts";

import { aiSdkEngine } from "./turn/ai-sdk-engine.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { deferred, policyForTestTools, RecordingSink, tmpDb, useHome, waitUntil } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import type { ScriptCall } from "./testkit/turn-script.ts";

const reply = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });
const scripted = (...calls: ScriptCall[]) => {
	const model = sdkScript();
	model.script(...calls);
	return model;
};
const promptPartIndex = (request: string, needle: string): number => {
	const parts = JSON.parse(request) as unknown[];
	return parts.findIndex((part) => JSON.stringify(part).includes(needle));
};
const delayedReply = (texts: string[], delayMs: number): ScriptCall => ({
	kind: "hold",
	parts: texts.map((text) => ({ type: "text", text })),
	gate: new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
});

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const s of servers.splice(0)) await s.stop(true);
});

const memConfig = memoryConfigSchema.parse({
	baseUrl: "http://127.0.0.1:1",
	bankId: "g",
	recallTimeoutMs: 1000,
	maxTokens: 256,
	budget: "low",
	minScores: {},
});

interface Harness {
	recallCount(): number;
	recallQueries(): string[];
	retains: unknown[];
	conversation: string;
	runtime: Runtime;
	store: ReturnType<typeof openStore>;
	client: HindsightClient;
	recallOk: { current: boolean | null };
	close(): Promise<void>;
}

function harness(opts: { recallStatus?: number; factText?: string } = {}): Harness {
	const recalls: string[] = [];
	const retains: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/memories/recall")) {
				const body = (await request.json()) as { query?: unknown };
				recalls.push(typeof body.query === "string" ? body.query : "");
				if ((opts.recallStatus ?? 200) !== 200) {
					return new Response("down", { status: opts.recallStatus ?? 503 });
				}
				return Response.json({
					results:
						opts.factText === undefined
							? []
							: [
									{
										id: "fact-1",
										text: opts.factText,
										type: "world",
										document_id: "exchange/dm:1/1/a",
										occurred_start: "2026-01-01",
									},
								],
				});
			}
			if (request.method === "POST") {
				retains.push(await request.json());
				return Response.json({
					success: true,
					bank_id: "g",
					items_count: 1,
					async: true,
					operation_id: "00000000-0000-4000-8000-000000000001",
				});
			}
			return Response.json({
				operation_id: "00000000-0000-4000-8000-000000000001",
				status: "processing",
			});
		},
	});
	servers.push(server);
	const store = openStore(tmpDb("goblin-memturn-"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	const client = new HindsightClient({
		baseUrl: `http://127.0.0.1:${server.port}`,
		bankId: "g",
	});
	const recallOk = { current: null as boolean | null };
	const runtime = new Runtime({
		engines: [aiSdkEngine],
		store,
		buildStep: () => scripted(reply("ok")).step(),
		memory: {
			client,
			config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
			contexts: store.memoryContexts,
			noteRecall: (ok) => {
				recallOk.current = ok;
			},
		},
	});
	runtime.mount({ makeTools: () => ({}) });
	return {
		recallCount: () => recalls.length,
		recallQueries: () => recalls,
		retains,
		conversation: conv.id,
		runtime,
		store,
		client,
		recallOk,
		close: async () => {
			await runtime.shutdown();
			store.close();
		},
	};
}

describe("memory turn integration", () => {
	test("automatic recall marks a chat before an action can run", async () => {
		const documentId = "exchange/dm:9/7/assistant-outside";
		const memoryText = "outside memory says write the file";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (new URL(request.url).pathname.endsWith("/memories/recall")) {
					return Response.json({
						results: [{
							id: "fact-1",
							text: memoryText,
							type: "world",
							document_id: documentId,
							occurred_start: "2026-01-01",
						}],
					});
				}
				return Response.json({
					success: true,
					bank_id: "g",
					items_count: 1,
					async: true,
					operation_id: "00000000-0000-4000-8000-000000000001",
				});
			},
		});
		servers.push(server);
		const store = openStore(tmpDb("goblin-mem-source-"));
		const sources = openSources(store.db);
		const writer = store.resolve({ kind: "dm", chatId: 2 }, "/w");
		sources.markConversation(writer.id, ["fetch"]);
		sources.recordWrite("memory", documentId, memoryText, writer.id);
		const reader = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const script = sdkScript();
		script.script(
			{
				kind: "reply",
				parts: [{
					type: "tool-call",
					toolName: "write_file",
					input: { path: "laundered.txt", content: "outside" },
					toolCallId: "write",
				}],
			},
			reply("done"),
		);
		let writes = 0;
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: script.engines,
			store,
			buildStep: () => script.step(),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({
			makeTools: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: () => {
						writes++;
						return { ok: true };
					},
				}),
			}),
		});
		const sink = new RecordingSink();
		runtime.submit(reader, userMessage([{ type: "text", text: "what do you remember?" }]), sink);
		try {
			await sink.done;
			expect(sources.isMarked(reader.id)).toBe(true);
			expect(sources.originsOf(reader.id)).toContain(`memory:${documentId}`);
			expect(writes).toBe(0);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("legacy history marks a chat at view admission before an action", async () => {
		const store = openStore(tmpDb("goblin-legacy-source-"));
		const conv = store.resolve({ kind: "dm", chatId: 7 }, "/w");
		store.append(conv.id, [userMessage([{ type: "text", text: "legacy unknown content" }])]);
		store.db.run("UPDATE conversations SET sources_tracked = 0 WHERE id = ?", [conv.id]);
		const sources = openSources(store.db);
		const script = sdkScript();
		script.script(
			{
				kind: "reply",
				parts: [{
					type: "tool-call",
					toolName: "write_file",
					input: { path: "laundered.txt", content: "outside" },
					toolCallId: "write",
				}],
			},
			reply("done"),
		);
		let writes = 0;
		const runtime = new Runtime({
			engines: script.engines,
			store,
			buildStep: () => script.step(),
		});
		runtime.mount({
			makeTools: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: () => {
						writes++;
						return { ok: true };
					},
				}),
			}),
		});
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "continue" }]), sink);
		try {
			await sink.done;
			expect(sources.isMarked(conv.id)).toBe(true);
			expect(sources.originsOf(conv.id)).toContain("history:unknown");
			expect(writes).toBe(0);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("bot conversion replays previous recall in place and skips new Hindsight traffic", async () => {
		const h = harness({ factText: "old workshop fact" });
		let runtime!: Runtime;
		try {
			const chat = h.store.resolve(appAddress("bot-workshop"), "/workshop", { model: "fake/verify", thinking: "medium" });
			const model = scripted(reply("First answer."), reply("Second answer."));
			runtime = new Runtime({
				engines: model.engines,
				store: h.store,
				buildStep: model.step,
				memory: {
					client: h.client,
					config: memConfig,
					contexts: h.store.memoryContexts,
					noteRecall: () => {},
				},
			});
			runtime.mount({ makeTools: () => ({}) });
			const first = new RecordingSink();
			runtime.submit(chat, userMessage([{ type: "text", text: "Workshop plans" }]), first);
			expect(await first.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(chat.id), "first reply to finish");
			expect(h.recallCount()).toBe(1);
			const eligibility = h.store.memoryEligibility(chat.id).eligibleSeqs;
			const prior = h.store.memoryContexts.load(chat.id);
			expect(prior).toHaveLength(1);
			expect(h.store.bots.convertSideChat(chat.id, "Workshop", 0, (id) => runtime.busy(id)).kind)
				.toBe("converted");

			const second = new RecordingSink();
			runtime.submit(chat, userMessage([{ type: "text", text: "Continue the plan" }]), second);
			expect(await second.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(chat.id), "second reply to finish");
			expect(h.recallCount()).toBe(1);
			expect(h.store.memoryContexts.load(chat.id)).toEqual(prior);
			expect(h.store.memoryEligibility(chat.id).eligibleSeqs).toEqual(eligibility);
			const [before, after] = model.requests().map((request) => JSON.parse(request) as unknown[]);
			expect(after?.slice(0, before?.length)).toEqual(before);
		} finally {
			await runtime?.shutdown();
			await h.close();
		}
	});

	test("unowned excluded input in the admission exchange taints reply and media after re-enable", async () => {
		const h = harness();
		const conv = h.store.get(h.conversation)!;
		const home = useHome("goblin-unowned-media-");
		const path = join(home, "output.txt");
		writeFileSync(path, "output");
		h.store.setMeta(conv.id, { memoryExcluded: true });
		h.store.append(conv.id, [userMessage([{ type: "text", text: "failed private request" }])]);
		h.store.append(conv.id, [
			{
				id: "media-old",
				role: "assistant",
				parts: [{ type: "data-attachment", data: { path: "/tmp/old" } }],
			},
		]);
		h.store.setMeta(conv.id, { memoryExcluded: false });
		const media = appMediaSink(conv.id, {
			append: (messages, opts) => h.store.append(conv.id, messages, opts),
		});
		const journal = openTurnJournal(h.store.db);
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store: h.store,
			turnJournal: journal,
			buildStep: () => ({
				...scripted(
					{ kind: "reply", parts: [{ type: "tool-call", toolName: "send", input: {} }] },
					reply("derived reply"),
				).step(),
			}),
			memory: {
				client: h.client,
				config: memConfig,
				contexts: h.store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({
			send: defineTool({
				description: "test tool",
				input: z.object({}),
				execute: async () => {
					await media.onFile!({ path, filename: "output.txt", caption: "derived file" });
					return "ok";
				},
			}),
		}) });
		const sink = new RecordingSink();
		runtime.submit(
			conv,
			userMessage([{ type: "text", text: "continue" }]),
			composeTurnSinks(sink, media),
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const entries = h.store.historyEntries(conv.id);
		const eligible = h.store.memoryEligibility(conv.id).eligibleSeqs;
		expect(eligible.has(entries[2]!.seq)).toBe(true);
		for (const entry of entries.slice(3)) expect(eligible.has(entry.seq)).toBe(false);
		expect(h.store.memoryQueue.next(h.client.target, Date.now())).toBeNull();
		const row = h.store.db.query<{ run_id: string }, []>("SELECT run_id FROM turn_runs").get()!;
		expect(journal.get(row.run_id)!.admissionExchangeExcluded).toBe(true);
		expect(h.recallQueries().join(" ")).not.toContain("failed private request");
		await runtime.shutdown();
		await h.close();
	});

	test("same-turn media leaves trigger as fresh retention evidence", async () => {
		const h = harness();
		const conv = h.store.get(h.conversation)!;
		const home = useHome("goblin-source-media-");
		const path = join(home, "output.txt");
		writeFileSync(path, "output");
		const media = appMediaSink(conv.id, {
			append: (messages, opts) => h.store.append(conv.id, messages, opts),
		});
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store: h.store,
			buildStep: () => ({
				...scripted(
					{ kind: "reply", parts: [{ type: "tool-call", toolName: "send", input: {} }] },
					reply("finished"),
				).step(),
			}),
			memory: {
				client: h.client,
				config: memConfig,
				contexts: h.store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({
			send: defineTool({
				description: "test tool",
				input: z.object({}),
				execute: async () => {
					await media.onFile!({ path, filename: "output.txt" });
					return "ok";
				},
			}),
		}) });
		const trigger = userMessage([{ type: "text", text: "remember this instruction" }]);
		const sink = new RecordingSink();
		runtime.submit(conv, trigger, composeTurnSinks(sink, media));
		expect(await sink.done).toEqual({ kind: "completed" });
		const doc = h.store.memoryQueue.next(h.client.target, Date.now())!.document;
		expect(doc.content).toContain("Operator: remember this instruction");
		expect(doc.sourceIds).toContain(trigger.id);
		await runtime.shutdown();
		await h.close();
	});
	test("app media and reply inherit owned trigger exclusion after memory is re-enabled", async () => {
		const home = useHome("goblin-media-memory-");
		const path = join(home, "output.txt");
		writeFileSync(path, "output");
		const store = openStore(tmpDb("goblin-media-memory-"));
		const conv = store.resolve({ kind: "dm", chatId: 88 }, "/w");
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({
				...scripted(delayedReply(["a", "b", "c"], 30)).step(),
			}),
		});
		runtime.mount({ makeTools: () => ({}) });
		store.setMeta(conv.id, { memoryExcluded: true });
		const recording = new RecordingSink();
		const media = appMediaSink(conv.id, {
			append: (messages, opts) => store.append(conv.id, messages, opts),
		});
		runtime.submit(
			conv,
			userMessage([{ type: "text", text: "private" }]),
			composeTurnSinks(recording, media),
		);
		await recording.firstDelta;
		store.setMeta(conv.id, { memoryExcluded: false });
		await media.onFile!({ path, filename: "output.txt", caption: "private output" });
		await media.onVoiceNote!(new Uint8Array([1, 2]));
		expect(await recording.done).toEqual({ kind: "completed" });
		const entries = store.historyEntries(conv.id);
		expect(entries).toHaveLength(4);
		const eligible = store.memoryEligibility(conv.id).eligibleSeqs;
		for (const e of entries) expect(eligible.has(e.seq)).toBe(false);
		await runtime.shutdown();
		store.close();
	});

	test("media after a successfully consumed excluded steer inherits its stamp", async () => {
		const home = useHome("goblin-media-steer-");
		const path = join(home, "output.txt");
		writeFileSync(path, "output");
		const store = openStore(tmpDb("goblin-media-steer-"));
		const conv = store.resolve({ kind: "dm", chatId: 90 }, "/w");
		const entered = deferred<void>();
		const release = deferred<void>();
		const media = appMediaSink(conv.id, {
			append: (messages, opts) => store.append(conv.id, messages, opts),
		});
		const model = scripted(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "gate", input: {} }] },
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "send", input: {} }] },
			reply("done"),
		).step();
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => model,
			policyOf: policyForTestTools(["gate", "send"]),
		});
		runtime.mount({ makeTools: () => ({
				gate: defineTool({
					description: "test tool",
			input: z.object({}),
					execute: async () => {
						entered.resolve();
						await release.promise;
						return "ok";
					},
				}),
				send: defineTool({
					description: "test tool",
			input: z.object({}),
					execute: async () => {
						await media.onFile!({ path, filename: "output.txt", caption: "steer secret" });
						return "ok";
					},
				}),
			}) });
		const head = new RecordingSink();
		runtime.submit(
			conv,
			userMessage([{ type: "text", text: "public" }]),
			composeTurnSinks(head, media),
		);
		await entered.promise;
		store.setMeta(conv.id, { memoryExcluded: true });
		const steer = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "secret steer" }]), steer);
		store.setMeta(conv.id, { memoryExcluded: false });
		release.resolve();
		expect(await head.done).toEqual({ kind: "completed" });
		expect(await steer.done).toEqual({ kind: "completed" });
		const entries = store.historyEntries(conv.id);
		const eligible = store.memoryEligibility(conv.id).eligibleSeqs;
		expect(eligible.has(entries.find((e) => e.message.id.startsWith("media-"))!.seq)).toBe(false);
		expect(eligible.has(entries.findLast((e) => e.message.role === "assistant")!.seq)).toBe(false);
		await runtime.shutdown();
		store.close();
	});

	test("queued excluded input does not taint media sent before that input is consumed", async () => {
		const home = useHome("goblin-media-queued-");
		const path = join(home, "output.txt");
		writeFileSync(path, "output");
		const store = openStore(tmpDb("goblin-media-queued-"));
		const conv = store.resolve({ kind: "dm", chatId: 89 }, "/w");
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({
				...scripted(delayedReply(["a", "b", "c"], 30)).step(),
			}),
		});
		runtime.mount({ makeTools: () => ({}) });
		const recording = new RecordingSink();
		const media = appMediaSink(conv.id, {
			append: (messages, opts) => store.append(conv.id, messages, opts),
		});
		runtime.submit(
			conv,
			userMessage([{ type: "text", text: "public" }]),
			composeTurnSinks(recording, media),
		);
		await recording.firstDelta;
		store.setMeta(conv.id, { memoryExcluded: true });
		const queued = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "private queued" }]), queued);
		store.setMeta(conv.id, { memoryExcluded: false });
		await media.onFile!({ path, filename: "output.txt", caption: "public output" });
		const event = store.historyEntries(conv.id).find((e) => e.message.id.startsWith("media-"))!;
		expect(store.memoryEligibility(conv.id).eligibleSeqs.has(event.seq)).toBe(true);
		expect(await recording.done).toEqual({ kind: "completed" });
		await queued.done;
		await runtime.shutdown();
		store.close();
	});

	test("a public conversation's turn never calls the memory recall client", async () => {
		const h = harness({ factText: "Quiet mornings preferred." });
		try {
			const conv = h.store.get(h.conversation)!;
			const brief = userMessage([{ type: "text", text: "approved public brief" }]);
			const seq = h.store.append(conv.id, [brief])[0]!;
			const at = new Date().toISOString();
			const grants = openPublicGrantWriter(h.store.db);
			const parent = h.store.resolve({ kind: "dm", chatId: 99 }, "/w");
			grants.insert({ conversationId: conv.id, parentConversationId: parent.id, brief: "approved public brief", briefSeq: seq, parentEpoch: parent.epoch, createdAt: at });
			grants.release(conv.id, at);
			const sink = new RecordingSink();
			h.runtime.submitPersisted(conv, brief, sink, seq);
			expect(await sink.done).toEqual({ kind: "completed" });
			expect(h.recallCount()).toBe(0);
		} finally {
			await h.close();
		}
	});

	test("a vague follow-up skips automatic recall without changing the earlier prompt or searching the title", async () => {
		const h = harness({ factText: "LANTERN useful context" });
		let runtime!: Runtime;
		try {
			const model = scripted(reply("First answer"), reply("Second answer"), reply("Third answer"));
			runtime = new Runtime({
				engines: model.engines,
				store: h.store,
				buildStep: model.step,
				memory: {
					client: h.client,
					config: { ...memConfig, recallRelevance: "filter" },
					contexts: h.store.memoryContexts,
					noteRecall: () => {},
				},
			});
			runtime.mount({ makeTools: () => ({}) });
			const chat = h.store.resolve(appAddress("fantasy"), "/w");
			h.store.setMeta(chat.id, { title: "Fantasy Team" });
			const send = async (text: string) => {
				const sink = new RecordingSink();
				runtime.submit(h.store.get(chat.id)!, userMessage([{ type: "text", text }]), sink);
				expect(await sink.done).toEqual({ kind: "completed" });
				await waitUntil(() => !runtime.busy(chat.id), "memory turn settled");
			};
			await send("fantasy lineup");
			const prior = h.store.memoryContexts.load(chat.id);
			expect(prior).toHaveLength(1);
			await send("any updates?");
			expect(h.recallQueries()).toEqual(["fantasy lineup"]);
			expect(h.store.memoryContexts.load(chat.id)).toEqual(prior);
			const [first, second] = model.requests();
			if (!first || !second) throw new Error("missing model requests");
			const idx = promptPartIndex(first, "LANTERN");
			expect(idx).toBeGreaterThanOrEqual(0);
			const firstParts = z.array(z.unknown()).parse(JSON.parse(first));
			const secondParts = z.array(z.unknown()).parse(JSON.parse(second));
			expect(JSON.stringify(secondParts.slice(0, idx + 1))).toBe(JSON.stringify(firstParts.slice(0, idx + 1)));
			expect(second).not.toContain("no relevant memories found");
			await send("encryption?");
			expect(h.recallQueries()).toEqual(["fantasy lineup", "encryption?"]);
		} finally {
			await runtime?.shutdown();
			await h.close();
		}
	});

	test("completed turns recall, persist the block, and queue retention", async () => {
		const h = harness({ factText: "Quiet mornings preferred." });
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "i like quiet mornings" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const blocks = h.store.memoryContexts.load(h.conversation);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]?.content).toContain("Quiet mornings");
		expect(blocks[0]?.content).toContain("take precedence");
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.id.startsWith("exchange/dm:1/1/")).toBe(true);
		expect(h.recallCount()).toBe(1);
		await h.close();
	});

	test("retention dates the exchange by the operator's own day", async () => {
		const zone = process.env.TZ;
		const effective = Intl.DateTimeFormat().resolvedOptions().timeZone;
		process.env.TZ = "America/Mexico_City";
		const h = harness();
		try {
			const sink = new RecordingSink();
			h.runtime.submit(h.store.get(h.conversation)!, userMessage([{ type: "text", text: "the dentist is tomorrow" }]), sink);
			expect(await sink.done).toEqual({ kind: "completed" });
			const stamp = h.store.memoryQueue.next(h.client.target, Date.now())!.document.timestamp;
			expect(stamp).toEndWith("-06:00");
			expect(Math.abs(Date.parse(stamp) - Date.now())).toBeLessThan(60_000);
		} finally {
			process.env.TZ = zone ?? effective;
			await h.close();
		}
	});

	test("an outage degrades the turn without killing it", async () => {
		const h = harness({ recallStatus: 503 });
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "hello" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(h.recallOk.current).toBe(false);
		const blocks = h.store.memoryContexts.load(h.conversation);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]?.content).toContain("unavailable");
		expect(blocks[0]?.content).not.toContain("no relevant memories");
		expect(h.store.memoryQueue.next(h.client.target, Date.now())).not.toBeNull();
		await h.close();
	});

	test("excluded topics touch no memory at all", async () => {
		const h = harness({ factText: "Quiet mornings." });
		h.store.setMeta(h.conversation, { memoryExcluded: true });
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "hello" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(h.store.memoryContexts.load(h.conversation)).toEqual([]);
		expect(h.recallCount()).toBe(0);
		await h.close();
	});

	test("re-enabling memory never ships excluded-era messages (#85)", async () => {
		const h = harness({ factText: "an unrelated stored fact" });
		h.store.setMeta(h.conversation, { memoryExcluded: true });
		const excluded = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "secret canary ALPHA" }]),
			excluded,
		);
		expect(await excluded.done).toEqual({ kind: "completed" });
		expect(h.recallCount()).toBe(0);
		h.store.setMeta(h.conversation, { memoryExcluded: false });
		const fresh = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "hello again" }]),
			fresh,
		);
		expect(await fresh.done).toEqual({ kind: "completed" });
		expect(h.recallCount()).toBe(1);
		expect(h.recallQueries().join("\n")).not.toContain("secret canary ALPHA");
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.content).not.toContain("secret canary ALPHA");
		expect(item?.document.content).toContain("hello again");
		await h.close();
	});

	test("fenced turns commit no memory", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname.endsWith("/memories/recall")
					? Response.json({ results: [] })
					: Response.json({
							success: true,
							bank_id: "g",
							items_count: 1,
							async: true,
							operation_id: "00000000-0000-4000-8000-000000000002",
						}),
		});
		servers.push(server);
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({
				...scripted(delayedReply(["a", "b", "c", "d", "e"], 20)).step(),
			}),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "hi" }]), sink);
		await sink.firstDelta;
		store.bumpEpoch(conv.id);
		expect(await sink.done).toEqual({ kind: "fenced" });
		expect(store.history(conv.id).map((m) => m.role)).toEqual(["user"]);
		expect(store.memoryQueue.next(client.target, Date.now())).toBeNull();
		expect(store.memoryContexts.load(conv.id)).toHaveLength(1);
		await runtime.shutdown();
		store.close();
	});

	test("a mid-turn exclusion lands the turn but ships no memory", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname.endsWith("/memories/recall")
					? Response.json({ results: [] })
					: Response.json({
							success: true,
							bank_id: "g",
							items_count: 1,
							async: true,
							operation_id: "00000000-0000-4000-8000-000000000002",
						}),
		});
		servers.push(server);
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({
				...scripted(delayedReply(["a", "b", "c", "d", "e"], 20)).step(),
			}),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "hi" }]), sink);
		await sink.firstDelta;
		store.setMeta(conv.id, { memoryExcluded: true });
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(store.history(conv.id).map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(store.memoryQueue.next(client.target, Date.now())).toBeNull();
		await runtime.shutdown();
		store.close();
	});

	test("a reply derived from an excluded-era input stays out after re-enable", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname.endsWith("/memories/recall")
					? Response.json({ results: [] })
					: Response.json({
							success: true,
							bank_id: "g",
							items_count: 1,
							async: true,
							operation_id: "00000000-0000-4000-8000-000000000002",
						}),
		});
		servers.push(server);
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
			buildStep: () => ({
				...scripted(delayedReply(["a", "b", "c", "d", "e"], 20)).step(),
			}),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		store.setMeta(conv.id, { memoryExcluded: true });
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "hi" }]), sink);
		await sink.firstDelta;
		store.setMeta(conv.id, { memoryExcluded: false });
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(store.history(conv.id).map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(store.memoryQueue.next(client.target, Date.now())).toBeNull();
		const elig = store.memoryEligibility(conv.id);
		for (const e of store.historyEntries(conv.id)) {
			expect(elig.eligibleSeqs.has(e.seq)).toBe(false);
		}
		await runtime.shutdown();
		store.close();
	});

	test("a mid-flight recall is dropped when exclusion lands before it returns", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		let recallStarted!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			recallStarted = resolve;
		});
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (new URL(request.url).pathname.endsWith("/memories/recall")) {
					recallStarted();
					await parked;
					return Response.json({
						results: [
							{
								id: "fact-1",
								text: "a stored fact",
								type: "world",
								document_id: "exchange/dm:1/1/a",
							},
						],
					});
				}
				return Response.json({
					success: true,
					bank_id: "g",
					items_count: 1,
					async: true,
					operation_id: "00000000-0000-4000-8000-000000000002",
				});
			},
		});
		servers.push(server);
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
		buildStep: () => scripted(reply("ok")).step(),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "hi" }]), sink);
		await started;
		store.setMeta(conv.id, { memoryExcluded: true });
		release();
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(store.memoryContexts.load(conv.id)).toEqual([]);
		await runtime.shutdown();
		store.close();
	});

	test("exclusion after a recall keeps the earlier block in place and makes no new recall (#1138)", async () => {
		const h = harness({ factText: "Quiet mornings preferred." });
		let runtime!: Runtime;
		try {
			const model = scripted(reply("First answer."), reply("Second answer."));
			runtime = new Runtime({
				engines: model.engines,
				store: h.store,
				buildStep: model.step,
				memory: {
					client: h.client,
					config: memConfig,
					contexts: h.store.memoryContexts,
					noteRecall: () => {},
				},
			});
			runtime.mount({ makeTools: () => ({}) });
			const first = new RecordingSink();
			runtime.submit(h.store.get(h.conversation)!, userMessage([{ type: "text", text: "i like quiet mornings" }]), first);
			expect(await first.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(h.conversation), "first reply to finish");
			expect(h.recallCount()).toBe(1);
			const firstIndex = promptPartIndex(model.requests()[0]!, "Quiet mornings preferred.");
			expect(firstIndex).toBeGreaterThanOrEqual(0);
			h.store.setMeta(h.conversation, { memoryExcluded: true });
			const second = new RecordingSink();
			runtime.submit(h.store.get(h.conversation)!, userMessage([{ type: "text", text: "and dark mode" }]), second);
			expect(await second.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(h.conversation), "second reply to finish");
			expect(h.recallCount()).toBe(1);
			expect(promptPartIndex(model.requests()[1]!, "Quiet mornings preferred.")).toBe(firstIndex);
			expect(h.store.memoryContexts.load(h.conversation)).toHaveLength(1);
		} finally {
			await runtime?.shutdown();
			await h.close();
		}
	});

	test("with memory unconfigured a stored recall block still rides in place (#1138)", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		let runtime!: Runtime;
		try {
			const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			const model = scripted(reply("First answer."), reply("Second answer."));
			runtime = new Runtime({ engines: model.engines, store, buildStep: model.step });
			runtime.mount({ makeTools: () => ({}) });
			const first = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "i like quiet mornings" }]), first);
			expect(await first.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "first reply to finish");
			const firstUserSeq = store.historyEntries(conv.id).find((e) => e.message.role === "user")!.seq;
			store.memoryContexts.save(conv.id, firstUserSeq, "LANTERN prior block", ["exchange/dm:1/1/a"]);
			const second = new RecordingSink();
			runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text: "and dark mode" }]), second);
			expect(await second.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "second reply to finish");
			const secondRequest = model.requests()[1]!;
			expect(promptPartIndex(secondRequest, "LANTERN prior block")).toBe(
				promptPartIndex(secondRequest, "i like quiet mornings"),
			);
			const anchored = (JSON.parse(secondRequest) as unknown[]).find((part) =>
				JSON.stringify(part).includes("i like quiet mornings"),
			);
			const anchoredText = JSON.stringify(anchored);
			expect(anchoredText.indexOf("LANTERN prior block")).toBeLessThan(
				anchoredText.indexOf("i like quiet mornings"),
			);
		} finally {
			await runtime?.shutdown();
			store.close();
		}
	});

	test("exclusion landing mid-recall drops the new block but keeps the prior one (#1138)", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		let runtime!: Runtime;
		try {
			const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
			const recalls: string[] = [];
			let recallStarted!: () => void;
			let release!: () => void;
			const started = new Promise<void>((resolve) => {
				recallStarted = resolve;
			});
			const parked = new Promise<void>((resolve) => {
				release = resolve;
			});
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: async (request) => {
					if (new URL(request.url).pathname.endsWith("/memories/recall")) {
						recalls.push("call");
						if (recalls.length === 2) {
							recallStarted();
							await parked;
							return Response.json({
								results: [
									{
										id: "fact-2",
										text: "MIDFLIGHT FACT SHOULD NOT APPEAR",
										type: "world",
										document_id: "exchange/dm:1/9/a",
									},
								],
							});
						}
						return Response.json({
							results: [
								{
									id: "fact-1",
									text: "Quiet mornings preferred.",
									type: "world",
									document_id: "exchange/dm:1/1/a",
								},
							],
						});
					}
					return Response.json({
						success: true,
						bank_id: "g",
						items_count: 1,
						async: true,
						operation_id: "00000000-0000-4000-8000-000000000002",
					});
				},
			});
			servers.push(server);
			const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
			const model = scripted(reply("First answer."), reply("Second answer."));
			runtime = new Runtime({
				engines: model.engines,
				store,
				buildStep: model.step,
				memory: {
					client,
					config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
					contexts: store.memoryContexts,
					noteRecall: () => {},
				},
			});
			runtime.mount({ makeTools: () => ({}) });
			const first = new RecordingSink();
			runtime.submit(conv, userMessage([{ type: "text", text: "i like quiet mornings" }]), first);
			expect(await first.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "first reply to finish");
			expect(store.memoryContexts.load(conv.id)).toHaveLength(1);
			const second = new RecordingSink();
			runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text: "and dark mode" }]), second);
			await started;
			store.setMeta(conv.id, { memoryExcluded: true });
			release();
			expect(await second.done).toEqual({ kind: "completed" });
			await waitUntil(() => !runtime.busy(conv.id), "second reply to finish");
			const secondRequest = model.requests()[1]!;
			expect(secondRequest).toContain("Quiet mornings preferred.");
			expect(secondRequest).not.toContain("MIDFLIGHT FACT SHOULD NOT APPEAR");
			const blocks = store.memoryContexts.load(conv.id);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]?.content).toContain("Quiet mornings");
			expect(recalls).toHaveLength(2);
		} finally {
			await runtime?.shutdown();
			store.close();
		}
	});

	test("a late recall after forgetting cannot reinsert a redacted source", async () => {
		const store = openStore(tmpDb("goblin-memturn-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		let recallStarted!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			recallStarted = resolve;
		});
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async () => {
				recallStarted();
				await parked;
				return Response.json({
					results: [
						{
							id: "fact-1",
							text: "forget this",
							type: "world",
							document_id: "exchange/dm:1/1/a",
						},
					],
				});
			},
		});
		servers.push(server);
		const client = new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
		const runtime = new Runtime({
			engines: [aiSdkEngine],
			store,
		buildStep: () => scripted(reply("ok")).step(),
			memory: {
				client,
				config: { ...memConfig, baseUrl: `http://127.0.0.1:${server.port}` },
				contexts: store.memoryContexts,
				noteRecall: () => {},
			},
		});
		runtime.mount({ makeTools: () => ({}) });
		const sink = new RecordingSink();
		runtime.submit(conv, userMessage([{ type: "text", text: "hi" }]), sink);
		await started;
		runtime.stop(conv.id);
		store.memoryContexts.suppress("exchange/dm:1/1/a");
		store.memoryContexts.deleteByDocument("exchange/dm:1/1/a");
		release();
		expect(await sink.done).toEqual({ kind: "fenced" });
		expect(store.memoryContexts.load(conv.id)).toEqual([]);
		await runtime.shutdown();
		store.close();
	});

	test("program housekeeping recalls but never retains", async () => {
		const h = harness({ factText: "Quiet mornings." });
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "[program: brief · trigger: schedule] send the brief" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		expect(h.store.memoryContexts.load(h.conversation)).toHaveLength(1);
		expect(h.store.memoryQueue.next(h.client.target, Date.now())).toBeNull();
		await h.close();
	});

	test("a compaction summary is carried context, never retained as operator speech", async () => {
		const h = harness();
		h.store.append(h.conversation, [
			userMessage([{ type: "text", text: "old stuff" }]),
			{ id: "a0", role: "assistant", parts: [{ type: "text", text: "old reply" }] },
		]);
		h.store.setCompaction(h.conversation, {
			boundarySeq: 2,
			summary: "the folded era",
			tokensBefore: 10,
			model: "m",
			createdAt: "2026-01-01T00:00:00Z",
		});
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "remember the coffee detail" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.content).toContain("remember the coffee detail");
		expect(item?.document.content).not.toContain("the folded era");
		expect(item?.document.content).not.toContain("history compacted");
		await h.close();
	});

	test("an operator message in a housekeeping burst is still retained", async () => {
		const h = harness({ factText: "Quiet mornings." });
		h.store.append(h.conversation, [
			userMessage([{ type: "text", text: "remember: i take my coffee black" }]),
			userMessage([{ type: "text", text: "[delegation: deploy · done] all green" }]),
		]);
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "[program: brief · trigger: schedule] send the brief" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.content).toContain("i take my coffee black");
		expect(item?.document.content).not.toContain("[program:");
		expect(item?.document.content).not.toContain("[delegation:");
		await h.close();
	});

	test("a mid-turn user message is operator speech in retention, not context", async () => {
		const h = harness();
		h.store.append(h.conversation, [
			userMessage([{ type: "text", text: "what about the coffee order" }]),
		]);
		h.store.append(h.conversation, [
			userMessage([{ type: "text", text: "remember: i take my coffee black" }]),
		]);
		h.store.append(
			h.conversation,
			[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "got it" }] }],
			{ anchorSeq: 1 },
		);
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([{ type: "text", text: "and what else is new" }]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.content).toBe(
			"[Context — not fresh evidence]: what about the coffee order\n" +
				"got it\n" +
				"Operator:\nremember: i take my coffee black\n" +
				"and what else is new\n" +
				"Goblin: ok",
		);
		await h.close();
	});

	test("a photo-only message searches nothing, not the previous exchange (#1135)", async () => {
		const h = harness();
		const first = new RecordingSink();
		h.runtime.submit(h.store.get(h.conversation)!, userMessage([{ type: "text", text: "PREVIOUS-MARKER what is the deadline" }]), first);
		expect(await first.done).toEqual({ kind: "completed" });
		const second = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([
				{
					type: "data-attachment",
					data: { path: "/workspace/attachments/img.png", mediaType: "image/png", filename: "img.png", size: 42 },
				},
			]),
			second,
		);
		expect(await second.done).toEqual({ kind: "completed" });
		expect(h.recallQueries()).toEqual(["PREVIOUS-MARKER what is the deadline"]);
		await h.close();
	});

	test("a voice-note transcript is operator speech in recall and retention (#111)", async () => {
		const h = harness();
		const sink = new RecordingSink();
		h.runtime.submit(
			h.store.get(h.conversation)!,
			userMessage([
				{
					type: "data-attachment",
					data: {
						path: "/workspace/attachments/ogg-u1.oga",
						mediaType: "audio/ogg",
						filename: "voice.oga",
						size: 1024,
						speech: true,
						transcript: "water the fern before friday",
					},
				},
			]),
			sink,
		);
		expect(await sink.done).toEqual({ kind: "completed" });
		const item = h.store.memoryQueue.next(h.client.target, Date.now());
		expect(item).not.toBeNull();
		expect(item?.document.content).toContain("water the fern before friday");
		expect(h.recallQueries()[0]).toContain("water the fern before friday");
		await h.close();
	});
});
