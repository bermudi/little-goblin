import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import { makeBotProposals } from "./bot-proposals.ts";
import { tmpDir } from "./testkit.ts";

function fixture(workspace = tmpDir("goblin-bot-proposals-"), database = "goblin.sqlite") {
	const store = openStore(join(workspace, database));
	const source = store.resolve(appAddress("proposal-source"), workspace);
	let at = "2026-11-28T01:02:03.000Z";
	const clock = () => new Date(at);
	const proposals = makeBotProposals(
		store.db,
		store.bots,
		store,
		() => workspace,
		() => ({ model: "zai/m", thinking: "medium" }),
		clock,
	);
	return { store, source, proposals, workspace, clock, setTime: (time: string) => { at = time; } };
}

function cleanup(f: ReturnType<typeof fixture>): void {
	f.store.close();
}

test("approval creates the bot, an empty main chat, and its folder; repeated approval settles", () => {
	const f = fixture();
	try {
		const proposal = f.proposals.propose({
			conversationId: f.source.id,
			name: "Stockroom",
			instructions: "Track stock.",
			model: null,
			thinking: null,
		});
		if (proposal === null) throw new Error("expected a proposal");
		expect(proposal.createdAt).toBe("2026-11-28T01:02:03.000Z");
		f.setTime("2026-11-29T01:02:03.000Z");
		const approved = f.proposals.approve(proposal.id);
		expect(approved.kind).toBe("approved");
		if (approved.kind !== "approved") return;
		expect(approved.proposal.decidedAt).toBe("2026-11-29T01:02:03.000Z");
		expect(approved.bot).toMatchObject({
			name: "Stockroom",
			instructions: "Track stock.",
			model: null,
			thinking: null,
			folder: join(f.workspace, "bots", String(proposal.id)),
			canMoveBack: false,
		});
		expect(f.store.bots.get(approved.bot.id)?.canMoveBack).toBe(false);
		expect(existsSync(approved.bot.folder!)).toBe(true);
		expect(typeof approved.bot.mainConversationId).toBe("string");
		expect(approved.bot.mainConversationId.startsWith("app/")).toBe(true);
		expect(f.store.bots.membership(approved.bot.mainConversationId)).toEqual({
			botId: approved.bot.id,
			mainOrdinal: 1,
		});
		expect(
			f.store.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE conversation_id = ?")
				.get(approved.bot.mainConversationId)?.n,
		).toBe(0);
		expect(f.store.get(approved.bot.mainConversationId)).toMatchObject({
			model: "zai/m",
			thinking: "medium",
			createdAt: "2026-11-29T01:02:03.000Z",
		});
		f.setTime("2026-11-30T01:02:03.000Z");
		expect(f.proposals.approve(proposal.id)).toMatchObject({
			kind: "settled", proposal: { decidedAt: "2026-11-29T01:02:03.000Z" },
		});
	} finally {
		cleanup(f);
	}
});

test("decline settles a proposal without creating a bot", () => {
	const f = fixture();
	try {
		const proposal = f.proposals.propose({
			conversationId: f.source.id,
			name: "Declined",
			instructions: "Do nothing.",
			model: null,
			thinking: null,
		});
		if (proposal === null) throw new Error("expected a proposal");
		f.setTime("2026-11-28T02:03:04.000Z");
		expect(f.proposals.decline(proposal.id)).toMatchObject({
			kind: "declined", proposal: { decidedAt: "2026-11-28T02:03:04.000Z" },
		});
		expect(f.proposals.get(proposal.id)?.state).toBe("declined");
		expect(f.store.bots.list()).toEqual([]);
	} finally {
		cleanup(f);
	}
});

test("restoring the database cannot reuse a previous bot's folder", () => {
	const f = fixture();
	const backup = "restored.sqlite";
	try {
		f.store.db.run("VACUUM INTO ?", [join(f.workspace, backup)]);
		const propose = (target: typeof f, name: string) => target.proposals.propose({
			conversationId: target.source.id, name, instructions: "", model: null, thinking: null,
		})!;
		const first = propose(f, "First");
		const approved = f.proposals.approve(first.id);
		if (approved.kind !== "approved" || approved.bot.folder === null) throw new Error("expected a bot folder");
		const oldMemory = join(approved.bot.folder, "MEMORY.md");
		writeFileSync(oldMemory, "Private to the first bot");
		const restored = fixture(f.workspace, backup);
		try {
			const second = propose(restored, "Second");
			expect(second.id).toBe(first.id);
			const newBot = restored.proposals.approve(second.id);
			if (newBot.kind !== "approved" || newBot.bot.folder === null) throw new Error("expected a new bot folder");
			expect(newBot.bot.folder).not.toBe(approved.bot.folder);
			expect(existsSync(join(newBot.bot.folder, "MEMORY.md"))).toBe(false);
			expect(readFileSync(oldMemory, "utf8")).toBe("Private to the first bot");
		} finally {
			cleanup(restored);
		}
	} finally {
		cleanup(f);
	}
});

test("a folder creation failure leaves proposal and bot state untouched", () => {
	const f = fixture();
	try {
		const proposal = f.proposals.propose({
			conversationId: f.source.id,
			name: "Blocked",
			instructions: "Stay safe.",
			model: null,
			thinking: null,
		});
		if (proposal === null) throw new Error("expected a proposal");
		const blockedPath = join(f.workspace, "not-a-directory");
		writeFileSync(blockedPath, "file");
		const blocked = makeBotProposals(
			f.store.db,
			f.store.bots,
			f.store,
			() => blockedPath,
			() => ({ model: "zai/m", thinking: "medium" }),
			f.clock,
		);
		expect(() => blocked.approve(proposal.id)).toThrow();
		expect(blocked.get(proposal.id)?.state).toBe("pending");
		expect(f.store.bots.list()).toEqual([]);
	} finally {
		cleanup(f);
	}
});
