import { expect, test } from "bun:test";
import { HindsightClient } from "../../../../src/memory/hindsight.ts";
import { makeFakeHindsight } from "./fake-hindsight.ts";

function clientFor(fake: ReturnType<typeof makeFakeHindsight>) {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.fetch(req) });
	return { server, client: new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "verify" }) };
}

test("the real Hindsight client can save, list, read and delete a document against the fake", async () => {
	const fake = makeFakeHindsight("verify");
	const { server, client } = clientFor(fake);
	try {
		await client.submit({
			id: "exchange-1",
			content: "Operator: tea\nGoblin: ok",
			timestamp: new Date().toISOString(),
			conversationId: "app/c1",
			sourceIds: ["1"],
		}, crypto.randomUUID());
		const list = await client.listDocuments({ limit: 10, offset: 0 });
		expect(list.items.map((item) => item.id)).toEqual(["exchange-1"]);
		expect(list.items[0]?.document_metadata?.conversation_id).toBe("app/c1");
		expect((await client.getDocument("exchange-1"))?.original_text).toContain("tea");
		expect((await client.listMemories({ documentId: "exchange-1", limit: 10, offset: 0 })).total).toBe(1);
		expect((await client.recall("tea")).length).toBe(1);
		await client.deleteDocument("exchange-1");
		expect((await client.listDocuments({ limit: 10, offset: 0 })).total).toBe(0);
	} finally {
		await server.stop(true);
	}
});

test("the document list filters by id, as Hindsight does, not by text", async () => {
	const fake = makeFakeHindsight("verify");
	const { server, client } = clientFor(fake);
	try {
		await client.submit({ id: "exchange/app/c3/1/a", content: "tea", timestamp: new Date().toISOString(), conversationId: "app/c3", sourceIds: ["1"] }, crypto.randomUUID());
		expect((await client.listDocuments({ q: "exchange/", limit: 10, offset: 0 })).total).toBe(1);
		expect((await client.listDocuments({ q: "tea", limit: 10, offset: 0 })).total).toBe(0);
	} finally {
		await server.stop(true);
	}
});

test("a save made while the fixture is failing is refused with that status, and works again after", async () => {
	const fake = makeFakeHindsight("verify");
	const { server, client } = clientFor(fake);
	const doc = { id: "exchange-2", content: "x", timestamp: new Date().toISOString(), conversationId: "app/c2", sourceIds: ["1"] };
	try {
		await fetch(`http://127.0.0.1:${server.port}/fixture/fail?status=401`, { method: "POST" });
		await expect(client.submit(doc, crypto.randomUUID())).rejects.toMatchObject({ kind: "http", status: 401 });
		await fetch(`http://127.0.0.1:${server.port}/fixture/ok`, { method: "POST" });
		await client.submit(doc, crypto.randomUUID());
		expect(fake.docs.size).toBe(1);
	} finally {
		await server.stop(true);
	}
});
