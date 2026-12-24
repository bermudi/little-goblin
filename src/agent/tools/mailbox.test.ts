import { expect, test } from "bun:test";
import { mailboxHash, type MailboxMessage, type MailboxReader } from "../../mailbox.ts";
import { mailboxTool } from "./mailbox.ts";
import { System1Error } from "../../system1.ts";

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

function inboxRig() {
	const account = { id: mailboxHash("rig"), address: "goblin@example.test" };
	const rig = {
		validity: "101",
		mails: [1, 2, 3, 4],
		closed: 0,
		filters: [] as unknown[],
		scored: [] as unknown[],
		afterRead: () => {},
		current: true,
	};
	const message = (uid: number): MailboxMessage => ({
		uid, identity: mailboxHash(String(uid)), arrivedAt: "2026-01-01T12:00:00Z",
		from: "sender@example.test", to: account.address, cc: "", subject: `Mail ${uid}`, date: "",
	});
	const reader: MailboxReader = {
		...account,
		async open() {
			return {
				validity: rig.validity, uidNext: 5, closed: new Promise<void>(() => {}),
				close: () => { rig.closed += 1; },
				async uids(filter) { rig.filters.push(filter); return rig.mails; },
				async headers(uids) { return uids.map(message); },
				async read(uid) {
					rig.afterRead();
					return rig.mails.includes(uid) ? { headers: message(uid), text: "body text" } : null;
				},
			};
		},
	};
	const tool = mailboxTool({
		reader: () => rig.current ? reader : { ...reader },
		conversationId: "app/mail-test",
		async addWatch() { throw new Error("unexpected watch"); },
		async requestDraft(input) {
			rig.scored.push(input);
			return { queued: 1, status: "awaiting operator approval" };
		},
		async withdrawDraft() { throw new Error("unexpected cancel"); },
		waitingDrafts() { throw new Error("unexpected waiting"); },
		gate: { decide: async (...args: unknown[]) => { rig.scored.push(args); throw new System1Error("transport"); } },
	});
	const run = (input: Parameters<typeof tool.execute>[0]) => tool.execute(input, { toolCallId: "t" });
	const ref = (uid: number) => `${account.id}:101:${uid}`;
	return { rig, run, ref };
}

const textOf = (result: unknown) => (result as { text?: string }).text ?? "";

test("a search lists the newest matches first, scored and fenced, and closes the inbox", async () => {
	const { rig, run, ref } = inboxRig();
	const found = textOf(await run({ action: "search", filter: { from: "sender" }, limit: 2 }));
	expect([...found.matchAll(/"subject": "([^"]+)"/g)].map((match) => match[1])).toEqual(["Mail 4", "Mail 3"]);
	expect(found).toContain(ref(4));
	expect(rig.filters).toEqual([{ from: "sender" }]);
	expect(rig.scored).toHaveLength(1);
	expect(rig.closed).toBe(1);
});

test("a read refuses a message id from before an inbox reset, a gone message and a changed account", async () => {
	const { rig, run, ref } = inboxRig();
	expect(textOf(await run({ action: "read", id: ref(2) }))).toContain("body text");
	expect(await run({ action: "read", id: ref(9) })).toEqual({ error: "message not found in INBOX" });
	rig.validity = "102";
	expect(await run({ action: "read", id: ref(2) })).toEqual({ error: "message id is stale or invalid; search again" });
	rig.validity = "101";
	rig.afterRead = () => { rig.current = false; };
	expect(await run({ action: "read", id: ref(2) })).toEqual({ error: "mailbox read was cancelled or the account changed" });
});

test("a draft keeps its copies, and a draft or watch with a part missing is refused", async () => {
	const { rig, run } = inboxRig();
	expect(await run({ action: "draft", to: ["ana@example.test"] })).toEqual({ error: "draft needs to and body" });
	expect(await run({ action: "watch", filter: {} })).toEqual({ error: "watch needs a reason" });
	await run({ action: "draft", to: ["ana@example.test"], cc: ["ben@example.test"], body: "Hi" });
	expect(rig.scored).toEqual([expect.objectContaining({ cc: ["ben@example.test"] })]);
});

test("with no mailbox set up the tool says so", async () => {
	const tool = mailboxTool({
		reader: () => null, conversationId: "app/mail-test",
		async addWatch() { throw new Error("unexpected watch"); },
		async requestDraft() { throw new Error("unexpected draft"); },
		async withdrawDraft() { throw new Error("unexpected cancel"); },
		waitingDrafts() { throw new Error("unexpected waiting"); },
	});
	expect(await tool.execute({ action: "search" }, { toolCallId: "t" })).toEqual({ error: "the dedicated mailbox is not configured" });
});
