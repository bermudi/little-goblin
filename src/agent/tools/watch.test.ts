import { expect, test } from "bun:test";
import { openStore } from "../../conversation.ts";
import { tmpDb } from "../../testkit.ts";
import { makeWatches } from "../../watches.ts";
import { watchTool } from "./watch.ts";

const now = () => new Date("2026-12-21T17:00:00.000Z");

test("a list counts the reminders set in other chats without showing them", async () => {
	const store = openStore(tmpDb("goblin-watch-tool-"));
	const here = store.resolve({ kind: "dm", chatId: 15 }, "/tmp");
	const other = store.resolve({ kind: "dm", chatId: 16 }, "/tmp");
	const watches = makeWatches(store.db, now);
	const tool = watchTool({
		watches,
		conversationId: here.id,
		showThread: async () => null,
		readPr: async () => { throw new Error("offline"); },
		now,
	});
	const run = (input: unknown): Promise<unknown> =>
		(tool as unknown as { execute: (value: unknown) => Promise<unknown> }).execute(input);

	expect(await run({ action: "list" })).toEqual({ watches: [] });
	watches.add({ conversationId: other.id, reason: "private to the other chat", target: { kind: "time", at: "2026-12-22T15:00:00.000Z" }, baseline: { at: "2026-12-22T15:00:00.000Z" } });
	expect(await run({ action: "list" })).toEqual({ watches: [], set_in_other_chats: 1 });
	await run({ action: "add", at: "2026-12-22T09:00:00-06:00", reason: "Water the plants" });
	expect(await run({ action: "list" })).toMatchObject({ watches: [{ reason: "Water the plants" }], set_in_other_chats: 1 });
	store.close();
});
