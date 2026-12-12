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
