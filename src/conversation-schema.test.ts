import { expect, test } from "bun:test";
import { openStore } from "./conversation.ts";
import { openSources } from "./sources.ts";
import { tmpDb } from "./testkit.ts";

test("history from before trust and memory tracking is neither trusted nor remembered", () => {
	const path = tmpDb("goblin-old-db-");
	const before = openStore(path);
	const chat = before.resolve({ kind: "dm", chatId: 1 }, "/w");
	before.append(chat.id, [{ id: "m1", role: "user", parts: [{ type: "text", text: "old words" }] }]);
	before.db.run("ALTER TABLE conversations DROP COLUMN sources_tracked");
	before.db.run("ALTER TABLE events DROP COLUMN memory_eligible");
	before.close();
	const upgraded = openStore(path);
	expect(openSources(upgraded.db).historyTrusted(chat.id, 1)).toBe(false);
	expect(upgraded.memoryEligibility(chat.id).eligibleSeqs).toEqual(new Set());
	const fresh = upgraded.resolve({ kind: "dm", chatId: 2 }, "/w");
	expect(openSources(upgraded.db).historyTrusted(fresh.id, 1)).toBe(true);
	upgraded.close();
});
