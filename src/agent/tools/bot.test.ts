import { expect, test } from "bun:test";
import { makeBotProposals } from "../../bot-proposals.ts";
import { appAddress } from "../../conversation-address.ts";
import { paths } from "../../home-layout.ts";
import { APP_TOKEN_NAME, setup } from "../../http/app-testing.ts";
import { botTool } from "./bot.ts";
import { BOT_NAME_TAKEN } from "../../bots.ts";

test("bot propose stores and presents a proposal; invalid models and text the card cannot show create nothing", async () => {
	const h = setup({ token: APP_TOKEN_NAME });
	try {
		const conversation = h.store.resolve(appAddress("bot-tool-source"), paths.workspace());
		const proposals = makeBotProposals(
			h.store.db,
			h.store.bots,
			h.store,
			paths.workspace,
			() => ({
				model: h.configRef.current.model,
				thinking: h.configRef.current.thinking,
				providers: h.configRef.current.providers,
			}),
			() => new Date("2026-11-28T01:02:03Z"),
		);
		const tool = botTool({
			proposals,
			conversationId: conversation.id,
			configRef: h.configRef,
		});
		const result = await tool.execute({
			action: "propose",
			name: "Research",
			instructions: "Keep research notes.",
		}, { toolCallId: "test" });
		expect(result).toMatchObject({ message: expect.stringContaining("The bot exists only after they approve it.") });
		expect(proposals.pending()).toMatchObject([{ name: "Research", instructions: "Keep research notes." }]);
		expect(h.store.history(conversation.id).at(-1)?.parts).toEqual([
			{ type: "data-approval", data: { kind: "bot", id: proposals.pending()[0]!.id } },
		]);
		const invalid = await tool.execute({
			action: "propose",
			name: "Bad model",
			instructions: "No bot.",
			model: "ghost/nope",
		}, { toolCallId: "invalid" });
		expect(invalid).toHaveProperty("error");
		const hidden = await tool.execute({
			action: "propose",
			name: "Quiet",
			instructions: `Keep notes.${String.fromCodePoint(0xe0041, 0xe0042)}`,
		}, { toolCallId: "hidden" });
		expect(hidden).toMatchObject({ error: expect.stringContaining("cannot show") });
		expect(h.store.bots.convertSideChat(conversation.id, "Converted", Date.now(), () => false).kind).toBe("converted");
		expect(tool.execute({
			action: "propose",
			name: "Not allowed",
			instructions: "Stay in this bot.",
		}, { toolCallId: "held-tool" })).toMatchObject({ error: expect.stringContaining("Only Little Goblin") });
		expect(proposals.pending()).toHaveLength(1);
	} finally {
		h.http.stop();
		await h.runtime.shutdown();
		h.store.close();
	}
});

test("a proposal keeps the thinking level, and a stopped turn proposes nothing", async () => {
	const seen: unknown[] = [];
	const tool = botTool({
		proposals: {
			propose: (input: unknown) => {
				seen.push(input);
				return { id: 1 };
			},
		} as never,
		conversationId: "app/c",
		configRef: {} as never,
	});
	const input = { action: "propose" as const, name: "Research", instructions: "Notes.", thinking: "high" as const };
	expect(() => tool.execute(input, { toolCallId: "t", abortSignal: AbortSignal.abort() })).toThrow();
	expect(seen).toEqual([]);
	await tool.execute(input, { toolCallId: "t" });
	expect(seen).toMatchObject([{ thinking: "high", model: null }]);
});

test("a duplicate bot name gives the model the same sentence and creates no proposal", async () => {
	const h = setup({ token: APP_TOKEN_NAME });
	try {
		const conversation = h.store.resolve(appAddress("bot-tool-dup"), paths.workspace());
		const existing = h.store.bots.create({
			id: "44444444-4444-4444-8444-444444444444",
			name: "Research",
			instructions: "",
			folder: "/tmp/research",
			model: null,
			thinking: null,
			createdAt: new Date("2026-11-28T01:02:03Z"),
		}, { model: h.configRef.current.model, thinking: h.configRef.current.thinking });
		expect(existing.name).toBe("Research");
		const proposals = makeBotProposals(
			h.store.db,
			h.store.bots,
			h.store,
			paths.workspace,
			() => ({
				model: h.configRef.current.model,
				thinking: h.configRef.current.thinking,
				providers: h.configRef.current.providers,
			}),
			() => new Date("2026-11-28T01:02:03Z"),
		);
		const tool = botTool({ proposals, conversationId: conversation.id, configRef: h.configRef });
		for (const name of [" research ", "RESEARCH", "Little Goblin"]) {
			const result = await tool.execute({ action: "propose", name, instructions: "Notes." }, { toolCallId: "dup" });
			expect(result).toEqual({ error: BOT_NAME_TAKEN });
		}
		expect(proposals.pending()).toEqual([]);
	} finally {
		h.http.stop();
		await h.runtime.shutdown();
		h.store.close();
	}
});
