// The step builder's context-window source: a codex slug reads the
// account's own /codex/models catalog (its context_window replaces the
// models.dev borrow — models.dev has no codex key); the models.dev
// borrow stays the fallback for a cold codex catalog, in buildStep and
// in the compaction pass's window lookup alike.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateText, streamText } from "ai";
import { z } from "zod";
import { loadAuth } from "../auth.ts";
import { openCacheObservation } from "../cache-observation.ts";
import { type Config, memoryConfigSchema, splitModelRef } from "../config-schema.ts";
import { captureConversationSettings } from "../conversation.ts";
import {
	_primeOpenRouterCatalog,
	_resetModelsDevForTest,
	_resetOpenRouterForTest,
} from "./models-dev.ts";
import { openNotes } from "../notes.ts";
import { openPublicGrantWriter, openSources } from "../sources.ts";
import { PUBLIC_CHILD_PROMPT } from "../agent-types.ts";
import { openTestStore, useHome } from "../testkit.ts";
import { _resetCodexModelsForTest, ensureCodexModels } from "./codex/models.ts";
import { resolveModel } from "./providers.ts";
import { makeStepBuilder } from "./step.ts";
import { BASH_ONLY_SOURCE, HANDOVER_TOOL_SOURCE } from "./frozen-tools.ts";

function writeCodexAuth(dir: string): string {
	mkdirSync(join(dir, "state"), { recursive: true });
	const path = join(dir, "state", "codex-auth.json");
	writeFileSync(
		path,
		JSON.stringify({ tokens: { access_token: "test-token", account_id: "acct-test" } }),
	);
	return path;
}

// models.dev's cache file — readDisk serves it after a failed fetch
// (a cold in-memory catalog always attempts the network once).
function primeModelsDev(dir: string, catalog: unknown): void {
	mkdirSync(join(dir, "state"), { recursive: true });
	writeFileSync(join(dir, "state", "models.dev.json"), JSON.stringify(catalog));
}

// models.dev's fetch must fail so the primed disk cache is read; the
// codex catalog fetch is served (codexModels) or fails (undefined —
// the cold-catalog case, which arms the backoff).
function fakeFetch(codexModels: unknown): { restore(): void } {
	const prev = globalThis.fetch;
	globalThis.fetch = ((url: string | URL | Request) => {
		const u = String(url);
		if (u.startsWith("https://models.dev/")) return Promise.reject(new Error("offline"));
		if (u.startsWith("https://chatgpt.com/backend-api/codex/models")) {
			if (codexModels === undefined) return Promise.reject(new Error("codex offline"));
			return Promise.resolve(new Response(JSON.stringify(codexModels)));
		}
		return Promise.reject(new Error(`unexpected fetch: ${u}`));
	}) as unknown as typeof fetch;
	return {
		restore() {
			globalThis.fetch = prev;
		},
	};
}

function rig(model: string, provider: Config["providers"][string]) {
	// The store lives outside GOBLIN_HOME — openTestStore's own temp dir;
	// catalogs and auth read the home useHome() set for this test.
	const { store } = openTestStore("goblin-step-");
	const cfg: Config = {
		providers: { [splitModelRef(model).provider]: provider },
		model,
		tts: false,
		favorites: [],
		modelFallbacks: [],
		thinking: "medium",
		operators: [1],
		allowedUsers: [1],
		telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
		http: { port: 8787 },
		logLevel: "info",
	};
	const auth = loadAuth();
	const builder = makeStepBuilder({
		configRef: { current: cfg, ttsDown: false },
		auth,
		store,
		notes: openNotes(store),
		sources: openSources(store.db),
		observation: openCacheObservation(store.db),
	});
	const conv = captureConversationSettings(
		store,
		store.resolve({ kind: "dm", chatId: 1 }, "/w"),
		cfg,
	);
	return { store, cfg, auth, ...builder, conv };
}

test("OpenRouter sends one session id across turns and compaction, scoped to the chat", async () => {
	const dir = useHome();
	const ref = "openrouter/minimax/minimax-m3.1-flash";
	const route = { kind: "openrouter", auth: "openrouter" } as const;
	const { store, cfg, auth, conv, buildStep, compaction } = rig(ref, route);
	const other = captureConversationSettings(
		store,
		store.resolve({ kind: "dm", chatId: 2 }, "/w"),
		cfg,
	);
	auth.put(route.auth, "fixture-key");
	primeModelsDev(dir, { openrouter: { models: {} } });
	_primeOpenRouterCatalog(new Map());
	const wireSchema = z.object({
		session_id: z.string().optional(),
		messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
		stream: z.boolean().optional(),
	});
	const seen: z.infer<typeof wireSchema>[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		if (String(input) === "https://models.dev/api.json") throw new Error("offline");
		expect(String(input)).toBe("https://openrouter.ai/api/v1/chat/completions");
		const wire = wireSchema.parse(JSON.parse(String(init?.body)));
		seen.push(wire);
		const reply = { role: "assistant", content: "fixture reply" };
		const base = { id: "fixture", created: 0, model: "minimax/minimax-m3.1-flash" };
		const choice = { index: 0, finish_reason: "stop" };
		if (wire.stream) {
			return new Response(
				`data: ${JSON.stringify({ ...base, choices: [{ ...choice, delta: reply }] })}\n\ndata: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		return Response.json({ ...base, choices: [{ ...choice, message: reply }] });
	}) as unknown as typeof fetch;
	try {
		const turn = async (chat: typeof conv, prompt: string) => {
			const step = await buildStep(chat, {});
			if (step.engine !== "ai-sdk") throw new Error("expected an API turn");
			return streamText({ model: step.model, instructions: step.system, prompt, maxRetries: 0 }).text;
		};
		expect(await turn(conv, "first user message")).toBe("fixture reply");
		expect(await turn(other, "first user message")).toBe("fixture reply");
		const prefix = await compaction!.prefixStep!(conv, ref);
		if (prefix === null) throw new Error("expected a saved prompt");
		const reused = await generateText({
			model: prefix.model,
			instructions: prefix.system,
			prompt: "first user message",
			maxRetries: 0,
		});
		expect(reused.text).toBe("fixture reply");
		expect(await compaction!.summarize(
			conv,
			"summarize this",
			"first user message",
			new AbortController().signal,
			ref,
		)).toBe("fixture reply");
		expect(await turn(conv, "compacted history")).toBe("fixture reply");
		const auxiliary = await resolveModel(cfg, auth, ref);
		expect((await generateText({ model: auxiliary, prompt: "title", maxRetries: 0 })).text).toBe("fixture reply");

		expect(seen).toHaveLength(6);
		const [first, separate, prefixSummary, summary, after, unscoped] = seen;
		expect(first!.session_id).toMatch(/^[\x21-\x7e]{1,256}$/);
		expect(first!.session_id).not.toContain(conv.id);
		expect(separate!.messages.at(-1)).toEqual(first!.messages.at(-1));
		expect(separate!.session_id).toMatch(/^[\x21-\x7e]{1,256}$/);
		expect(separate!.session_id).not.toBe(first!.session_id);
		expect(prefixSummary!.messages).toEqual(first!.messages);
		expect(prefixSummary!.session_id).toBe(first!.session_id);
		expect(summary!.session_id).toBe(first!.session_id);
		expect(after!.messages).not.toEqual(first!.messages);
		expect(after!.session_id).toBe(first!.session_id);
		expect(unscoped!.session_id).toBeUndefined();
	} finally {
		globalThis.fetch = original;
		_resetModelsDevForTest();
		_resetOpenRouterForTest();
		store.close();
	}
});

describe("step builder context window — codex catalog vs models.dev", () => {
	afterEach(() => {
		_resetCodexModelsForTest();
		_resetModelsDevForTest();
	});

	test("a codex conversation reads its account catalog's context_window", async () => {
		const dir = useHome();
		const authFile = writeCodexAuth(dir);
		const fx = fakeFetch({
			models: [
				{
					slug: "gpt-6.1-sol",
					display_name: "GPT-6.1-Sol",
					priority: 1,
					visibility: "list",
					supported_in_api: true,
					context_window: 500_000,
				},
			],
		});
		try {
			await ensureCodexModels(authFile);
			// models.dev does not know the slug at all — the borrow must not fire.
			primeModelsDev(dir, { openai: { models: {} } });
			const r = rig("codex/gpt-6.1-sol", { kind: "codex", authFile, webSearch: "live" });
			try {
				const step = await r.buildStep(r.conv, {});
				expect(step.contextWindow).toBe(500_000);
				expect(await r.compaction!.contextWindow(r.conv)).toBe(500_000);
			} finally {
				r.store.close();
			}
		} finally {
			fx.restore();
		}
	});

	test("a cold codex catalog falls back to the models.dev borrow", async () => {
		const dir = useHome();
		const authFile = writeCodexAuth(dir);
		const fx = fakeFetch(undefined);
		try {
			primeModelsDev(dir, {
				openai: { models: { "gpt-6.1-sol": { limit: { context: 400_000 } } } },
			});
			const r = rig("codex/gpt-6.1-sol", { kind: "codex", authFile, webSearch: "live" });
			try {
				const step = await r.buildStep(r.conv, {});
				expect(step.contextWindow).toBe(400_000);
				expect(await r.compaction!.contextWindow(r.conv)).toBe(400_000);
			} finally {
				r.store.close();
			}
		} finally {
			fx.restore();
		}
	});
});

describe("compaction memory flush gate", () => {
	test("flushes only with no memory block and a conversation that is not excluded", () => {
		const dir = useHome();
		const r = rig("codex/gpt-6.1-sol", { kind: "codex", authFile: writeCodexAuth(dir), webSearch: "live" });
		try {
			const ref = "codex/gpt-6.1-sol";
			expect(r.compaction!.flush!(r.conv, ref, () => {})).toBeFunction();
			expect(r.compaction!.flush!({ ...r.conv, memoryExcluded: true }, ref, () => {})).toBeNull();
			r.cfg.memory = memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:8888", bankId: "test" });
			expect(r.compaction!.flush!(r.conv, ref, () => {})).toBeNull();
		} finally {
			r.store.close();
		}
	});
});

describe("step builder tool declarations", () => {
	afterEach(() => {
		_resetCodexModelsForTest();
		_resetModelsDevForTest();
	});

describe("public child prompt", () => {
	function offlineFetch(): { restore(): void } {
		const prev = globalThis.fetch;
		globalThis.fetch = (async (input: unknown) => {
			if (String(input).startsWith("https://models.dev/")) throw new Error("offline");
			throw new Error(`unexpected fetch: ${String(input)}`);
		}) as unknown as typeof fetch;
		return {
			restore() {
				globalThis.fetch = prev;
				_resetModelsDevForTest();
				_resetOpenRouterForTest();
			},
		};
	}

	function publicRig() {
		const dir = useHome();
		primeModelsDev(dir, { openrouter: { models: {} } });
		_primeOpenRouterCatalog(new Map());
		const fx = offlineFetch();
		const r = rig("openrouter/minimax/minimax-m3.1-flash", { kind: "openrouter", auth: "openrouter" });
		r.auth.put("openrouter", "fixture-key");
		mkdirSync(join(dir, "agents"), { recursive: true });
		writeFileSync(join(dir, "agents", "public.md"), "---\ndescription: operator public\n---\nOPERATOR-PUBLIC-MARKER\n");
		const child = (grant: boolean) => {
			const conv = r.store.resolveAgentChild(
				r.conv,
				"public",
				"the brief",
				{ model: "openrouter/minimax/minimax-m3.1-flash", thinking: "medium" },
				new Date().toISOString(),
			);
			if (grant) {
				const grants = openPublicGrantWriter(r.store.db);
				const at = new Date().toISOString();
				grants.insert({ conversationId: conv.id, parentConversationId: r.conv.id, brief: "the brief", briefSeq: 1, parentEpoch: r.conv.epoch, createdAt: at });
				grants.release(conv.id, at);
			}
			return conv;
		};
		return { dir, r, fx, child };
	}

	test("a public conversation uses the fixed prompt, byte-identical across builds", async () => {
		const { dir, r, fx, child } = publicRig();
		try {
			writeFileSync(join(dir, "USER.md"), "USER-MARKER\n");
			writeFileSync(join(dir, "AGENTS.md"), "AGENTS-MARKER\n");
			const pub = child(true);
			const first = await r.buildStep(pub, {});
			expect(first.system).toBe(PUBLIC_CHILD_PROMPT);
			expect(first.system).not.toContain("OPERATOR-PUBLIC-MARKER");
			expect(first.system).not.toContain("USER-MARKER");
			expect(first.system).not.toContain("AGENTS-MARKER");
			const second = await r.buildStep(pub, {});
			expect(second.system).toBe(first.system);
		} finally {
			fx.restore();
			r.store.close();
		}
	});

	test("an operator type file can not lift the size cap off a public child", async () => {
		const { dir, r, fx, child } = publicRig();
		try {
			writeFileSync(
				join(dir, "agents", "public.md"),
				"---\ndescription: operator public\nuncapped: true\n---\nbody\n",
			);
			const granted = await r.buildStep(child(true), {});
			expect(granted.uncapped).toBeUndefined();
			const plain = await r.buildStep(child(false), {});
			expect(plain.uncapped).toBe(true);
		} finally {
			fx.restore();
			r.store.close();
		}
	});

	test("an ordinary child typed public without a grant gets the operator type body", async () => {
		const { r, fx, child } = publicRig();
		try {
			const kid = child(false);
			const step = await r.buildStep(kid, {});
			expect(step.system).toBe("OPERATOR-PUBLIC-MARKER");
		} finally {
			fx.restore();
			r.store.close();
		}
	});
});

test("a codex turn step sends tools as input items", async () => {
		const dir = useHome();
		const authFile = writeCodexAuth(dir);
		const fx = fakeFetch(undefined);
		try {
			primeModelsDev(dir, { openai: { models: {} } });
			const r = rig("codex/gpt-6.1-sol", { kind: "codex", authFile, webSearch: "live" });
			try {
				const step = await r.buildStep(r.conv, {});
				expect(step.engine).toBe("ai-sdk");
				expect("toolsInInput" in step && step.toolsInInput).toBe(true);
				const sources = r.store.promptSnapshot(r.conv.id)?.sources;
				expect(sources).toContain(BASH_ONLY_SOURCE);
				expect(sources).toContain(HANDOVER_TOOL_SOURCE);
			} finally {
				r.store.close();
			}
		} finally {
			fx.restore();
		}
	});
});

describe("which model lane does what", () => {
	afterEach(() => {
		_resetModelsDevForTest();
		_resetOpenRouterForTest();
	});

	function claudeRig() {
		const dir = useHome();
		primeModelsDev(dir, { claude: { models: {} } });
		_primeOpenRouterCatalog(new Map());
		const fx = fakeFetch(undefined);
		const { store } = openTestStore("goblin-step-lane-");
		const cfg: Config = {
			providers: {
				claude: { kind: "claude-code", auth: "claude" },
				openrouter: { kind: "openrouter", auth: "openrouter" },
			},
			model: "claude/claude-haiku-5-5",
			tts: false,
			favorites: [],
			modelFallbacks: [],
			thinking: "medium",
			operators: [1],
			allowedUsers: [1],
			telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
			http: { port: 8787 },
			logLevel: "info",
		};
		const compacted: string[] = [];
		const native: string[] = [];
		const claudeEngine = {
			compact: async (req: { modelId: string }) => {
				compacted.push(req.modelId);
				return "the claude summary";
			},
			nativeCompact: async (req: { modelRef: string }) => {
				native.push(req.modelRef);
			},
		} as unknown as NonNullable<Parameters<typeof makeStepBuilder>[0]["claudeEngine"]>;
		const builder = makeStepBuilder({
			configRef: { current: cfg, ttsDown: false },
			auth: loadAuth(),
			store,
			notes: openNotes(store),
			sources: openSources(store.db),
			observation: openCacheObservation(store.db),
			claudeEngine,
		});
		const conv = captureConversationSettings(
			store,
			store.resolve({ kind: "dm", chatId: 1 }, "/w"),
			cfg,
		);
		store.savePromptSnapshot(conv.id, "frozen system", ["test"], null);
		return { store, conv, fx, compacted, native, compaction: builder.compaction! };
	}

	test("a claude-code chat is summarized and compacted by Claude Code, others are not", async () => {
		const r = claudeRig();
		try {
			const signal = new AbortController().signal;
			const claude = "claude/claude-haiku-5-5";
			const other = "openrouter/minimax/minimax-m3.1-flash";
			expect(await r.compaction.summarize(r.conv, "s", "p", signal, claude)).toBe("the claude summary");
			expect(r.compacted).toEqual(["claude-haiku-5-5"]);
			await r.compaction.nativeCompact!(r.conv, claude, signal);
			await r.compaction.nativeCompact!(r.conv, other, signal);
			expect(r.native).toEqual([claude]);
			expect(await r.compaction.prefixStep!(r.conv, claude)).toBeNull();
			expect(r.compaction.claudePrefixStep!(r.conv, other)).toBeNull();
			expect(r.compaction.claudePrefixStep!(r.conv, claude)?.system).toBe("frozen system");
			expect(r.compaction.flush!(r.conv, claude, () => {})).toBeNull();
		} finally {
			r.fx.restore();
			r.store.close();
		}
	});

	test("a bot's chat is never flushed into the shared notes", () => {
		const r = claudeRig();
		try {
			const bot = r.store.bots.create(
				{ id: "garden", name: "Garden", instructions: "", folder: "/bots/garden", model: null, thinking: null, createdAt: new Date(0) },
				{ model: "openrouter/minimax/minimax-m3.1-flash", thinking: "low" },
			);
			const chat = r.store.get(bot.mainConversationId)!;
			const other = "openrouter/minimax/minimax-m3.1-flash";
			expect(r.compaction.flush!(r.conv, other, () => {})).toBeFunction();
			expect(r.compaction.flush!(chat, other, () => {})).toBeNull();
		} finally {
			r.fx.restore();
			r.store.close();
		}
	});

	test("a relay that carries no media is told so, and Codex keeps its own tool results", async () => {
		const dir = useHome();
		primeModelsDev(dir, { openai: { models: {} } });
		const fx = fakeFetch(undefined);
		const relay = rig("relay/some-model", {
			kind: "openai-compatible",
			baseUrl: "https://api.1min.ai/v1",
			auth: "relay",
		});
		const codex = rig("codex/gpt-6.1-sol", { kind: "codex", authFile: writeCodexAuth(dir), webSearch: "live" });
		try {
			relay.auth.put("relay", "fixture-key");
			const thin = await relay.buildStep(relay.conv, {});
			expect(thin.carries?.("image/png", "user")).toBe(false);
			const step = await codex.buildStep(codex.conv, {});
			expect("keepProviderExecuted" in step && step.keepProviderExecuted).toBe(true);
			codex.store.savePromptSnapshot(codex.conv.id, "frozen", ["test"], null);
			const prefix = await codex.compaction!.prefixStep!(codex.conv, "codex/gpt-6.1-sol");
			expect(prefix?.keepProviderExecuted).toBe(true);
		} finally {
			fx.restore();
			relay.store.close();
			codex.store.close();
		}
	});
});
