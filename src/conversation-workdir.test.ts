import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appAddress } from "./conversation-address.ts";
import { conversationWorkdir } from "./conversation-workdir.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { tmpDb, useHome } from "./testkit.ts";

function botChat(folder: string, pinned: boolean) {
	const store = openStore(tmpDb("goblin-workdir-"));
	const chat = store.resolve(appAddress("shop"), paths.workspace(), { model: "zai/m", thinking: "low" });
	if (pinned) store.savePromptSnapshot(chat.id, "prompt", []);
	const converted = store.bots.convertSideChat(chat.id, "Shop", 1, () => false);
	if (!("bot" in converted)) throw new Error(`bot setup refused: ${converted.kind}`);
	store.bots.patch(converted.bot.id, { folder });
	return { store, chat };
}

describe("conversation working directory", () => {
	test("a chat that already sent its prompt keeps its directory when it becomes a bot", () => {
		const home = useHome();
		const folder = join(home, "shop");
		mkdirSync(folder);
		const pinned = botChat(folder, true);
		expect(conversationWorkdir(pinned.store, pinned.chat)).toBe(paths.workspace());
		pinned.store.close();
		const fresh = botChat(folder, false);
		expect(conversationWorkdir(fresh.store, fresh.chat)).toBe(folder);
		fresh.store.close();
	});

	test("a folder that is gone or is a file is refused by name", () => {
		const home = useHome();
		const file = join(home, "a-file");
		writeFileSync(file, "");
		for (const folder of [join(home, "gone"), file]) {
			const { store, chat } = botChat(folder, false);
			expect(() => conversationWorkdir(store, chat)).toThrow(`working directory is not available: ${folder}`);
			store.close();
		}
	});
});
