import { expect, test } from "bun:test";
import { mailboxHash, type MailboxMessage, type MailboxReader } from "../../mailbox.ts";
import { mailboxTool } from "./mailbox.ts";

test("a search ref cannot read a new account with the same UIDVALIDITY and UID", async () => {
	let opened = 0;
	let reads = 0;
	const account = (address: string): MailboxReader => ({
		id: mailboxHash(address), address,
		async open() {
			opened++;
			const message: MailboxMessage = {
				uid: 7, identity: mailboxHash(address), arrivedAt: "2026-01-01T12:00:00Z",
				from: "sender@example.test", to: address, cc: "", subject: "Fixture", date: "",
			};
			const { promise: closed, resolve: close } = Promise.withResolvers<void>();
			return {
				validity: "101", uidNext: 8, closed, close,
				async uids() { return [message.uid]; },
				async headers() { return [message]; },
				async read() { reads++; return { headers: message, text: `mail for ${address}` }; },
			};
		},
	});
	let reader = account("old@example.test");
	const tool = mailboxTool({
		reader: () => reader, conversationId: "app/mail-test",
		async addWatch() { throw new Error("unexpected watch"); },
		async requestDraft() { throw new Error("unexpected draft"); },
		async withdrawDraft() { throw new Error("unexpected cancel"); },
		waitingDrafts() { throw new Error("unexpected waiting"); },
	});
	const search = async () => {
		const result = await tool.execute({ action: "search" }, { toolCallId: "search" });
		if (!("text" in result) || typeof result.text !== "string") throw new Error("expected search results");
		const match = /"id": "([^"]+)"/.exec(result.text)?.[1];
		if (match === undefined) throw new Error("expected message ref");
		return match;
	};
	const read = (id: string) => tool.execute({ action: "read", id }, { toolCallId: "read" });
	const oldRef = await search();
	expect(await read(oldRef)).toMatchObject({ text: expect.stringContaining("mail for old@example.test") });
	reader = account("new@example.test");
	expect(await read(oldRef)).toEqual({ error: expect.stringContaining("search again") });
	expect(await read("101:7")).toEqual({ error: expect.stringContaining("search again") });
	expect(opened).toBe(2);
	expect(reads).toBe(1);
	expect(await read(await search())).toMatchObject({ text: expect.stringContaining("mail for new@example.test") });
});

test("draft and cancel use this chat's address", async () => {
	const seen: unknown[] = [];
	const tool = mailboxTool({
		reader: () => ({ id: mailboxHash("a"), address: "a@example.test", async open() { throw new Error("unexpected open"); } }),
		conversationId: "app/mail-test",
		async addWatch() { throw new Error("unexpected watch"); },
		async requestDraft(input, address) {
			seen.push([input, address]);
			return { queued: 8, status: "awaiting operator approval" };
		},
		async withdrawDraft(id, route, address) {
			seen.push([id, route, address]);
			return { cancelled: id, status: "cancelled" };
		},
		waitingDrafts(route, address) {
			seen.push([route, address]);
			return { drafts: [] };
		},
	});
	const draft = { action: "draft" as const, to: ["b@example.test"], body: "Hello" };
	await tool.execute({ ...draft, replaces: 7 }, { toolCallId: "draft" });
	expect(seen).toEqual([[
		{ mailbox: true, to: draft.to, subject: "", body: "Hello", replaces: 7 },
		{ target: "app/mail-test" },
	]]);
	expect(await tool.execute({ ...draft, replaces: 0 }, { toolCallId: "bad" })).toEqual({ error: "invalid mailbox arguments" });
	expect(seen).toHaveLength(1);
	expect(await tool.execute({ action: "cancel" }, { toolCallId: "no-number" })).toEqual({ error: "cancel needs the draft number" });
	expect(await tool.execute({ action: "cancel", draft: 8 }, { toolCallId: "cancel" })).toMatchObject({ cancelled: 8 });
	expect(seen[1]).toEqual([8, "mailbox", { target: "app/mail-test" }]);
	expect(await tool.execute({ action: "waiting" }, { toolCallId: "waiting" })).toEqual({ drafts: [] });
	expect(seen[2]).toEqual(["mailbox", { target: "app/mail-test" }]);
});
