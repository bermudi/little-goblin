import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { makeBotStore } from "./bots.ts";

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
