import { expect, test } from "bun:test";

import { makeAsks } from "./asks.ts";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import { runFence } from "./fence.ts";
import { openNotes } from "./notes.ts";
import { toMessage } from "./message.ts";
import { tmpDb } from "./testkit.ts";

const HOLDER = `
const { Database } = require("bun:sqlite");
const db = new Database(process.env.HELD_DB);
db.run("BEGIN IMMEDIATE");
process.stdout.write("held");
await Bun.sleep(150);
db.run("COMMIT");
`;

async function whileAnotherProcessWrites<T>(path: string, work: () => T): Promise<T> {
	const holder = Bun.spawn([process.execPath, "-e", HOLDER], { env: { ...process.env, HELD_DB: path }, stdout: "pipe" });
	const reader = holder.stdout.getReader();
	await reader.read();
	reader.releaseLock();
	try {
		return work();
	} finally {
		expect(await holder.exited).toBe(0);
	}
}

test("writes that read first wait for another writer instead of failing", async () => {
	const path = tmpDb();
	const store = openStore(path);
	const notes = openNotes(store);
	const asks = makeAsks(store.db, () => new Date("2026-12-24T00:00:00.000Z"));

	const chat = await whileAnotherProcessWrites(path, () => store.resolve(appAddress("held-chat"), "/w"));
	expect(await whileAnotherProcessWrites(path, () => store.append(chat.id, [toMessage({ id: "m1", role: "user", parts: [{ type: "text", text: "kept" }] })]))).toHaveLength(1);
	expect(await whileAnotherProcessWrites(path, () => runFence(store, (bump) => bump(chat.id), () => null).result)).toBeGreaterThan(0);
	await whileAnotherProcessWrites(path, () => notes.create({ title: "kept", body: "kept" }));
	const asked = await whileAnotherProcessWrites(path, () => asks.open({ conversationId: chat.id, question: "kept?" }));
	expect(asked).not.toHaveProperty("error");
});
