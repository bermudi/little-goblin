import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { makeAsks } from "../../asks.ts";
import { ensureConversationSchema } from "../../conversation-schema.ts";
import { askTool } from "./ask.ts";

test("ask tool opens, lists, closes within scope, and refuses missing or out-of-scope questions", async () => {
	const db = new Database(":memory:");
	ensureConversationSchema(db);
	db.query("INSERT INTO conversations (id, chat_id, cwd, created_at) VALUES (?, 0, '/tmp', ?)").run("app/one", "2026-01-01");
	db.query("INSERT INTO conversations (id, chat_id, cwd, created_at) VALUES (?, 0, '/tmp', ?)").run("app/two", "2026-01-01");
	const asks = makeAsks(db, () => new Date("2026-11-22T08:00:00.000Z"));
	const tool = askTool({ asks, conversationId: "app/one" });
	const run = (input: unknown) => tool.execute(input as never, { toolCallId: "ask-test" });
	const opened = await run({ action: "open", question: "When?", options: ["9", "11"] }) as { id: number };
	expect(opened.id).toBe(1);
	expect(await run({ action: "list" })).toMatchObject({
		questions: [{ id: 1, question: "When?", options: ["9", "11"], conversationId: "app/one" }],
	});
	expect(await run({ action: "close", id: 1 })).toEqual({ closed: true });
	expect(await run({ action: "close", id: 1 })).toEqual({ closed: false, note: "already closed" });
	const other = asks.open({ conversationId: "app/two", question: "Private" });
	if ("error" in other) throw new Error(other.error);
	expect(await run({ action: "close", id: other.id })).toEqual({ error: "question is outside this chat" });
	expect(await run({ action: "close", id: 99 })).toEqual({ error: "question not found" });
	expect(tool.description).toBe('Ask the operator a question that waits for an answer. The app shows it as a card in this chat: context as a quiet line, then the question, then up to four buttons if you give options, and a box for a typed answer. The operator may open the card days later and read nothing else, so the card must make sense alone, with no shorthand from your notes. context, at most 400 characters, says in one or two plain sentences what this is about and why the question comes now, such as what the operator said and when. question is one short question that names its subject without repeating the context. Each option is a button label of a few words, at most 80 characters, that says what happens if it is tapped; put any detail in context. The chat list marks the chat as needing the operator until the question is closed. A button tap or a typed answer sends "[ask] <question> → <answer>" as the operator\'s message and closes the question. The operator can also close it with "No answer needed"; you are told on your next turn in this chat. action "open" asks; "list" shows the open questions of this chat (in the Rolling chat, of every roll); "close" closes one by id — close a question once the operator has answered it in their own words. Only the app shows questions.');
	db.close();
});

test("open stores context and the legacy declaration keeps the old description without context", async () => {
	const db = new Database(":memory:");
	ensureConversationSchema(db);
	db.query("INSERT INTO conversations (id, chat_id, cwd, created_at) VALUES (?, 0, '/tmp', ?)").run("app/one", "2026-01-01");
	const asks = makeAsks(db, () => new Date("2026-11-22T08:00:00.000Z"));
	const tool = askTool({ asks, conversationId: "app/one" });
	const opened = await tool.execute(
		{ action: "open", question: "Which slot?", context: "  You said Tuesday works best.  " },
		{ toolCallId: "ask-test" },
	) as { id: number };
	expect(await tool.execute({ action: "list" }, { toolCallId: "ask-test" })).toMatchObject({
		questions: [{ id: opened.id, question: "Which slot?", context: "You said Tuesday works best." }],
	});
	const legacy = askTool({ asks, conversationId: "app/one", legacyDeclaration: true });
	expect(legacy.description).toBe('Ask the operator a question that waits for an answer. The app shows it as a card in this chat, with up to four buttons if you give options, and marks the chat in the chat list as needing the operator until the question is closed. A button tap sends "[ask] <question> → <label>" as the operator\'s message and closes the question; the operator can also close it with "No answer needed". action "open" asks; "list" shows the open questions of this chat (in the Rolling chat, of every roll); "close" closes one by id — close a question once the operator has answered it in their own words. Only the app shows questions.');
	expect(legacy.description).not.toBe(tool.description);
	expect(legacy.input.safeParse({ action: "open", question: "Q", context: "x" }).success).toBe(false);
	expect(tool.input.safeParse({ action: "open", question: "Q", context: "x" }).success).toBe(true);
	expect(tool.input.safeParse({ action: "open", question: "Q" }).success).toBe(true);
	db.close();
});

test("closing a question only the operator may close says so, not that it is in another chat", async () => {
	const db = new Database(":memory:");
	ensureConversationSchema(db);
	db.query("INSERT INTO conversations (id, chat_id, cwd, created_at) VALUES (?, 0, '/tmp', ?)").run("app/one", "2026-01-01");
	const asks = makeAsks(db, () => new Date("2026-11-22T08:00:00.000Z"));
	const tool = askTool({ asks, conversationId: "app/one" });
	const required = asks.openRequired({ conversationId: "app/one", question: "What should the bot do next?" });
	expect(await tool.execute({ action: "close", id: required.id }, { toolCallId: "ask-test" })).toEqual({
		error: "only the operator can close this question, from its card",
	});
	db.close();
});

test("opening needs a question and closing needs an id", () => {
	const input = askTool({ asks: {} as never, conversationId: "app/one" }).input;
	expect(input.safeParse({ action: "open" }).success).toBe(false);
	expect(input.safeParse({ action: "close" }).success).toBe(false);
	expect(input.safeParse({ action: "list" }).success).toBe(true);
});
