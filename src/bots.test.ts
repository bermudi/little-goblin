import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { makeBotStore } from "./bots.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { tmpDb } from "./testkit.ts";

function fakeDb(sideConversationIds: string): Database {
	const row = {
		id: "b1",
		name: "Bot One",
		instructions: "",
		folder: null,
		model: null,
		thinking: null,
		mainConversationId: "c1",
		sideConversationIds,
		canMoveBack: 0,
	};
	const stmt = {
		get: () => row,
		all: () => [row],
		run: () => ({ changes: 1 }),
	};
	return {
		query: () => stmt,
		transaction: (fn: (...args: never[]) => unknown) => fn,
		run: () => ({}),
	} as unknown as Database;
}

describe("bot row decoding", () => {
	test("a JSON array of ids decodes to the bot shape", () => {
		const store = makeBotStore(fakeDb('["c2","c3"]'));
		expect(store.get("b1")?.sideConversationIds).toEqual(["c2", "c3"]);
	});

	test("a non-array sideConversationIds value throws naming the column", () => {
		const store = makeBotStore(fakeDb('"not-an-array"'));
		expect(() => store.get("b1")).toThrow(/bots\.sideConversationIds/);
	});

	test("invalid JSON throws naming the column", () => {
		const store = makeBotStore(fakeDb("not json"));
		expect(() => store.get("b1")).toThrow(/bots\.sideConversationIds: invalid JSON/);
	});
});

describe("bot names", () => {
	const defaults = { model: "zai/m", thinking: "medium" as const };
	const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
	test("create refuses a trimmed or case-insensitive duplicate and Little Goblin; a removed bot frees its name", () => {
		const store = openStore(tmpDb("goblin-bot-names-"));
		try {
			const bot = store.bots.create({
				id: id(1), name: "Desk", instructions: "", folder: "/tmp/desk", model: null, thinking: null, createdAt: new Date(),
			}, defaults);
			for (const name of [" desk ", "DESK", "Little Goblin", " little goblin "]) {
				expect(() => store.bots.create({
					id: id(2), name, instructions: "", folder: "/tmp/other", model: null, thinking: null, createdAt: new Date(),
				}, defaults)).toThrow("A bot with this name already exists");
			}
			expect(store.bots.patch(bot.id, { name: "DESK" })?.name).toBe("DESK");
			expect(store.bots.patch(bot.id, { instructions: "notes" })?.name).toBe("DESK");
			expect(store.bots.moveBack(bot.id, () => false).kind).toBe("moved");
			const reused = store.bots.create({
				id: id(3), name: "desk", instructions: "", folder: "/tmp/desk2", model: null, thinking: null, createdAt: new Date(),
			}, defaults);
			expect(reused.name).toBe("desk");
		} finally {
			store.close();
		}
	});

	test("a name in capitals is taken even when its letters change with the case", () => {
		const store = openStore(tmpDb("goblin-bot-names-"));
		try {
			const make = (n: number, name: string) => store.bots.create({
				id: id(n), name, instructions: "", folder: `/tmp/street${n}`, model: null, thinking: null, createdAt: new Date(),
			}, defaults);
			make(1, "Straße");
			expect(() => make(2, "STRASSE")).toThrow("A bot with this name already exists");
		} finally {
			store.close();
		}
	});

	test("existing duplicate bots still open and can save other settings or their own name", () => {
		const path = tmpDb("goblin-bot-doubles-");
		const store = openStore(path);
		const first = store.bots.create({
			id: id(4), name: "Desk", instructions: "", folder: "/tmp/desk", model: null, thinking: null, createdAt: new Date(),
		}, defaults);
		const chat = store.resolve(appAddress("legacy-double"), "/tmp");
		store.db.run("INSERT INTO bots (id, name, created_at) VALUES (?, ?, ?)", [id(5), " desk ", 1]);
		store.db.run("INSERT INTO bot_chats (conversation_id, bot_id, main_ordinal) VALUES (?, ?, 1)", [chat.id, id(5)]);
		store.close();
		const reopened = openStore(path);
		try {
			expect(reopened.bots.list().map((bot) => bot.name).sort()).toEqual([" desk ", "Desk"]);
			expect(reopened.bots.patch(first.id, { instructions: "kept" })?.instructions).toBe("kept");
			expect(reopened.bots.patch(first.id, { name: "DESK" })?.name).toBe("DESK");
			expect(reopened.bots.patch(id(5), { folder: "/tmp/other" })?.folder).toBe("/tmp/other");
			expect(() => reopened.bots.patch(first.id, { name: "Another" })).not.toThrow();
		} finally {
			reopened.close();
		}
	});
});
