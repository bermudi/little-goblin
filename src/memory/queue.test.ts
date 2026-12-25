import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../message.ts";
import { type ConversationStore, openStore } from "../conversation.ts";
import { HindsightClient, type MemoryDocument } from "./hindsight.ts";
import { MemoryQueueWorker } from "./queue.ts";

const dirs: string[] = [];
const stores: ConversationStore[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop(true);
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function database(): string {
	const dir = mkdtempSync(join(tmpdir(), "goblin-memory-test-"));
	dirs.push(dir);
	return join(dir, "state.sqlite");
}
function storeAt(path: string): ConversationStore {
	const store = openStore(path);
	stores.push(store);
	store.resolve({ kind: "dm", chatId: 1 }, "/unused");
	return store;
}
function service(handler: (request: Request) => Response | Promise<Response>): HindsightClient {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	servers.push(server);
	return new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" });
}
const doc: MemoryDocument = {
	id: "exchange-1",
	conversationId: "dm:1",
	sourceIds: ["user-1", "assistant-1"],
	timestamp: "2026-09-22T10:00:00Z",
	content: "Operator: Quiet please.\nGoblin: Understood.",
};

test("screened queue payloads are revalidated before persistence", () => {
	const store = storeAt(database());
	const target = "f".repeat(64);
	expect(() =>
		store.memoryQueue.enqueue(target, {
			...doc,
			content: "password=x\n".repeat(80_000),
		}),
	).toThrow();
	expect(store.memoryQueue.counts(target).pending).toBe(0);
});
const reply: Message = {
	id: "assistant-1",
	role: "assistant",
	parts: [{ type: "text", text: "Understood." }],
};
function enqueue(store: ConversationStore, client: HindsightClient): string {
	store.append("dm:1", [reply], { memory: { target: client.target, document: doc } });
	const item = store.memoryQueue.next(client.target, Date.now());
	if (!item) throw new Error("expected pending memory");
	return item.operation_id;
}

test("history and retention commit together; invalid memory rolls history back", () => {
	const store = storeAt(database());
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	expect(() =>
		store.append("dm:1", [reply], {
			memory: { target: client.target, document: { ...doc, timestamp: "bad" } },
		}),
	).toThrow();
	expect(store.history("dm:1")).toEqual([]);
	expect(store.memoryQueue.next(client.target, Date.now())).toBeNull();
	const id = enqueue(store, client);
	expect(store.history("dm:1")).toEqual([reply]);
	expect(store.memoryQueue.get(id)?.document).toEqual(doc);
	expect(() =>
		store.append("dm:1", [reply], {
			memory: { target: client.target, document: { ...doc, content: "changed content" } },
		}),
	).toThrow("identity reused");
	expect(store.history("dm:1")).toHaveLength(1);
});

test("restart preserves operation identity; acknowledgement alone is not completion", async () => {
	let operationId = "";
	let remoteStatus = "processing";
	const client = service(async (request) => {
		if (request.method === "POST") {
			const body: unknown = await request.json();
			expect(body).toMatchObject({ operation_id: operationId, async: true });
			return Response.json({
				success: true,
				bank_id: "g",
				items_count: 1,
				async: true,
				operation_id: operationId,
			});
		}
		return Response.json({ operation_id: operationId, status: remoteStatus });
	});
	const path = database();
	let store = storeAt(path);
	operationId = enqueue(store, client);
	store.close();
	stores.splice(stores.indexOf(store), 1);
	store = storeAt(path);
	expect(store.memoryQueue.get(operationId)?.state).toBe("pending");
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	expect(store.memoryQueue.get(operationId)?.state).toBe("submitted");
	now += 5_000;
	await worker.tick();
	expect(store.memoryQueue.get(operationId)?.state).toBe("submitted");
	remoteStatus = "completed";
	now += 5_000;
	await worker.tick();
	expect(store.memoryQueue.get(operationId)?.state).toBe("completed");
	now += 10_000;
	expect(await worker.tick()).toBe(false);
});

test("submitted-but-not-terminal polls back off like the error branch", async () => {
	let opId = "";
	const client = service(async (request) => {
		if (request.method === "POST") {
			const body = (await request.json()) as { operation_id: string };
			opId = body.operation_id;
			return Response.json({
				success: true,
				bank_id: "g",
				items_count: 1,
				async: true,
				operation_id: opId,
			});
		}
		return Response.json({ operation_id: opId, status: "processing" });
	});
	const store = storeAt(database());
	const id = enqueue(store, client);
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	expect(store.memoryQueue.get(id)?.next_attempt).toBe(now + 1_000);
	expect(await worker.tick()).toBe(false);
	now += 1_000;
	await worker.tick();
	expect(store.memoryQueue.get(id)?.next_attempt).toBe(now + 2_000);
	now += 2_000;
	await worker.tick();
	expect(store.memoryQueue.get(id)?.next_attempt).toBe(now + 4_000);
	expect(store.memoryQueue.get(id)?.state).toBe("submitted");
});

test("lost acknowledgement retries the same operation with backoff; ticks never overlap", async () => {
	const received: unknown[] = [];
	let id = "";
	const client = service(async (request) => {
		received.push(await request.json());
		if (received.length === 1) return new Response("unavailable", { status: 503 });
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: id,
		});
	});
	const store = storeAt(database());
	id = enqueue(store, client);
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await Promise.all([worker.tick(), worker.tick()]);
	expect(received).toHaveLength(1);
	expect(store.memoryQueue.get(id)?.state).toBe("pending");
	expect(await worker.tick()).toBe(false);
	now += 1_000;
	await worker.tick();
	expect(received).toHaveLength(2);
	expect(received[0]).toEqual(received[1]);
	expect(store.memoryQueue.get(id)?.state).toBe("submitted");
});

test("destination changes cannot redirect queued personal content", async () => {
	let requests = 0;
	const client = service(() => {
		requests++;
		return Response.json({ results: [] });
	});
	const store = storeAt(database());
	const other = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "different" });
	const id = enqueue(store, other);
	const worker = new MemoryQueueWorker(store.memoryQueue, client);
	expect(await worker.tick()).toBe(false);
	expect(requests).toBe(0);
	expect(store.memoryQueue.get(id)?.state).toBe("pending");
});

test("worker outcome classification: transport failure vs advance (feeds the outage tracker)", async () => {
	const outcomes: { ok: boolean; transport: boolean }[] = [];
	const dead = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const deadStore = storeAt(database());
	const deadId = enqueue(deadStore, dead);
	const deadWorker = new MemoryQueueWorker(deadStore.memoryQueue, dead, Date.now, (o) =>
		outcomes.push({ ok: o.ok, transport: "transport" in o && o.transport }),
	);
	await deadWorker.tick();
	expect(outcomes).toEqual([{ ok: false, transport: true }]);
	expect(deadStore.memoryQueue.get(deadId)?.state).toBe("pending");

	let opId = "";
	const client = service(() =>
		Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: opId,
		}),
	);
	const store = storeAt(database());
	opId = enqueue(store, client);
	const worker = new MemoryQueueWorker(store.memoryQueue, client, Date.now, (o) =>
		outcomes.push({ ok: o.ok, transport: "transport" in o && o.transport }),
	);
	await worker.tick();
	expect(outcomes).toEqual([
		{ ok: false, transport: true },
		{ ok: true, transport: false },
	]);
});

test("excluding a topic purges only its pending rows", async () => {
	const client = service(() => Response.json({ results: [] }));
	const store = storeAt(database());
	const other = { ...doc, id: "exchange-2", conversationId: "dm:2" };
	const submittedId = store.memoryQueue.enqueue(client.target, {
		...doc,
		id: "exchange-submitted",
	});
	const submitted = store.memoryQueue.get(submittedId)!;
	store.memoryQueue.update(submitted, "submitted", 0, null);
	store.memoryQueue.enqueue(client.target, doc);
	store.memoryQueue.enqueue(client.target, other);
	expect(store.memoryQueue.cancelConversation("dm:1")).toBe(1);
	expect(store.memoryQueue.get(submittedId)?.state).toBe("submitted");
	expect(store.memoryQueue.next(client.target, Date.now())?.document.id).toBe("exchange-2");
});

test("a save withdrawn while it was being sent is not sent again after a crash", async () => {
	let posts = 0;
	const client = service((request) => {
		if (request.method === "POST") posts += 1;
		return Response.json({ operation_id: id, status: "not_found" });
	});
	const path = database();
	let store = storeAt(path);
	const id = enqueue(store, client);
	store.memoryQueue.beginInflight(id);
	expect(store.memoryQueue.cancelConversation("dm:1")).toBe(0);
	store.close();
	stores.splice(stores.indexOf(store), 1);
	store = storeAt(path);
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	now += 60_000;
	await worker.tick();
	expect(posts).toBe(0);
	expect(store.memoryQueue.get(id)?.state).toBe("dismissed");
});

test("an edit's purge drops only this conversation's exchanges at or after its cut", () => {
	const store = storeAt(database());
	const target = "f".repeat(64);
	const add = (id: string, conversationId = "dm:1") =>
		store.memoryQueue.enqueue(target, { ...doc, id, conversationId });
	add("exchange/dm:1/1/a1");
	add("exchange/dm:1/3/a3");
	add("exchange/dm:1/12/a12");
	add("exchange/dm:2/30/a30", "dm:2");
	// Not an exchange address this purge understands — the anchor cannot
	// be read, so it stays for the service's own bookkeeping to settle.
	add("recall/dm:1/3");
	expect(store.memoryQueue.cancelAnchoredFrom("dm:1", 3)).toBe(2);
	expect(store.memoryQueue.counts(target).pending).toBe(3);
});

test("pruned operations and permanent HTTP errors remain inspectable, not blindly replayed", async () => {
	let id = "";
	let responseMode = "submit";
	const client = service(() => {
		if (responseMode === "auth") return new Response("private upstream body", { status: 401 });
		if (responseMode === "missing") return Response.json({ operation_id: id, status: "not_found" });
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: id,
		});
	});
	const store = storeAt(database());
	id = enqueue(store, client);
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	responseMode = "missing";
	now += 5_000;
	await worker.tick();
	expect(store.memoryQueue.get(id)?.state).toBe("blocked");
	expect(store.memoryQueue.get(id)?.error).toContain("reconciliation");
	now += 5_000;
	expect(await worker.tick()).toBe(false);
	const second = { ...doc, id: "exchange-2" };
	const secondId = store.memoryQueue.enqueue(client.target, second);
	responseMode = "auth";
	await worker.tick();
	expect(store.memoryQueue.get(secondId)?.state).toBe("blocked");
	expect(store.memoryQueue.get(secondId)?.error).not.toContain("private");
});

test("cancelled work stays queued without incrementing retry state", async () => {
	let requests = 0;
	const client = service(() => {
		requests++;
		return Response.json({ results: [] });
	});
	const store = storeAt(database());
	const id = enqueue(store, client);
	const worker = new MemoryQueueWorker(store.memoryQueue, client);
	expect(await worker.tick(AbortSignal.abort())).toBe(false);
	expect(store.memoryQueue.get(id)?.attempts).toBe(0);
	expect(requests).toBe(0);
});

test("slow HTTP failures do not consume the backoff before it begins", async () => {
	let now = Date.now();
	let calls = 0;
	const client = service(() => {
		calls++;
		now += 30_000;
		return new Response("slow outage", { status: 503 });
	});
	const store = storeAt(database());
	const id = enqueue(store, client);
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	expect(store.memoryQueue.get(id)?.next_attempt).toBe(now + 1_000);
	expect(await worker.tick()).toBe(false);
	expect(calls).toBe(1);
	now += 1_000;
	await worker.tick();
	expect(calls).toBe(2);
});

test("due pending submissions outrank polling older submitted operations", () => {
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const store = storeAt(database());
	const firstId = store.memoryQueue.enqueue(client.target, doc);
	const first = store.memoryQueue.get(firstId);
	if (!first) throw new Error("expected queued memory");
	store.memoryQueue.update(first, "submitted", 0, null);
	const secondId = store.memoryQueue.enqueue(client.target, { ...doc, id: "exchange-2" });
	expect(store.memoryQueue.next(client.target, Date.now())?.operation_id).toBe(secondId);
});

test("retryBlocked mints a fresh operation id and the replay completes", async () => {
	let remoteStatus = "failed";
	const client = service(async (request) => {
		if (request.method === "POST") {
			const body = (await request.json()) as { operation_id?: unknown };
			const id = typeof body.operation_id === "string" ? body.operation_id : "";
			return Response.json({
				success: true,
				bank_id: "g",
				items_count: 1,
				async: true,
				operation_id: id,
			});
		}
		const id = new URL(request.url).pathname.split("/").pop() ?? "";
		return Response.json({ operation_id: id, status: remoteStatus });
	});
	const store = storeAt(database());
	const firstId = enqueue(store, client);
	let now = Date.now();
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	now += 5_000;
	await worker.tick();
	expect(store.memoryQueue.get(firstId)?.state).toBe("blocked");
	expect(store.memoryQueue.retryBlocked(client.target)).toBe(1);
	expect(store.memoryQueue.get(firstId)).toBeNull();
	const requeued = store.memoryQueue.next(client.target, now);
	if (!requeued) throw new Error("expected requeued memory");
	expect(requeued.document.id).toBe(doc.id);
	expect(requeued.operation_id).not.toBe(firstId);
	expect(requeued.state).toBe("pending");
	expect(requeued.attempts).toBe(0);
	expect(requeued.next_attempt).toBe(0);
	await worker.tick();
	now += 5_000;
	remoteStatus = "completed";
	await worker.tick();
	expect(store.memoryQueue.get(requeued.operation_id)?.state).toBe("completed");
	expect(store.memoryQueue.next(client.target, now + 5_000)).toBeNull();
});

test("dismissed rows stay for audit: never due, counted apart, forgotten with the document", () => {
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const store = storeAt(database());
	store.memoryQueue.enqueue(client.target, doc);
	store.memoryQueue.enqueue(client.target, { ...doc, id: "exchange-2" });
	const first = store.memoryQueue.next(client.target, Date.now());
	if (!first) throw new Error("expected queued memory");
	store.memoryQueue.update(first, "blocked", 0, "Hindsight http failure (HTTP 401)");
	expect(store.memoryQueue.dismissBlocked(client.target)).toBe(1);
	expect(store.memoryQueue.counts(client.target)).toEqual({
		pending: 1,
		submitted: 0,
		completed: 0,
		blocked: 0,
		dismissed: 1,
		deleting: 0,
	});
	expect(store.memoryQueue.next(client.target, Date.now())?.document.id).toBe("exchange-2");
	expect(store.memoryQueue.markDocumentDeleting(doc.id)).toBe(1);
	expect(store.memoryQueue.counts(client.target).deleting).toBe(1);
	expect(store.memoryQueue.confirmDeleted(doc.id, client.target)).toBe(1);
	expect(store.memoryQueue.counts(client.target).dismissed).toBe(0);
	expect(store.memoryQueue.counts(client.target).deleting).toBe(0);
});

test("parking a blocked document ends review surfaces but keeps the retry map", () => {
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const store = storeAt(database());
	const id = store.memoryQueue.enqueue(client.target, doc);
	const item = store.memoryQueue.get(id);
	if (!item) throw new Error("expected queued memory");
	store.memoryQueue.update(
		item,
		"blocked",
		0,
		"operation missing; operator reconciliation required",
	);
	expect(store.memoryQueue.markDocumentDeleting(doc.id)).toBe(1);
	expect(store.memoryQueue.get(id)?.state).toBe("deleting");
	expect(store.memoryQueue.next(client.target, Date.now())).toBeNull();
	expect(store.memoryQueue.blockedDetail(client.target)).toEqual([]);
	expect(store.memoryQueue.retryBlocked(client.target)).toBe(0);
	expect(store.memoryQueue.documentDestinations(doc.id)).toEqual([
		{ target: client.target, inflight: [] },
	]);
	expect(store.memoryQueue.confirmDeleted(doc.id, client.target)).toBe(1);
	expect(store.memoryQueue.get(id)).toBeNull();
	expect(store.memoryQueue.documentDestinations(doc.id)).toEqual([]);
});

test("noteBlocked latches once per document", () => {
	const store = storeAt(database());
	const queue = store.memoryQueue;
	expect(queue.noteBlocked("exchange/dm:1/1/a")).toBe(true);
	expect(queue.noteBlocked("exchange/dm:1/1/a")).toBe(false);
	expect(queue.noteBlocked("exchange/dm:1/1/a")).toBe(false);
	expect(queue.noteBlocked("exchange/dm:1/2/b")).toBe(true);
});

test("the one-notice latch survives a restart", () => {
	const path = database();
	expect(storeAt(path).memoryQueue.noteBlocked("exchange/dm:1/1/a")).toBe(true);
	expect(storeAt(path).memoryQueue.noteBlocked("exchange/dm:1/1/a")).toBe(false);
});

test("blockedDetail abbreviates documents and caps errors for chat surfaces", () => {
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const store = storeAt(database());
	const id = store.memoryQueue.enqueue(client.target, { ...doc, id: "exchange/dm:1/7/a7" });
	const item = store.memoryQueue.get(id);
	if (!item) throw new Error("expected queued memory");
	store.memoryQueue.update(item, "blocked", 0, "x".repeat(300));
	const detail = store.memoryQueue.blockedDetail(client.target);
	expect(detail).toHaveLength(1);
	expect(detail[0]?.document).toBe("a7");
	expect(detail[0]?.error?.length).toBe(120);
	expect(detail[0]?.attempts).toBe(1);
});

test("deletingCount spans every destination, separately from the current bank", () => {
	const current = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const old = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "previous" });
	const store = storeAt(database());
	store.memoryQueue.enqueue(current.target, { ...doc, id: "exchange-1" });
	store.memoryQueue.enqueue(old.target, { ...doc, id: "exchange-2" });
	expect(store.memoryQueue.deletingCount()).toBe(0);
	store.memoryQueue.markDocumentDeleting("exchange-2");
	expect(store.memoryQueue.counts(current.target).deleting).toBe(0);
	expect(store.memoryQueue.deletingCount()).toBe(1);
	store.memoryQueue.markDocumentDeleting("exchange-1");
	expect(store.memoryQueue.deletingCount()).toBe(2);
	store.memoryQueue.confirmDeleted("exchange-2", old.target);
	expect(store.memoryQueue.deletingCount()).toBe(1);
});

test("a cancel during an in-flight submit keeps the accepted row tracked", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let onWire!: () => void;
	const wired = new Promise<void>((resolve) => (onWire = resolve));
	let accepted = 0;
	const client = service(async (request) => {
		const body = (await request.json()) as { operation_id: string };
		onWire();
		await gate;
		accepted++;
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: body.operation_id,
		});
	});
	const store = storeAt(database());
	const inflightId = enqueue(store, client);
	store.memoryQueue.enqueue(client.target, { ...doc, id: "exchange-2" });
	const worker = new MemoryQueueWorker(store.memoryQueue, client);
	const tick = worker.tick();
	await wired;
	expect(store.memoryQueue.cancelConversation("dm:1")).toBe(1);
	expect(store.memoryQueue.get(inflightId)?.state).toBe("pending");
	release();
	expect(await tick).toBe(true);
	expect(accepted).toBe(1);
	expect(store.memoryQueue.get(inflightId)?.state).toBe("submitted");
	expect(store.memoryQueue.documentDestinations(doc.id)).toEqual([
		{ target: client.target, inflight: [{ operationId: inflightId, state: "submitted" }] },
	]);
	expect(store.memoryQueue.next(client.target, Date.now() + 10_000)?.operation_id).toBe(inflightId);
});

test("a cancel during an in-flight submit that fails unsent finishes the purge", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let onWire!: () => void;
	const wired = new Promise<void>((resolve) => (onWire = resolve));
	let requests = 0;
	const client = service(async () => {
		requests++;
		onWire();
		await gate;
		return new Response("unavailable", { status: 503 });
	});
	const store = storeAt(database());
	const inflightId = enqueue(store, client);
	const worker = new MemoryQueueWorker(store.memoryQueue, client);
	const tick = worker.tick();
	await wired;
	expect(store.memoryQueue.cancelConversation("dm:1")).toBe(0);
	release();
	expect(await tick).toBe(true);
	expect(store.memoryQueue.get(inflightId)).toBeNull();
	expect(await worker.tick()).toBe(false);
	expect(requests).toBe(1);
});

test("an undecodable row is quarantined as blocked, not a permanent drain stall", async () => {
	let opId = "";
	const client = service(async (request) => {
		const body = (await request.json()) as { operation_id: string };
		opId = body.operation_id;
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: opId,
		});
	});
	const store = storeAt(database());
	store.db.run(
		"INSERT INTO memory_outbox (operation_id, target, document_id, payload) VALUES (?, ?, ?, ?)",
		["7f1d2e3c-0000-4000-8000-000000000001", client.target, "poison", '{"not":"a document"}'],
	);
	const goodId = enqueue(store, client);
	const worker = new MemoryQueueWorker(store.memoryQueue, client);
	expect(await worker.tick()).toBe(true);
	expect(store.memoryQueue.get(goodId)?.state).toBe("submitted");
	const counts = store.memoryQueue.counts(client.target);
	expect(counts.blocked).toBe(1);
	expect(counts.pending).toBe(0);
	expect(store.memoryQueue.blockedDetail(client.target)).toEqual([
		{
			document: "poison",
			error: expect.stringContaining("undecodable row"),
			attempts: 0,
			conversationId: null,
		},
	]);
	store.db.run(
		"INSERT INTO memory_outbox (operation_id, target, document_id, payload) VALUES (?, ?, ?, ?)",
		["7f1d2e3c-0000-4000-8000-000000000002", client.target, "poison-2", "{not json"],
	);
	store.memoryQueue.enqueue(client.target, { ...doc, id: "exchange-2" });
	expect(store.memoryQueue.cancelConversation("dm:1")).toBe(1);
	expect(store.memoryQueue.counts(client.target).blocked).toBe(2);
});

test("blocked summaries and retry progress survive an undecodable payload row", () => {
	const store = storeAt(database());
	const target = "f".repeat(64);
	store.db.run(
		"INSERT INTO memory_outbox (operation_id, target, document_id, payload, state) VALUES (?, ?, ?, ?, 'blocked')",
		["7f1d2e3c-0000-4000-8000-000000000003", target, "poison", "{not json"],
	);
	expect(store.memoryQueue.blockedSummary(target)).toEqual({
		total: 1,
		byConversation: [{ conversationId: null, count: 1 }],
		byCause: [
			{ error: null, count: 1, since: null, conversations: [{ conversationId: null, count: 1 }] },
		],
	});
	expect(store.memoryQueue.retryBlocked(target)).toBe(1);
	expect(store.memoryQueue.retryProgress(target)).toMatchObject({
		done: 0,
		queued: 1,
		failed: 0,
		conversations: [{ conversationId: null, queued: 1 }],
	});
});

test("blocked causes carry their own conversations, and retry or dismiss can be scoped to one cause", () => {
	const store = storeAt(database());
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const queue = store.memoryQueue;
	const block = (id: string, conversationId: string, error: string, timestamp: string) => {
		const op = queue.enqueue(client.target, { ...doc, id, conversationId, timestamp });
		const item = queue.get(op);
		if (item === null) throw new Error("expected queued row");
		queue.update(item, "blocked", 0, error);
	};
	block("e1", "app/a", "HTTP 401", "2026-10-01T10:00:00.000Z");
	block("e2", "app/a", "HTTP 401", "2026-10-02T10:00:00.000Z");
	block("e3", "app/b", "HTTP 401", "2026-10-03T10:00:00.000Z");
	block("e4", "app/b", "HTTP 500", "2026-10-04T10:00:00.000Z");
	expect(queue.blockedSummary(client.target).byCause).toEqual([
		{
			error: "HTTP 401",
			count: 3,
			since: "2026-10-01T10:00:00.000Z",
			conversations: [
				{ conversationId: "app/a", count: 2 },
				{ conversationId: "app/b", count: 1 },
			],
		},
		{
			error: "HTTP 500",
			count: 1,
			since: "2026-10-04T10:00:00.000Z",
			conversations: [{ conversationId: "app/b", count: 1 }],
		},
	]);
	expect(queue.retryBlocked(client.target, { error: "HTTP 500" })).toBe(1);
	expect(queue.counts(client.target)).toMatchObject({ blocked: 3, pending: 1 });
	expect(queue.dismissBlocked(client.target, { error: "HTTP 401" })).toBe(3);
	expect(queue.counts(client.target)).toMatchObject({ blocked: 0, dismissed: 3 });
});

test("retry progress follows only the newest retry and ignores dismissed rows", () => {
	const store = storeAt(database());
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const queue = store.memoryQueue;
	expect(queue.retryProgress(client.target)).toBeNull();
	const block = (id: string) => {
		const op = queue.enqueue(client.target, { ...doc, id });
		const item = queue.get(op);
		if (item === null) throw new Error("expected queued row");
		queue.update(item, "blocked", 0, "remote operation failed");
	};
	block("exchange-a");
	block("exchange-b");
	queue.retryBlocked(client.target);
	expect(queue.retryProgress(client.target)).toMatchObject({ queued: 2, done: 0, failed: 0 });
	const first = queue.next(client.target, Date.now());
	if (first === null) throw new Error("expected pending row");
	queue.update(first, "blocked", 0, "again");
	expect(queue.dismissBlocked(client.target)).toBe(1);
	// The dismissed row left the batch; the other is still queued.
	expect(queue.retryProgress(client.target)).toMatchObject({ queued: 1, done: 0, failed: 0 });
});

test("the last recall time is read back after the database reopens", () => {
	const path = database();
	const first = storeAt(path);
	expect(first.memoryQueue.lastRecall()).toBeNull();
	first.memoryQueue.recordRecall(true, "2026-11-07T10:00:00.000Z");
	first.memoryQueue.recordRecall(false, "2026-11-07T11:00:00.000Z");
	first.close();
	const second = openStore(path);
	stores.push(second);
	expect(second.memoryQueue.lastRecall()).toEqual({ at: "2026-11-07T11:00:00.000Z", ok: false });
});

test("a database from before settled_at and retried_at gains the columns", () => {
	const path = database();
	const raw = new Database(path);
	raw.run(`CREATE TABLE memory_outbox (
		operation_id TEXT PRIMARY KEY, target TEXT NOT NULL, document_id TEXT NOT NULL,
		payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
		attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
		error TEXT, UNIQUE(target, document_id))`);
	raw.close();
	const store = storeAt(path);
	const target = "f".repeat(64);
	expect(store.memoryQueue.lastSaveAt(target)).toBeNull();
	expect(store.memoryQueue.retryProgress(target)).toBeNull();
});

function refusing(): { client: HindsightClient; sent: string[]; accept(): void } {
	const sent: string[] = [];
	let refuse = true;
	const client = service(async (request) => {
		if (request.method !== "POST") return Response.json({ operation_id: "?", status: "failed" });
		const body = (await request.json()) as { operation_id: string; items: { content: string }[] };
		if (refuse) return new Response("bad key", { status: 401 });
		sent.push(body.items[0]?.content ?? "");
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: body.operation_id,
		});
	});
	return {
		client,
		sent,
		accept: () => {
			refuse = false;
		},
	};
}

test("retry never sends an exchange withdrawn after it was blocked", async () => {
	for (const withdraw of [
		(store: ConversationStore) => store.memoryQueue.cancelConversation("dm:1"),
		(store: ConversationStore) => store.memoryQueue.cancelAnchoredFrom("dm:1", 1),
	]) {
		const bank = refusing();
		const store = storeAt(database());
		const id = "exchange/dm:1/1/assistant-1";
		store.memoryQueue.enqueue(bank.client.target, { ...doc, id });
		const worker = new MemoryQueueWorker(store.memoryQueue, bank.client);
		await worker.tick();
		expect(store.memoryQueue.counts(bank.client.target).blocked).toBe(1);
		expect(withdraw(store)).toBe(1);
		expect(store.memoryQueue.counts(bank.client.target).blocked).toBe(0);
		bank.accept();
		expect(store.memoryQueue.retryBlocked(bank.client.target)).toBe(0);
		expect(await worker.tick()).toBe(false);
		expect(bank.sent).toEqual([]);
		expect(store.memoryQueue.documentDestinations(id)).toHaveLength(1);
	}
});

test("an exchange withdrawn in flight that is then refused is not left for retry", async () => {
	const gate = Promise.withResolvers<void>();
	const wired = Promise.withResolvers<void>();
	const client = service(async () => {
		wired.resolve();
		await gate.promise;
		return new Response("bad key", { status: 401 });
	});
	const store = storeAt(database());
	enqueue(store, client);
	const outcomes: boolean[] = [];
	const worker = new MemoryQueueWorker(store.memoryQueue, client, Date.now, (outcome) =>
		outcomes.push(outcome.ok),
	);
	const tick = worker.tick();
	await wired.promise;
	store.memoryQueue.cancelConversation("dm:1");
	gate.resolve();
	await tick;
	expect(store.memoryQueue.counts(client.target).blocked).toBe(0);
	expect(store.memoryQueue.retryBlocked(client.target)).toBe(0);
	expect(outcomes).toEqual([]);
});

test("an accepted exchange withdrawn later that fails remotely is not left for retry", async () => {
	const bank = refusing();
	bank.accept();
	const store = storeAt(database());
	store.memoryQueue.enqueue(bank.client.target, doc);
	let now = 1_000;
	const worker = new MemoryQueueWorker(store.memoryQueue, bank.client, () => now);
	await worker.tick();
	expect(store.memoryQueue.counts(bank.client.target).submitted).toBe(1);
	store.memoryQueue.cancelConversation("dm:1");
	now += 600_000;
	await worker.tick();
	expect(store.memoryQueue.counts(bank.client.target).blocked).toBe(0);
	expect(store.memoryQueue.retryBlocked(bank.client.target)).toBe(0);
	expect(bank.sent).toHaveLength(1);
});

const unreachable = "http://127.0.0.1:1";

function queueOn(baseUrl = unreachable, bankId = "g") {
	const client = new HindsightClient({ baseUrl, bankId });
	const store = storeAt(database());
	const queue = store.memoryQueue;
	const block = (id: string, error: string, target = client.target): string => {
		const operation = queue.enqueue(target, { ...doc, id });
		const item = queue.get(operation);
		if (!item) throw new Error("expected queued memory");
		queue.update(item, "blocked", 0, error);
		return operation;
	};
	return { client, store, queue, block };
}

test("queuing the same exchange again is the same operation", () => {
	const { client, queue } = queueOn();
	const first = queue.enqueue(client.target, doc);
	expect(queue.enqueue(client.target, doc)).toBe(first);
	expect(queue.counts(client.target).pending).toBe(1);
});

test("a row whose payload names another document is never sent", () => {
	const { client, store, queue } = queueOn();
	queue.enqueue(client.target, doc);
	store.db.run("UPDATE memory_outbox SET document_id = 'exchange-other'");
	expect(queue.next(client.target, Date.now())).toBeNull();
	expect(queue.counts(client.target).blocked).toBe(1);
});

test("a row parked for deletion mid-send stays parked", async () => {
	const gate = Promise.withResolvers<void>();
	const wired = Promise.withResolvers<void>();
	const client = service(async () => {
		wired.resolve();
		await gate.promise;
		return new Response("unavailable", { status: 503 });
	});
	const store = storeAt(database());
	const id = enqueue(store, client);
	const failure = new MemoryQueueWorker(store.memoryQueue, client).tick().catch(String);
	await wired.promise;
	store.memoryQueue.markDocumentDeleting(doc.id);
	gate.resolve();
	expect(await failure).toContain("changed during processing");
	expect(store.memoryQueue.get(id)?.state).toBe("deleting");
});

test("retry, review and progress stay on the current bank and on blocked rows", () => {
	const { client, queue, block } = queueOn();
	const other = new HindsightClient({ baseUrl: unreachable, bankId: "previous" });
	for (let i = 0; i < 11; i++) block(`exchange-${i}`, `${"x".repeat(120)} request ${i}`);
	block("exchange-old", `${"x".repeat(120)} old bank`, other.target);
	queue.enqueue(client.target, { ...doc, id: "exchange-waiting" });
	expect(queue.blockedDetail(client.target)).toHaveLength(10);
	const summary = queue.blockedSummary(client.target);
	expect(summary.total).toBe(11);
	expect(summary.byCause.map((cause) => cause.count)).toEqual([11]);
	expect(queue.retryBlocked(client.target, { error: summary.byCause[0]?.error ?? null })).toBe(11);
	expect(queue.counts(other.target).blocked).toBe(1);
});

test("retry progress reports only the newest retry, and nothing once it was dismissed", () => {
	const { client, store, queue, block } = queueOn();
	block("exchange-first", "bad key");
	queue.retryBlocked(client.target);
	store.db.run("UPDATE memory_outbox SET retried_at = retried_at - 1000");
	const second = block("exchange-second", "bad key");
	queue.retryBlocked(client.target, { error: "bad key" });
	expect(queue.retryProgress(client.target)).toMatchObject({ done: 0, queued: 1, failed: 0 });
	expect(queue.get(second)).toBeNull();
	store.db.run(
		"UPDATE memory_outbox SET state = 'dismissed' WHERE document_id = 'exchange-second'",
	);
	expect(queue.retryProgress(client.target)).toBeNull();
});

test("the wait between attempts stops growing at five minutes", async () => {
	const client = service(() => new Response("unavailable", { status: 503 }));
	const store = storeAt(database());
	const id = enqueue(store, client);
	store.db.run("UPDATE memory_outbox SET attempts = 40");
	let now = 1_000_000;
	await new MemoryQueueWorker(store.memoryQueue, client, () => now).tick();
	expect(store.memoryQueue.get(id)?.next_attempt).toBe(now + 300_000);
});

test("an operation the service cancelled is blocked, not polled forever", async () => {
	const client = service(async (request) => {
		if (request.method !== "POST") {
			const operation = new URL(request.url).pathname.split("/").pop() ?? "";
			return Response.json({ operation_id: operation, status: "cancelled" });
		}
		const body = (await request.json()) as { operation_id: string };
		return Response.json({
			success: true,
			bank_id: "g",
			items_count: 1,
			async: true,
			operation_id: body.operation_id,
		});
	});
	const store = storeAt(database());
	const id = enqueue(store, client);
	let now = 1_000_000;
	const worker = new MemoryQueueWorker(store.memoryQueue, client, () => now);
	await worker.tick();
	now += 600_000;
	await worker.tick();
	expect(store.memoryQueue.get(id)?.state).toBe("blocked");
});

test("a withdrawn send that fails still counts for the outage, and a stop drops it", async () => {
	for (const stop of [false, true]) {
		const gate = Promise.withResolvers<void>();
		const wired = Promise.withResolvers<void>();
		const client = service(async () => {
			wired.resolve();
			await gate.promise;
			return new Response("unavailable", { status: 503 });
		});
		const store = storeAt(database());
		const id = enqueue(store, client);
		const seen: unknown[] = [];
		const abort = new AbortController();
		const tick = new MemoryQueueWorker(store.memoryQueue, client, Date.now, (outcome) =>
			seen.push(outcome),
		).tick(abort.signal);
		await wired.promise;
		store.memoryQueue.cancelConversation("dm:1");
		if (stop) abort.abort();
		else gate.resolve();
		await tick;
		gate.resolve();
		expect(store.memoryQueue.get(id)).toBeNull();
		expect(seen).toEqual(stop ? [] : [{ ok: false, transport: true, conversationId: "dm:1" }]);
	}
});

test("the oldest blocked time is the earliest instant, whatever offset it was written in", () => {
	const store = storeAt(database());
	const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
	const queue = store.memoryQueue;
	for (const [id, timestamp] of [["later", "2026-12-31T23:00:00.000-06:00"], ["earlier", "2027-01-01T04:00:00.000Z"]] as const) {
		const item = queue.get(queue.enqueue(client.target, { ...doc, id, timestamp }));
		if (item === null) throw new Error("expected queued row");
		queue.update(item, "blocked", 0, "HTTP 401");
	}
	expect(queue.blockedSummary(client.target).byCause[0]?.since).toBe("2027-01-01T04:00:00.000Z");
});
