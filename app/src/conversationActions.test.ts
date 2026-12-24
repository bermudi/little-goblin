import { afterEach, expect, test } from "bun:test";
import { conversationActions } from "./conversationActions.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

type Conversation = Parameters<typeof conversationActions>[0];

const chat = (over: Partial<Conversation> = {}): Conversation => ({
	id: "app/chat-1",
	title: null,
	preview: "Where did we leave the invoices?",
	archivedAt: null,
	pinnedAt: null,
	...over,
} as Conversation);

function actions(conv: Conversation, status = 200) {
	const sent: unknown[] = [];
	const done: string[] = [];
	const errors: string[] = [];
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(JSON.parse(String(init?.body)));
		return Response.json(status === 200 ? { ok: true } : { error: "database is locked" }, { status });
	}) as typeof fetch;
	const run = conversationActions(conv, {
		token: null,
		onToggleArchived: (id, archived) => done.push(`archived ${id} ${archived}`),
		onTogglePinned: (id, pinned) => done.push(`pinned ${id} ${pinned}`),
		onDelete: (gone) => done.push(`delete ${gone.id}`),
		onError: (message) => errors.push(message),
	});
	return { run, sent, done, errors };
}

test.each([
	[chat(), true],
	[chat({ archivedAt: "2026-12-01T00:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" }), false],
])("archive and pin each flip what the chat has now", async (conv, value) => {
	const { run, sent, done } = actions(conv);
	await run.toggleArchived();
	await run.togglePinned();
	expect(sent).toEqual([{ archived: value }, { pinned: value }]);
	expect(done).toEqual([`archived app/chat-1 ${value}`, `pinned app/chat-1 ${value}`]);
});

test("a refused change names the chat and leaves it as it was", async () => {
	const { run, done, errors } = actions(chat(), 500);
	await run.toggleArchived();
	await run.togglePinned();
	expect(done).toEqual([]);
	expect(errors).toEqual([
		'Couldn\'t archive "Where did we leave the invoices?": database is locked',
		'Couldn\'t pin "Where did we leave the invoices?": database is locked',
	]);
});
