#!/usr/bin/env bun
import { z } from "zod";
import { durableWriteFile } from "../../../../src/durable.ts";

interface StoredDoc {
	id: string;
	text: string;
	conversationId: string | null;
	createdAt: string;
}

const itemSchema = z.object({
	document_id: z.string(),
	content: z.string(),
	timestamp: z.string(),
	metadata: z.object({ conversation_id: z.string().optional() }).passthrough().optional(),
});
const retainSchema = z.object({ operation_id: z.uuid(), items: z.array(itemSchema).length(1) });

export function makeFakeHindsight(bank: string) {
	const docs = new Map<string, StoredDoc>();
	let failStatus: number | null = null;
	const prefix = `/v1/default/banks/${encodeURIComponent(bank)}`;

	const matching = (q: string | null) =>
		[...docs.values()].filter((doc) => q === null || doc.text.toLowerCase().includes(q.toLowerCase()));
	const facts = (documentId: string | null, q: string | null) =>
		matching(q)
			.filter((doc) => documentId === null || doc.id === documentId)
			.map((doc) => ({ id: `fact-${doc.id}`, text: doc.text.slice(0, 200), fact_type: "world", document_id: doc.id, state: "active" }));
	const page = <T>(all: T[], url: URL) => {
		const limit = Number(url.searchParams.get("limit") ?? 50);
		const offset = Number(url.searchParams.get("offset") ?? 0);
		return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
	};

	return {
		docs,
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			if (req.method === "POST" && url.pathname === "/fixture/fail") {
				failStatus = Number(url.searchParams.get("status") ?? 500);
				return Response.json({ failing: failStatus });
			}
			if (req.method === "POST" && url.pathname === "/fixture/ok") {
				failStatus = null;
				return Response.json({ failing: null });
			}
			if (req.method === "GET" && url.pathname === "/fixture/documents") return Response.json([...docs.values()]);
			if (!url.pathname.startsWith(`${prefix}/`)) return new Response("not found", { status: 404 });
			const path = url.pathname.slice(prefix.length);
			const q = url.searchParams.get("q");
			if (req.method === "POST" && path === "/memories") {
				if (failStatus !== null) return new Response("fixture failure", { status: failStatus });
				const body = retainSchema.safeParse(await req.json().catch(() => null));
				if (!body.success) return new Response("bad request", { status: 400 });
				const item = body.data.items[0]!;
				docs.set(item.document_id, {
					id: item.document_id,
					text: item.content,
					conversationId: item.metadata?.conversation_id ?? null,
					createdAt: item.timestamp,
				});
				return Response.json({ success: true, bank_id: bank, items_count: 1, async: true, operation_id: body.data.operation_id, operation_ids: [body.data.operation_id] });
			}
			if (req.method === "GET" && path.startsWith("/operations/")) {
				return Response.json({ operation_id: decodeURIComponent(path.slice("/operations/".length)), status: "completed" });
			}
			if (req.method === "POST" && path === "/memories/recall") {
				return Response.json({ results: facts(null, null).slice(0, 5).map((fact) => ({ id: fact.id, text: fact.text, type: fact.fact_type, document_id: fact.document_id, scores: { final: 1 } })) });
			}
			if (req.method === "GET" && path === "/documents") {
				const byId = [...docs.values()].filter((doc) => q === null || doc.id.toLowerCase().includes(q.toLowerCase()));
				return Response.json(page(byId.map((doc) => ({
					id: doc.id,
					created_at: doc.createdAt,
					updated_at: doc.createdAt,
					text_length: doc.text.length,
					memory_unit_count: 1,
					document_metadata: { conversation_id: doc.conversationId },
				})), url));
			}
			if (req.method === "GET" && path === "/memories/list") {
				return Response.json(page(facts(url.searchParams.get("document_id"), q), url));
			}
			const docMatch = /^\/documents\/([^/]+)$/.exec(path);
			if (docMatch !== null) {
				const doc = docs.get(decodeURIComponent(docMatch[1] ?? ""));
				if (doc === undefined) return new Response("missing", { status: 404 });
				if (req.method === "DELETE") {
					docs.delete(doc.id);
					return Response.json({ success: true, document_id: doc.id });
				}
				if (req.method === "GET") {
					return Response.json({ id: doc.id, bank_id: bank, original_text: doc.text, created_at: doc.createdAt, updated_at: doc.createdAt, memory_unit_count: 1 });
				}
			}
			return new Response("not found", { status: 404 });
		},
	};
}

if (import.meta.main) {
	const portFile = z.string().min(1).parse(process.argv[2]);
	const bank = z.string().min(1).parse(process.argv[3] ?? "verify");
	const fake = makeFakeHindsight(bank);
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.fetch(req) });
	durableWriteFile(portFile, String(server.port));
}
