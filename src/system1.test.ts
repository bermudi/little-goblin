import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { DEFAULT_MODEL, FALLBACK_MODEL, System1Client, System1Error } from "./system1.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const s of servers.splice(0)) await s.stop(true);
});

function served(handler: (request: Request) => Response | Promise<Response>): string {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

const question = {
	type: "noul" as const,
	instructions: "Did the operator correct something?",
	criteria: { true: "a correction", false: "no correction" },
};

// Recorded response shape (OpenRouter Decisions docs, 2026-09-21): the
// alpha wire shape pinned — a drift here fails loud, not silently.
const RECORDED = {
	model: "respan/span-01-lite",
	answers: { correction: { type: "noul", noul: 0.91 } },
	usage: { input_tokens: 287, output_tokens: 20, cost: 0.000012054 },
	id: "gen-dec-1790013977-LxrJdV3aOEliWmRmdmh9",
	provider: "TypeSafe",
};

describe("System1Client", () => {
	test("default and backup are explicitly typesafe/jev-1.13", () => {
		expect(DEFAULT_MODEL).toBe("typesafe/jev-1.13");
		expect(FALLBACK_MODEL).toBe("typesafe/jev-1.13");
	});

	test("OpenAI Decisions preserves both criteria and maps named answers independent of order", async () => {
		let seen: unknown;
		const baseUrl = served(async (request) => {
			seen = {
				path: new URL(request.url).pathname,
				method: request.method,
				auth: request.headers.get("authorization"),
				body: await request.json(),
			};
			return Response.json({
				answers: [
					{ type: "predicate", name: "second", probability: 0.0132 },
					{ type: "predicate", name: "first", probability: 0.9868 },
				],
				usage: { input_tokens: 106, output_tokens: 212, total_tokens: 318 },
				request_id: "fixture",
			});
		});
		const client = new System1Client({
			kind: "openai-decisions",
			baseUrl: `${baseUrl}/v1/`,
			model: "fixture",
			auth: async () => "test-key",
		});
		const result = await client.decide("test state", { first: question, second: question });
		const instructions =
			"Did the operator correct something?\n\nCriteria for true:\na correction\n\nCriteria for false:\nno correction";
		expect(seen).toEqual({
			path: "/v1/decisions",
			method: "POST",
			auth: "Bearer test-key",
			body: {
				model: "fixture",
				input: "test state",
				questions: [
					{ type: "predicate", name: "first", instructions },
					{ type: "predicate", name: "second", instructions },
				],
			},
		});
		expect(result).toEqual({
			answers: { first: 0.9868, second: 0.0132 },
			inputTokens: 106,
			cost: null,
		});
	});

	const predicate = { type: "predicate", name: "first", probability: 0.91 };
	test("OpenAI Decisions keeps valid answers when usage metadata is malformed", async () => {
		const baseUrl = served(() =>
			Response.json({ answers: [predicate], usage: { input_tokens: "106" } }),
		);
		const client = new System1Client({
			kind: "openai-decisions",
			baseUrl,
			model: "fixture",
			auth: async () => "test-key",
		});
		expect(await client.decide("s", { first: question })).toEqual({
			answers: { first: 0.91 },
			inputTokens: null,
			cost: null,
		});
	});

	test.each([
		["missing", []],
		["duplicate", [predicate, predicate]],
		["unknown", [{ ...predicate, name: "other" }]],
		["unnamed", [{ ...predicate, name: null }]],
		["refused", [{ type: "refusal", name: "first" }]],
		["out-of-range", [{ ...predicate, probability: 1.1 }]],
	])("OpenAI Decisions rejects %s answers without retry or fallback", async (_label, answers) => {
		let posts = 0;
		const baseUrl = served(() => {
			posts++;
			return Response.json({ answers });
		});
		const client = new System1Client({
			kind: "openai-decisions",
			baseUrl,
			model: "fixture",
			auth: async () => "test-key",
		});
		await expect(client.decide("s", { first: question })).rejects.toMatchObject({
			kind: "protocol",
		});
		expect(posts).toBe(1);
	});

	test("OpenAI Decisions surfaces HTTP status without retry, fallback, or server details", async () => {
		const requests: unknown[] = [];
		const baseUrl = served(async (request) => {
			requests.push(await request.json());
			return Response.json({ error: "private server detail" }, { status: 503 });
		});
		const client = new System1Client({
			kind: "openai-decisions",
			baseUrl,
			model: "fixture",
			auth: async () => "test-key",
		});
		await expect(client.decide("s", { first: question })).rejects.toMatchObject({
			kind: "http",
			status: 503,
			message: "System1 http failure (HTTP 503)",
		});
		expect(requests).toEqual([expect.objectContaining({ model: "fixture" })]);
	});

	test("posts model/state/questions and parses the documented response", async () => {
		let seen: { url: string; auth: string | null; body: unknown } | null = null;
		const baseUrl = served(async (request) => {
			seen = {
				url: request.url,
				auth: request.headers.get("authorization"),
				body: (await request.json()) as unknown,
			};
			return Response.json(RECORDED);
		});
		const client = new System1Client({ baseUrl, auth: async () => "key" });
		const out = await client.decide("some state", { correction: question });
		expect(seen!.url.endsWith("/api/alpha/decisions")).toBe(true);
		expect(seen!.auth).toBe("Bearer key");
		expect(seen!.body).toEqual({
			model: DEFAULT_MODEL,
			state: "some state",
			questions: { correction: question },
		});
		expect(out).toEqual({
			answers: { correction: 0.91 },
			inputTokens: 287,
			outputTokens: 20,
			cost: 0.000012054,
		});
	});

	test("a missing answer is a protocol error", async () => {
		const baseUrl = served(() => Response.json({ ...RECORDED, answers: {} }));
		const client = new System1Client({ baseUrl, auth: async () => "key" });
		const err = await client.decide("s", { correction: question }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(System1Error);
		expect((err as System1Error).kind).toBe("protocol");
	});

	test("a negative usage figure reads as unknown instead of flowing through", async () => {
		const baseUrl = served(() =>
			Response.json({ ...RECORDED, usage: { input_tokens: -5, output_tokens: 20, cost: -0.5 } }),
		);
		const client = new System1Client({ baseUrl, auth: async () => "key" });
		const out = await client.decide("s", { correction: question });
		expect(out).toEqual({
			answers: { correction: 0.91 },
			inputTokens: null,
			outputTokens: 20,
			cost: null,
		});
	});

	test("usage may be absent — tokens and cost read null", async () => {
		const { usage: _dropped, ...bare } = RECORDED;
		const baseUrl = served(() => Response.json(bare));
		const client = new System1Client({ baseUrl, auth: async () => "key" });
		const out = await client.decide("s", { correction: question });
		expect(out).toEqual({
			answers: { correction: 0.91 },
			inputTokens: null,
			outputTokens: null,
			cost: null,
		});
	});

	test("HTTP failures carry the status, auth failures their kind", async () => {
		const failing = served(() => new Response("bad", { status: 500 }));
		const http = await new System1Client({ baseUrl: failing, auth: async () => "key" })
			.decide("s", { correction: question })
			.catch((e: unknown) => e);
		expect(http).toBeInstanceOf(System1Error);
		expect((http as System1Error).kind).toBe("http");
		expect((http as System1Error).status).toBe(500);
		const auth = await new System1Client({
			baseUrl: failing,
			auth: async () => {
				throw new Error("no key");
			},
		})
			.decide("s", { correction: question })
			.catch((e: unknown) => e);
		expect((auth as System1Error).kind).toBe("auth");
	});

	test("a wedged server times out instead of hanging the gate", async () => {
		const baseUrl = served(() => new Promise<Response>(() => {}));
		const client = new System1Client({ baseUrl, auth: async () => "key", timeoutMs: 50 });
		const err = await client.decide("s", { correction: question }).catch((e: unknown) => e);
		expect((err as System1Error).kind).toBe("timeout");
	});

	test("a wedged auth resolver is bounded by the same deadline", async () => {
		const client = new System1Client({ auth: () => new Promise<string>(() => {}), timeoutMs: 25 });
		const err = await client.decide("s", { correction: question }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(System1Error);
		expect((err as System1Error).kind).toBe("timeout");
	});

	test("a failing response stream is a System1 transport error, not a raw exception", async () => {
		const originalFetch = globalThis.fetch;
		let pulls = 0;
		globalThis.fetch = (async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						if (pulls++ === 0) {
							controller.enqueue(new TextEncoder().encode('{"answers":'));
						} else {
							controller.error(new Error("stream broke"));
						}
					},
				}),
				{ headers: { "content-type": "application/json" } },
			)) as unknown as typeof fetch;
		try {
			const err = await new System1Client({
				auth: async () => "key",
				fallback: false,
			})
				.decide("s", { correction: question })
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(System1Error);
			expect((err as System1Error).kind).toBe("transport");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("an oversized response cancels its source reader", async () => {
		const originalFetch = globalThis.fetch;
		let cancellations = 0;
		let sent = false;
		globalThis.fetch = (async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						if (!sent) {
							sent = true;
							controller.enqueue(new Uint8Array(1_048_577));
						}
					},
					cancel() {
						cancellations++;
					},
				}),
		)) as unknown as typeof fetch;
		try {
			const client = new System1Client({ auth: async () => "key", fallback: false });
			await expect(client.decide("s", { correction: question })).rejects.toMatchObject({
				kind: "protocol",
			});
			expect(cancellations).toBe(1);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("with fallback off, a primary failure throws and never calls the backup", async () => {
		const models: string[] = [];
		const baseUrl = served(async (request) => {
			models.push(z.object({ model: z.string() }).parse(await request.json()).model);
			return new Response("primary unavailable", { status: 503 });
		});
		const client = new System1Client({
			baseUrl,
			model: "inception/mercury-decide",
			fallback: false,
			auth: async () => "key",
		});
		await expect(client.decide("state", { correction: question })).rejects.toBeInstanceOf(
			System1Error,
		);
		expect(models).toEqual(["inception/mercury-decide"]);
	});

	test("configured primary failure retries the identical payload once with backup and one auth resolution", async () => {
		const requests: { model: string; state: unknown; questions: unknown; auth: string | null }[] =
			[];
		const baseUrl = served(async (request) => {
			const body = z
				.object({
					model: z.string(),
					state: z.unknown(),
					questions: z.unknown(),
				})
				.parse(await request.json());
			requests.push({ ...body, auth: request.headers.get("authorization") });
			return body.model === FALLBACK_MODEL
				? Response.json(RECORDED)
				: new Response("primary unavailable", { status: 503 });
		});
		let resolutions = 0;
		const client = new System1Client({
			baseUrl,
			model: "inception/mercury-decide:free",
			auth: async () => {
				resolutions++;
				return "key";
			},
		});
		expect((await client.decide("state", { correction: question })).answers.correction).toBe(0.91);
		expect(requests).toEqual([
			{
				model: "inception/mercury-decide:free",
				state: "state",
				questions: { correction: question },
				auth: "Bearer key",
			},
			{
				model: FALLBACK_MODEL,
				state: "state",
				questions: { correction: question },
				auth: "Bearer key",
			},
		]);
		expect(resolutions).toBe(1);
	});

	test("a valid zero probability is not retried", async () => {
		let calls = 0;
		const baseUrl = served(() => {
			calls++;
			return Response.json({ answers: { correction: { type: "noul", noul: 0 } } });
		});
		const decision = await new System1Client({
			baseUrl,
			model: "primary",
			auth: async () => "key",
		}).decide("s", { correction: question });
		expect(decision.answers.correction).toBe(0);
		expect(calls).toBe(1);
	});

	for (const status of [400, 404, 429, 500, 503]) {
		test(`HTTP ${status} on configured primary falls back`, async () => {
			let calls = 0;
			const baseUrl = served(() =>
				++calls === 1 ? new Response("synthetic failure", { status }) : Response.json(RECORDED),
			);
			const decision = await new System1Client({
				baseUrl,
				model: "primary",
				auth: async () => "key",
			}).decide("s", { correction: question });
			expect(decision.answers.correction).toBe(0.91);
			expect(calls).toBe(2);
		});
	}

	for (const [name, body] of [
		["invalid JSON", "not json"],
		["missing answer", JSON.stringify({ answers: {} })],
		[
			"out-of-range probability",
			JSON.stringify({ answers: { correction: { type: "noul", noul: 2 } } }),
		],
	]) {
		test(`${name} on configured primary falls back`, async () => {
			let calls = 0;
			const baseUrl = served(() => (++calls === 1 ? new Response(body) : Response.json(RECORDED)));
			const decision = await new System1Client({
				baseUrl,
				model: "primary",
				auth: async () => "key",
			}).decide("s", { correction: question });
			expect(decision.answers.correction).toBe(0.91);
			expect(calls).toBe(2);
		});
	}

	test("a failed default model is not retried against itself", async () => {
		let calls = 0;
		const baseUrl = served(() => {
			calls++;
			return new Response("failed", { status: 503 });
		});
		const err = await new System1Client({ baseUrl, auth: async () => "key" })
			.decide("s", { correction: question })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(System1Error);
		expect((err as System1Error).status).toBe(503);
		expect(calls).toBe(1);
	});

	for (const status of [401, 403]) {
		test(`HTTP ${status} does not retry the same credential`, async () => {
			let calls = 0;
			const baseUrl = served(() => {
				calls++;
				return new Response("denied", { status });
			});
			const err = await new System1Client({ baseUrl, model: "primary", auth: async () => "key" })
				.decide("s", { correction: question })
				.catch((e: unknown) => e);
			expect((err as System1Error).status).toBe(status);
			expect(calls).toBe(1);
		});
	}

	test("auth failure makes no request and never resolves auth again for backup", async () => {
		let calls = 0;
		let resolutions = 0;
		const baseUrl = served(() => {
			calls++;
			return Response.json(RECORDED);
		});
		const err = await new System1Client({
			baseUrl,
			model: "primary",
			auth: async () => {
				resolutions++;
				throw new Error("synthetic credential detail");
			},
		})
			.decide("s", { correction: question })
			.catch((e: unknown) => e);
		expect((err as System1Error).kind).toBe("auth");
		expect((err as System1Error).message).not.toContain("credential detail");
		expect(resolutions).toBe(1);
		expect(calls).toBe(0);
	});

	test("exhausted backup preserves a typed sanitized failure", async () => {
		let calls = 0;
		const baseUrl = served(() => {
			calls++;
			return new Response("synthetic private response body", { status: 503 });
		});
		const err = await new System1Client({ baseUrl, model: "primary", auth: async () => "key" })
			.decide("s", { correction: question })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(System1Error);
		expect((err as System1Error).kind).toBe("http");
		expect((err as System1Error).status).toBe(503);
		expect((err as System1Error).message).not.toContain("private response body");
		expect(calls).toBe(2);
	});

	test("a hung primary leaves time for backup within the caller's total deadline", async () => {
		let calls = 0;
		const baseUrl = served(() =>
			++calls === 1 ? new Promise<Response>(() => {}) : Response.json(RECORDED),
		);
		const started = performance.now();
		const decision = await new System1Client({
			baseUrl,
			model: "primary",
			auth: async () => "key",
		}).decide("s", { correction: question }, { timeoutMs: 200 });
		expect(decision.answers.correction).toBe(0.91);
		expect(calls).toBe(2);
		expect(performance.now() - started).toBeLessThan(400);
	});

	test("two hung attempts share one caller deadline rather than each getting a full timeout", async () => {
		let calls = 0;
		const baseUrl = served(() => {
			calls++;
			return new Promise<Response>(() => {});
		});
		const started = performance.now();
		const err = await new System1Client({ baseUrl, model: "primary", auth: async () => "key" })
			.decide("s", { correction: question }, { timeoutMs: 200 })
			.catch((e: unknown) => e);
		expect((err as System1Error).kind).toBe("timeout");
		expect(calls).toBe(2);
		expect(performance.now() - started).toBeLessThan(400);
	});

	test("request input is snapshotted before auth and serialized once", async () => {
		const states: unknown[] = [];
		let calls = 0;
		let serializations = 0;
		const state = {
			next: "original",
			toJSON() {
				serializations++;
				return { next: this.next };
			},
		};
		const baseUrl = served(async (request) => {
			const body = z.object({ state: z.unknown() }).parse(await request.json());
			states.push(body.state);
			return ++calls === 1 ? new Response("failed", { status: 503 }) : Response.json(RECORDED);
		});
		await new System1Client({
			baseUrl,
			model: "primary",
			auth: async () => {
				state.next = "mutated";
				return "key";
			},
		}).decide(state, { correction: question });
		expect(states).toEqual([{ next: "original" }, { next: "original" }]);
		expect(serializations).toBe(1);
	});
});
