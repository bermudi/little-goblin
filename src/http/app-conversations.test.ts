import { unlandedProgressEvent } from "../turn/unlanded-progress.ts";
import type { Message } from "../message.ts";
import { foldSummary } from "../testkit/fake-summary.ts";
import { describe, expect, spyOn, test } from "bun:test";
import { log } from "../log.ts";
import { STEER_PART, steerDisplayPart } from "../agent/steer-parts.ts";
import { INSERTS_PART } from "../agent/turn-inserts.ts";
import { join } from "node:path";
import { z } from "zod";
import {
	_primeModelsDevForTest,
	_primeOpenRouterCatalog,
	_resetModelsDevForTest,
} from "../agent/models-dev.ts";
import { ProviderError } from "../agent/provider-errors.ts";
import { openStore } from "../conversation.ts";
import { defineTool } from "../tool.ts";
import { appAddress } from "../conversation-address.ts";

import { deferred, policyForTestTools, sleep, waitUntil } from "../testkit.ts";
import { claudeScript } from "../testkit/turn-script-claude.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { handleAppApi } from "./app-channel.ts";
import { APP_TOKEN_NAME, createAndChat, setup } from "./app-testing.ts";

// The text a chat SSE body delivered — the fused text-delta stream, so a
// fenced turn (partial) and an undisturbed one (full) are distinguishable.
function streamedText(body: string): string {
	return body
		.split("\n\n")
		.filter((f) => f.startsWith("data: "))
		.map((f) => f.slice("data: ".length))
		.filter((f) => f !== "[DONE]")
		.map((f) => JSON.parse(f) as { type: string; delta?: string })
		.filter((c) => c.type === "text-delta")
		.map((c) => c.delta ?? "")
		.join("");
}

describe("app conversations", () => {
	test("bot side chats inherit bot defaults and reject conflicting memberships", async () => {
		const { http, call, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			store.resolve(appAddress("bot-side-main"), "/w");
			const promoted = await call("/api/app/conversations/bot-side-main/convert-to-bot", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "Side bot" }),
			});
			const bot = await promoted.json() as { id: string };
			const patch = await call(`/api/app/bots/${bot.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "zai/m2", thinking: "high" }),
			});
			expect(patch.status).toBe(200);
			const created = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "bot-side-chat", botId: bot.id }),
			});
			expect(created.status).toBe(201);
			expect(store.bots.get(bot.id)?.sideConversationIds).toContain("app/bot-side-chat");
			expect(store.readAppSettings("app/bot-side-chat", configRef.current)).toEqual({
				model: "zai/m2",
				thinking: "high",
			});
			store.resolve(appAddress("bot-side-other"), "/w");
			const otherPromoted = await call("/api/app/conversations/bot-side-other/convert-to-bot", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "Other bot" }),
			});
			const otherBot = await otherPromoted.json() as { id: string };
			expect((await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "bot-side-chat", botId: otherBot.id }),
			})).status).toBe(409);

			store.bots.patch(bot.id, { model: null, thinking: "high" });
			const nullModel = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "bot-side-null-model", botId: bot.id }),
			});
			expect(nullModel.status).toBe(201);
			expect(store.readAppSettings("app/bot-side-null-model", configRef.current)).toEqual({
				model: configRef.current.model,
				thinking: "high",
			});
			store.bots.patch(bot.id, { model: null, thinking: null });
			const defaults = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "bot-side-defaults-2", botId: bot.id }),
			});
			expect(defaults.status).toBe(201);
			expect(store.readAppSettings("app/bot-side-defaults-2", configRef.current)).toEqual({
				model: configRef.current.model,
				thinking: configRef.current.thinking,
			});
			expect((await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "missing-bot-chat", botId: "00000000-0000-4000-8000-000000000000" }),
			})).status).toBe(404);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("a retried create of a bot side chat succeeds, and a plain chat cannot be claimed by a bot", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		const post = (path: string, body: unknown) =>
			call(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		try {
			store.resolve(appAddress("bot-main"), "/w");
			const bot = await (await post("/api/app/conversations/bot-main/convert-to-bot", { name: "Side bot" })).json() as { id: string };
			expect((await post("/api/app/conversations", { id: "side-1", botId: bot.id })).status).toBe(201);
			expect((await post("/api/app/conversations", { id: "side-1", botId: bot.id })).status).toBe(201);
			expect(store.bots.get(bot.id)?.sideConversationIds).toEqual(["app/side-1"]);

			expect((await post("/api/app/conversations", { id: "plain-1" })).status).toBe(201);
			const claimed = await post("/api/app/conversations", { id: "plain-1", botId: bot.id });
			expect(claimed.status).toBe(409);
			expect(store.bots.membership("app/plain-1")).toBeNull();
		} finally {
			http.stop();
			store.close();
		}
	});

	test("a retried create does not put back a note pin the operator removed", async () => {
		const { http, call, store, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const note = notes.create({ title: "Packing", body: "socks" });
			const create = () =>
				call("/api/app/conversations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: "pins-1", pinnedNoteIds: [note.id] }),
				});
			expect((await create()).status).toBe(201);
			store.chatNotePins.set("app/pins-1", note.id, false);
			const before = store.chatNotePins.view("app/pins-1", null);
			expect((await create()).status).toBe(201);
			expect(store.chatNotePins.view("app/pins-1", null)).toEqual(before);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("draft model choice is captured before the first turn and never changes defaults", async () => {
		const { http, call, store, configRef, configWrites } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: "draft-model",
					initialModelSettings: { model: "zai/m2", thinking: "high" },
				}),
			});
			expect(created.status).toBe(201);
			expect(store.readAppSettings("app/draft-model", configRef.current)).toEqual({
				model: "zai/m2",
				thinking: "high",
			});
			expect(configRef.current).toMatchObject({ model: "zai/m", thinking: "medium" });
			expect(configWrites.count).toBe(0);

			const conflict = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: "draft-model",
					initialModelSettings: { model: "zai/m", thinking: "medium" },
				}),
			});
			expect(conflict.status).toBe(409);
			const invalid = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: "invalid-draft-model",
					initialModelSettings: { model: "ghost/x", thinking: "medium" },
				}),
			});
			expect(invalid.status).toBe(422);
			expect(store.get("app/invalid-draft-model")).toBeNull();
			const defaults = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "default-draft-model" }),
			});
			expect(defaults.status).toBe(201);
			expect(store.readAppSettings("app/default-draft-model", configRef.current)).toEqual({
				model: "zai/m",
				thinking: "medium",
			});
		} finally {
			http.stop();
		}
	});

	test("an acp subagent model is refused for an app conversation", async () => {
		const { http, call, store, configRef, configWrites } = setup({ token: APP_TOKEN_NAME });
		try {
			configRef.current.providers["devin"] = {
				kind: "acp",
				agent: "devin",
				command: "devin",
			};
			const create = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: "acp-draft",
					initialModelSettings: { model: "devin/swe-2-1-medium", thinking: "medium" },
				}),
			});
			expect(create.status).toBe(422);
			expect(store.get("app/acp-draft")).toBeNull();
			const created = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "acp-guard" }),
			});
			expect(created.status).toBe(201);
			const patched = await call("/api/app/conversations/acp-guard/config", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "devin/swe-2-1-medium" }),
			});
			expect(patched.status).toBe(422);
			expect(((await patched.json()) as { error: string }).error).toContain(
				'provider "devin" is a subagent-only provider',
			);
			expect(store.readAppSettings("app/acp-guard", configRef.current)).toEqual({
				model: "zai/m",
				thinking: "medium",
			});
			expect(configWrites.count).toBe(0);
		} finally {
			http.stop();
			store.close();
		}
	});

	const engines = [sdkScript, claudeScript] as const;
	const engineName = (make: (typeof engines)[number]) => make === sdkScript ? "ai-sdk" : "claude-code";
	test("create, list, and history ride the app pool only", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			store.resolve({ kind: "dm", chatId: 99 }, "/w");
			const created = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01", title: "First" }),
			});
			expect(created.status).toBe(201);
			const createdBody = (await created.json()) as { id: string; title: string | null };
			expect(createdBody.id).toBe("app/chat-01");
			expect(createdBody.title).toBe("First");

			const list = await call("/api/app/conversations");
			const listBody = (await list.json()) as {
				conversations: { id: string }[];
				rolling: { chain: { id: string }[] };
			};
			expect(listBody.conversations.map((c) => c.id)).toEqual(["app/chat-01"]);
			expect(listBody.rolling.chain).toEqual([]);

			expect((await call("/api/app/conversations/dm-1/messages")).status).toBe(404);
			expect((await call("/api/app/conversations/../x/messages")).status).toBe(404);

			const messages = await call("/api/app/conversations/chat-01/messages");
			expect(messages.status).toBe(200);
			expect(
				(await messages.json()) as {
					messages: unknown[];
					start: number;
					olderCursor: string | null;
					throughSeq: number;
					ratings: unknown[];
					rateableMessageIds: unknown[];
					compactions: unknown[];
				},
			).toEqual({
				messages: [],
				start: 0,
				olderCursor: null,
				throughSeq: 0,
				ratings: [],
				rateableMessageIds: [],
				compactions: [],
			});
		} finally {
			http.stop();
		}
	});

	test("a program run chat is hidden from the list but still fetchable by id", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const visible = store.resolve(appAddress("visible"), "/w");
			const runChat = store.resolve(appAddress("run-chat"), "/w");
			store.setMeta(runChat.id, { title: "fantasy check · 2026-12-20T09:00", titleImplicit: false });
			store.append(runChat.id, [
				{ id: "m1", role: "assistant", parts: [{ type: "text", text: "run reply" }] },
			]);
			store.db.run("UPDATE conversations SET program_run_id = ? WHERE id = ?", [7, runChat.id]);
			const list = (await (await call("/api/app/conversations")).json()) as {
				conversations: { id: string }[];
			};
			expect(list.conversations.map((c) => c.id)).toEqual([visible.id]);
			const item = await call("/api/app/conversations/run-chat");
			expect(item.status).toBe(200);
			expect(await item.json()).toEqual({
				id: runChat.id,
				title: "fantasy check · 2026-12-20T09:00",
			});
			expect((await call("/api/app/conversations/unknown-chat")).status).toBe(404);
			const messages = await call("/api/app/conversations/run-chat/messages");
			expect(messages.status).toBe(200);
			const body = (await messages.json()) as {
				messages: { parts: { type: string; text?: string }[] }[];
			};
			expect(body.messages).toHaveLength(1);
			expect(body.messages[0]?.parts[0]?.text).toBe("run reply");
		} finally {
			http.stop();
		}
	});

	test("read route clears an unread reply, is idempotent, and validates the request", async () => {
		const { http, call, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			const chat = store.resolve(appAddress("read-route"), "/w");
			store.append(chat.id, [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "reply" }] }]);
			const unread = (await (await call("/api/app/conversations")).json() as { conversations: { newReply: number | null }[] }).conversations[0]?.newReply;
			const shown = await (await call("/api/app/conversations/read-route/messages")).json() as { throughSeq: number };
			expect(unread).toBe(1);
			expect(shown.throughSeq).toBe(1);
			const post = (body: string, method = "POST") =>
				call(`/api/app/conversations/${encodeURIComponent("read-route")}/read`, {
					method,
					headers: { "content-type": "application/json" },
					...(method === "POST" ? { body } : {}),
				});
			const marked = await post(JSON.stringify({ seq: 1 }));
			expect(marked.status).toBe(200);
			expect(await marked.json()).toEqual({ ok: true });
			const list = await call("/api/app/conversations");
			expect((await list.json() as { conversations: { newReply: number | null }[] }).conversations[0]?.newReply).toBeNull();
			const version = list.headers.get("x-goblin-version");
			expect((await post(JSON.stringify({ seq: 1 }))).status).toBe(200);
			expect((await call("/api/app/conversations")).headers.get("x-goblin-version")).toBe(version);
			expect((await post("", "GET")).status).toBe(405);
			expect((await call("/api/app/conversations/missing/read", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ seq: 1 }),
			})).status).toBe(404);
			for (const body of ["{}", '{"seq":0}', '{"seq":-1}', '{"seq":1.5}', '{"seq":"1"}', '{"seq":1,"extra":true}']) {
				expect((await post(body)).status).toBe(422);
			}
			expect((await post("{")).status).toBe(400);
			store.deleteConversation(chat.id);
			expect((await post(JSON.stringify({ seq: 1 }))).status).toBe(404);
			const rolling = store.rollApp(configRef.current);
			store.append(rolling.id, [{ id: "roll-reply", role: "assistant", parts: [{ type: "text", text: "roll" }] }]);
			const rollRead = await call(
				`/api/app/conversations/${encodeURIComponent(rolling.id.slice("app/".length))}/read`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ seq: 1 }),
				},
			);
			expect(rollRead.status).toBe(200);
			expect(store.appRollChain(1)[0]?.newReply).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("list keeps ordinary chats separate from the newest-first rolling chain", async () => {
		const { http, call, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			const ordinary = store.resolve(appAddress("ordinary-chat"), "/w", configRef.current);
			const oldRoll = store.rollApp(configRef.current);
			const newRoll = store.rollApp(configRef.current);
			const response = await call("/api/app/conversations");
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				bots: [],
				conversations: [expect.objectContaining({ id: ordinary.id })],
				rolling: {
					chain: [
						expect.objectContaining({ id: newRoll.id }),
						expect.objectContaining({ id: oldRoll.id }),
					],
				},
			});
		} finally {
			http.stop();
			store.close();
		}
	});

	test("history pages newest-first — the cursor reaches every one of 500 events", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "paged-01" }),
			});
			// 250 real-shaped turns: each reply anchors to its user event,
			// so causal order exercises the anchor key, not just seq.
			const ids: string[] = [];
			for (let i = 0; i < 250; i++) {
				const userSeq = 2 * i + 1;
				const u = `u${i}`;
				const a = `a${i}`;
				store.append("app/paged-01", [
					{ id: u, role: "user", parts: [{ type: "text", text: `q${i}` }] },
				]);
				store.append(
					"app/paged-01",
					[{ id: a, role: "assistant", parts: [{ type: "text", text: `r${i}` }] }],
					{ anchorSeq: userSeq },
				);
				ids.push(u, a);
			}

			type Page = {
				messages: { id: string }[];
				start: number;
				olderCursor: string | null;
				rateableMessageIds: string[];
				compactions: unknown[];
			};
			const seen: string[] = [];
			let cursor: string | null = null;
			let first: Page | null = null;
			for (let page = 0; ; page++) {
				const res = await call(
					`/api/app/conversations/paged-01/messages${cursor === null ? "" : `?before=${cursor}`}`,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as Page;
				if (first === null) first = body;
				expect(body.start).toBe(Math.max(0, 500 - (page + 1) * 200));
				expect(body.messages).toHaveLength(page < 2 ? 200 : 100);
				// Slices chain with no gap or overlap.
				expect(body.messages.map((m) => m.id)).toEqual(
					ids.slice(body.start, body.start + body.messages.length),
				);
				seen.unshift(...body.messages.map((m) => m.id));
				cursor = body.olderCursor;
				if (cursor === null) break;
			}
			expect(seen).toEqual(ids);
			// The rating seam stays transcript-wide across pages: every
			// reply's winner id is in the set, on every page.
			expect(first!.rateableMessageIds).toEqual(ids.filter((_, i) => i % 2 === 1));

			expect(
				(await call("/api/app/conversations/paged-01/messages?before=garbage")).status,
			).toBe(400);
		} finally {
			http.stop();
		}
	});

	test("a search hit names its message, and ?through= pages back to it", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "found-01" }),
			});
			const ids: string[] = [];
			for (let i = 0; i < 300; i++) {
				store.append("app/found-01", [
					{ id: `u${i}`, role: "user", parts: [{ type: "text", text: i === 40 ? "the zebrafinch" : `q${i}` }] },
				]);
				ids.push(`u${i}`);
			}
			store.setCompaction("app/found-01", {
				boundarySeq: 100,
				summary: "older talk",
				tokensBefore: 1200,
				model: "test/model",
				createdAt: "2026-11-09T14:09:05.456Z",
				tailEvents: 200,
			});

			const search = (await (await call("/api/app/search?q=zebrafinch")).json()) as {
				hits: { messageId: string }[];
			};
			expect(search.hits.map((h) => h.messageId)).toEqual(["u40"]);
			const half = (await (await call("/api/app/search?q=zebraf")).json()) as typeof search;
			expect(half.hits.map((h) => h.messageId)).toEqual(["u40"]);

			type Page = { messages: { id: string }[]; start: number; olderCursor: string | null };
			const read = async (query: string) => call(`/api/app/conversations/found-01/messages${query}`);
			const newest = (await (await read("")).json()) as Page;
			expect(newest.start).toBe(100);

			const res = await read(`?before=${newest.olderCursor}&through=u40`);
			expect(res.status).toBe(200);
			const page = (await res.json()) as Page;
			expect(page.start + page.messages.length).toBe(newest.start);
			expect(page.start).toBeLessThanOrEqual(30);
			expect(page.messages.map((m) => m.id)).toEqual(ids.slice(page.start, newest.start));

			const gone = await read(`?before=${newest.olderCursor}&through=rewound-away`);
			expect(gone.status).toBe(404);
			expect(await gone.json()).toEqual({ error: "no such message" });
			const newer = await read(`?before=${newest.olderCursor}&through=u250`);
			expect(newer.status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("a chat with a reply that is not JSON still opens and names the reply by its place", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const { id } = store.resolve(appAddress("damaged-01"), "/w");
			store.append(id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }]);
			store.append(id, [{ id: "a1", role: "assistant", parts: [{ type: "text", text: "lost" }] }], { anchorSeq: 1 });
			store.append(id, [{ id: "u2", role: "user", parts: [{ type: "text", text: "again" }] }]);
			store.append(id, [{ id: "a2", role: "assistant", parts: [{ type: "text", text: "kept" }] }], { anchorSeq: 3 });
			store.db.run("UPDATE events SET data = '{\"v\":1,' WHERE conversation_id = ? AND seq = 2", [id]);
			const res = await call("/api/app/conversations/damaged-01/messages");
			expect(res.status).toBe(200);
			const page = (await res.json()) as { messages: { id: string }[]; rateableMessageIds: string[] };
			expect(page.messages.map((m) => m.id)).toEqual(["u1", "corrupt-2", "u2", "a2"]);
			expect(page.rateableMessageIds).toEqual(["corrupt-2", "a2"]);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("served messages carry the row's append stamp as metadata.createdAt", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "stamp-01" }),
			});
			// A pre-stamp row (metadata without the key) and a bare row —
			// the serve backfills both from the event's created_at.
			store.append("app/stamp-01", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
			]);
			store.append("app/stamp-01", [
				{
					id: "a1",
					role: "assistant",
					parts: [{ type: "text", text: "done" }],
					metadata: { model: "zai/m", finishReason: "stop", durationMs: 5, usage: {} },
				},
			]);
			const res = await call("/api/app/conversations/stamp-01/messages");
			const body = (await res.json()) as {
				messages: { id: string; metadata?: { createdAt?: string; model?: string } }[];
			};
			const slim = store.historySlim("app/stamp-01");
			expect(body.messages).toHaveLength(2);
			for (const [i, m] of body.messages.entries()) {
				expect(m.metadata?.createdAt).toBe(slim[i]!.createdAt);
				expect(Number.isNaN(Date.parse(m.metadata!.createdAt!))).toBe(false);
			}
			// The stamp merges, it doesn't replace the turn metadata.
			expect(body.messages[1]!.metadata?.model).toBe("zai/m");
		} finally {
			http.stop();
		}
	});

	test("a rating that cannot be read back answers 404, not a TypeError 500", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "rated-02" }),
			});
			store.append("app/rated-02", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
			]);
			store.append(
				"app/rated-02",
				[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
				{ anchorSeq: 1 },
			);
			store.db.run(
				"CREATE TRIGGER drop_rating AFTER INSERT ON reply_ratings BEGIN DELETE FROM reply_ratings WHERE id = NEW.id; END",
			);
			const post = await call("/api/app/conversations/rated-02/ratings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messageId: "a1", rating: "up" }),
			});
			expect(post.status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("the messages answer leaves out provider metadata and the store keeps it", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "thin-01" }),
			});
			const sealed = "private-blob".repeat(500);
			store.append("app/thin-01", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
				{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "reasoning", text: "thinking", providerMetadata: { openai: { sealed } } },
						{
							type: "tool-bash",
							toolCallId: "t1",
							state: "output-available",
							input: { command: "ls" },
							output: "files",
							callProviderMetadata: { openai: { sealed } },
						},
						{ type: "text", text: "done", providerMetadata: { openai: { itemId: "i1" } } },
					],
				},
			]);
			const res = await call("/api/app/conversations/thin-01/messages");
			const body = (await res.json()) as { messages: { parts: unknown[] }[] };
			expect(body.messages[1]!.parts).toEqual([
				{ type: "reasoning", text: "thinking" },
				{
					type: "tool-bash",
					toolCallId: "t1",
					state: "output-available",
					input: { command: "ls" },
					output: "files",
				},
				{ type: "text", text: "done" },
			]);
			const kept = JSON.stringify(store.history("app/thin-01"));
			expect(kept.split(sealed)).toHaveLength(3);
			expect(kept).toContain("i1");
		} finally {
			http.stop();
		}
	});

	test("citations and an interrupted reply are served without provider metadata too, and tool data stays whole", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "thin-02" }),
			});
			const secret = { openai: { sealed: "private-blob" } };
			const source = { type: "source" as const, sourceType: "url" as const, id: "s1", url: "https://example.test", title: "Page" };
			const cited = (providerMetadata?: typeof secret) => ({
				type: "text" as const,
				text: "done",
				citations: [{ source: providerMetadata === undefined ? source : { ...source, providerMetadata }, citedText: "x" }],
			});
			const toolPart = {
				type: "tool-bash" as const,
				toolCallId: "t1",
				state: "output-available" as const,
				input: { command: "cat log.json" },
				output: { providerMetadata: "words the tool printed" },
			};
			const unlanded = (reply: unknown[]) => ({ unlanded: { kind: "interrupted", runId: "r1", reply } });
			store.append("app/thin-02", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
				{ id: "a1", role: "assistant", parts: [toolPart, cited(secret)] },
				{
					id: "s1",
					role: "system",
					parts: [{ type: "text", text: "cut off" }],
					metadata: unlanded([{ type: "reasoning", text: "thinking", providerMetadata: secret }, cited(secret)]),
				},
			]);
			const res = await call("/api/app/conversations/thin-02/messages");
			const text = await res.text();
			expect(text).not.toContain("private-blob");
			const body = JSON.parse(text) as { messages: { parts: unknown[]; metadata: unknown }[] };
			expect(body.messages[1]!.parts).toEqual([toolPart, cited()]);
			expect(body.messages[2]!.metadata).toMatchObject(unlanded([{ type: "reasoning", text: "thinking" }, cited()]));
			expect(JSON.stringify(store.history("app/thin-02")).split("private-blob")).toHaveLength(4);
		} finally {
			http.stop();
		}
	});

	test("reply ratings persist against the durable assistant event", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "rated-01" }),
			});
			store.append("app/rated-01", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
			]);
			store.append(
				"app/rated-01",
				[
					{
						id: "m1",
						role: "assistant",
						parts: [
							{
								type: "data-attachment",
								data: {
									path: "attachments/generated.txt",
									mediaType: "text/plain",
									filename: "generated.txt",
									size: 4,
								},
							},
						],
					},
				],
				{ anchorSeq: 1 },
			);
			store.append(
				"app/rated-01",
				[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] }],
				{ anchorSeq: 1 },
			);
			expect((await call("/api/app/conversations/rated-01/ratings")).status).toBe(200);

			const historyBefore = await call("/api/app/conversations/rated-01/messages");
			expect(await historyBefore.json()).toMatchObject({
				rateableMessageIds: ["a1"],
			});
			expect(
				(
					await call("/api/app/conversations/rated-01/ratings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ messageId: "m1", rating: "up" }),
					})
				).status,
			).toBe(404);

			const post = await call("/api/app/conversations/rated-01/ratings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messageId: "a1", rating: "up" }),
			});
			expect(post.status).toBe(200);
			expect(await post.json()).toMatchObject({
				rating: { messageId: "a1", eventSeq: 3, anchorSeq: 1, rating: "up" },
			});

			const history = await call("/api/app/conversations/rated-01/messages");
			expect(await history.json()).toMatchObject({
				ratings: [{ messageId: "a1", eventSeq: 3, rating: "up" }],
			});

			const changed = await call("/api/app/conversations/rated-01/ratings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messageId: "a1", rating: "down" }),
			});
			expect(changed.status).toBe(200);
			const latest = await call("/api/app/conversations/rated-01/ratings");
			expect(await latest.json()).toMatchObject({
				ratings: [{ messageId: "a1", eventSeq: 3, rating: "down" }],
			});
			expect(
				(
					await call("/api/app/conversations/rated-01/ratings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ messageId: "u1", rating: "up" }),
					})
				).status,
			).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("rating eligibility picks the last assistant event in each reply group", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "eligible-01" }),
			});
			const text = (id: string, role: "user" | "assistant") => ({
				id,
				role,
				parts: [{ type: "text" as const, text: id }],
			});
			store.append("app/eligible-01", [text("u1", "user")]);
			store.append("app/eligible-01", [text("a1", "assistant")], { anchorSeq: 1 });
			store.append("app/eligible-01", [text("a2", "assistant")], { anchorSeq: 1 });
			// Legacy/no-anchor assistant events still form one reply run; only
			// its tail is voteable. A user event starts a new run.
			store.append("app/eligible-01", [text("a3", "assistant"), text("a4", "assistant")]);
			store.append("app/eligible-01", [text("u2", "user")]);
			store.append("app/eligible-01", [text("a5", "assistant"), text("a6", "assistant")]);

			const history = await call("/api/app/conversations/eligible-01/messages");
			expect(await history.json()).toMatchObject({
				rateableMessageIds: ["a2", "a4", "a6"],
			});
			for (const messageId of ["a1", "a3", "a5"]) {
				expect(
					(
						await call("/api/app/conversations/eligible-01/ratings", {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ messageId, rating: "up" }),
						})
					).status,
				).toBe(404);
			}
			const voted = await call("/api/app/conversations/eligible-01/ratings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messageId: "a6", rating: "down" }),
			});
			expect(voted.status).toBe(200);
			expect(await voted.json()).toMatchObject({
				rating: { messageId: "a6", eventSeq: 8, anchorSeq: null, rating: "down" },
			});

			expect(
				(await call("/api/app/conversations/eligible-01/ratings", { method: "PUT" })).status,
			).toBe(405);
			expect((await call("/api/app/conversations/ghost/ratings")).status).toBe(404);
			expect(
				(
					await call("/api/app/conversations/eligible-01/ratings", {
						method: "POST",
						headers: { "content-type": "text/plain" },
						body: "x",
					})
				).status,
			).toBe(415);
			expect(
				(
					await call("/api/app/conversations/eligible-01/ratings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: "{",
					})
				).status,
			).toBe(400);
			expect(
				(
					await call("/api/app/conversations/eligible-01/ratings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ messageId: "a6", rating: "maybe" }),
					})
				).status,
			).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("memory PATCH flips the flag and cancels queued retention without fencing", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const target = "0".repeat(64);
			const op = store.memoryQueue.enqueue(target, {
				id: "exchange/app/chat-01/1/a",
				content: "Operator: hi\nGoblin: hello",
				timestamp: new Date().toISOString(),
				conversationId: "app/chat-01",
				sourceIds: ["u1", "a1"],
			});
			const before = store.get("app/chat-01")!.epoch;

			const off = await call("/api/app/conversations/chat-01/memory", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ memoryExcluded: true }),
			});
			expect(off.status).toBe(200);
			expect(await off.json()).toEqual({
				memoryExcluded: true,
				cancelled: 1,
			});
			const excluded = store.get("app/chat-01")!;
			expect(excluded.memoryExcluded).toBe(true);
			// A flag write, not a settings change — a running turn survives.
			expect(excluded.epoch).toBe(before);
			expect(store.memoryQueue.get(op)).toBeNull();

			const on = await call("/api/app/conversations/chat-01/memory", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ memoryExcluded: false }),
			});
			expect(on.status).toBe(200);
			expect(await on.json()).toEqual({
				memoryExcluded: false,
				cancelled: 0,
			});
			expect(store.get("app/chat-01")!.memoryExcluded).toBe(false);
		} finally {
			http.stop();
		}
	});

	test("memory off also cancels waiting saves of the chat's older program runs", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const home = store.resolve(appAddress("chat-01"), "/w");
			const run = store.resolve(appAddress("run-01"), "/w");
			store.db.run("UPDATE conversations SET program_home = ? WHERE id = ?", [home.id, run.id]);
			const op = store.memoryQueue.enqueue("0".repeat(64), {
				id: "exchange/app/run-01/1/a",
				content: "Operator: hi\nGoblin: hello",
				timestamp: new Date().toISOString(),
				conversationId: run.id,
				sourceIds: ["u1", "a1"],
			});
			const off = await call("/api/app/conversations/chat-01/memory", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ memoryExcluded: true }),
			});
			expect(await off.json()).toEqual({ memoryExcluded: true, cancelled: 1 });
			expect(store.memoryQueue.get(op)).toBeNull();
			expect(store.get(run.id)!.memoryExcluded).toBe(true);
		} finally {
			http.stop();
		}
	});

	test("create accepts memoryExcluded — the toggle exists before the first message", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const off = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pre-off", memoryExcluded: true }),
			});
			expect(off.status).toBe(201);
			expect(store.get("app/pre-off")!.memoryExcluded).toBe(true);

			const on = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pre-on", memoryExcluded: false }),
			});
			expect(on.status).toBe(201);
			expect(store.get("app/pre-on")!.memoryExcluded).toBe(false);

		} finally {
			http.stop();
		}
	});

	test("create on an existing id refuses a conflicting memory setting", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			expect(store.get("app/chat-01")!.memoryExcluded).toBe(false);

			// Reopen with an assertion the row can't satisfy — the flag
			// would be silently dropped without the conflict.
			const excluded = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01", memoryExcluded: true }),
			});
			expect(excluded.status).toBe(409);
			expect(store.get("app/chat-01")!.memoryExcluded).toBe(false);

			// A matching assertion is the plain reopen — nothing to write.
			const same = await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01", memoryExcluded: false }),
			});
			expect(same.status).toBe(201);

		} finally {
			http.stop();
		}
	});

	test("stop aborts a live turn — the stream ends with the error chunk", async () => {
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 50,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chat = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			expect(chat.status).toBe(202);
			const stop = await call("/api/app/conversations/chat-01/stop", { method: "POST" });
			expect(stop.status).toBe(200);
			// `settled` says the stop waited for the turn's record: the
			// unlanded event is durable history before this response lands.
			expect(await stop.json()).toEqual({
				stopped: true,
				settled: true,
				notSent: [],
			});
			const record = store
				.history("app/chat-01")
				.find((m) => m.role === "system" && (m.metadata as { unlanded?: unknown }).unlanded);
			expect(record).toBeDefined();
			expect((record!.metadata as { unlanded: { kind: string } }).unlanded.kind).toBe("aborted");
		} finally {
			http.stop();
		}
	});

	for (const make of engines) {
	test(`${engineName(make)}: stop before the first content still leaves one durable record (#408 F1)`, async () => {
		// Provider silence: the request is accepted, then nothing streams.
		const entered = deferred<void>();
		const gate = deferred<void>();
		const model = make();
		model.script({
			kind: "hold",
			parts: [],
			gate: gate.promise,
			entered: () => entered.resolve(),
		});
		const { http, call, store } = setup({ token: APP_TOKEN_NAME, scriptedModel: model });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chat = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			expect(chat.status).toBe(202);
			await entered.promise;
			// Let the wire's start chunk land before the fence.
			await sleep(50);
			const stop = await call("/api/app/conversations/chat-01/stop", { method: "POST" });
			expect(stop.status).toBe(200);
			expect(await stop.json()).toEqual({
				stopped: true,
				settled: true,
				notSent: [],
			});
			gate.resolve();
			// The durable record is in history — and served — before reload.
			const record = store
				.history("app/chat-01")
				.find((m) => m.role === "system" && (m.metadata as { unlanded?: unknown }).unlanded);
			expect(record).toBeDefined();
			const meta = record!.metadata as { unlanded: { kind: string } };
			expect(meta.unlanded.kind).toBe("aborted");
			const messages = await call("/api/app/conversations/chat-01/messages");
			const served = (await messages.json()) as {
				messages: { role: string; metadata?: { unlanded?: { kind?: string } } }[];
			};
			const servedRecord = served.messages.find(
				(m) => m.role === "system" && m.metadata?.unlanded !== undefined,
			);
			expect(servedRecord?.metadata?.unlanded?.kind).toBe("aborted");
		} finally {
			gate.resolve();
			http.stop();
		}
	});
	}

	test("compact with a focus body feeds the summarizer prompt", async () => {
		const prompts: string[] = [];
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			compaction: {
				modelRef: () => "m",
				contextWindow: () => null,
				summarize: async (_c, _s, prompt) => {
					prompts.push(prompt);
					return foldSummary("folded", prompt);
				},
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const big = "past ".repeat(25000);
			for (let i = 0; i < 4; i++) {
				store.append("app/chat-01", [
					{ id: `u${i}`, role: "user", parts: [{ type: "text", text: `${big} ${i}` }] },
				]);
				store.append("app/chat-01", [
					{ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: "done" }] },
				]);
			}
			const res = await call("/api/app/conversations/chat-01/compact", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ focus: "keep the deploy notes" }),
			});
			expect(res.status).toBe(200);
			expect(
				prompts.some((p) =>
					p.includes("[operator asked this compaction to emphasize: keep the deploy notes]"),
				),
			).toBe(true);
			// A malformed body refuses at the boundary — 422, no fold.
			const bad = await call("/api/app/conversations/chat-01/compact", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ focus: 42 }),
			});
			expect(bad.status).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("stop on an idle or unknown conversation stays honest", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const idle = await call("/api/app/conversations/chat-01/stop", { method: "POST" });
			expect(idle.status).toBe(200);
			expect(await idle.json()).toEqual({
				stopped: false,
				settled: true,
				notSent: [],
			});
			expect((await call("/api/app/conversations/ghost/stop", { method: "POST" })).status).toBe(
				404,
			);
		} finally {
			http.stop();
		}
	});

	test("compact folds history through the lane — the manual lever", async () => {
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			compaction: {
				modelRef: () => "m",
				contextWindow: () => null,
				summarize: async (_c, _s, prompt) => foldSummary("folded", prompt),
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const big = "past ".repeat(25000);
			for (let i = 0; i < 4; i++) {
				store.append("app/chat-01", [
					{ id: `u${i}`, role: "user", parts: [{ type: "text", text: `${big} ${i}` }] },
				]);
				store.append("app/chat-01", [
					{ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: "done" }] },
				]);
			}
			const res = await call("/api/app/conversations/chat-01/compact", { method: "POST" });
			expect(res.status).toBe(200);
			const body = (await res.json()) as
				| { compacted: true; eventsCompacted: number; tailEvents: number; tokensBefore: number }
				| { compacted: false; reason: string };
			expect(body).toMatchObject({ compacted: true });
			if (body.compacted) {
				expect(body.eventsCompacted).toBeGreaterThan(0);
				expect(body.tokensBefore).toBeGreaterThan(0);
			}
			expect(store.getCompaction("app/chat-01")).not.toBeNull();

			// The transcript marks the fold: a pill rides where the fold
			// ran — after the last message that existed then — the same
			// line the popover reports, durable.
			const list = (await (await call("/api/app/conversations/chat-01/messages")).json()) as {
				messages: { id: string }[];
				compactions: {
					boundarySeq: number;
					afterIndex: number;
					firstKeptIndex: number;
					eventsCompacted: number;
					tailEvents: number | null;
					tokensBefore: number;
					summary: string;
				}[];
			};
			expect(list.compactions).toHaveLength(1);
			const mark = list.compactions[0]!;
			expect(mark.summary).toStartWith("folded\n");
			expect(mark.tailEvents).toBeGreaterThanOrEqual(0);
			// Every appended event predates the fold, so the pill sits
			// after the last message — not at the cut. firstKeptIndex is
			// the cut's far side: the first message the model still sees
			// verbatim (single mark, so it equals the folded count).
			expect(mark.afterIndex).toBe(list.messages.length - 1);
			expect(mark.firstKeptIndex).toBe(mark.eventsCompacted);
			expect(mark.eventsCompacted).toBeGreaterThan(0);
			expect(mark.eventsCompacted).toBeLessThanOrEqual(list.messages.length);

			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-02" }),
			});
			const noop = await call("/api/app/conversations/chat-02/compact", { method: "POST" });
			expect(await noop.json()).toEqual({
				compacted: false,
				reason: "nothing worth compacting",
			});
			expect((await call("/api/app/conversations/ghost/compact", { method: "POST" })).status).toBe(
				404,
			);
			expect((await call("/api/app/conversations/chat-02/compact")).status).toBe(405);
		} finally {
			http.stop();
		}
	});

	test("compact reports heading validation failure and writes no pointer", async () => {
		let calls = 0;
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			compaction: {
				modelRef: () => "m",
				contextWindow: () => null,
				summarize: async () => {
					calls++;
					return "free prose";
				},
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-audit" }),
			});
			const big = "past ".repeat(25000);
			for (let i = 0; i < 4; i++) {
				store.append("app/chat-audit", [
					{ id: "u" + i, role: "user", parts: [{ type: "text", text: big + i }] },
				]);
				store.append("app/chat-audit", [
					{ id: "a" + i, role: "assistant", parts: [{ type: "text", text: "done" }] },
				]);
			}
			const res = await call("/api/app/conversations/chat-audit/compact", { method: "POST" });
			expect(res.status).toBe(500);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("No new summary was saved");
			expect(body.error).toContain("required headings");
			expect(body.error).toContain("Try compacting again");
			expect(body.error).not.toContain("compact failed:");
			expect(body.error).not.toContain("## Decisions");
			expect(calls).toBe(3);
			expect(store.listCompactions("app/chat-audit")).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("compact reports safe provider guidance without provider body", async () => {
		const secret = "sk-live-secret-value";
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			compaction: {
				modelRef: () => "m",
				contextWindow: () => null,
				summarize: async () => {
					throw new ProviderError("<html>" + secret + "</html>", {
						status: 429,
						body: "<html>" + secret + "</html>",
					});
				},
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-provider-fail" }),
			});
			const big = "past ".repeat(25000);
			for (let i = 0; i < 4; i++) {
				store.append("app/chat-provider-fail", [
					{ id: "u" + i, role: "user", parts: [{ type: "text", text: big + i }] },
				]);
				store.append("app/chat-provider-fail", [
					{ id: "a" + i, role: "assistant", parts: [{ type: "text", text: "done" }] },
				]);
			}
			const res = await call("/api/app/conversations/chat-provider-fail/compact", { method: "POST" });
			expect(res.status).toBe(500);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("rate-limited");
			expect(body.error).not.toContain(secret);
			expect(body.error).not.toContain("html");
			expect(store.listCompactions("app/chat-provider-fail")).toEqual([]);
		} finally {
			http.stop();
		}
	});

	// Issue #401: the pill must render where the fold RAN — after the
	// last message that existed at fold time — not at the causal cut.
	// Prod's frozen timeline: boundary_seq 46, tail_events 3, fold at
	// 2026-11-09T14:09:05.456Z; the cut sat after seq 46 but seqs 47-49
	// already existed when the fold landed (the operator's "we now have
	// 3 QBs? xD" rode in right after).
	test("fold mark places at fold time, not at the cut — prod timeline", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "fold-401" }),
			});
			const msg = (id: string, text: string, role: "user" | "assistant" = "user") => ({
				id,
				role,
				parts: [{ type: "text" as const, text }],
			});
			// 43 earlier events keep prod's literal seqs 44..51.
			store.append(
				"app/fold-401",
				Array.from({ length: 43 }, (_, i) => msg(`f${i + 1}`, `filler ${i + 1}`)),
			);
			store.append("app/fold-401", [msg("e44", "q44")]);
			store.append("app/fold-401", [msg("e45", "a45", "assistant")], { anchorSeq: 44 });
			store.append("app/fold-401", [msg("e46", "q46"), msg("e47", "q47")]);
			store.append("app/fold-401", [msg("e48", "a48", "assistant")], { anchorSeq: 47 });
			store.append("app/fold-401", [msg("e49", "we now have 3 QBs? xD"), msg("e50", "q50")]);
			store.append("app/fold-401", [msg("e51", "a51", "assistant")], { anchorSeq: 50 });
			// append() stamps wall-clock created_at; rewrite the eight rows
			// to prod's frozen stamps so the fold-vs-message ordering is
			// the incident's, not the test run's.
			const stamps: [number, string][] = [
				[44, "2026-11-08T00:30:03.000Z"],
				[45, "2026-11-08T00:36:22.000Z"],
				[46, "2026-11-08T05:35:03.000Z"],
				[47, "2026-11-08T16:35:06.000Z"],
				[48, "2026-11-08T16:42:12.000Z"],
				[49, "2026-11-08T16:42:33.000Z"],
				[50, "2026-11-09T14:10:08.000Z"],
				[51, "2026-11-09T14:10:22.000Z"],
			];
			for (const [seq, createdAt] of stamps) {
				store.db.run("UPDATE events SET created_at = ? WHERE conversation_id = ? AND seq = ?", [
					createdAt,
					"app/fold-401",
					seq,
				]);
			}
			store.setCompaction("app/fold-401", {
				boundarySeq: 46,
				summary: "folded",
				tokensBefore: 120_000,
				model: "test/model",
				createdAt: "2026-11-09T14:09:05.456Z",
				tailEvents: 3,
			});
			const res = await call("/api/app/conversations/fold-401/messages");
			expect(res.status).toBe(200);
			const list = (await res.json()) as {
				messages: { id: string }[];
				compactions: {
					boundarySeq: number;
					afterIndex: number;
					firstKeptIndex: number;
					eventsCompacted: number;
					tailEvents: number | null;
				}[];
			};
			expect(list.compactions).toHaveLength(1);
			const mark = list.compactions[0]!;
			// The cut is unchanged: causal keys ≤ 46 fold seqs 1..46, so
			// the first verbatim-kept message is seq 47.
			expect(mark.boundarySeq).toBe(46);
			expect(mark.eventsCompacted).toBe(46);
			expect(mark.firstKeptIndex).toBe(46);
			expect(list.messages[mark.firstKeptIndex]!.id).toBe("e47");
			// The fold ran 2026-11-09T14:09:05Z — after seq 49 landed
			// (2026-11-08T16:42:33Z), before seqs 50/51 (14:10:08/14:10:22Z
			// next day). The pill sits after seq 49 — three messages below
			// where the old cut-position rule put it.
			expect(mark.afterIndex).toBe(48);
			expect(list.messages[mark.afterIndex]!.id).toBe("e49");
		} finally {
			http.stop();
		}
	});

	test("a split turn's fold mark counts the split event as the first kept message", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "fold-403" }),
			});
			const msg = (id: string, text: string, role: "user" | "assistant" = "user") => ({
				id,
				role,
				parts: [{ type: "text" as const, text }],
			});
			store.append("app/fold-403", [msg("t1", "the task")]); // 1
			store.append("app/fold-403", [msg("r1", "the split reply", "assistant")], {
				anchorSeq: 1,
			}); // 2
			store.append("app/fold-403", [msg("t2", "later")]); // 3
			store.append("app/fold-403", [msg("r2", "later answer", "assistant")], { anchorSeq: 3 }); // 4
			store.setCompaction("app/fold-403", {
				boundarySeq: 1,
				summary: "split era",
				tokensBefore: 120_000,
				model: "test/model",
				createdAt: "2026-11-10T14:00:00.000Z",
				tailEvents: 2,
				split: { seq: 2, part: 1 },
			});
			const res = await call("/api/app/conversations/fold-403/messages");
			expect(res.status).toBe(200);
			const list = (await res.json()) as {
				messages: { id: string }[];
				compactions: {
					boundarySeq: number;
					firstKeptIndex: number;
					eventsCompacted: number;
				}[];
			};
			expect(list.compactions).toHaveLength(1);
			const mark = list.compactions[0]!;
			// The split event is both folded and kept: firstKeptIndex points
			// at it (the model still sees its suffix), and eventsCompacted
			// counts only the fully folded trigger.
			expect(mark.boundarySeq).toBe(1);
			expect(mark.firstKeptIndex).toBe(1);
			expect(list.messages[mark.firstKeptIndex]!.id).toBe("r1");
			expect(mark.eventsCompacted).toBe(1);
		} finally {
			http.stop();
		}
	});

	test("each fold mark places by its own fold time", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "fold-402" }),
			});
			store.append(
				"app/fold-402",
				["k1", "k2", "k3", "k4", "k5", "k6"].map((id) => ({
					id,
					role: "user" as const,
					parts: [{ type: "text" as const, text: id }],
				})),
			);
			const stamps: [number, string][] = [
				[1, "2026-11-08T10:00:00.000Z"],
				[2, "2026-11-08T10:05:00.000Z"],
				[3, "2026-11-08T10:10:00.000Z"],
				[4, "2026-11-08T10:15:00.000Z"],
				[5, "2026-11-08T10:20:00.000Z"],
				[6, "2026-11-08T10:25:00.000Z"],
			];
			for (const [seq, createdAt] of stamps) {
				store.db.run("UPDATE events SET created_at = ? WHERE conversation_id = ? AND seq = ?", [
					createdAt,
					"app/fold-402",
					seq,
				]);
			}
			// Fold one ran at 10:12 — k3 existed, k4 did not; its cut was
			// after k2. Fold two ran at 10:22 — through k5; its cut was
			// after k4. Each pill lands after the last message alive at
			// its own fold time.
			store.setCompaction("app/fold-402", {
				boundarySeq: 2,
				summary: "fold one",
				tokensBefore: 10_000,
				model: "test/model",
				createdAt: "2026-11-08T10:12:00.000Z",
				tailEvents: 4,
			});
			store.setCompaction("app/fold-402", {
				boundarySeq: 4,
				summary: "fold two",
				tokensBefore: 20_000,
				model: "test/model",
				createdAt: "2026-11-08T10:22:00.000Z",
				tailEvents: 2,
			});
			const res = await call("/api/app/conversations/fold-402/messages");
			expect(res.status).toBe(200);
			const list = (await res.json()) as {
				messages: { id: string }[];
				compactions: {
					boundarySeq: number;
					afterIndex: number;
					firstKeptIndex: number;
					eventsCompacted: number;
					summary: string;
				}[];
			};
			expect(list.compactions).toHaveLength(2);
			const first = list.compactions[0]!;
			const second = list.compactions[1]!;
			expect(first.summary).toBe("fold one");
			expect(first.eventsCompacted).toBe(2);
			expect(first.firstKeptIndex).toBe(2);
			expect(list.messages[first.firstKeptIndex]!.id).toBe("k3");
			expect(first.afterIndex).toBe(2);
			expect(list.messages[first.afterIndex]!.id).toBe("k3");
			expect(second.summary).toBe("fold two");
			expect(second.eventsCompacted).toBe(2);
			expect(second.firstKeptIndex).toBe(4);
			expect(list.messages[second.firstKeptIndex]!.id).toBe("k5");
			expect(second.afterIndex).toBe(4);
			expect(list.messages[second.afterIndex]!.id).toBe("k5");
		} finally {
			http.stop();
		}
	});

	test("GET stream: 204 when idle; replay + tail + [DONE] mid-turn", async () => {
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 60,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const idle = await call("/api/app/conversations/chat-01/stream");
			expect(idle.status).toBe(204);
			const wrongMethod = await call("/api/app/conversations/chat-01/stream", { method: "POST" });
			expect(wrongMethod.status).toBe(405);
			const missing = await call("/api/app/conversations/nope/stream");
			expect(missing.status).toBe(404);
			const chatP = call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			await Bun.sleep(140);
			const res = await call("/api/app/conversations/chat-01/stream");
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			const text = await res.text();
			const events = text
				.split("\n\n")
				.filter((l) => l.startsWith("data: "))
				.map((l) => l.slice("data: ".length));
			expect(events.at(-1)).toBe("[DONE]");
			expect(JSON.parse(events[0]!) as { type: string }).toMatchObject({ type: "start" });
			const types = events
				.filter((e) => e !== "[DONE]")
				.map((e) => (JSON.parse(e) as { type: string }).type);
			expect(types).toContain("text-delta");
			expect(types.filter((t) => t === "start")).toHaveLength(1);
			await chatP;
		} finally {
			http.stop();
		}
	});

	test("a reattached stream reports a shutdown fence as a restart, not a plain stop", async () => {
		const { http, call, runtime } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 60,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chatP = call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			await Bun.sleep(140);
			const res = await call("/api/app/conversations/chat-01/stream");
			expect(res.status).toBe(200);
			await runtime.shutdown(); // the deploy case: the process is going down
			const text = await res.text();
			const events = text
				.split("\n\n")
				.filter((l) => l.startsWith("data: "))
				.map((l) => l.slice("data: ".length));
			expect(events.at(-1)).toBe("[DONE]");
			expect(JSON.parse(events.at(-2)!) as { type: string; errorText: string }).toMatchObject({
				type: "error",
				errorText:
					'turn stopped: goblin restarted (deploy or service restart). Send a new message to continue.',
			});
			await chatP;
		} finally {
			http.stop();
		}
	});

	test("the idle 204 never precedes durability — history holds the reply the moment the stream endpoint says nothing is live (#79)", async () => {
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 25,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chatP = call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			let seenLive = false;
			let wentIdle = false;
			for (let i = 0; i < 500 && !wentIdle; i++) {
				const probe = await call("/api/app/conversations/chat-01/stream");
				if (probe.status === 200) {
					seenLive = true;
					await probe.body?.cancel();
				} else if (probe.status === 204 && seenLive) {
					wentIdle = true;
				}
				if (!wentIdle) await Bun.sleep(5);
			}
			expect(seenLive).toBe(true);
			expect(wentIdle).toBe(true);
			const history = store.history("app/chat-01");
			expect(
				history.some(
					(m) => m.role === "assistant" && m.parts.some((p) => p.type === "text" && p.text !== ""),
				),
			).toBe(true);
			await chatP;
		} finally {
			http.stop();
		}
	});

	test("rename writes an explicit title; empty or unknown ids refuse", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await createAndChat(call);
			const res = await call("/api/app/conversations/chat-01", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Renamed thread" }),
			});
			expect(res.status).toBe(200);
			expect((await res.json()) as { title: string }).toEqual({ title: "Renamed thread" });
			const conv = store.get("app/chat-01");
			expect(conv?.title).toBe("Renamed thread");
			expect(conv?.titleImplicit).toBe(false);

			const empty = await call("/api/app/conversations/chat-01", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "" }),
			});
			expect(empty.status).toBe(422);
			expect(
				(
					await call("/api/app/conversations/ghost", {
						method: "PATCH",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ title: "x" }),
					})
				).status,
			).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("retired project routes and chat binding writes are refused", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		const request = (path: string, method: string, body: unknown) =>
			call(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		try {
			expect((await call("/api/app/projects")).status).toBe(404);
			expect((await request("/api/app/conversations", "POST", { id: "new-chat", projectId: "retired" })).status).toBe(422);
			expect(store.get("app/new-chat")).toBeNull();
			await createAndChat(call);
			expect((await request("/api/app/conversations/chat-01", "PATCH", { projectId: "retired" })).status).toBe(422);
			expect(store.get("app/chat-01")?.projectId).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("archive toggles the flag, keeps history, and a new turn resurrects the row", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		const patch = (body: unknown) =>
			call("/api/app/conversations/chat-01", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		try {
			await createAndChat(call, "archivable-marker text");
			const res = await patch({ archived: true });
			expect(res.status).toBe(200);
			expect((await res.json()) as { archived: boolean }).toEqual({ archived: true });
			expect(store.get("app/chat-01")?.archivedAt).not.toBeNull();
			const listed = store.listAppConversations().find((c) => c.id === "app/chat-01");
			expect(listed?.archivedAt).not.toBeNull();

			expect(store.history("app/chat-01").length).toBeGreaterThan(0);
			const hits = (await (await call("/api/app/search?q=archivable")).json()) as {
				hits: { conversationId: string }[];
			};
			expect(hits.hits.map((h) => h.conversationId)).toContain("app/chat-01");

			expect((await patch({})).status).toBe(422);
			expect(
				(
					await call("/api/app/conversations/ghost", {
						method: "PATCH",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ archived: true }),
					})
				).status,
			).toBe(404);

			const chat = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m2", role: "user", parts: [{ type: "text", text: "back again" }] },
				}),
			});
			expect(chat.status).toBe(202);
			expect(store.get("app/chat-01")?.archivedAt).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("pin PATCH floats the row; archiving clears the pin server-side", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		const patch = (body: unknown) =>
			call("/api/app/conversations/chat-01", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		try {
			await createAndChat(call, "pinnable-marker text");
			const res = await patch({ pinned: true });
			expect(res.status).toBe(200);
			expect((await res.json()) as { pinned: boolean }).toEqual({ pinned: true });
			expect(store.get("app/chat-01")?.pinnedAt).not.toBeNull();
			expect(store.listAppConversations()[0]?.id).toBe("app/chat-01");

			await patch({ archived: true });
			expect(store.get("app/chat-01")?.pinnedAt).toBeNull();

			const conflict = await patch({ pinned: true });
			expect(conflict.status).toBe(409);
			const combo = await patch({ archived: true, pinned: true });
			expect(combo.status).toBe(409);
			expect(store.get("app/chat-01")?.archivedAt).not.toBeNull();
			expect(store.get("app/chat-01")?.pinnedAt).toBeNull();

			await patch({ archived: false });
			expect(store.get("app/chat-01")?.pinnedAt).toBeNull();
			const unarchivePin = await patch({ archived: false, pinned: true });
			expect(unarchivePin.status).toBe(200);
			expect(store.get("app/chat-01")?.archivedAt).toBeNull();
			expect(store.get("app/chat-01")?.pinnedAt).not.toBeNull();
		} finally {
			http.stop();
		}
	});

	test("delete removes the row, its events, and the FTS index", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await createAndChat(call, "deletable-marker text");
			expect((await call("/api/app/search?q=deletable")).status).toBe(200);
			const hitsBefore = (await (await call("/api/app/search?q=deletable")).json()) as {
				hits: { conversationId: string }[];
			};
			expect(hitsBefore.hits.length).toBeGreaterThan(0);

			const res = await call("/api/app/conversations/chat-01", { method: "DELETE" });
			expect(res.status).toBe(200);
			expect(store.get("app/chat-01")).toBeNull();
			expect(store.history("app/chat-01")).toEqual([]);
			expect(store.listAppConversations()).toEqual([]);
			const hitsAfter = (await (await call("/api/app/search?q=deletable")).json()) as {
				hits: { conversationId: string }[];
			};
			expect(hitsAfter.hits).toEqual([]);
			expect((await call("/api/app/conversations/ghost", { method: "DELETE" })).status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("delete fences a live turn before the row goes", async () => {
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 50,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chat = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			expect(chat.status).toBe(202);
			const del = await call("/api/app/conversations/chat-01", { method: "DELETE" });
			expect(del.status).toBe(200);
			expect(store.get("app/chat-01")).toBeNull();
			// The fence aborted generation — the durable transcript has no
			// completed assistant reply.
			expect(store.history("app/chat-01").some((message) => message.role === "assistant")).toBe(false);
		} finally {
			http.stop();
		}
	});

	test("delete stops the running turn, so its tools cannot keep acting", async () => {
		const model = sdkScript();
		model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
		);
		const started = deferred();
		const release = deferred();
		let signal: AbortSignal | undefined;
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			scriptedModel: model,
			policyOf: policyForTestTools(["probe"]),
			makeTools: () => ({
				probe: defineTool({
					description: "test probe",
					input: z.object({}),
					execute: async (_input, context) => {
						signal = context?.abortSignal;
						started.resolve();
						await release.promise;
						return { ok: true };
					},
				}),
			}),
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const chat = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/chat-01",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			expect(chat.status).toBe(202);
			await started.promise;
			expect(signal?.aborted).toBe(false);
			const del = await call("/api/app/conversations/chat-01", { method: "DELETE" });
			expect(del.status).toBe(200);
			expect(store.get("app/chat-01")).toBeNull();
			expect(signal?.aborted).toBe(true);
		} finally {
			release.resolve();
			http.stop();
		}
	});

	test("delete takes the conversation's subagents with it and leaves other chats", async () => {
		const stopped: string[] = [];
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			agents: {
				stop: (id) => {
					stopped.push(id);
					return { error: `no agent child ${id}` };
				},
			},
		});
		try {
			for (const id of ["chat-01", "chat-02"]) {
				await call("/api/app/conversations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id }),
				});
			}
			const defaults = { model: "a/b", thinking: "low" as const };
			const child = store.resolveAgentChild(store.get("app/chat-01")!, "general", "child task", defaults, "2026-11-26T00:00:00.000Z");
			const grandchild = store.resolveAgentChild(child, "general", "grandchild task", defaults, "2026-11-26T00:01:00.000Z");
			const other = store.resolveAgentChild(store.get("app/chat-02")!, "general", "other task", defaults, "2026-11-26T00:02:00.000Z");

			const res = await call("/api/app/conversations/chat-01", { method: "DELETE" });
			expect(res.status).toBe(200);
			expect(store.get("app/chat-01")).toBeNull();
			expect(store.get(child.id)).toBeNull();
			expect(store.get(grandchild.id)).toBeNull();
			expect(store.get("app/chat-02")).not.toBeNull();
			expect(store.get(other.id)?.parentId).toBe("app/chat-02");
			expect(stopped.sort()).toEqual(["app/chat-01", child.id, grandchild.id].sort());
		} finally {
			http.stop();
		}
	});

	test("deleting a subagent's own chat stops it, so a waiting parent is released", async () => {
		const stopped: string[] = [];
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			agents: {
				stop: (id) => {
					stopped.push(id);
					return { error: `no agent child ${id}` };
				},
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			const defaults = { model: "a/b", thinking: "low" as const };
			const child = store.resolveAgentChild(store.get("app/chat-01")!, "general", "child task", defaults, "2026-11-26T00:00:00.000Z");

			const res = await call(`/api/app/conversations/${child.id.slice("app/".length)}`, { method: "DELETE" });
			expect(res.status).toBe(200);
			expect(store.get(child.id)).toBeNull();
			expect(stopped).toEqual([child.id]);
		} finally {
			http.stop();
		}
	});

	test("deleting a conversation that anchors a legacy responsibility answers 409 and keeps it", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "chat-01" }),
			});
			store.db.exec(
				`CREATE TABLE responsibilities (
					responsibility_id TEXT PRIMARY KEY,
					status TEXT NOT NULL,
					created_at INTEGER NOT NULL DEFAULT 0,
					coordination_conversation_id TEXT NOT NULL REFERENCES conversations(id)
				)`,
			);
			store.db
				.query("INSERT INTO responsibilities (responsibility_id, status, coordination_conversation_id) VALUES (?, ?, ?)")
				.run("resp-1", "completed", "app/chat-01");
			const del = await call("/api/app/conversations/chat-01", { method: "DELETE" });
			expect(del.status).toBe(409);
			expect(((await del.json()) as { error: string }).error).toContain("resp-1 (completed)");
			expect(store.get("app/chat-01")).not.toBeNull();
		} finally {
			http.stop();
		}
	});

	test("search scopes to the app pool — telegram hits never leak", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const tg = store.resolve({ kind: "dm", chatId: 99 }, "/w");
			store.append(tg.id, [
				{ id: "tg1", role: "user", parts: [{ type: "text", text: "needle in telegram" }] },
			]);
			await createAndChat(call, "needle in the app pool");

			const res = await call("/api/app/search?q=needle");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				hits: { conversationId: string; role: string; text: string }[];
			};
			expect(body.hits.length).toBeGreaterThan(0);
			expect(body.hits.every((h) => h.conversationId.startsWith("app/"))).toBe(true);
			expect(body.hits.some((h) => h.text.includes("needle in the app pool"))).toBe(true);

			const tgOnly = (await (await call("/api/app/search?q=telegram")).json()) as {
				hits: unknown[];
			};
			expect(tgOnly.hits).toEqual([]);
			expect((await call("/api/app/search?q=")).status).toBe(200);
			const long = await call(`/api/app/search?q=${"x".repeat(257)}`);
			expect(long.status).toBe(400);
			expect(await long.json()).toEqual({ error: "Search is too long" });
		} finally {
			http.stop();
		}
	});
});

test("conversation settings are isolated, durable, validated, and only future chats use changed app defaults", async () => {
	const { http, call, store, configRef, configWrites, home } = setup();
	const patch = (path: string, body: unknown) =>
		call(path, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		const legacy = store.resolve(appAddress("legacy-settings"), "/work");
		const create = (id: string) =>
			call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id }),
			});
		await create("settings-a");
		await create("settings-b");
		const a = "/api/app/conversations/settings-a/config";
		const epoch = store.get("app/settings-a")!.epoch;
		expect((await patch(a, { model: "zai/personal", thinking: "high" })).status).toBe(200);
		const listed = (await (await call("/api/app/conversations")).json()) as { conversations: { id: string }[] };
		expect(listed.conversations.find((c) => c.id === "app/settings-a")).toMatchObject({ model: "zai/personal", thinking: "high" });
		expect(store.get("app/settings-a")!.epoch).toBe(epoch);
		expect(configWrites.count).toBe(0);
		expect(store.get("app/settings-b")).toMatchObject({ model: "zai/m", thinking: "medium" });
		expect((await patch(a, { model: "missing/x" })).status).toBe(422);
		expect((await patch(a, { model: "bare" })).status).toBe(422);
		const sentinel = "CONFIG_FAKE_SECRET_SENTINEL";
		for (const path of [a, "/api/app/config"]) {
			const refused = await patch(path, { model: sentinel });
			expect(refused.status).toBe(422);
			expect(await refused.text()).not.toContain(sentinel);
		}
		expect((await patch(a, { thinking: "invalid" })).status).toBe(422);
		expect((await patch(a, {})).status).toBe(422);
		expect(
			(await patch("/api/app/conversations/not-created/config", { model: "zai/x" })).status,
		).toBe(404);
		expect(store.get("app/not-created")).toBeNull();
		store.resolve({ kind: "dm", chatId: 42 }, "/work");
		expect((await patch("/api/app/conversations/dm%3A42/config", { model: "zai/x" })).status).toBe(
			404,
		);
		expect(
			(await patch("/api/app/conversations/app%2Fsettings-a/config", { model: "zai/x" })).status,
		).toBe(404);
		expect((await patch("/api/app/config", { model: "zai/future", thinking: "low" })).status).toBe(
			200,
		);
		expect(configRef.current.telegram).toMatchObject({ model: "zai/m", thinking: "medium" });
		expect(store.get(legacy.id)).toMatchObject({ model: "zai/m", thinking: "medium" });
		await create("settings-future");
		await create("settings-a");
		expect(store.get("app/settings-future")).toMatchObject({
			model: "zai/future",
			thinking: "low",
		});
		const view = await (await call(a)).json();
		expect(view).toMatchObject({
			model: "zai/personal",
			thinking: "high",
			favorites: [],
			thinkingLevels: expect.any(Array),
		});
		store.close();
		const reopened = openStore(join(home, "goblin.sqlite"));
		try {
			expect(reopened.get("app/settings-a")).toMatchObject({
				model: "zai/personal",
				thinking: "high",
			});
		} finally {
			reopened.close();
		}
	} finally {
		http.stop();
	}
});

test("conversation config writes persist a level the model can express — never an offered-looking lie", async () => {
	const { http, call, store } = setup();
	const patch = (path: string, body: unknown) =>
		call(path, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "clamp-01" }),
		});
		const a = "/api/app/conversations/clamp-01/config";
		// xhigh is real on zai/m — it persists verbatim, no clamp note.
		const verbatim = await patch(a, { model: "zai/m", thinking: "xhigh" });
		expect(verbatim.status).toBe(200);
		expect(((await verbatim.json()) as { thinkingClamped?: unknown }).thinkingClamped).toBeUndefined();
		expect(store.get("app/clamp-01")).toMatchObject({ model: "zai/m", thinking: "xhigh" });
		// Switching only the model re-clamps the staged level — glm-5.3 has
		// no xhigh, so the row lands on the rung the wire would send.
		const switched = await patch(a, { model: "zai/glm-5.3" });
		expect(switched.status).toBe(200);
		expect(store.get("app/clamp-01")).toMatchObject({
			model: "zai/glm-5.3",
			thinking: "max",
		});
		expect(await switched.json()).toMatchObject({
			thinking: "max",
			thinkingLevels: ["low", "high", "max"],
			// The clamp says what the operator asked for and what landed —
			// the composer renders it as a one-line note.
			thinkingClamped: { from: "xhigh", to: "max" },
		});
		// An explicit unexpressible level clamps the same way, and "off"
		// lands on the forced-thinking floor.
		const again = await patch(a, { thinking: "xhigh" });
		expect(again.status).toBe(200);
		expect(((await again.json()) as { thinkingClamped?: unknown }).thinkingClamped).toEqual({
			from: "xhigh",
			to: "max",
		});
		expect(store.get("app/clamp-01")).toMatchObject({ thinking: "max" });
		const off = await patch(a, { thinking: "off" });
		expect(off.status).toBe(200);
		expect(((await off.json()) as { thinkingClamped?: unknown }).thinkingClamped).toEqual({
			from: "off",
			to: "low",
		});
		expect(store.get("app/clamp-01")).toMatchObject({ thinking: "low" });
	} finally {
		http.stop();
	}
});

test("a config PATCH during a turn says the switch applies from the next turn", async () => {
	const { http, call, runtime } = setup({
		token: APP_TOKEN_NAME,
		deltas: ["a", "b", "c", "d", "e"],
		delayMs: 50,
	});
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "busy-01" }),
		});
		const chat = await call("/api/app/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				conversationId: "app/busy-01",
				message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
			}),
		});
		expect(chat.status).toBe(202);
		await waitUntil(() => runtime.busy("app/busy-01"), "turn running");
		const switched = await call("/api/app/conversations/busy-01/config", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "zai/glm-5.3" }),
		});
		expect(switched.status).toBe(200);
		// The running turn keeps the pair it admitted on — the response
		// carries the acknowledgement, not just the log line.
		expect(((await switched.json()) as { appliesFrom?: string }).appliesFrom).toBe("next-turn");
		await waitUntil(() => !runtime.busy("app/busy-01"), "turn settled");
		const idle = await call("/api/app/conversations/busy-01/config", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ thinking: "low" }),
		});
		expect(idle.status).toBe(200);
		expect(((await idle.json()) as { appliesFrom?: string }).appliesFrom).toBeUndefined();
	} finally {
		http.stop();
	}
});

test("a model-only PATCH clamps once against the destination — the outgoing model can't erase a level", async () => {
	const { http, call, store, configRef } = setup();
	configRef.current.providers.openrouter = { kind: "openrouter", auth: "openrouter" };
	// Cold catalog: the deepseek route is unknown, so its "high" persists
	// verbatim until the catalog can judge it.
	_primeOpenRouterCatalog(null);
	const patch = (path: string, body: unknown) =>
		call(path, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ladder-hop" }),
		});
		const a = "/api/app/conversations/ladder-hop/config";
		const seeded = await patch(a, {
			model: "openrouter/deepseek/deepseek-r1-0528",
			thinking: "high",
		});
		expect(seeded.status).toBe(200);
		expect(store.get("app/ladder-hop")).toMatchObject({ thinking: "high" });
		// Warm: deepseek's real profile is a mandatory toggle (low only);
		// minimax takes the whole effort set, high included.
		_primeOpenRouterCatalog(
			new Map([
				[
					"deepseek/deepseek-r1-0528",
					{ params: new Set(["reasoning"]), reasoning: { mandatory: true } },
				],
				[
					"minimax/minimax-m3.1-flash:free",
					{
						params: new Set(["reasoning", "reasoning_effort"]),
						reasoning: {
							mandatory: true,
							supported_efforts: ["max", "xhigh", "high", "medium", "low"],
						},
					},
				],
			]),
		);
		const moved = await patch(a, { model: "openrouter/minimax/minimax-m3.1-flash:free" });
		expect(moved.status).toBe(200);
		expect(store.get("app/ladder-hop")).toMatchObject({
			model: "openrouter/minimax/minimax-m3.1-flash:free",
			thinking: "high",
		});
		expect(await moved.json()).toMatchObject({ thinking: "high" });
	} finally {
		http.stop();
		_primeOpenRouterCatalog(null);
	}
});

test("conversation context reports last-turn usage, limit, and cache rates", async () => {
	const { http, call } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		expect((await call("/api/app/conversations/nope/context")).status).toBe(404);
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-01" }),
		});
		const empty = (await (await call("/api/app/conversations/ctx-01/context")).json()) as Record<
			string,
			unknown
		>;
		expect(empty).toMatchObject({
			model: "zai/m",
			input: null,
			output: null,
			limit: 100_000,
			modelLimit: 116_384,
			pct: null,
			turns: 0,
			cacheHitRate: null,
			avgCacheHitRate: null,
		});
		await createAndChat(call, "hi", "ctx-01");
		const one = (await (await call("/api/app/conversations/ctx-01/context")).json()) as Record<
			string,
			unknown
		>;
		expect(one).toMatchObject({
			model: "zai/m",
			input: 1,
			output: 2,
			limit: 100_000,
			modelLimit: 116_384,
			pct: 0,
			turns: 1,
			cacheHitRate: null,
			avgCacheHitRate: null,
		});
		// The turn ran the real stream path, so the itemization rode along.
		expect((one as { segments: unknown }).segments).not.toBeNull();
		expect(
			(
				await call("/api/app/conversations/ctx-01/context", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				})
			).status,
		).toBe(405);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("the list marks the rolling chat busy while its turn runs", async () => {
	const { http, call, runtime } = setup({
		token: APP_TOKEN_NAME,
		deltas: ["a", "b", "c", "d", "e"],
		delayMs: 50,
	});
	const rolling = async () =>
		(await (await call("/api/app/conversations")).json()) as {
			rolling: { chain: { id: string; busy: boolean }[] };
		};
	try {
		const sent = (await (await call("/api/app/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ rolling: true, message: { id: "r1", role: "user", parts: [{ type: "text", text: "hi" }] } }),
		})).json()) as { conversationId: string };
		await waitUntil(() => runtime.busy(sent.conversationId), "turn running");
		expect((await rolling()).rolling.chain).toMatchObject([{ id: sent.conversationId, busy: true }]);
		await waitUntil(() => !runtime.busy(sent.conversationId), "turn over");
		expect((await rolling()).rolling.chain).toMatchObject([{ id: sent.conversationId, busy: false }]);
	} finally {
		http.stop();
	}
});

test("an estimated context counts the measured reply and offers no cache rate or breakdown", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-est" }),
		});
		const [u1] = store.append("app/ctx-est", [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
		]);
		store.append(
			"app/ctx-est",
			[{
				id: "a1",
				role: "assistant",
				parts: [{ type: "text", text: "r".repeat(40_000) }],
				metadata: {
					usage: { input: 10_000, output: 10_000, cacheRead: 8_000, lastInput: 10_000, lastCacheRead: 8_000 },
					promptChars: { identity: 100 },
					quota: { limitName: "weekly", primary: null, secondary: null },
				},
			}],
			{ anchorSeq: u1 ?? null },
		);
		const read = async () => (await call("/api/app/conversations/ctx-est/context")).json();
		const settled = await read();
		expect(settled).toMatchObject({ input: 10_000, estimated: false, cacheHitRate: 0.8 });
		expect((settled as Record<string, unknown>).quota).toBeUndefined();
		const [u2] = store.append("app/ctx-est", [
			{ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
		]);
		store.append(
			"app/ctx-est",
			[unlandedProgressEvent("n", { kind: "aborted", runId: "r-1", reply: { id: "a2", role: "assistant", parts: [] } })],
			{ anchorSeq: u2 ?? null },
		);
		const body = (await read()) as { input: number };
		expect(body).toMatchObject({ estimated: true, cacheHitRate: null, segments: null });
		expect(body.input).toBeGreaterThan(19_000);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("the window view keeps the runs of earlier turns, not only the newest", async () => {
	const { http, call } = setup();
	try {
		await createAndChat(call, "one", "window-two");
		await (await call("/api/app/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				conversationId: "app/window-two",
				message: { id: "w2", role: "user", parts: [{ type: "text", text: "two" }] },
			}),
		})).text();
		const body = (await (await call("/api/app/conversations/window-two/window")).json()) as {
			calls: unknown[];
			runs: unknown[];
		};
		expect(body.calls).toHaveLength(2);
		expect(body.runs).toHaveLength(2);
	} finally {
		http.stop();
	}
});

test("context measures a large-window model against the compaction cap, not its window", async () => {
	const { http, call } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 1_100_000 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-cap" }),
		});
		const body = (await (await call("/api/app/conversations/ctx-cap/context")).json()) as Record<
			string,
			unknown
		>;
		expect(body).toMatchObject({ limit: 272_000, modelLimit: 1_100_000 });
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("context prefers the final step's input and itemizes the window", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-02" }),
		});
		// A turn's metadata as stream.ts now writes it: `input` is the
		// whole tool loop's billed sum, `lastInput` the final step — the
		// gauge must read the latter and scale the segments to it.
		store.append("app/ctx-02", [
			{
				id: "a1",
				role: "assistant",
				parts: [{ type: "text", text: "done" }],
				metadata: {
					model: "zai/m",
					finishReason: "stop",
					durationMs: 5,
					forcedCompletion: null,
					usage: {
						input: 900,
						output: 10,
						cacheRead: 800,
						cacheWrite: null,
						lastInput: 300,
						lastCacheRead: 280,
					},
					promptChars: {
						identity: 100,
						environment: 50,
						botMemory: 100,
						skills: 50,
						toolDefs: 50,
						history: 250,
						toolResults: 100,
					},
				},
			},
		]);
		const body = (await (await call("/api/app/conversations/ctx-02/context")).json()) as {
			input: number | null;
			cacheRead: number | null;
			cacheHitRate: number | null;
			pct: number | null;
			segments: { key: string; tokens: number }[] | null;
		};
		// 300, not the 900 billed sum.
		expect(body.input).toBe(300);
		expect(body.cacheRead).toBe(280);
		expect(body.cacheHitRate).toBeCloseTo(280 / 300, 5);
		expect(body.pct).toBe(0.3);
		expect(body.segments).toEqual([
			{ key: "identity", tokens: 50 },
			{ key: "environment", tokens: 25 },
			{ key: "botMemory", tokens: 50 },
			{ key: "skills", tokens: 25 },
			{ key: "toolDefs", tokens: 25 },
			{ key: "history", tokens: 125 },
			{ key: "toolResults", tokens: 50 },
		]);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

const metered = (lastInput: number) => ({
	model: "zai/m",
	finishReason: "stop",
	durationMs: 5,
	forcedCompletion: null,
	usage: { input: lastInput, output: 10, cacheRead: 0, cacheWrite: null, lastInput, lastCacheRead: 0 },
});

test("context after a compaction reads as an estimate of the folded window", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-fold" }),
		});
		const [userSeq] = store.append("app/ctx-fold", [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] },
		]);
		const [replySeq] = store.append(
			"app/ctx-fold",
			[
				{
					id: "a1",
					role: "assistant",
					parts: [{ type: "text", text: "done" }],
					metadata: metered(40_000),
				},
			],
			{ anchorSeq: userSeq ?? null },
		);
		const settled = (await (await call("/api/app/conversations/ctx-fold/context")).json()) as {
			input: number | null;
			estimated: boolean;
		};
		expect(settled).toMatchObject({ input: 40_000, estimated: false });
		store.setCompaction("app/ctx-fold", {
			boundarySeq: replySeq ?? 0,
			summary: "x".repeat(4_000),
			tokensBefore: 30_000,
			model: "zai/m",
			createdAt: new Date().toISOString(),
			tailEvents: 0,
		});
		const folded = (await (await call("/api/app/conversations/ctx-fold/context")).json()) as {
			input: number | null;
			pct: number | null;
			estimated: boolean;
			segments: unknown;
		};
		expect(folded.estimated).toBe(true);
		expect(folded.segments).toBeNull();
		expect(folded.input).toBeGreaterThan(9_000);
		expect(folded.input).toBeLessThan(12_000);
		expect(folded.pct).toBe(Math.round((folded.input! / 100_000) * 1000) / 10);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("context after a compaction that keeps the measured reply drops the folded part", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	const read = async () =>
		(await (await call("/api/app/conversations/ctx-tail/context")).json()) as {
			input: number;
			estimated: boolean;
		};
	const turn = (n: number, input: number, parts: Message["parts"]) => {
		const [u] = store.append("app/ctx-tail", [
			{ id: `u${n}`, role: "user", parts: [{ type: "text", text: `ask ${n}` }] },
		]);
		store.append("app/ctx-tail", [{ id: `a${n}`, role: "assistant", parts, metadata: metered(input) }], {
			anchorSeq: u ?? null,
		});
		return u ?? 0;
	};
	const fold = (boundarySeq: number, tokensBefore: number, summary: string) =>
		store.setCompaction("app/ctx-tail", {
			boundarySeq,
			summary,
			tokensBefore,
			model: "zai/m",
			createdAt: new Date(Date.now() + 1_000).toISOString(),
			tailEvents: 2,
		});
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-tail" }),
		});
		turn(1, 10_000, [{ type: "text", text: "one" }]);
		const second = turn(2, 50_000, [
			{ type: "step-start" },
			{ type: "text", text: "z".repeat(40_000) },
			{ type: "step-start" },
			{ type: "text", text: "done" },
		]);
		expect(await read()).toMatchObject({ input: 50_000, estimated: false });

		fold(second - 1, 30_000, "x".repeat(4_000));
		const first = await read();
		expect(first.estimated).toBe(true);
		expect(first.input).toBeGreaterThan(20_900);
		expect(first.input).toBeLessThan(21_300);

		fold(second - 1, 45_000, "x".repeat(4_000));
		const floor = await read();
		expect(floor.input).toBeGreaterThan(11_000);
		expect(floor.input).toBeLessThan(11_500);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("context is exact again once a reply lands after the compaction", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-after" }),
		});
		const [u1] = store.append("app/ctx-after", [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
		]);
		store.setCompaction("app/ctx-after", {
			boundarySeq: u1 ?? 0,
			summary: "short",
			tokensBefore: 30_000,
			model: "zai/m",
			createdAt: new Date(Date.now() - 1_000).toISOString(),
			tailEvents: 0,
		});
		const [u2] = store.append("app/ctx-after", [
			{ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
		]);
		store.append(
			"app/ctx-after",
			[{ id: "a2", role: "assistant", parts: [{ type: "text", text: "ok" }], metadata: metered(12_000) }],
			{ anchorSeq: u2 ?? null },
		);
		const body = await (await call("/api/app/conversations/ctx-after/context")).json();
		expect(body).toMatchObject({ input: 12_000, estimated: false });
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("context after a stopped turn counts the note the turn left behind", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-stop" }),
		});
		const [u1] = store.append("app/ctx-stop", [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
		]);
		store.append(
			"app/ctx-stop",
			[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "ok" }], metadata: metered(10_000) }],
			{ anchorSeq: u1 ?? null },
		);
		const [u2] = store.append("app/ctx-stop", [
			{ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
		]);
		const read = async () => (await call("/api/app/conversations/ctx-stop/context")).json();
		expect(await read()).toMatchObject({ input: 10_000, estimated: false });
		const reply: Message = {
			id: "a2",
			role: "assistant",
			parts: [{ type: "text", text: "w".repeat(80_000) }],
		};
		store.append(
			"app/ctx-stop",
			[unlandedProgressEvent("n".repeat(8_000), { kind: "aborted", runId: "r-1", reply })],
			{ anchorSeq: u2 ?? null },
		);
		const body = (await read()) as { input: number; estimated: boolean };
		expect(body.estimated).toBe(true);
		expect(body.input).toBeGreaterThan(12_000);
		expect(body.input).toBeLessThan(12_200);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("context after a cut-off turn counts what that turn added", async () => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-cut" }),
		});
		const [u1] = store.append("app/ctx-cut", [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
		]);
		store.append(
			"app/ctx-cut",
			[{ id: "a1", role: "assistant", parts: [{ type: "text", text: "ok" }], metadata: metered(10_000) }],
			{ anchorSeq: u1 ?? null },
		);
		const [u2] = store.append("app/ctx-cut", [
			{ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
		]);
		store.append(
			"app/ctx-cut",
			[{ id: "a2", role: "assistant", parts: [{ type: "text", text: "y".repeat(40_000) }] }],
			{ anchorSeq: u2 ?? null },
		);
		const body = (await (await call("/api/app/conversations/ctx-cut/context")).json()) as {
			input: number | null;
			estimated: boolean;
		};
		expect(body.estimated).toBe(true);
		expect(body.input).toBeGreaterThan(19_000);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("the context window view serves the captured prompt and the call lineage", async () => {
	const { http, call } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		expect((await call("/api/app/conversations/nope/window")).status).toBe(404);
		expect(
			(
				await call("/api/app/conversations/w-01/window", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				})
			).status,
		).toBe(405);
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "w-01" }),
		});
		// No turn yet: null sections, an empty lineage — the page says
		// so instead of faking a window.
		const empty = (await (await call("/api/app/conversations/w-01/window")).json()) as {
			capturedAt: string | null;
			messages: unknown[] | null;
			calls: unknown[];
			toolRuns: unknown[];
			runs: unknown[];
		};
		expect(empty.capturedAt).toBeNull();
		expect(empty.messages).toBeNull();
		expect(empty.calls).toEqual([]);
		expect(empty.toolRuns).toEqual([]);
		expect(empty.runs).toEqual([]);

		// A real turn: the runtime recorded its final step's prompt, and
		// the observation logged the call.
		await createAndChat(call, "hi", "w-01");
		const body = (await (await call("/api/app/conversations/w-01/window")).json()) as {
			model: string;
			capturedAt: string | null;
			capturedModel: string | null;
			steps: number | null;
			system: string | null;
			tools: { name: string }[] | null;
			messages: { role: string; content: unknown }[] | null;
			segments: Record<string, number> | null;
			calls: {
				status: string;
				inputTokens: number | null;
				prefixRelation: string;
			}[];
		};
		expect(body.capturedAt).not.toBeNull();
		// The rig's buildStep sets no label, so the observed modelId is
		// what the record carries — prod's stepBuilder labels with the ref.
		expect(body.capturedModel).toBe("fake-1");
		expect(body.steps).toBe(1);
		expect(body.system).toBe("test");
		expect(body.tools).toEqual([]);
		expect(body.segments).not.toBeNull();
		expect(body.segments!.history).toBeGreaterThan(0);
		// The outbound of the turn's single step: the user message only —
		// the reply is the response, never its own input.
		expect(body.messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "hi" },
					{ type: "text", text: expect.stringMatching(/^\[20.* · app\]$/) },
				],
			},
		]);
		expect(body.calls).toHaveLength(1);
		expect(body.calls[0]).toMatchObject({
			status: "completed",
			prefixRelation: "first",
		});
		expect(body.calls[0]!.inputTokens).toBeGreaterThan(0);
		const light = (await (
			await call("/api/app/conversations/w-01/window?part=trajectory")
		).json()) as { capturedAt: string | null; messages: unknown; system: unknown; calls: unknown[] };
		expect(light.capturedAt).toBeNull();
		expect(light.messages).toBeNull();
		expect(light.system).toBeNull();
		expect(light.calls).toHaveLength(1);
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("the window endpoint returns tool stamps and overlapping run rows", async () => {
	const model = sdkScript();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
		{ kind: "reply", parts: [{ type: "text", text: "done" }] },
	);
	const { http, call } = setup({
		scriptedModel: model,
		policyOf: policyForTestTools(["probe"]),
		makeTools: () => ({
			probe: defineTool({
				description: "test probe",
				input: z.object({}),
				execute: async () => ({ ok: true }),
			}),
		}),
	});
	try {
		await createAndChat(call, "use tool", "window-tool");
			const body = (await (await call("/api/app/conversations/window-tool/window")).json()) as {
				calls: { callId: string; startedMs: number }[];
				toolRuns: { modelCallId: string | null; runId: string; toolCallId: string }[];
				runs: { runId: string; startedMs: number }[];
				nowMs: number;
			};
			expect(body.toolRuns).toHaveLength(1);
			const stamp = body.toolRuns[0]!.modelCallId;
			expect(stamp).not.toBeNull();
			expect(body.calls.some((entry) => entry.callId === stamp)).toBe(true);
			expect(body.runs.some((entry) => entry.runId === body.toolRuns[0]!.runId && entry.startedMs <= body.calls[0]!.startedMs)).toBe(true);
			expect(body.nowMs).toBeGreaterThanOrEqual(body.runs[0]!.startedMs);
	} finally {
		http.stop();
	}
});

test.each([
	{ label: "ahead", delta: 3_600_000 },
	{ label: "behind", delta: -3_600_000 },
])("the window read keeps a stamped tool and its run when the call clock moved $label", async ({ label, delta }) => {
	const id = `window-clock-${label}`;
	const model = sdkScript();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
		{ kind: "reply", parts: [{ type: "text", text: "done" }] },
	);
	const { http, call, store } = setup({
		scriptedModel: model,
		policyOf: policyForTestTools(["probe"]),
		makeTools: () => ({
			probe: defineTool({
				description: "test probe",
				input: z.object({}),
				execute: async () => ({ ok: true }),
			}),
		}),
	});
	try {
		await createAndChat(call, "use tool", id);
		const conversation = store.get(`app/${id}`)!;
		store.db.run(
			"UPDATE model_cache_calls SET started_ms = started_ms + ?, finished_ms = finished_ms + ? WHERE conversation_id = ?",
			[delta, delta, conversation.id],
		);
		const body = (await (await call(`/api/app/conversations/${id}/window`)).json()) as {
			calls: { callId: string }[];
			toolRuns: { modelCallId: string | null; runId: string }[];
			runs: { runId: string }[];
		};
		expect(body.toolRuns).toHaveLength(1);
		expect(body.calls.some((entry) => entry.callId === body.toolRuns[0]!.modelCallId)).toBe(true);
		expect(body.runs.some((entry) => entry.runId === body.toolRuns[0]!.runId)).toBe(true);
	} finally {
		http.stop();
	}
});

test("the window read leaves out a stamped tool whose call fell off the list when the call clock moved behind", async () => {
	const id = "window-clock-list";
	const model = sdkScript();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
		{ kind: "reply", parts: [{ type: "text", text: "done" }] },
	);
	const { http, call, store } = setup({
		scriptedModel: model,
		policyOf: policyForTestTools(["probe"]),
		makeTools: () => ({
			probe: defineTool({
				description: "test probe",
				input: z.object({}),
				execute: async () => ({ ok: true }),
			}),
		}),
	});
	try {
		await createAndChat(call, "use tool", id);
		const conversation = store.get(`app/${id}`)!;
		const turnCalls = store.db
			.query(
				"SELECT call_id FROM model_cache_calls WHERE conversation_id = ? AND purpose IS NULL ORDER BY started_ms, rowid",
			)
			.all(conversation.id) as { call_id: string }[];
		expect(turnCalls).toHaveLength(2);
		const first = turnCalls[0]!.call_id;
		const second = turnCalls[1]!.call_id;
		store.db.run(
			"UPDATE model_cache_calls SET started_ms = started_ms - 3600000, finished_ms = finished_ms - 3600000 WHERE conversation_id = ?",
			[conversation.id],
		);
		const kept = 200;
		const existing = (
			store.db
				.query("SELECT COUNT(*) AS count FROM model_cache_calls WHERE conversation_id = ?")
				.get(conversation.id) as { count: number }
		).count;
		const later = store.db.query(
			`INSERT INTO model_cache_calls (call_id, conversation_id, purpose, route_key, model, started_ms,
				finished_ms, head_hash, request_hash, settings_hash, prompt_hashes, status, input_tokens,
				cache_read, cache_write, output_tokens, idle_ms, prefix_relation, shared_messages, cache_ttl_ms)
			SELECT ?, conversation_id, purpose, route_key, model, ?, ?, head_hash, request_hash, settings_hash,
				prompt_hashes, status, input_tokens, cache_read, cache_write, output_tokens, idle_ms,
				prefix_relation, shared_messages, cache_ttl_ms
			FROM model_cache_calls WHERE call_id = ?`,
		);
		for (let index = 0; index < kept - existing + 1; index++) {
			later.run(`later-${index}`, Date.now() + index, Date.now() + index + 10, second);
		}
		const body = (await (await call(`/api/app/conversations/${id}/window`)).json()) as {
			calls: { callId: string }[];
			toolRuns: { modelCallId: string | null }[];
		};
		expect(body.calls).toHaveLength(kept);
		expect(body.calls.map((entry) => entry.callId)).toContain(second);
		expect(body.calls.map((entry) => entry.callId)).not.toContain(first);
		expect(body.toolRuns).toHaveLength(0);
	} finally {
		http.stop();
	}
});

test("the window read sends how many model calls and tool rows exist", async () => {
	const id = "window-trajectory-counts";
	const model = sdkScript();
	model.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
		{ kind: "reply", parts: [{ type: "text", text: "done" }] },
	);
	const { http, call, store } = setup({
		scriptedModel: model,
		policyOf: policyForTestTools(["probe"]),
		makeTools: () => ({
			probe: defineTool({
				description: "test probe",
				input: z.object({}),
				execute: async () => ({ ok: true }),
			}),
		}),
	});
	try {
		await createAndChat(call, "use tool", id);
		const conversation = store.get(`app/${id}`)!;
		const turnCalls = store.db
			.query(
				"SELECT call_id, started_ms FROM model_cache_calls WHERE conversation_id = ? AND purpose IS NULL ORDER BY started_ms, rowid",
			)
			.all(conversation.id) as { call_id: string; started_ms: number }[];
		expect(turnCalls).toHaveLength(2);
		const second = turnCalls[1]!.call_id;
		const initial = (await (await call(`/api/app/conversations/${id}/window`)).json()) as {
			callCount: number;
			toolRunCount: number;
		};
		expect(initial.callCount).toBe(2);
		expect(initial.toolRunCount).toBe(1);
		const later = store.db.query(
			`INSERT INTO model_cache_calls (call_id, conversation_id, purpose, route_key, model, started_ms,
				finished_ms, head_hash, request_hash, settings_hash, prompt_hashes, status, input_tokens,
				cache_read, cache_write, output_tokens, idle_ms, prefix_relation, shared_messages, cache_ttl_ms)
			SELECT ?, conversation_id, purpose, route_key, model, ?, ?, head_hash, request_hash, settings_hash,
				prompt_hashes, status, input_tokens, cache_read, cache_write, output_tokens, idle_ms,
				prefix_relation, shared_messages, cache_ttl_ms
			FROM model_cache_calls WHERE call_id = ?`,
		);
		for (let index = 0; index < 199; index++) {
			const startedMs = turnCalls[0]!.started_ms - 199 + index;
			later.run(`later-${index}`, startedMs, startedMs + 10, second);
		}
		const tool = store.db
			.query(
				"SELECT run_id, tool_call_id, name, args, args_hash, state, began_ms FROM turn_tool_calls WHERE tool_call_id = 'tool-1'",
			)
			.get() as {
			run_id: string;
			tool_call_id: string;
			name: string;
			args: string;
			args_hash: string;
			state: string;
			began_ms: number | null;
		};
		const copyTool = store.db.query(
			`INSERT INTO turn_tool_calls (run_id, tool_call_id, name, args, args_hash, state, began_ms, model_call_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (let index = 0; index < 2000; index++) {
			copyTool.run(
				tool.run_id,
				`tool-copy-${index}`,
				tool.name,
				tool.args,
				tool.args_hash,
				tool.state,
				tool.began_ms,
				second,
			);
		}
		const body = (await (await call(`/api/app/conversations/${id}/window`)).json()) as {
			calls: unknown[];
			callCount: number;
			toolRuns: unknown[];
			toolRunCount: number;
		};
		expect(body.calls).toHaveLength(200);
		expect(body.callCount).toBe(201);
		expect(body.toolRuns).toHaveLength(2000);
		expect(body.toolRunCount).toBe(2001);
	} finally {
		http.stop();
	}
});

test.each([
	{ name: "legacy", final: {}, input: 900, cacheRead: 800 },
	{
		name: "explicit null",
		final: { lastInput: null, lastCacheRead: null },
		input: null,
		cacheRead: null,
	},
	{
		name: "missing final cache",
		final: { lastInput: 300 },
		input: 300,
		cacheRead: null,
	},
	{
		name: "null final cache",
		final: { lastInput: 300, lastCacheRead: null },
		input: 300,
		cacheRead: null,
	},
	{
		name: "missing final input",
		final: { lastCacheRead: 280 },
		input: null,
		cacheRead: 280,
	},
	{
		name: "null final input",
		final: { lastInput: null, lastCacheRead: 280 },
		input: null,
		cacheRead: 280,
	},
])("context preserves final-step availability: $name", async ({ final, input, cacheRead }) => {
	const { http, call, store } = setup();
	_primeModelsDevForTest({ zai: { models: { m: { limit: { context: 116_384 } } } } });
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "ctx-availability" }),
		});
		store.append("app/ctx-availability", [
			{
				id: "a1",
				role: "assistant",
				parts: [{ type: "text", text: "done" }],
				metadata: {
					usage: { input: 900, output: 10, cacheRead: 800, ...final },
					promptChars: { identity: 100 },
				},
			},
		]);
		const body = await (await call("/api/app/conversations/ctx-availability/context")).json();
		expect(body).toMatchObject({
			input,
			cacheRead,
			turns: 1,
			pct: input === null ? null : input / 1000,
			cacheHitRate: input === null || cacheRead === null ? null : cacheRead / input,
			avgCacheHitRate: input === null || cacheRead === null ? null : cacheRead / input,
			segments: input === null ? null : [{ key: "identity", tokens: input }],
		});
	} finally {
		_resetModelsDevForTest();
		http.stop();
	}
});

test("conversation PATCH rechecks the live registry and row after awaiting its request body", async () => {
	const { http, store, configRef, appDeps } = setup();
	const row = store.resolve(appAddress("held-config"), "/work", configRef.current);
	async function heldPatch(body: unknown, mutate: () => void): Promise<Response> {
		let release: () => void = () => {};
		let entered: () => void = () => {};
		const waiting = new Promise<void>((r) => {
			release = r;
		});
		const reading = new Promise<void>((r) => {
			entered = r;
		});
		class HeldRequest extends Request {
			override json = async (): Promise<unknown> => {
				entered();
				await waiting;
				return body;
			};
		}
		const url = new URL("http://localhost/api/app/conversations/held-config/config");
		const pending = handleAppApi(
			new HeldRequest(url.href, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
			}),
			url,
			undefined,
			appDeps,
		);
		await reading;
		mutate();
		release();
		return pending;
	}
	try {
		configRef.current.providers.other = { kind: "codex", webSearch: "live" };
		expect(
			(
				await heldPatch({ model: "other/chat" }, () => {
					delete configRef.current.providers.other;
				})
			).status,
		).toBe(422);
		expect(store.get(row.id)!.model).toBe("zai/m");
		expect(
			(await heldPatch({ thinking: "high" }, () => store.deleteConversation(row.id))).status,
		).toBe(404);
		expect(store.get(row.id)).toBeNull();
	} finally {
		http.stop();
		store.close();
	}
});

describe("app conversation branch", () => {
	const postJson = (call: ReturnType<typeof setup>["call"], path: string, body: unknown) =>
		call(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const history = async (call: ReturnType<typeof setup>["call"], id: string) =>
		(await (await call(`/api/app/conversations/${id}/messages`)).json()) as {
			messages: { id: string; role: string; parts: { type: string; text?: string }[] }[];
		};
	const createConv = (call: ReturnType<typeof setup>["call"], body: Record<string, unknown>) =>
		postJson(call, "/api/app/conversations", body);

	test("a branch of a long title keeps its mark and no half emoji", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			await createConv(call, { id: "chat-01", title: `${"a".repeat(190)}\u{1F600}${"b".repeat(8)}` });
			await createAndChat(call, "first");
			const source = await history(call, "chat-01");
			const res = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: source.messages[1]!.id,
			});
			const { title } = (await res.json()) as { title: string };
			expect(title).toBe(`${"a".repeat(190)} (branch)`);
		} finally {
			http.stop();
		}
	});

	test("a branch keeps the model and thinking level of its source chat", async () => {
		const { http, call, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			await createConv(call, { id: "chat-01", initialModelSettings: { model: "zai/m2", thinking: "high" } });
			await createAndChat(call, "first");
			const source = await history(call, "chat-01");
			const res = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: source.messages[1]!.id,
			});
			const { id } = (await res.json()) as { id: string };
			expect(store.readAppSettings(id, configRef.current)).toEqual({ model: "zai/m2", thinking: "high" });
		} finally {
			http.stop();
		}
	});

	test("a branch of an acp subagent starts on the default model", async () => {
		const { http, call, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			await createConv(call, { id: "chat-01", initialModelSettings: { model: "zai/m2", thinking: "high" } });
			await createAndChat(call, "first");
			configRef.current.providers["zai2"] = configRef.current.providers["zai"]!;
			configRef.current.model = "zai2/m";
			configRef.current.providers["zai"] = { kind: "acp", agent: "devin", command: "devin" };
			const source = await history(call, "chat-01");
			const res = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: source.messages[1]!.id,
			});
			expect(res.status).toBe(201);
			const { id } = (await res.json()) as { id: string };
			expect(store.readAppSettings(id, configRef.current)).toEqual({
				model: "zai2/m",
				thinking: configRef.current.thinking,
			});
			expect((await history(call, id.replace(/^app\//, ""))).messages).toHaveLength(2);
		} finally {
			http.stop();
		}
	});

	test("a branch copies the causal prefix into a new chat and leaves the source untouched", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await createConv(call, { id: "chat-01", title: "First" });
			await createAndChat(call, "first");
			const second = await postJson(call, "/api/app/chat", {
				conversationId: "app/chat-01",
				message: { id: "m2", role: "user", parts: [{ type: "text", text: "second" }] },
			});
			await second.text();
			const source = await history(call, "chat-01");
			expect(source.messages).toHaveLength(4);
			const firstReply = source.messages[1]!;
			expect(firstReply.role).toBe("assistant");

			const res = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: firstReply.id,
			});
			expect(res.status).toBe(201);
			const body = (await res.json()) as { id: string; title: string | null };
			expect(body.id.startsWith("app/")).toBe(true);
			expect(body.title).toBe("First (branch)");
			const branchId = body.id.slice("app/".length);

			const copied = await history(call, branchId);
			expect(copied.messages.map((m) => m.id)).toEqual([source.messages[0]!.id, firstReply.id]);
			// The source is a copy source, never a move victim.
			expect((await history(call, "chat-01")).messages).toHaveLength(4);
			expect(store.get("app/chat-01")).not.toBeNull();
			// A second branch is a distinct chat, even from one reply.
			const again = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: firstReply.id,
			});
			expect(again.status).toBe(201);
			expect(((await again.json()) as { id: string }).id).not.toBe(body.id);
		} finally {
			http.stop();
		}
	});

	test("a branch is refused while a turn is running", async () => {
		const { http, call, runtime } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["a", "b", "c", "d", "e"],
			delayMs: 50,
		});
		try {
			await createConv(call, { id: "chat-01" });
			const chat = await postJson(call, "/api/app/chat", {
				conversationId: "app/chat-01",
				message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
			});
			expect(chat.status).toBe(202);
			await waitUntil(() => runtime.busy("app/chat-01"), "turn running");
			const res = await postJson(call, "/api/app/conversations/chat-01/branch", {
				messageId: "m1",
			});
			expect(res.status).toBe(409);
			expect(((await res.json()) as { error: string }).error).toContain("running");
		} finally {
			http.stop();
		}
	});

	test("unknown conversations, unknown messages, and malformed bodies refuse", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await createAndChat(call, "hi");
			expect(
				(
					await postJson(call, "/api/app/conversations/ghost/branch", {
						messageId: "m1",
					})
				).status,
			).toBe(404);
			expect(
				(
					await postJson(call, "/api/app/conversations/chat-01/branch", {
						messageId: "ghost-message",
					})
				).status,
			).toBe(404);
			expect((await postJson(call, "/api/app/conversations/chat-01/branch", {})).status).toBe(422);
			expect((await call("/api/app/conversations/chat-01/branch")).status).toBe(405);
			// Every refusal above leaves the source and the rail as they were.
			expect(store.history("app/chat-01")).toHaveLength(2);
			const list = (await (await call("/api/app/conversations")).json()) as {
				conversations: unknown[];
			};
			expect(list.conversations).toHaveLength(1);
		} finally {
			http.stop();
		}
	});

	test("suggest-title sends a digest, passes the current title, and writes nothing", async () => {
		const seen: { text: string; avoid: string | undefined }[] = [];
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			titleFor: async (text, opts) => {
				seen.push({ text, avoid: opts?.avoid });
				return "Fresh Name";
			},
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "sug-01", title: "Old Name" }),
			});
			const msgs = ["opening", "two", "three", "four", "five"].map((t, i) => ({
				id: `u${i}`,
				role: "user" as const,
				parts: [{ type: "text" as const, text: t }],
			}));
			for (const m of msgs) store.append("app/sug-01", [m]);
			store.append("app/sug-01", [
				{ id: "a1", role: "assistant", parts: [{ type: "text", text: "assistant noise" }] },
			]);
			const res = await call("/api/app/conversations/sug-01/suggest-title", {
				method: "POST",
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ title: "Fresh Name" });
			expect(seen).toHaveLength(1);
			expect(seen[0]!.avoid).toBe("Old Name");
			expect(seen[0]!.text).toContain("Opening message: opening");
			expect(seen[0]!.text).toContain("Later: five");
			expect(seen[0]!.text).not.toContain("Later: two");
			expect(seen[0]!.text).not.toContain("assistant noise");
			expect(store.get("app/sug-01")?.title).toBe("Old Name");
		} finally {
			http.stop();
		}
	});

	test("suggest-title asks with the chat's own model and refuses a chat of blank messages", async () => {
		const asked: { model?: string }[] = [];
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			titleFor: async (_input, opts) => {
				asked.push({ ...(opts?.model === undefined ? {} : { model: opts.model }) });
				return "Named";
			},
		});
		try {
			await createConv(call, { id: "own-model", title: "Old", initialModelSettings: { model: "zai/m2", thinking: "high" } });
			store.append("app/own-model", [{ id: "u1", role: "user", parts: [{ type: "text", text: "plan the trip" }] }]);
			expect((await postJson(call, "/api/app/conversations/own-model/suggest-title", {})).status).toBe(200);
			expect(asked).toEqual([{ model: "zai/m2" }]);

			await createConv(call, { id: "blank" });
			store.append("app/blank", [{ id: "u2", role: "user", parts: [{ type: "text", text: "   " }] }]);
			expect((await postJson(call, "/api/app/conversations/blank/suggest-title", {})).status).toBe(422);
			expect(asked).toHaveLength(1);
		} finally {
			http.stop();
		}
	});

	test("a title suggestion that fails says so without config names or provider text", async () => {
		let fail: Error | null = null;
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			titleFor: async () => {
				if (fail !== null) throw fail;
				return null;
			},
		});
		try {
			await createConv(call, { id: "sug-03" });
			store.append("app/sug-03", [{ id: "u1", role: "user", parts: [{ type: "text", text: "plan the trip" }] }]);
			const said = async () =>
				((await (await postJson(call, "/api/app/conversations/sug-03/suggest-title", {})).json()) as { error: string }).error;
			expect(await said()).toBe("No title came back. Try again.");
			fail = new Error('{"type":"error","code":"invalid_request"}');
			expect(await said()).toBe("The model could not write a title. Check the model and try again.");
			fail = new Error("rate limit exceeded");
			expect(await said()).toBe("The provider rate-limited this request. Wait a minute and try again, or switch models.");
		} finally {
			http.stop();
		}
	});

	test("suggest-title refuses an empty conversation and an empty suggestion", async () => {
		const { http, call, store } = setup({
			token: APP_TOKEN_NAME,
			titleFor: async () => null,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "sug-02" }),
			});
			const url = "/api/app/conversations/sug-02/suggest-title";
			expect((await call(url, { method: "POST" })).status).toBe(422);
			store.append("app/sug-02", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
			]);
			expect((await call(url, { method: "POST" })).status).toBe(502);
			expect((await call(url, { method: "GET" })).status).toBe(405);
		} finally {
			http.stop();
		}
	});
});

describe("patches racing a delete", () => {
	for (const [label, path, body] of [
		["rename", "/api/app/conversations/held", { title: "new name" }],
		["memory flag", "/api/app/conversations/held/memory", { memoryExcluded: true }],
	] as const) {
		test(`a ${label} PATCH that lands after the chat is deleted answers 404, not 200`, async () => {
			const { http, store, configRef, appDeps } = setup();
			let release: () => void = () => {};
			let entered: () => void = () => {};
			const waiting = new Promise<void>((r) => {
				release = r;
			});
			const reading = new Promise<void>((r) => {
				entered = r;
			});
			class HeldRequest extends Request {
				override json = async (): Promise<unknown> => {
					entered();
					await waiting;
					return body;
				};
			}
			try {
				store.resolve(appAddress("held"), "/work", configRef.current);
				const url = new URL(`http://localhost${path}`);
				const pending = handleAppApi(
					new HeldRequest(url.href, {
						method: "PATCH",
						headers: { "content-type": "application/json" },
					}),
					url,
					undefined,
					appDeps,
				);
				await reading;
				store.deleteConversation("app/held");
				release();
				expect((await pending).status).toBe(404);
			} finally {
				release();
				http.stop();
				store.close();
			}
		});
	}

	test("a memory flag PATCH compares against the flag saved while its body was read", async () => {
		const { http, store, configRef, appDeps } = setup();
		let release: () => void = () => {};
		let entered: () => void = () => {};
		const waiting = new Promise<void>((r) => {
			release = r;
		});
		const reading = new Promise<void>((r) => {
			entered = r;
		});
		class HeldRequest extends Request {
			override json = async (): Promise<unknown> => {
				entered();
				await waiting;
				return { memoryExcluded: true };
			};
		}
		try {
			const conv = store.resolve(appAddress("held"), "/work", configRef.current);
			store.setMeta(conv.id, { memoryExcluded: true });
			const url = new URL("http://localhost/api/app/conversations/held/memory");
			const pending = handleAppApi(
				new HeldRequest(url.href, { method: "PATCH", headers: { "content-type": "application/json" } }),
				url,
				undefined,
				appDeps,
			);
			await reading;
			store.setMeta(conv.id, { memoryExcluded: false });
			release();
			const res = await pending;
			expect(res.status).toBe(200);
			expect(((await res.json()) as { memoryExcluded: boolean }).memoryExcluded).toBe(true);
			expect(store.get(conv.id)?.memoryExcluded).toBe(true);
		} finally {
			release();
			http.stop();
			store.close();
		}
	});
});

describe("steer landing projection in history", () => {
	const postJson = (call: ReturnType<typeof setup>["call"], path: string, body: unknown) =>
		call(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	type ServedMessage = {
		id: string;
		role: string;
		parts: { type: string; id?: string; data?: unknown; text?: string }[];
		metadata?: Record<string, unknown>;
	};
	type Served = { messages: ServedMessage[]; start: number };

	test("data-inserts steer items project into place and text inserts and data-inserts are not served", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-01" });
			store.append("app/steer-01", [{ id: "u1", role: "user", parts: [{ type: "text", text: "start" }] }]);
			const steerSeq = store.append("app/steer-01", [
				{ id: "u7", role: "user", parts: [{ type: "text", text: "steer me" }] },
			])[0]!;
			store.append(
				"app/steer-01",
				[{
					id: "a1",
					role: "assistant",
					parts: [
						{
							type: INSERTS_PART,
							data: {
								inserts: [{
									step: 1,
									items: [
										{ kind: "text", text: "hidden context" },
										{ kind: "steer", seq: steerSeq },
									],
								}],
							},
						} as Message["parts"][number],
						{ type: "step-start" },
						{ type: "text", text: "before" },
						{ type: "step-start" },
						{ type: "text", text: "after" },
					],
				}],
				{ anchorSeq: steerSeq },
			);
			const at = store.historySlim("app/steer-01").find((entry) => entry.seq === steerSeq)!.createdAt;
			const body = (await (await call("/api/app/conversations/steer-01/messages")).json()) as Served;
			const reply = body.messages.find((m) => m.id === "a1")!;
			expect(reply.parts).toEqual([
				{ type: "step-start" },
				{ type: "text", text: "before" },
				{ type: STEER_PART, id: "u7", data: { messageId: "u7", at } },
				{ type: "step-start" },
				{ type: "text", text: "after" },
			]);
			expect(JSON.stringify(body)).not.toContain(INSERTS_PART);
			expect(JSON.stringify(body)).not.toContain("hidden context");
			expect(body.messages.some((m) => m.id === "u7")).toBe(true);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("metadata.steers projects at its step and past the last step lands at the end", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-02" });
			store.append("app/steer-02", [{ id: "u1", role: "user", parts: [{ type: "text", text: "start" }] }]);
			const firstSeq = store.append("app/steer-02", [
				{ id: "u-first", role: "user", parts: [{ type: "text", text: "first steer" }] },
			])[0]!;
			const secondSeq = store.append("app/steer-02", [
				{ id: "u-second", role: "user", parts: [{ type: "text", text: "second steer" }] },
			])[0]!;
			store.append(
				"app/steer-02",
				[{
					id: "a2",
					role: "assistant",
					parts: [
						{ type: "step-start" },
						{ type: "text", text: "one" },
						{ type: "step-start" },
						{ type: "text", text: "two" },
					],
					metadata: {
						model: "claude/claude-sonnet-4-5",
						steers: [{ step: 0, seq: firstSeq }, { step: 5, seq: secondSeq }],
					},
				}],
				{ anchorSeq: secondSeq },
			);
			const slim = store.historySlim("app/steer-02");
			const firstAt = slim.find((entry) => entry.seq === firstSeq)!.createdAt;
			const secondAt = slim.find((entry) => entry.seq === secondSeq)!.createdAt;
			const body = (await (await call("/api/app/conversations/steer-02/messages")).json()) as Served;
			const reply = body.messages.find((m) => m.id === "a2")!;
			expect(reply.parts).toEqual([
				{ type: STEER_PART, id: "u-first", data: { messageId: "u-first", at: firstAt } },
				{ type: "step-start" },
				{ type: "text", text: "one" },
				{ type: "step-start" },
				{ type: "text", text: "two" },
				{ type: STEER_PART, id: "u-second", data: { messageId: "u-second", at: secondAt } },
			]);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("a steer target before the page cut is served with its reply", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-page" });
			const steerSeq = store.append("app/steer-page", [
				{ id: "u-steer", role: "user", parts: [{ type: "text", text: "steer outside" }] },
			])[0]!;
			for (let i = 0; i < 199; i++) {
				store.append("app/steer-page", [
					{ id: `filler-${i}`, role: "user", parts: [{ type: "text", text: `f${i}` }] },
				]);
			}
			store.append(
				"app/steer-page",
				[{
					id: "a-late",
					role: "assistant",
					parts: [
						{
							type: INSERTS_PART,
							data: { inserts: [{ step: 0, items: [{ kind: "steer", seq: steerSeq }] }] },
						} as Message["parts"][number],
						{ type: "step-start" },
						{ type: "text", text: "answer" },
					],
				}],
				{ anchorSeq: steerSeq },
			);
			const at = store.historySlim("app/steer-page").find((entry) => entry.seq === steerSeq)!.createdAt;
			const body = (await (await call("/api/app/conversations/steer-page/messages")).json()) as Served & {
				olderCursor: string | null;
			};
			expect(body.start).toBe(0);
			expect(body.messages.some((m) => m.id === "u-steer")).toBe(true);
			expect(body.olderCursor).toBeNull();
			const reply = body.messages.find((m) => m.id === "a-late")!;
			expect(reply.parts[0]).toEqual({
				type: STEER_PART,
				id: "u-steer",
				data: { messageId: "u-steer", at },
			});
		} finally {
			http.stop();
			store.close();
		}
	});

	test("a missing steer target is skipped and logged", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		const warn = spyOn(log, "warn").mockImplementation(() => {});
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-miss" });
			store.append(
				"app/steer-miss",
				[{
					id: "a-miss",
					role: "assistant",
					parts: [{ type: "step-start" }, { type: "text", text: "answer" }],
					metadata: { steers: [{ step: 0, seq: 999 }] },
				}],
			);
			const body = (await (await call("/api/app/conversations/steer-miss/messages")).json()) as Served;
			const reply = body.messages.find((m) => m.id === "a-miss")!;
			expect(reply.parts).toEqual([
				{ type: "step-start" },
				{ type: "text", text: "answer" },
			]);
			expect(warn).toHaveBeenCalledWith(
				"steer landing target missing from served history — marker skipped",
				{ conversation: "app/steer-miss", messageId: "a-miss", seq: 999 },
			);
		} finally {
			warn.mockRestore();
			http.stop();
			store.close();
		}
	});

	test("a branch copy keeps its projected steer landing", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-src" });
			store.append("app/steer-src", [{ id: "u1", role: "user", parts: [{ type: "text", text: "start" }] }]);
			const steerSeq = store.append("app/steer-src", [
				{ id: "u7", role: "user", parts: [{ type: "text", text: "steer me" }] },
			])[0]!;
			store.append(
				"app/steer-src",
				[{
					id: "a-steer",
					role: "assistant",
					parts: [
						{ type: "step-start" },
						{ type: "text", text: "one" },
						{ type: "step-start" },
						{ type: "text", text: "two" },
					],
					metadata: { steers: [{ step: 1, seq: steerSeq }] },
				}],
				{ anchorSeq: steerSeq },
			);
			const at = store.historySlim("app/steer-src").find((entry) => entry.seq === steerSeq)!.createdAt;
			const branched = await postJson(call, "/api/app/conversations/steer-src/branch", {
				messageId: "a-steer",
			});
			expect(branched.status).toBe(201);
			const { id } = (await branched.json()) as { id: string };
			const branchId = id.slice("app/".length);
			const body = (await (await call(`/api/app/conversations/${branchId}/messages`)).json()) as Served;
			const reply = body.messages.find((m) => m.id === "a-steer")!;
			expect(reply.parts).toEqual([
				{ type: "step-start" },
				{ type: "text", text: "one" },
				{ type: STEER_PART, id: "u7", data: { messageId: "u7", at } },
				{ type: "step-start" },
				{ type: "text", text: "two" },
			]);
			expect(body.messages.some((m) => m.id === "u7")).toBe(true);
		} finally {
			http.stop();
			store.close();
		}
	});

	test("a page cut between a steer and its reply pulls the steer in without paging overlap", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await postJson(call, "/api/app/conversations", { id: "steer-cut" });
			store.append("app/steer-cut", [
				{ id: "u0", role: "user", parts: [{ type: "text", text: "opener" }] },
			]);
			const steerSeq = store.append("app/steer-cut", [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "steer me" }] },
			])[0]!;
			store.append(
				"app/steer-cut",
				[{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "step-start" },
						{ type: "text", text: "one" },
						{ type: "step-start" },
						{ type: "text", text: "two" },
					],
					metadata: { steers: [{ step: 0, seq: steerSeq }] },
				}],
				{ anchorSeq: steerSeq },
			);
			for (let i = 0; i < 199; i++) {
				store.append("app/steer-cut", [
					{ id: `r${i}`, role: "user", parts: [{ type: "text", text: `r${i}` }] },
				]);
			}
			const first = (await (
				await call("/api/app/conversations/steer-cut/messages")
			).json()) as Served & { olderCursor: string | null };
			expect(first.start).toBe(1);
			expect(first.messages).toHaveLength(201);
			expect(first.messages[0]?.id).toBe("u1");
			expect(first.messages[1]?.id).toBe("a1");
			expect(first.messages[1]?.parts[0]).toEqual({
				type: STEER_PART,
				id: "u1",
				data: expect.objectContaining({ messageId: "u1" }),
			});
			expect(first.olderCursor).not.toBeNull();
			const older = (await (
				await call(
					`/api/app/conversations/steer-cut/messages?before=${encodeURIComponent(first.olderCursor ?? "")}`,
				)
			).json()) as Served & { olderCursor: string | null };
			expect(older.start).toBe(0);
			expect(older.messages.map((m) => m.id)).toEqual(["u0"]);
			expect(older.olderCursor).toBeNull();
			const newestIds = new Set(first.messages.map((m) => m.id));
			expect(older.messages.some((m) => newestIds.has(m.id))).toBe(false);
		} finally {
			http.stop();
			store.close();
		}
	});

	for (const kind of ["aborted", "failed"] as const) {
		test(`a page cut between a steer and its ${kind} record pulls the steer in`, async () => {
			const { http, call, store } = setup({ token: APP_TOKEN_NAME });
			try {
				await postJson(call, "/api/app/conversations", { id: "steer-record-cut" });
				store.append("app/steer-record-cut", [
					{ id: "u0", role: "user", parts: [{ type: "text", text: "opener" }] },
				]);
				const steerSeq = store.append("app/steer-record-cut", [
					{ id: "u1", role: "user", parts: [{ type: "text", text: "steer me" }] },
				])[0]!;
				const record = unlandedProgressEvent("n", {
					kind,
					runId: "r-1",
					reply: {
						id: "a1",
						role: "assistant",
						parts: [
							{ type: "text", text: "one" },
							steerDisplayPart("u1", "2026-01-01T00:00:00.000Z"),
							{ type: "text", text: "two" },
						],
					},
				});
				store.append("app/steer-record-cut", [record], { anchorSeq: steerSeq });
				store.append(
					"app/steer-record-cut",
					Array.from({ length: 199 }, (_, i) => ({
						id: `r${i}`,
						role: "user" as const,
						parts: [{ type: "text" as const, text: `r${i}` }],
					})),
				);
				const first = (await (
					await call("/api/app/conversations/steer-record-cut/messages")
				).json()) as Served & { olderCursor: string | null };
				expect(first.start).toBe(1);
				expect(first.messages.slice(0, 2).map((m) => m.id)).toEqual(["u1", record.id]);
				const older = (await (
					await call(
						`/api/app/conversations/steer-record-cut/messages?before=${encodeURIComponent(first.olderCursor ?? "")}`,
					)
				).json()) as Served;
				expect(older.messages.map((m) => m.id)).toEqual(["u0"]);
			} finally {
				http.stop();
				store.close();
			}
		});
	}
});
