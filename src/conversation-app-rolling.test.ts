import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import type { Config } from "./config-schema.ts";
import { loadConfig, parseConfig, writeConfig } from "./config.ts";
import { appAddress } from "./conversation-address.ts";
import { commitConfigWithAppSettings, openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { tmpDb } from "./testkit.ts";

const config = {
	model: "zai/m",
	thinking: "medium",
	providers: {
		zai: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "zai" },
	},
} as unknown as Config;

function storeFixture() {
	return openStore(tmpDb("goblin-app-roll-store-"));
}

describe("app rolling store", () => {
	test("chain is newest-first and honours limit", () => {
		const store = storeFixture();
		const first = store.rollApp(config);
		const second = store.rollApp(config);
		const third = store.rollApp(config);
		expect(store.appRollChain(2).map((row) => row.id)).toEqual([third.id, second.id]);
		expect(store.appRollChain(50).map((row) => row.id)).toEqual([third.id, second.id, first.id]);
		store.close();
	});

	test("a later roll keeps the model and thinking picked on the roll before it", () => {
		const store = storeFixture();
		const first = store.rollApp(config);
		expect(store.readAppSettings(first.id, config)).toEqual({ model: "zai/m", thinking: "medium" });
		store.setMeta(first.id, { model: "zai/other", thinking: "low" });
		const second = store.rollApp(config);
		expect(store.readAppSettings(second.id, config)).toEqual({ model: "zai/other", thinking: "low" });
		expect(store.readAppSettings(first.id, config)).toEqual({ model: "zai/other", thinking: "low" });
		store.close();
	});

	test("app roll destination resolves only rolls to the newest extant roll", () => {
		const store = storeFixture();
		const first = store.rollApp(config);
		const middle = store.rollApp(config);
		const newest = store.rollApp(config);
		const ordinary = store.resolve(appAddress("ordinary-destination"), paths.workspace(), config);
		expect(store.appRollDestination(middle.id)).toBe(newest.id);
		expect(store.appRollDestination(newest.id)).toBe(newest.id);
		expect(store.appRollDestination(ordinary.id)).toBe(ordinary.id);
		expect(store.appRollDestination("dm:7:1")).toBe("dm:7:1");
		expect(store.appRollDestination("unknown")).toBe("unknown");
		store.deleteConversation(newest.id);
		expect(store.appRollDestination(first.id)).toBe(middle.id);
		store.close();
	});

	test("list excludes rolls and includes ordinary app conversations", () => {
		const store = storeFixture();
		const ordinary = store.resolve(appAddress("ordinary"), paths.workspace(), config);
		const rolling = store.rollApp(config);
		expect(store.listAppConversations().map((row) => row.id)).toContain(ordinary.id);
		expect(store.listAppConversations().map((row) => row.id)).not.toContain(rolling.id);
		store.close();
	});

	test("app conversation ids include ordinary chats and rolls", () => {
		const store = storeFixture();
		const ordinary = store.resolve(appAddress("ordinary-id"), paths.workspace(), config);
		const rolling = store.rollApp(config);
		expect(store.listAppConversationIds()).toEqual(
			expect.arrayContaining([ordinary.id, rolling.id]),
		);
		store.close();
	});

	test("provider removal moves a rolling conversation to the new app model", () => {
		const store = storeFixture();
		const rolling = store.rollApp(config);
		store.setMeta(rolling.id, { model: "zai/rolling", thinking: "medium" });
		const next = {
			...config,
			providers: {
				replacement: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "new" },
			},
			model: "replacement/chat",
		} as unknown as Config;
		let wrote = false;
		commitConfigWithAppSettings(store, config, next, {}, () => {
			wrote = true;
		});
		expect(wrote).toBe(true);
		expect(store.get(rolling.id)).toMatchObject({ model: "replacement/chat", thinking: "medium" });
		store.close();
	});

	test("a rename carries the model id and thinking along", () => {
		const store = storeFixture();
		const chat = store.resolve(appAddress("rename-carry"), paths.workspace(), config);
		store.setMeta(chat.id, { model: "zai/a/b", thinking: "high" });
		const next = {
			...config,
			providers: {
				primary: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "new" },
			},
			model: "primary/chat",
		} as unknown as Config;
		commitConfigWithAppSettings(store, config, next, { zai: "primary" }, () => {});
		expect(store.get(chat.id)).toMatchObject({ model: "primary/a/b", thinking: "high" });
		store.close();
	});

	test("chained renames resolve against the previous names", () => {
		const store = storeFixture();
		const prov = (auth: string) => ({
			kind: "openai-compatible",
			baseUrl: "https://example.com",
			auth,
		});
		const prev = {
			...config,
			providers: { a: prov("a"), b: prov("b") },
			model: "a/chat",
		} as unknown as Config;
		const onA = store.resolve(appAddress("chain-a"), paths.workspace(), prev);
		store.setMeta(onA.id, { model: "a/x", thinking: "low" });
		const onB = store.resolve(appAddress("chain-b"), paths.workspace(), prev);
		store.setMeta(onB.id, { model: "b/y", thinking: "low" });
		const next = {
			...config,
			providers: { c: prov("a"), a: prov("b") },
			model: "c/chat",
		} as unknown as Config;
		commitConfigWithAppSettings(store, prev, next, { a: "c", b: "a" }, () => {});
		expect(store.get(onA.id)?.model).toBe("c/x");
		expect(store.get(onB.id)?.model).toBe("a/y");
		store.close();
	});

	test("removal plus name reuse moves the removed service's chats to the default", () => {
		const store = storeFixture();
		const prov = (auth: string) => ({
			kind: "openai-compatible",
			baseUrl: "https://example.com",
			auth,
		});
		const prev = {
			...config,
			providers: { a: prov("a"), b: prov("b") },
			model: "a/chat",
		} as unknown as Config;
		const onA = store.resolve(appAddress("reuse-a"), paths.workspace(), prev);
		store.setMeta(onA.id, { model: "a/x", thinking: "low" });
		const onB = store.resolve(appAddress("reuse-b"), paths.workspace(), prev);
		store.setMeta(onB.id, { model: "b/y", thinking: "low" });
		const next = {
			...config,
			providers: { a: prov("b") },
			model: "a/default",
		} as unknown as Config;
		commitConfigWithAppSettings(store, prev, next, { b: "a" }, () => {});
		expect(store.get(onA.id)?.model).toBe("a/default");
		expect(store.get(onB.id)?.model).toBe("a/y");
		store.close();
	});

	const makeBot = (
		store: ReturnType<typeof storeFixture>,
		slug: string,
		model: string | null,
	) => {
		const chat = store.resolve(appAddress(slug), paths.workspace(), config);
		const converted = store.bots.convertSideChat(chat.id, slug, 1, () => false);
		if (!("bot" in converted)) throw new Error(`bot setup refused: ${converted.kind}`);
		if (model !== null) store.bots.patch(converted.bot.id, { model });
		return converted.bot.id;
	};

	test("bots follow a rename, null out on removal, and null stays null", () => {
		const store = storeFixture();
		const prov = (auth: string) => ({
			kind: "openai-compatible",
			baseUrl: "https://example.com",
			auth,
		});
		const prev = {
			...config,
			providers: { zai: prov("zai"), gone: prov("gone") },
			model: "zai/chat",
		} as unknown as Config;
		const renamedBot = makeBot(store, "bot-renamed", "zai/bot-r");
		const removedBot = makeBot(store, "bot-removed", "gone/bot-x");
		const nullBot = makeBot(store, "bot-null", null);
		const next = {
			...config,
			providers: { primary: prov("zai") },
			model: "primary/chat",
		} as unknown as Config;
		commitConfigWithAppSettings(store, prev, next, { zai: "primary" }, () => {});
		const byId = new Map(store.bots.list().map((b) => [b.id, b.model]));
		expect(byId.get(renamedBot)).toBe("primary/bot-r");
		expect(byId.get(removedBot)).toBeNull();
		expect(byId.get(nullBot)).toBeNull();
		store.close();
	});

	test("a write that fails after replacing the file keeps the moved chats", () => {
		const store = storeFixture();
		const prov = (auth: string) =>
			({ kind: "openai-compatible", baseUrl: "https://example.com", auth }) as const;
		const prev = parseConfig({ providers: { zai: prov("zai") }, model: "zai/chat", operators: [1] });
		const next = parseConfig({ providers: { primary: prov("zai") }, model: "primary/chat", operators: [1] });
		const chat = store.resolve(appAddress("landed-chat"), paths.workspace(), prev);
		commitConfigWithAppSettings(store, prev, next, { zai: "primary" }, () => {
			writeConfig(next);
			throw new Error("EIO: directory sync");
		});
		expect(loadConfig()?.model).toBe("primary/chat");
		expect(store.get(chat.id)?.model).toBe("primary/chat");
		store.close();
	});

	test("a failed write rolls chats and bots back", () => {
		const store = storeFixture();
		const prov = (auth: string) => ({
			kind: "openai-compatible",
			baseUrl: "https://example.com",
			auth,
		});
		const prev = {
			...config,
			providers: { zai: prov("zai"), gone: prov("gone") },
			model: "zai/chat",
		} as unknown as Config;
		const chat = store.resolve(appAddress("rollback-chat"), paths.workspace(), prev);
		store.setMeta(chat.id, { model: "gone/chat", thinking: "low" });
		const botId = makeBot(store, "bot-rollback", "gone/bot-x");
		const next = {
			...config,
			providers: { primary: prov("zai") },
			model: "primary/chat",
		} as unknown as Config;
		expect(() =>
			commitConfigWithAppSettings(store, prev, next, { zai: "primary" }, () => {
				throw new Error("disk full");
			}),
		).toThrow("disk full");
		expect(store.get(chat.id)).toMatchObject({ model: "gone/chat", thinking: "low" });
		expect(store.bots.list().find((b) => b.id === botId)?.model).toBe("gone/bot-x");
		store.close();
	});

	test("deleting current falls back; deleting all keeps the ordinal high-water", () => {
		const store = storeFixture();
		const first = store.rollApp(config);
		const second = store.rollApp(config);
		store.deleteConversation(second.id);
		expect(store.currentAppRoll()?.id).toBe(first.id);
		store.deleteConversation(first.id);
		expect(store.currentAppRoll()).toBeNull();
		const third = store.rollApp(config);
		expect(store.appRollChain(1)[0]?.id).toBe(third.id);
		expect(store.db.query<{ n: number }, []>("SELECT n FROM app_rolls").get()?.n).toBe(3);
		store.close();
	});

	test("chain skips a deleted middle roll", () => {
		const store = storeFixture();
		const first = store.rollApp(config);
		const middle = store.rollApp(config);
		const last = store.rollApp(config);
		store.deleteConversation(middle.id);
		expect(store.appRollChain(50).map((row) => row.id)).toEqual([last.id, first.id]);
		store.close();
	});

	test("list stays identical to a fresh connection across every mutation kind", () => {
		const dbPath = tmpDb("goblin-app-list-memo-");
		const store = openStore(dbPath);
		const freshList = () => {
			const fresh = openStore(dbPath);
			const out = fresh.listAppConversations();
			fresh.close();
			return out;
		};
		const same = () => expect(store.listAppConversations()).toEqual(freshList());
		try {
			const conv = store.resolve(appAddress("memo-1"), paths.workspace(), config);
			same();
			store.append(conv.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "one" }] }]);
			same();
			store.append(conv.id, [
				{ id: "a1", role: "assistant", parts: [{ type: "text", text: "reply" }] },
			]);
			same();
			store.listAppConversations();
			same();
			store.editUserMessage(conv.id, "u1", {
				id: "u1",
				role: "user",
				parts: [{ type: "text", text: "edited" }],
			});
			same();
			const branch = store.forkToApp(conv.id, "memo-branch", paths.workspace(), "branch title");
			same();
			const second = store.resolve(appAddress("memo-2"), paths.workspace(), config);
			store.append(second.id, [
				{ id: "u2", role: "user", parts: [{ type: "text", text: "two" }] },
			]);
			store.db.run("UPDATE events SET data = 'not json' WHERE conversation_id = ?", [second.id]);
			same();
			same();
			store.deleteConversation(branch.id);
			same();
			store.deleteConversation(second.id);
			store.deleteConversation(conv.id);
			same();
		} finally {
			store.close();
		}
	});
});

test("an earlier chat day is listed with its name, its last words, when they came, and whether it is shelved", async () => {
	const store = storeFixture();
	const day = store.rollApp(config);
	store.setMeta(day.id, { title: "## Friday **plans**" });
	store.append(day.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "book the table" }] }]);
	store.db.run("UPDATE events SET created_at = '2030-01-02T03:04:05.000Z'");
	store.setMeta(day.id, { archived: true });
	store.rollApp(config);
	const listed = store.appRollChain(5).find((row) => row.id === day.id);
	expect(listed).toMatchObject({
		title: "Friday plans",
		preview: "book the table",
		updatedAt: "2030-01-02T03:04:05.000Z",
	});
	expect(listed?.archivedAt).not.toBeNull();
	store.close();
});

test("a bot with no folder gets its own when its chat rolls", () => {
	const store = storeFixture();
	const side = store.forkToApp(store.rollApp(config).id, "side-one", "/w", "Garden", { model: "zai/m", thinking: "low" });
	store.db.run("INSERT INTO bots (id, name, created_at) VALUES ('garden', 'Garden', 0)");
	store.db.run("INSERT INTO bot_chats (conversation_id, bot_id, main_ordinal) VALUES (?, 'garden', 1)", [side.id]);
	expect(store.bots.get("garden")?.folder).toBeNull();
	const next = store.rollBotMain("garden", config);
	const folder = store.bots.get("garden")?.folder;
	expect(folder).toContain("garden");
	expect(statSync(folder ?? "").isDirectory()).toBe(true);
	expect(next.id).not.toBe(side.id);
	expect(store.readAppSettings(next.id, config)).toEqual({ model: "zai/m", thinking: "low" });
	store.close();
});
