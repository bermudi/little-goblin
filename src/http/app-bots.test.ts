import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteTool } from "../agent/tools/note.ts";
import { makeBotProposals } from "../bot-proposals.ts";
import { paths } from "../home-layout.ts";
import { appAddress, appIdOf } from "../conversation-address.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "../note-owner.ts";
import { deferred, tmpDir, waitUntil } from "../testkit.ts";
import { seedLegacyProject, seedLegacyProjectBinding } from "../testkit/legacy-project.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { handleBotsRoute } from "./app-bots.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import type { AppBot, ChatNotePinsView } from "./app-wire.ts";

const jsonHeaders = { "content-type": "application/json" };

test("chat note pins lost on promotion stay removed after move back", async () => {
	const script = sdkScript();
	for (let i = 0; i < 3; i++) script.script({ kind: "reply", parts: [{ type: "text", text: "ok" }] });
	const { call, store, notes, runtime, http } = setup({ token: APP_TOKEN_NAME, scriptedModel: script });
	try {
		const chat = store.resolve(appAddress("pin-desk"), "/workshop");
		const path = "/api/app/conversations/pin-desk";
		const local = notes.create({ title: "Local reading list" });
		const global = notes.create({ title: "Global checklist" });
		notes.batch([{ id: global.id, stateRev: global.stateRev }], { action: "move", owner: { botId: null } });
		const pin = (noteId: string) => call(`${path}/note-pins`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ noteId, pinned: true }),
		});
		const pins = async () => {
			const list = await (await call(`${path}/note-pins`)).json() as ChatNotePinsView;
			return list.pins.map(({ id }) => id);
		};
		const turn = async (n: number, text: string) => {
			const response = await call("/api/app/chat", {
				method: "POST", headers: jsonHeaders, body: JSON.stringify({
					conversationId: chat.id,
					message: { id: `u${n}`, role: "user", parts: [{ type: "text", text }] },
				}),
			});
			expect(response.status).toBe(202);
			await waitUntil(() => store.history(chat.id).length === n * 2 && !runtime.busy(chat.id), "reply persisted");
			return script.requests().at(-1)!;
		};
		expect((await pin(local.id)).status).toBe(200);
		expect((await pin(global.id)).status).toBe(200);
		const first = await turn(1, "Before promotion");
		expect(first).toContain("Local reading list");
		expect(first).toContain("Global checklist");
		expect(first.match(/Note pinned\./g)).toHaveLength(2);
		const converted = await call(`${path}/convert-to-bot`, {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		expect(converted.status).toBe(201);
		const bot = (await converted.json()) as AppBot;
		expect(await pins()).toEqual([global.id]);
		expect((await call(`/api/app/bots/${bot.id}/move-back`, {
			method: "POST", headers: jsonHeaders, body: "{}",
		})).status).toBe(200);
		expect(await pins()).toEqual([global.id]);
		const second = await turn(2, "After move back");
		expect(second.match(/is no longer available/g)).toHaveLength(1);
		expect(second).toContain(`${local.id}\\" is no longer available`);
		expect(second.match(/Note pinned\./g)).toHaveLength(2);
		const third = await turn(3, "One more turn");
		expect(third.match(/is no longer available/g)).toHaveLength(1);
		expect(third.match(/Note pinned\./g)).toHaveLength(2);
		expect(await pins()).toEqual([global.id]);
		expect((await pin(local.id)).status).toBe(200);
		expect(await pins()).toEqual([global.id, local.id]);
	} finally {
		http.stop();
		await runtime.shutdown();
		store.close();
	}
});

test("converting a side chat keeps its transcript, prompt, and settings through retries", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const chat = store.resolve(appAddress("workshop"), "/workshop", { model: "zai/m", thinking: "high" });
		store.setMeta(chat.id, { title: "Workshop", pinned: true, memoryExcluded: true });
		store.append(chat.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "Set a date." }] }]);
		store.savePromptSnapshot(chat.id, "Frozen prompt\n", ["SOUL.md"]);
		const metadata = store.get(chat.id);
		const snapshot = store.promptSnapshot(chat.id);
		const historyPath = "/api/app/conversations/workshop/messages";
		const messages = await (await call(historyPath)).text();
		const path = "/api/app/conversations/workshop/convert-to-bot";
		const convert = (name: string) => call(path, {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({ name }),
		});
		const [first, second] = await Promise.all([convert(" Workshop "), convert(" Workshop ")]);
		expect([first.status, second.status].sort()).toEqual([200, 201]);
		const bot = (await first.json()) as AppBot;
		expect(bot).toEqual({
			id: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
			name: "Workshop",
			instructions: "",
			folder: null,
			model: null,
			thinking: null,
			mainConversationId: chat.id,
			sideConversationIds: [],
			canMoveBack: true,
		});
		expect(await second.json()).toEqual(bot);
		const list = await call("/api/app/conversations");
		expect(await list.json()).toMatchObject({ bots: [bot] });
		expect(await (await call(historyPath)).text()).toBe(messages);
		expect(store.promptSnapshot(chat.id)).toEqual(snapshot);
		expect(store.get(chat.id)).toEqual(metadata);

		const project = seedLegacyProject(store.db, { name: "Old project" });
		expect((await call("/api/app/conversations/workshop", {
			method: "PATCH",
			headers: jsonHeaders,
			body: JSON.stringify({ projectId: project.id }),
		})).status).toBe(422);
		expect((await call("/api/app/conversations/workshop", {
			method: "PATCH",
			headers: jsonHeaders,
			body: JSON.stringify({ archived: true }),
		})).status).toBe(409);
		expect((await call("/api/app/conversations/workshop", { method: "DELETE" })).status).toBe(409);
		expect(await (await convert("Other name")).json()).toEqual(bot);

		const botPath = `/api/app/bots/${bot.id}`;
		const rename = await call(botPath, {
			method: "PATCH",
			headers: jsonHeaders,
			body: JSON.stringify({ name: " Repair desk " }),
		});
		expect(await rename.json()).toEqual({ ...bot, name: "Repair desk" });
		const undo = () => call(`${botPath}/move-back`, {
			method: "POST", headers: jsonHeaders, body: "{}",
		});
		const response = await undo();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ conversationId: chat.id });
		expect(store.bots.membership(chat.id)).toBeNull();
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({ bots: [] });
		expect(await (await call(historyPath)).text()).toBe(messages);
		expect(store.promptSnapshot(chat.id)).toEqual(snapshot);
		expect(store.get(chat.id)).toEqual(metadata);
		expect((await undo()).status).toBe(404);

		const convertedAgain = await convert("Workshop");
		expect(convertedAgain.status).toBe(201);
		expect(((await convertedAgain.json()) as AppBot).id).not.toBe(bot.id);
	} finally {
		http.stop();
		store.close();
	}
});

test("a bot's instructions and folder round-trip without a rename", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		store.resolve(appAddress("bot-settings"), "/workshop");
		const converted = await call("/api/app/conversations/bot-settings/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Workshop" }),
		});
		expect(converted.status).toBe(201);
		const bot = (await converted.json()) as AppBot;
		const update = (body: object) => call(`/api/app/bots/${bot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify(body),
		});
		expect((await update({ folder: "../relative" })).status).toBe(422);
		expect((await update({})).status).toBe(422);
		const patch = { instructions: "  Keep the inventory.\n", folder: "/workshop/bot" };
		const changed = await update(patch);
		expect(changed.status).toBe(200);
		expect(await changed.json()).toEqual({ ...bot, ...patch });
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({
			bots: [{ ...bot, ...patch }],
		});
		const cleared = await update({ folder: null });
		expect(cleared.status).toBe(200);
		expect(await cleared.json()).toEqual({ ...bot, instructions: patch.instructions });
	} finally {
		http.stop();
		store.close();
	}
});

test("bot model and thinking settings validate, list, and clear", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		store.resolve(appAddress("bot-model"), "/workshop");
		const converted = await call("/api/app/conversations/bot-model/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Model bot" }),
		});
		const bot = await converted.json() as AppBot;
		const patch = (body: object) => call(`/api/app/bots/${bot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify(body),
		});
		expect((await patch({ model: "zai/m", thinking: "high" })).status).toBe(200);
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({
			bots: [{ id: bot.id, model: "zai/m", thinking: "high" }],
		});
		expect((await patch({ model: "ghost/nope" })).status).toBe(422);
		expect(store.bots.get(bot.id)?.model).toBe("zai/m");
		expect((await patch({ thinking: "invalid" })).status).toBe(422);
		expect((await patch({ model: null, thinking: null })).status).toBe(200);
	} finally {
		http.stop();
		store.close();
	}
});

const botCarryFixture = async (fx: ReturnType<typeof setup>, slug: string) => {
	const { call, store, configRef } = fx;
	const first = store.resolve(appAddress(slug), "/workshop", configRef.current);
	store.append(first.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "topic" }] }]);
	const converted = await call(`/api/app/conversations/${slug}/convert-to-bot`, {
		method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: slug }),
	});
	expect(converted.status).toBe(201);
	const bot = (await converted.json()) as AppBot;
	const configOf = async (id: string) =>
		(await (await call(`/api/app/conversations/${id.slice("app/".length)}/config`)).json()) as {
			model: string;
			thinking: string;
		};
	const roll = async () => {
		const response = await call(`/api/app/bots/${bot.id}/roll`, { method: "POST" });
		expect(response.status).toBe(200);
		const body = await response.json() as { conversationId: string; rolled: boolean };
		expect(body.rolled).toBe(true);
		return body.conversationId;
	};
	const pick = async (body: object) => {
		const response = await call(`/api/app/conversations/${slug}/config`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
	};
	const saveBot = async (body: object) => {
		const response = await call(`/api/app/bots/${bot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
	};
	return { bot, first, configOf, roll, pick, saveBot };
};

test("a model picked in a bot main chat carries into the next conversation", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const { bot, configOf, roll, pick } = await botCarryFixture(fx, "bot-carry-picker");
		await pick({ model: "zai/other", thinking: "low" });
		expect(fx.store.bots.get(bot.id)?.model).toBeNull();
		const rolledId = await roll();
		expect(await configOf(rolledId)).toMatchObject({ model: "zai/other", thinking: "low" });
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("saving a model on the bot page also sets the latest main conversation", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const { first, configOf, roll, saveBot } = await botCarryFixture(fx, "bot-carry-page");
		await saveBot({ model: "zai/next", thinking: "high" });
		expect(await configOf(first.id)).toMatchObject({ model: "zai/next", thinking: "high" });
		const rolledId = await roll();
		expect(await configOf(rolledId)).toMatchObject({ model: "zai/next", thinking: "high" });
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("the last model change wins between the bot page and the in-chat picker", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const { configOf, roll, pick, saveBot } = await botCarryFixture(fx, "bot-carry-last-wins");
		await saveBot({ model: "zai/page", thinking: "high" });
		await pick({ model: "zai/picker", thinking: "low" });
		const rolledId = await roll();
		expect(await configOf(rolledId)).toMatchObject({ model: "zai/picker", thinking: "low" });
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("bot defaults seed only the first main conversation", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const seeded = fx.store.bots.create({
			id: "11111111-1111-4111-8111-111111111111",
			name: "Seeded",
			instructions: "",
			folder: "/workshop/seeded-bot",
			model: "zai/bot-default",
			thinking: "low",
			createdAt: new Date(),
		}, fx.configRef.current);
		expect(fx.store.readAppSettings(seeded.mainConversationId, fx.configRef.current)).toEqual({
			model: "zai/bot-default",
			thinking: "low",
		});
		const appSeeded = fx.store.bots.create({
			id: "22222222-2222-4222-8222-222222222222",
			name: "App seeded",
			instructions: "",
			folder: "/workshop/app-seeded-bot",
			model: null,
			thinking: null,
			createdAt: new Date(),
		}, fx.configRef.current);
		expect(fx.store.readAppSettings(appSeeded.mainConversationId, fx.configRef.current)).toEqual({
			model: fx.configRef.current.model,
			thinking: fx.configRef.current.thinking,
		});
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("clearing the bot page model sets the latest main conversation to the app default", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const { first, configOf, roll, pick, saveBot } = await botCarryFixture(fx, "bot-carry-clear");
		await pick({ model: "zai/other" });
		await saveBot({ model: null });
		expect(await configOf(first.id)).toMatchObject({ model: fx.configRef.current.model });
		const rolledId = await roll();
		expect(await configOf(rolledId)).toMatchObject({ model: fx.configRef.current.model });
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("bot memory returns null for an absent file and reads a present file", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	const root = mkdtempSync(join(tmpdir(), "goblin-bot-memory-"));
	try {
		store.resolve(appAddress("bot-memory"), "/workshop");
		const converted = await call("/api/app/conversations/bot-memory/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Memory bot" }),
		});
		const bot = await converted.json() as AppBot;
		const memory = () => call(`/api/app/bots/${bot.id}/memory`);
		expect(await (await memory()).json()).toEqual({ path: null, text: null });
		const update = await call(`/api/app/bots/${bot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ folder: root }),
		});
		expect(update.status).toBe(200);
		expect(await (await memory()).json()).toEqual({ path: join(root, "MEMORY.md"), text: null });
		writeFileSync(join(root, "MEMORY.md"), "Remember the stockroom.");
		expect(await (await memory()).json()).toEqual({
			path: join(root, "MEMORY.md"), text: "Remember the stockroom.",
		});
		writeFileSync(join(root, "MEMORY.md"), "x".repeat(70 * 1024));
		const truncated = await (await memory()).json() as { path: string; text: string };
		expect(Buffer.byteLength(truncated.text)).toBe(64 * 1024);
	} finally {
		http.stop();
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("bot memory refuses linked files and repository metadata", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		store.resolve(appAddress("bot-memory"), "/workshop");
		const response = await call("/api/app/conversations/bot-memory/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Memory bot" }),
		});
		const bot = await response.json() as AppBot;
		const isolated = tmpDir("goblin-bot-memory-boundary-");
		const sample = join(isolated, "sample.txt");
		writeFileSync(sample, "Synthetic data outside bot memory");
		const soft = join(isolated, "soft");
		const hard = join(isolated, "hard");
		const git = join(isolated, ".git");
		for (const folder of [soft, hard, git]) mkdirSync(folder);
		symlinkSync(sample, join(soft, "MEMORY.md"));
		linkSync(sample, join(hard, "MEMORY.md"));
		writeFileSync(join(git, "MEMORY.md"), "Synthetic repository metadata");
		for (const folder of [soft, hard, git]) {
			expect((await call(`/api/app/bots/${bot.id}`, {
				method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ folder }),
			})).status).toBe(200);
			const refused = await call(`/api/app/bots/${bot.id}/memory`);
			expect(refused.status).toBe(403);
			expect(await refused.json()).toEqual({ error: "Bot memory must be an ordinary MEMORY.md file." });
		}
	} finally {
		http.stop();
		store.close();
	}
});

test("move back checks current ownership after reading the request", async () => {
	const { call, store, appDeps, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const main = store.resolve(appAddress("desk"), "/workshop");
		store.append(main.id, [{ id: "u1", role: "user", parts: [{ type: "text", text: "Make a plan." }] }]);
		const converted = await call("/api/app/conversations/desk/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		expect(converted.status).toBe(201);
		const bot = (await converted.json()) as AppBot;
		const path = `/api/app/bots/${bot.id}/move-back`;
		const url = new URL(path, "http://localhost");
		const reading = deferred();
		const resume = deferred();
		const moving = handleBotsRoute(new Request(url.href, {
			method: "POST",
			headers: jsonHeaders,
			body: new ReadableStream<Uint8Array>({
				async pull(controller) {
					reading.resolve();
					await resume.promise;
					controller.enqueue(new TextEncoder().encode("{}"));
					controller.close();
				},
			}),
		}), url, appDeps);
		await reading.promise;
		const branch = await call("/api/app/conversations/desk/branch", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ messageId: "u1" }),
		});
		resume.resolve();
		expect(branch.status).toBe(201);
		const { id } = (await branch.json()) as { id: string };
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({
			bots: [{ ...bot, sideConversationIds: [id], canMoveBack: false }],
		});
		expect((await moving)?.status).toBe(409);
		expect(store.bots.membership(main.id)?.botId).toBe(bot.id);
	} finally {
		http.stop();
		store.close();
	}
});

test("a note created through the chat tool follows its bot and blocks move back", async () => {
	const { call, store, notes, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const chat = store.resolve(appAddress("desk"), "/workshop");
		const tool = noteTool({ notes, conversation: chat.id });
		const create = (title: string) => tool.execute({ action: "create", title, body: "" }, { toolCallId: title });
		expect(await create("Before conversion")).toMatchObject({ created: true });
		const converted = await call("/api/app/conversations/desk/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		expect(converted.status).toBe(201);
		const bot = (await converted.json()) as AppBot;
		expect(bot.canMoveBack).toBe(true);
		expect(await create("After conversion")).toMatchObject({ created: true });
		const [before] = notes.list({ q: "Before conversion" });
		const [after] = notes.list({ q: "After conversion" });
		const pinPath = "/api/app/conversations/desk/note-pins";
		const pin = await call(pinPath, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ noteId: after!.id, pinned: true }),
		});
		expect(pin.status).toBe(200);
		expect(await tool.execute({ action: "append", id: before!.id, text: "Added from Desk" }, { toolCallId: "append" }))
			.toEqual({ error: `note ${before!.id} belongs to another bot; this chat can't use it` });
		expect((await (await call(`/api/app/notes/${before!.id}/edits`)).json())).toMatchObject({ edits: [
			{ rev: 1, author: { botId: LITTLE_GOBLIN_NOTE_OWNER, name: "Little Goblin" } },
		] });
		expect((await (await call(`/api/app/notes/${after!.id}/edits`)).json())).toMatchObject({ edits: [
			{ rev: 1, author: { botId: bot.id, name: "Desk" } },
		] });

		const listed = await (await call("/api/app/notes")).json();
		expect(listed).toMatchObject({ notes: expect.arrayContaining([
			expect.objectContaining({ title: "Before conversion", botId: LITTLE_GOBLIN_NOTE_OWNER }),
			expect.objectContaining({ title: "After conversion", botId: bot.id }),
		]) });
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({
			bots: [{ ...bot, canMoveBack: false }],
		});
		const refused = await call(`/api/app/bots/${bot.id}/move-back`, {
			method: "POST", headers: jsonHeaders, body: "{}",
		});
		expect(refused.status).toBe(409);
		expect(await (await call(pinPath)).json()).toMatchObject({ pins: [{ id: after!.id }] });
		notes.batch([{ id: after!.id, stateRev: after!.stateRev }], { action: "move", owner: { botId: null } });
		const moved = await call(`/api/app/bots/${bot.id}/move-back`, {
			method: "POST", headers: jsonHeaders, body: "{}",
		});
		expect(moved.status).toBe(200);
		expect(await (await call(pinPath)).json()).toMatchObject({ pins: [{ id: after!.id, owner: "Global" }] });
	} finally {
		http.stop();
		store.close();
	}
});

test("saving a note card in a bot chat uses that chat's current owner", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const chat = store.resolve(appAddress("card"), "/workshop");
		const converted = await call("/api/app/conversations/card/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		expect(converted.status).toBe(201);
		const bot = (await converted.json()) as AppBot;
		const save = (conversation?: string) => call("/api/app/notes", {
			method: "POST", headers: jsonHeaders,
			body: JSON.stringify({ title: "Parts list", body: "A spool", conversation }),
		});
		const response = await save(chat.id);
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({ botId: bot.id, body: "A spool" });
		expect(await (await call("/api/app/conversations")).json()).toMatchObject({
			bots: [{ ...bot, canMoveBack: false }],
		});
		expect((await save("dm:1")).status).toBe(422);
		expect((await save("app/missing")).status).toBe(404);
		expect(await (await save()).json()).toMatchObject({ botId: LITTLE_GOBLIN_NOTE_OWNER });
	} finally {
		http.stop();
		store.close();
	}
});

test("conversion validates the source and rechecks eligibility after reading the request", async () => {
	const { call, store, configRef, appDeps, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const chat = store.resolve(appAddress("race"), "/workshop");
		const projectChat = store.resolve(appAddress("project-chat"), "/workshop");
		const project = seedLegacyProject(store.db, { name: "Workshop" });
		seedLegacyProjectBinding(store.db, projectChat.id, project.id);
		const rolling = store.rollApp(configRef.current);
		const body = JSON.stringify({ name: "Workshop" });
		const post = (id: string, name: string = body) => call(
			`/api/app/conversations/${appIdOf(id)}/convert-to-bot`,
			{ method: "POST", headers: jsonHeaders, body: name },
		);
		expect((await post(chat.id, JSON.stringify({ name: "   " }))).status).toBe(422);
		expect((await post("app/missing")).status).toBe(404);
		expect((await post(rolling.id)).status).toBe(409);
		expect((await post(projectChat.id)).status).toBe(409);

		const reading = deferred();
		const resume = deferred();
		const url = new URL("http://localhost/api/app/conversations/race/convert-to-bot");
		const conversion = handleBotsRoute(new Request(url.href, {
			method: "POST",
			headers: jsonHeaders,
			body: new ReadableStream<Uint8Array>({
				async pull(controller) {
					reading.resolve();
					await resume.promise;
					controller.enqueue(new TextEncoder().encode(body));
					controller.close();
				},
			}),
		}), url, appDeps);
		await reading.promise;
		const archived = await call("/api/app/conversations/race", {
			method: "PATCH",
			headers: jsonHeaders,
			body: JSON.stringify({ archived: true }),
		});
		resume.resolve();
		expect(archived.status).toBe(200);
		const result = await conversion;
		expect(result?.status).toBe(409);
		expect(await result?.json()).toEqual({ error: "Unarchive this chat before converting it." });
		expect(store.bots.membership(chat.id)).toBeNull();
	} finally {
		http.stop();
		store.close();
	}
});

test("a bot with a running reply cannot be converted or moved back", async () => {
	const gate = deferred<void>();
	const entered = deferred<void>();
	const script = sdkScript();
	script.script({ kind: "hold", parts: [{ type: "text", text: "working" }], gate: gate.promise, entered: () => entered.resolve() });
	const { call, store, runtime, http } = setup({ token: APP_TOKEN_NAME, scriptedModel: script });
	try {
		const chat = store.resolve(appAddress("busy-desk"), "/workshop");
		const convert = () => call("/api/app/conversations/busy-desk/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		await call("/api/app/chat", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({
				conversationId: chat.id, message: { id: "u1", role: "user", parts: [{ type: "text", text: "go" }] },
			}),
		});
		await entered.promise;
		expect((await convert()).status).toBe(409);
		expect(store.bots.membership(chat.id)).toBeNull();
		gate.resolve();
		await waitUntil(() => !runtime.busy(chat.id), "turn settles");
		const bot = (await (await convert()).json()) as AppBot;
		const hold = deferred<void>();
		const running = deferred<void>();
		script.script({ kind: "hold", parts: [{ type: "text", text: "more" }], gate: hold.promise, entered: () => running.resolve() });
		await call("/api/app/chat", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({
				conversationId: chat.id, message: { id: "u2", role: "user", parts: [{ type: "text", text: "again" }] },
			}),
		});
		await running.promise;
		const moveBack = () => call(`/api/app/bots/${bot.id}/move-back`, { method: "POST", headers: jsonHeaders, body: "{}" });
		const current = store.bots.mainId(bot.id)!;
		expect(current).toBe(chat.id);
		expect((await moveBack()).status).toBe(409);
		expect(store.bots.get(bot.id)).not.toBeNull();
		hold.resolve();
		await waitUntil(() => !runtime.busy(current), "second turn settles");
	} finally {
		gate.resolve();
		http.stop();
		await runtime.shutdown();
		store.close();
	}
});

test("a long memory file is cut without breaking a character and says so", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	const root = mkdtempSync(join(tmpdir(), "goblin-bot-memory-"));
	try {
		store.resolve(appAddress("long-memory"), "/workshop");
		const bot = await (await call("/api/app/conversations/long-memory/convert-to-bot", {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Memory bot" }),
		})).json() as AppBot;
		await call(`/api/app/bots/${bot.id}`, { method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ folder: root }) });
		writeFileSync(join(root, "MEMORY.md"), `${"x".repeat(64 * 1024 - 1)}é and more`);
		const read = await (await call(`/api/app/bots/${bot.id}/memory`)).json() as { text: string; truncated?: boolean };
		expect(read.truncated).toBe(true);
		expect(read.text).toBe("x".repeat(64 * 1024 - 1));
	} finally {
		http.stop();
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("clearing a bot's thinking returns its latest chat to the app level, within what the model offers", async () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const { first, configOf, saveBot } = await botCarryFixture(fx, "bot-thinking-reset");
		await saveBot({ thinking: "high" });
		await saveBot({ thinking: null });
		expect(await configOf(first.id)).toMatchObject({ thinking: fx.configRef.current.thinking });
		await saveBot({ model: "zai/glm-5.3", thinking: "xhigh" });
		expect(fx.store.readAppSettings(first.id, fx.configRef.current)).toEqual({ model: "zai/glm-5.3", thinking: "max" });
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("a new bot's chat starts on a thinking level its model offers", () => {
	const fx = setup({ token: APP_TOKEN_NAME });
	try {
		const bot = fx.store.bots.create({
			id: "33333333-3333-4333-8333-333333333333", name: "Clamped", instructions: "", folder: "/workshop/clamped",
			model: "zai/glm-5.3", thinking: "xhigh", createdAt: new Date(),
		}, fx.configRef.current);
		expect(fx.store.readAppSettings(bot.mainConversationId, fx.configRef.current).thinking).toBe("max");
	} finally {
		fx.http.stop();
		fx.store.close();
	}
});

test("a helper's own chat cannot become a bot", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const parent = store.resolve(appAddress("parent"), "/workshop");
		const child = store.resolveAgentChild(parent, "general", "task", { model: "zai/m", thinking: "low" }, "2026-11-24T00:00:00.000Z");
		const res = await call(`/api/app/conversations/${appIdOf(child.id)}/convert-to-bot`, {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Helper" }),
		});
		expect(res.status).toBe(409);
		expect(store.bots.membership(child.id)).toBeNull();
	} finally {
		http.stop();
		store.close();
	}
});

test("a bot that came from a proposal cannot be moved back", () => {
	const { store, configRef, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const source = store.resolve(appAddress("proposer"), "/workshop");
		const proposals = makeBotProposals(store.db, store.bots, store, paths.workspace, () => ({
			model: configRef.current.model, thinking: configRef.current.thinking, providers: configRef.current.providers,
		}), () => new Date("2026-11-28T01:02:03Z"));
		const proposal = proposals.propose({ conversationId: source.id, name: "Research", instructions: "Notes.", model: null, thinking: null });
		const outcome = proposals.approve(proposal!.id);
		if (outcome.kind !== "approved") throw new Error("expected approval");
		expect(store.bots.get(outcome.bot.id)?.canMoveBack).toBe(false);
	} finally {
		http.stop();
		store.close();
	}
});

test("a bot setting that is refused says which one and why in plain words", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const chat = store.resolve(appAddress("words-desk"), "/workshop");
		const converted = await call(`/api/app/conversations/${appIdOf(chat.id)}/convert-to-bot`, {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Desk" }),
		});
		const bot = (await converted.json()) as AppBot;
		const said = async (patch: unknown) => {
			const res = await call(`/api/app/bots/${bot.id}`, { method: "PATCH", headers: jsonHeaders, body: JSON.stringify(patch) });
			expect(res.status).toBe(422);
			return ((await res.json()) as { error: string }).error;
		};
		expect(await said({ name: "n".repeat(201) })).toBe("A bot name can be at most 200 characters.");
		expect(await said({ name: "   " })).toBe("A bot needs a name.");
		expect(await said({ instructions: "i".repeat(20_001) })).toBe("Instructions can be at most 20,000 characters.");
	} finally {
		http.stop();
	}
});

test("a bot name another active bot uses is refused with 409 in plain words", async () => {
	const { call, store, http } = setup({ token: APP_TOKEN_NAME });
	try {
		const first = store.resolve(appAddress("name-first"), "/workshop");
		const second = store.resolve(appAddress("name-second"), "/workshop");
		const convert = (chatId: string, name: string) => call(`/api/app/conversations/${appIdOf(chatId)}/convert-to-bot`, {
			method: "POST", headers: jsonHeaders, body: JSON.stringify({ name }),
		});
		const created = await convert(first.id, "Desk");
		expect(created.status).toBe(201);
		const bot = (await created.json()) as AppBot;
		for (const name of [" desk ", "DESK", "Little Goblin", " little goblin "]) {
			const refused = await convert(second.id, name);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({ error: "A bot with this name already exists" });
		}
		expect(store.bots.membership(second.id)).toBeNull();
		const rename = await call(`/api/app/bots/${bot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ name: "DESK" }),
		});
		expect(rename.status).toBe(200);
		expect(((await rename.json()) as AppBot).name).toBe("DESK");
		const other = await convert(second.id, "Other");
		expect(other.status).toBe(201);
		const otherBot = (await other.json()) as AppBot;
		const conflict = await call(`/api/app/bots/${otherBot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ name: " desk ", instructions: "changed" }),
		});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({ error: "A bot with this name already exists" });
		expect(store.bots.get(otherBot.id)).toMatchObject({ name: "Other", instructions: "" });
		const kept = await call(`/api/app/bots/${otherBot.id}`, {
			method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ instructions: "changed" }),
		});
		expect(kept.status).toBe(200);
		expect(store.bots.get(otherBot.id)?.instructions).toBe("changed");
	} finally {
		http.stop();
		store.close();
	}
});
