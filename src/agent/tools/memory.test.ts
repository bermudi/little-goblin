import { afterEach, describe, expect, test } from "bun:test";
import { HindsightClient } from "../../memory/hindsight.ts";
import { memorySearchTool } from "./memory.ts";
import { Database } from "bun:sqlite";
import { openSources } from "../../sources.ts";
import { fenceTools } from "../../turn/tool-fence.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const s of servers.splice(0)) await s.stop(true);
});

function served(
	handler: (request: Request) => Response | Promise<Response>,
	timeoutMs = 30_000,
): HindsightClient {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	servers.push(server);
	return new HindsightClient({
		baseUrl: `http://127.0.0.1:${server.port}`,
		bankId: "g",
		timeoutMs,
	});
}

const exec = (t: ReturnType<typeof memorySearchTool>, input: unknown) =>
	// the tool's execute is the boundary under test
	(t as unknown as { execute: (i: unknown) => Promise<unknown> }).execute(input);

const deps = (client: HindsightClient, excluded = false) => ({
	client,
	maxTokens: 256,
	budget: "low" as const,
	isExcluded: () => excluded,
	noteRecall: (_ok: boolean) => {},
});

describe("memory_search tool", () => {
	test("unknown memory evidence marks; a trusted document record does not", async () => {
		const db = new Database(":memory:");
		db.run(`
			CREATE TABLE conversations (
				id TEXT PRIMARY KEY,
				outside_mark_seq INTEGER,
				outside_mark_origins TEXT,
				sources_tracked INTEGER NOT NULL DEFAULT 1
			)
		`);
		db.run("CREATE TABLE events (conversation_id TEXT, seq INTEGER)");
		db.run("INSERT INTO conversations(id) VALUES ('unknown'), ('trusted'), ('writer')");
		const sources = openSources(db);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({
				results: [{
					id: "fact-1",
					text: "A preference.",
					document_id: "doc-1",
				}],
			}),
		});
		try {
			const client = new HindsightClient({
				baseUrl: `http://127.0.0.1:${server.port}`,
				bankId: "g",
			});
			const tool = memorySearchTool({ ...deps(client), sources });
			const run = async (conversation: string) => {
				const tools = fenceTools({
					tools: { memory_search: tool },
					convId: conversation,
					epoch: 1,
					journal: undefined,
					checkAuthority: () => {},
					sources,
				});
				const search = tools.memory_search!;
				if (!("execute" in search)) throw new Error("memory_search is not executable");
				return search.execute(
					{ query: "preference" },
					{ toolCallId: `memory:${conversation}` },
				);
			};
			await run("unknown");
			expect(sources.isMarked("unknown")).toBe(true);
			sources.recordReviewed("memory", "doc-1", "evidence");
			await run("trusted");
			expect(sources.isMarked("trusted")).toBe(false);
		} finally {
			await server.stop(true);
			db.close();
		}
	});
	test("a search that brings back nothing from outside does not mark the chat", async () => {
		const reads: { trust: string; origins: string[] }[] = [];
		const run = async (client: HindsightClient) => {
			const tool = memorySearchTool(deps(client));
			await (tool as unknown as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(
				{ query: "x" },
				{ toolCallId: "m", noteRead: (source: { trust: string; origins: string[] }) => reads.push(source) },
			);
		};
		await run(served(async () => Response.json({ results: [] })));
		await run(served(async () => new Response("down", { status: 503 })));
		expect(reads).toEqual([
			{ trust: "trusted", origins: [] },
			{ trust: "trusted", origins: [] },
		]);
	});

	test("deliberate search does not inherit the automatic-recall timeout", async () => {
		const client = served(async () => {
			await Bun.sleep(30);
			return Response.json({ results: [] });
		}, 5);
		const result = await exec(memorySearchTool(deps(client)), { query: "x" });
		expect(result).toMatchObject({ sources: [] });
		await expect(client.recall("x")).rejects.toMatchObject({ kind: "timeout" });
	});

	test("the deliberate-search deadline remains enforced independently", async () => {
		const client = served(async () => {
			await Bun.sleep(100);
			return Response.json({ results: [] });
		});
		const result = await exec(memorySearchTool({ ...deps(client), timeoutMs: 5 }), { query: "x" });
		expect(result).toMatchObject({ error: "memory unavailable", retryable: true });
	});

	test("the complete output budget includes provenance for selected facts only", async () => {
		const client = served(() =>
			Response.json({
				results: Array.from({ length: 1000 }, (_, i) => ({
					id: `${i}`.padEnd(256, "f"),
					text: "A fact.",
					document_id: `${i}`.padEnd(256, "d"),
				})),
			}),
		);
		const result = await exec(memorySearchTool(deps(client)), { query: "x", maxTokens: 128 });
		expect(JSON.stringify(result).length).toBeLessThanOrEqual(128 * 4);
		expect(result).toMatchObject({ sources: [], omitted: 1000 });
	});

	test("search cancellation leaves memory health unchanged", async () => {
		const outcomes: boolean[] = [];
		const client = served(() => Response.json({ results: [] }));
		const controller = new AbortController();
		controller.abort();
		const tool = memorySearchTool({ ...deps(client), noteRecall: (ok) => outcomes.push(ok) });
		await (
			tool as unknown as {
				execute: (input: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown>;
			}
		).execute({ query: "x" }, { abortSignal: controller.signal });
		expect(outcomes).toEqual([]);
	});

	test("returns dated evidence with source references", async () => {
		const client = served(() =>
			Response.json({
				results: [
					{
						id: "fact-1",
						text: "Prefers quiet mornings.",
						type: "world",
						document_id: "exchange/dm:1/1/a",
						occurred_start: "2026-01-01",
					},
				],
			}),
		);
		const out = (await exec(memorySearchTool(deps(client)), { query: "mornings" })) as {
			memory: string;
			sources: { fact: string; document: string | null; date: string | null }[];
		};
		expect(out.memory).toContain("Prefers quiet mornings.");
		expect(out.memory).toContain("take precedence");
		expect(out.sources).toEqual([
			{ fact: "fact-1", document: "exchange/dm:1/1/a", date: "2026-01-01" },
		]);
	});

	test("the Goblin found cap applies only when switched on (#1147)", async () => {
		const client = served(() =>
			Response.json({
				results: [
					{ id: "f1", text: "Goblin found (checked a): one", document_id: "d1" },
					{ id: "f2", text: "Goblin found (checked b): two", document_id: "d2" },
					{ id: "f3", text: "Goblin found (checked c): three", document_id: "d3" },
					{ id: "o1", text: "Operator prefers quiet.", document_id: "d4" },
				],
			}),
		);
		const off = (await exec(memorySearchTool(deps(client)), { query: "x" })) as {
			memory: string;
			sources: { fact: string }[];
		};
		expect(off.memory).toContain("three");
		expect(off.sources.map((s) => s.fact)).toEqual(["f1", "f2", "f3", "o1"]);
		const on = (await exec(
			memorySearchTool({ ...deps(client), limitGoblinFoundFacts: true }),
			{ query: "x" },
		)) as { memory: string; sources: { fact: string }[] };
		expect(on.memory).not.toContain("three");
		expect(on.sources.map((s) => s.fact)).toEqual(["f1", "f2", "o1"]);
		const positions = ["one", "two", "Operator prefers quiet."]
			.map((needle) => on.memory.indexOf(needle));
		expect(positions.every((pos) => pos >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});

	test("empty results are evidence of absence, outages are errors", async () => {
		const empty = served(() => Response.json({ results: [] }));
		const out = (await exec(memorySearchTool(deps(empty)), { query: "x" })) as { memory: string };
		expect(out.memory).toContain("no relevant memories");
		const down = served(() => new Response("down", { status: 503 }));
		const err = (await exec(memorySearchTool(deps(down)), { query: "x" })) as {
			error: string;
			retryable: boolean;
		};
		expect(err).toEqual({ error: "memory unavailable", retryable: true });
	});

	test("excluded topics recall nothing by any path", async () => {
		let calls = 0;
		const client = served(() => {
			calls++;
			return Response.json({ results: [] });
		});
		const out = (await exec(memorySearchTool(deps(client, true)), { query: "x" })) as {
			error: string;
		};
		expect(out).toEqual({ error: "memory is excluded in this conversation" });
		expect(calls).toBe(0);
	});

	test("a supplied budget may narrow the configured effort, never widen past it", async () => {
		const budgets: (string | undefined)[] = [];
		const client = served(async (request) => {
			budgets.push(((await request.json()) as { budget?: string }).budget);
			return Response.json({ results: [] });
		});
		const capped = memorySearchTool(deps(client)); // configured "low"
		const wide = memorySearchTool({ ...deps(client), budget: "high" as const });
		await exec(capped, { query: "x", budget: "high" }); // widened — clamped to "low"
		await exec(capped, { query: "x" }); // absent — configured value preserved
		await exec(wide, { query: "x", budget: "mid" }); // narrowed — passes through
		expect(budgets).toEqual(["low", "low", "mid"]);
	});

	test("an exclusion set while the search ran shows none of its result", async () => {
		let excluded = false;
		const client = served(() => {
			excluded = true;
			return Response.json({ results: [{ id: "f1", text: "A private preference." }] });
		});
		const out = await exec(memorySearchTool({ ...deps(client), isExcluded: () => excluded }), { query: "x" });
		expect(out).toEqual({ error: "memory is excluded in this conversation" });
	});

	test("a supplied output cap may narrow the configured one, never widen it", async () => {
		const caps: unknown[] = [];
		const client = served(async (request) => {
			caps.push(((await request.json()) as { max_tokens?: unknown }).max_tokens);
			return Response.json({ results: [] });
		});
		const tool = memorySearchTool(deps(client));
		await exec(tool, { query: "x", maxTokens: 8000 });
		await exec(tool, { query: "x", maxTokens: 100 });
		expect(caps).toEqual([256, 100]);
	});

	test("evidence with no source record is untrusted, and an outage counts against memory health", async () => {
		const reads: unknown[] = [];
		const health: boolean[] = [];
		let up = true;
		const client = served(() => up
			? Response.json({ results: [{ id: "f1", text: "A preference." }] })
			: new Response("down", { status: 503 }));
		const tool = memorySearchTool({ ...deps(client), noteRecall: (ok) => health.push(ok) }) as unknown as {
			execute: (input: unknown, options: { noteRead: (read: unknown) => void }) => Promise<unknown>;
		};
		const run = () => tool.execute({ query: "x" }, { noteRead: (read) => reads.push(read) });
		await run();
		expect(reads).toEqual([{ trust: "untrusted", origins: ["unknown"] }]);
		up = false;
		await run();
		expect(health).toEqual([true, false]);
	});
});
