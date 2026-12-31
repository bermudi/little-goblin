import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "../message.ts";
import { SKILL_PART } from "../skill-part.ts";
import { fakeApi, type FakeApi } from "../testkit/fake-api.ts";
import { deferred, openTestStore, tmpDir, useHome } from "../testkit.ts";
import type { Config } from "../config-schema.ts";
import type { TurnSink } from "../turn/sink.ts";
import { SHARED_CHAT_NOTE, makeConversationDeliverySink } from "./turn-input.ts";
import {
	handleSkillCommand,
	handleTempSkillCallback,
	parseTempSkillCallback,
	type SkillCommandDeps,
	type TempSkillQuery,
} from "./skill-command.ts";
import type { Conversation } from "../conversation-read.ts";

const newHome = (): string => {
	return useHome("goblin-skillcmd-");
};

const conv = (id = "tg:1:2", chatId = 1, epoch = 0): Conversation =>
	({
		id,
		chatId,
		threadId: 2,
		title: null,
		titleImplicit: false,
		model: null,
		thinking: null,
		voice: false,
		memoryExcluded: false,
		persona: "personal",
		archivedAt: null,
		epoch,
	}) as unknown as Conversation;

const baseConfig = (tts: Config["tts"] = false): Config =>
	({
		providers: { zai: { kind: "openai-compatible", baseUrl: "https://x", auth: "z" } },
		model: "zai/m",
		tts,
		favorites: [],
		modelFallbacks: [],
		thinking: "medium",
		operators: [1],
		allowedUsers: [],
		telegram: { enabled: true, dmGapMinutes: 45, richReplies: false, showReasoning: false },
		http: { port: 0 },
		logLevel: "info",
	}) as Config;

interface Harness {
	api: FakeApi;
	appended: Message[];
	submitted: Message[];
	sinks: TurnSink[];
	gateDecisions: Array<Record<string, number>>;
	synthesized: string[];
	gateTexts: string[];
	home: string;
	gateWired: boolean;
	cfg: Config;
	now: Date;
	conv: Conversation;
}

function baseDeps(h: Harness, gate: boolean): SkillCommandDeps {
	const fake = fakeApi({});
	h.api = fake;
	const d: SkillCommandDeps = {
		api: fake.api as unknown as SkillCommandDeps["api"],
		store: {
			append: (_id: string, messages: Message[]) => {
				h.appended.push(...messages);
				return messages.map((_, i) => h.appended.length - messages.length + i + 1);
			},
			get: () => h.conv,
		} as never,
		runtime: {
			submitPersisted: (_conv: unknown, message: Message, sink: TurnSink) => {
				h.submitted.push(message);
				h.sinks.push(sink);
				return true;
			},
		} as never,
		// The real conversation-configured sink — the same construction
		// intake uses. Config seams live on h.cfg.
		delivery: (target) =>
			makeConversationDeliverySink(fake.api, target, {
				configRef: { current: h.cfg, ttsDown: false },
				store: {
					lastReplyAnchor: () => null,
					lastEntry: () => null,
					recordDelivery: () => {},
				},
				synthesize: (text) => {
					h.synthesized.push(text);
					return Promise.resolve([new Uint8Array([1, 2, 3])]);
				},
			}),
		now: () => h.now,
	};
	if (gate) {
		d.gate = {
			decide: (async (text: string) => {
				h.gateTexts.push(text);
				h.gateDecisions.push({ injection: 0.1, severity: 0.1 });
				return {
					answers: { injection: 0.1, severity: 0.1 },
					tokens: { input: 1, output: 1 },
					latencyMs: 5,
					model: "gate",
				};
			}) as never,
		};
	}
	return d;
}

function harness(opts?: { gate?: boolean; cfg?: Config }): Harness {
	const home = newHome();
	mkdirSync(join(home, "state"), { recursive: true });
	mkdirSync(join(home, "workspace", "skills", "demo"), { recursive: true });
	writeFileSync(
		join(home, "workspace", "skills", "demo", "SKILL.md"),
		"---\nname: demo\ndescription: drive demo panes\n---\npane body",
	);
	const h: Harness = {
		api: null as never,
		appended: [],
		submitted: [],
		sinks: [],
		gateDecisions: [],
		synthesized: [],
		gateTexts: [],
		home,
		gateWired: opts?.gate !== false,
		cfg: opts?.cfg ?? baseConfig(),
		now: new Date("2026-10-22T12:00:00Z"),
		conv: conv(),
	};
	baseDeps(h, h.gateWired);
	return h;
}

const sent = (h: Harness) =>
	h.api.calls
		.filter((c) => c.method === "sendMessage")
		.map((c) => c.args[1] as string)
		.join("\n");

const sends = (h: Harness) =>
	h.api.calls.filter((c) => c.method === "sendMessage").map((c) => c.args[1] as string);

const lastMarkup = (h: Harness): unknown[] => {
	const last = h.api.calls.filter((c) => c.method === "sendMessage").at(-1)!;
	return (last.args[2] as { reply_markup?: { inline_keyboard?: unknown[][] } }).reply_markup!
		.inline_keyboard![0]!;
};

describe("/skill", () => {
	test("bare lists the catalog, manual-only marked", async () => {
		const h = harness();
		mkdirSync(join(h.home, "workspace", "skills", "secret"), { recursive: true });
		writeFileSync(
			join(h.home, "workspace", "skills", "secret", "SKILL.md"),
			"---\nname: secret\ndescription: shh\ndisable-model-invocation: true\n---\nx",
		);
		await handleSkillCommand(harnessDeps(h), conv(), "/skill");
		const text = sent(h);
		expect(text).toContain("demo — drive demo panes");
		expect(text).toContain("secret (manual-only)");
	});

	test("name submits the turn with a data-skill part plus held text", async () => {
		const h = harness();
		await handleSkillCommand(harnessDeps(h), conv(), "/skill demo check the panes");
		const parts = h.submitted[0]!.parts as Array<{ type: string; data?: unknown; text?: string }>;
		expect(parts[0]!.type).toBe(SKILL_PART);
		expect(parts[0]!.data).toEqual({ name: "demo" });
		expect(parts[1]!.text).toBe("check the panes");
	});

	test("unknown name answers with the catalog, submits nothing", async () => {
		const h = harness();
		await handleSkillCommand(harnessDeps(h), conv(), "/skill nope");
		expect(h.submitted).toHaveLength(0);
		expect(sent(h)).toContain("no skill named");
	});

	test("a fenced admission answers plainly — durable message, no run", async () => {
		const h = harness();
		const d = harnessDeps(h);
		d.runtime = { submitPersisted: () => false } as never;
		await handleSkillCommand(d, conv(), "/skill demo");
		expect(h.appended).toHaveLength(1);
		expect(sent(h)).toContain("not invoked");
	});

	test("a group-target invocation prepends the shared-chat note; a DM does not", async () => {
		const h = harness();
		const topic = conv("tg:-100:7", -100);
		await handleSkillCommand(harnessDeps(h), topic, "/skill demo");
		const groupParts = h.appended[0]!.parts as Array<{ type: string; text?: string }>;
		expect(groupParts[0]!.type).toBe("text");
		expect(groupParts[0]!.text).toBe(SHARED_CHAT_NOTE);
		expect(groupParts[1]!.type).toBe(SKILL_PART);
		await handleSkillCommand(harnessDeps(h), conv(), "/skill demo");
		const dmParts = h.appended[1]!.parts as Array<{ type: string; text?: string }>;
		expect(dmParts[0]!.type).toBe(SKILL_PART);
	});

	test("a catalog of fat descriptions chunks under 4000 chars with nothing truncated", async () => {
		const h = harness();
		for (let i = 0; i < 6; i++) {
			const name = `fat-${i}`;
			mkdirSync(join(h.home, "workspace", "skills", name), { recursive: true });
			writeFileSync(
				join(h.home, "workspace", "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: d${i}-${"x".repeat(900)}\n---\nx`,
			);
		}
		await handleSkillCommand(harnessDeps(h), conv(), "/skill");
		const texts = sends(h);
		expect(texts.length).toBeGreaterThan(1);
		for (const t of texts) expect(t.length).toBeLessThanOrEqual(4000);
		const all = texts.join("\n");
		for (let i = 0; i < 6; i++) {
			expect(all).toContain(`fat-${i}`);
			expect(all).toContain(`d${i}-`);
		}
		expect(all).toContain("invoke with /skill");
	});

	test("an unbounded unknown name is bounded in the reply, catalog still chunked", async () => {
		const h = harness();
		await handleSkillCommand(harnessDeps(h), conv(), `/skill ${"z".repeat(5000)}`);
		const texts = sends(h);
		expect(texts.length).toBeGreaterThanOrEqual(1);
		for (const t of texts) expect(t.length).toBeLessThanOrEqual(4000);
		expect(sent(h)).toContain("no skill named");
		expect(sent(h)).not.toContain("z".repeat(5000));
	});

	test("a failing send rejects the command", async () => {
		const h = harness();
		const d = baseDeps(h, true);
		const fake = fakeApi({ failOn: (m) => m === "sendMessage" });
		d.api = fake.api as unknown as SkillCommandDeps["api"];
		await expect(handleSkillCommand(d, conv(), "/skill")).rejects.toThrow();
	});

	function harnessDeps(h: Harness): SkillCommandDeps {
		return baseDeps(h, true);
	}
});

describe("/skill delivery sink", () => {
	test("a voice-mode conversation synthesizes and sends Telegram voice", async () => {
		const h = harness({ cfg: baseConfig({ kind: "edge", voice: "en-US-Ava" }) });
		const talking = conv("dm:1", 1);
		talking.voice = true;
		await handleSkillCommand(harnessDeps(h), talking, "/skill demo");
		expect(h.sinks).toHaveLength(1);
		h.sinks[0]!.onTextDelta("speaking to you");
		await h.sinks[0]!.onDone({ kind: "completed" });
		expect(h.synthesized).toEqual(["speaking to you"]);
		expect(h.api.calls.some((c) => c.method === "sendVoice")).toBe(true);
	});

	test("rich replies ride the config seam — reasoning reaches the wire", async () => {
		const h = harness({
			cfg: baseConfig(),
		});
		h.cfg = { ...h.cfg, telegram: { ...h.cfg.telegram, richReplies: true, showReasoning: true } };
		await handleSkillCommand(harnessDeps(h), conv("dm:1", 1), "/skill demo");
		h.sinks[0]!.onReasoningDelta("thinking it through");
		h.sinks[0]!.onTextDelta("a rich answer");
		await h.sinks[0]!.onDone({ kind: "completed" });
		const methods = h.api.calls.map((c) => c.method);
		expect(methods).toContain("sendRichMessage");
		expect(methods.filter((m) => m.toLowerCase().includes("draft"))).toEqual([]);
	});

	test("a plain conversation answers by text, never voice", async () => {
		const h = harness();
		await handleSkillCommand(harnessDeps(h), conv("dm:1", 1), "/skill demo");
		h.sinks[0]!.onTextDelta("a plain answer");
		await h.sinks[0]!.onDone({ kind: "completed" });
		expect(h.synthesized).toHaveLength(0);
		expect(h.api.calls.some((c) => c.method === "sendVoice")).toBe(false);
		expect(h.api.calls.some((c) => c.method === "sendMessage")).toBe(true);
	});

	function harnessDeps(h: Harness): SkillCommandDeps {
		return baseDeps(h, true);
	}
});

describe("/skill <url> (temp)", () => {
	test("fetches, scores, previews with a confirm row", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		await handleSkillCommand(
			depsWithFetch(h, fetchImpl),
			conv(),
			"/skill https://github.com/o/r/tree/main/demo do things",
		);
		const text = sent(h);
		expect(text).toContain("temp skill: demo");
		expect(text).toContain("injection check: clean");
		expect(text).toContain("held text: do things");
		expect(lastMarkup(h)).toHaveLength(2);
		expect(h.gateDecisions).toHaveLength(1);
		// The whole cached SKILL.md is scored — sentinel at the tail
		// proves no head-cut sampling.
		expect(h.gateTexts).toHaveLength(1);
		expect(h.gateTexts[0]!.length).toBeGreaterThan(8000);
		expect(h.gateTexts[0]!.endsWith("TAIL_SENTINEL")).toBe(true);
	});

	test("yes submits the held turn with the temp part", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		await handleSkillCommand(
			depsWithFetch(h, fetchImpl),
			conv(),
			"/skill https://github.com/o/r/tree/main/demo check things",
		);
		const invokeData = (lastMarkup(h)[0] as { callback_data: string }).callback_data;
		const parsed = parseTempSkillCallback(invokeData);
		expect(parsed?.op).toBe("invoke");
		await handleTempSkillCallback(depsWithFetch(h, fetchImpl), {
			id: "q1",
			data: invokeData,
			message: { message_id: 42, chat: { id: 1 } },
		});
		const parts = h.submitted[0]!.parts as Array<{ type: string; data?: unknown }>;
		expect(parts[0]!.type).toBe(SKILL_PART);
		const data = parts[0]!.data as { url: string; path: string };
		expect(data.url).toContain("github.com/o/r/tree/main/demo");
		expect(data.path).toContain(join(h.home, "state", "skillcache"));
		const edits = h.api.calls.filter((c) => c.method === "editMessageText");
		expect(edits.at(-1)!.args[2] as string).toContain("invoked into the conversation");
	});

	test("a fenced invoke stamps failure on the preview, not success", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		await handleSkillCommand(deps, conv(), "/skill https://github.com/o/r/tree/main/demo");
		const invokeData = (lastMarkup(h)[0] as { callback_data: string }).callback_data;
		// Shutdown fenced the lane: submitPersisted refuses, the sink hears fenced.
		deps.runtime = {
			submitPersisted: (_c: unknown, _m: unknown, s: TurnSink) => {
				void s.onDone({ kind: "fenced" });
				return false;
			},
		} as never;
		await handleTempSkillCallback(deps, {
			id: "q9",
			data: invokeData,
			message: { message_id: 42, chat: { id: 1 } },
		});
		expect(h.appended).toHaveLength(1);
		const edits = h.api.calls.filter((c) => c.method === "editMessageText");
		const stampedText = edits.at(-1)!.args[2] as string;
		expect(stampedText).toContain("not invoked");
		expect(stampedText).not.toContain("✅");
	});

	test("a second preview of a stamped cache reuses the first verdict — no rescore", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		await handleSkillCommand(deps, conv(), "/skill https://github.com/o/r/tree/main/demo");
		expect(sent(h)).toContain("injection check: clean");
		expect(h.gateDecisions).toHaveLength(1);
		// The gate now calls it malicious — the stamped verdict cannot move.
		deps.gate = {
			decide: (async () => {
				h.gateDecisions.push({ injection: 0.95 });
				return {
					answers: { injection: 0.95, severity: 0.9 },
					tokens: { input: 1, output: 1 },
					latencyMs: 5,
					model: "gate",
				};
			}) as never,
		};
		await handleSkillCommand(deps, conv(), "/skill https://github.com/o/r/tree/main/demo");
		const previews = sends(h).filter((t) => t.includes("temp skill: demo"));
		expect(previews.at(-1)).toContain("injection check: clean");
		expect(previews.at(-1)).not.toContain("malicious");
		expect(h.gateDecisions).toHaveLength(1);
	});

	test("fixture tarball bytes stay identical when source mtimes differ by more than a second", async () => {
		const first = await fixtureTarball();
		fixtureMtimeOverride = new Date(Date.now() + 5_000);
		try {
			const second = await fixtureTarball();
			expect(second).toEqual(first);
		} finally {
			fixtureMtimeOverride = null;
		}
	});

	test("drop submits nothing and stamps the preview", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		await handleSkillCommand(
			depsWithFetch(h, fetchImpl),
			conv(),
			"/skill https://github.com/o/r/tree/main/demo",
		);
		const dropData = (lastMarkup(h)[1] as { callback_data: string }).callback_data;
		await handleTempSkillCallback(depsWithFetch(h, fetchImpl), {
			id: "q2",
			data: dropData,
			message: { message_id: 42, chat: { id: 1 } },
		});
		expect(h.submitted).toHaveLength(0);
		const edits = h.api.calls.filter((c) => c.method === "editMessageText");
		expect(edits.at(-1)!.args[2] as string).toContain("dropped");
	});

	test("an expired token answers gone and submits nothing", async () => {
		const h = harness();
		await handleTempSkillCallback(harnessDeps(h), {
			id: "q3",
			data: "skilltmp:y:deadbeef",
			message: { message_id: 42, chat: { id: 1 } },
		});
		expect(h.submitted).toHaveLength(0);
		const edits = h.api.calls.filter((c) => c.method === "editMessageText");
		expect(edits.at(-1)!.args[2] as string).toContain("gone");
	});

	test("a pending past its TTL is expired, not invocable", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		await handleSkillCommand(deps, conv(), "/skill https://github.com/o/r/tree/main/demo");
		const invokeData = (lastMarkup(h)[0] as { callback_data: string }).callback_data;
		h.now = new Date(h.now.getTime() + 20 * 60 * 1000);
		await handleTempSkillCallback(deps, {
			id: "q4",
			data: invokeData,
			message: { message_id: 42, chat: { id: 1 } },
		});
		expect(h.submitted).toHaveLength(0);
		const edits = h.api.calls.filter((c) => c.method === "editMessageText");
		expect(edits.at(-1)!.args[2] as string).toContain("expired");
		const answers = h.api.calls.filter((c) => c.method === "answerCallbackQuery");
		expect((answers.at(-1)!.args[1] as { text: string }).text).toBe("expired");
	});

	test("an epoch bump between preview and tap fences the invoke — real store", async () => {
		const home = newHome();
		mkdirSync(join(home, "workspace", "skills"), { recursive: true });
		const { store } = openTestStore("goblin-skillcmd-real-");
		try {
			const real = store.resolve({ kind: "topic", chatId: -50, threadId: 7 }, "/w");
			const h = harness();
			const fetchImpl = (async () =>
				new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
			const deps = depsWithFetch(h, fetchImpl);
			deps.store = store;
			await handleSkillCommand(deps, real, "/skill https://github.com/o/r/tree/main/demo");
			const invokeData = (lastMarkup(h)[0] as { callback_data: string }).callback_data;
			// The fence /stop and /new both ride: the conversation epoch moves.
			store.bumpEpoch(real.id);
			await handleTempSkillCallback(deps, {
				id: "q5",
				data: invokeData,
				message: { message_id: 42, chat: { id: -50 } },
			});
			expect(h.submitted).toHaveLength(0);
			expect(store.history(real.id)).toHaveLength(0);
			const edits = h.api.calls.filter((c) => c.method === "editMessageText");
			expect(edits.at(-1)!.args[2] as string).toContain("moved on");
			const answers = h.api.calls.filter((c) => c.method === "answerCallbackQuery");
			expect((answers.at(-1)!.args[1] as { text: string }).text).toBe("stale");
			// Single-use still holds: a second tap is the unknown-token path.
			await handleTempSkillCallback(deps, {
				id: "q6",
				data: invokeData,
				message: { message_id: 42, chat: { id: -50 } },
			});
			const edits2 = h.api.calls.filter((c) => c.method === "editMessageText");
			expect(edits2.at(-1)!.args[2] as string).toContain("gone");
		} finally {
			store.close();
		}
	});

	test("a fence mid-fetch publishes no actionable preview", async () => {
		const h = harness();
		const ball = await fixtureTarball();
		const gate2 = deferred<void>();
		const fetchImpl = (async () => {
			await gate2.promise;
			return new Response(ball as never);
		}) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		const running = handleSkillCommand(
			deps,
			conv(),
			"/skill https://github.com/o/r/tree/main/demo",
		);
		h.conv = { ...h.conv, epoch: h.conv.epoch + 1 };
		gate2.resolve();
		await running;
		const text = sent(h);
		expect(text).toContain("cancelled");
		expect(text).not.toContain("Invoke");
		const markups = h.api.calls.filter(
			(c) =>
				c.method === "sendMessage" &&
				(c.args[2] as { reply_markup?: unknown })?.reply_markup !== undefined,
		);
		expect(markups).toHaveLength(0);
		expect(h.gateDecisions).toHaveLength(0);
	});

	test("a fence mid-score publishes no pending confirm", async () => {
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		const held = deferred<never>();
		deps.gate = {
			decide: (() => {
				h.conv = { ...h.conv, epoch: h.conv.epoch + 1 };
				return held.promise;
			}) as never,
		};
		const running = handleSkillCommand(
			deps,
			conv(),
			"/skill https://github.com/o/r/tree/main/demo",
		);
		await Bun.sleep(0);
		held.resolve({
			answers: { injection: 0.1, severity: 0.1 },
			tokens: { input: 1, output: 1 },
			latencyMs: 5,
			model: "gate",
		} as never);
		await running;
		const text = sent(h);
		expect(text).toContain("cancelled");
		expect(text).not.toContain("Invoke");
		const markups = h.api.calls.filter(
			(c) =>
				c.method === "sendMessage" &&
				(c.args[2] as { reply_markup?: unknown })?.reply_markup !== undefined,
		);
		expect(markups).toHaveLength(0);
	});

	test("a fence queued inside the score call itself is caught by the probe — no publish", async () => {
		// Regression for the synchronous probe: decide resolves and
		// queues an epoch bump for the very next microtask; the probe
		// must read the bumped epoch, not the pre-fetch capture. With an
		// await between probe and publish this race would be invisible.
		const h = harness();
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		deps.gate = {
			decide: (async () => {
				queueMicrotask(() => {
					h.conv = { ...h.conv, epoch: h.conv.epoch + 1 };
				});
				return {
					answers: { injection: 0.1, severity: 0.1 },
					tokens: { input: 1, output: 1 },
					latencyMs: 5,
					model: "gate",
				};
			}) as never,
		};
		await handleSkillCommand(deps, conv(), "/skill https://github.com/o/r/tree/main/demo");
		expect(sent(h)).toContain("cancelled");
		expect(sent(h)).not.toContain("Invoke");
		const markups = h.api.calls.filter(
			(c) =>
				c.method === "sendMessage" &&
				(c.args[2] as { reply_markup?: unknown })?.reply_markup !== undefined,
		);
		expect(markups).toHaveLength(0);
	});

	test("a confirmed temp in a shared topic: durable note first, voice sink delivers", async () => {
		const h = harness({ cfg: baseConfig({ kind: "edge", voice: "en-US-Ava" }) });
		h.conv = { ...conv("tg:-100:7", -100, 0), voice: true };
		const fetchImpl = (async () =>
			new Response((await fixtureTarball()) as never)) as unknown as typeof fetch;
		const deps = depsWithFetch(h, fetchImpl);
		await handleSkillCommand(deps, h.conv, "/skill https://github.com/o/r/tree/main/demo");
		const invokeData = (lastMarkup(h)[0] as { callback_data: string }).callback_data;
		await handleTempSkillCallback(deps, {
			id: "q8",
			data: invokeData,
			message: { message_id: 42, chat: { id: -100 } },
		});
		expect(h.submitted).toHaveLength(1);
		const durable = h.appended[0]!.parts as Array<{ type: string; text?: string }>;
		expect(durable[0]!.type).toBe("text");
		expect(durable[0]!.text).toBe(SHARED_CHAT_NOTE);
		expect(durable[1]!.type).toBe(SKILL_PART);
		// The callback built the real configured sink — voice mode
		// synthesizes and sends audio, not text.
		h.sinks[0]!.onTextDelta("spoken answer");
		await h.sinks[0]!.onDone({ kind: "completed" });
		expect(h.synthesized).toEqual(["spoken answer"]);
		expect(h.api.calls.some((c) => c.method === "sendVoice")).toBe(true);
	});

	test("no gate wired: temp answers unavailable, nothing submitted", async () => {
		const h = harness({ gate: false });
		await handleSkillCommand(
			harnessDeps(h),
			conv(),
			"/skill https://github.com/o/r/tree/main/demo",
		);
		expect(h.submitted).toHaveLength(0);
		expect(sent(h)).toContain("temp skills are unavailable");
	});

	function depsWithFetch(h: Harness, fetchImpl: typeof fetch): SkillCommandDeps {
		const deps = baseDeps(h, true);
		deps.fetchImpl = fetchImpl;
		return deps;
	}

	function harnessDeps(h: Harness): SkillCommandDeps {
		return baseDeps(h, h.gateWired);
	}
});

// A canonical codeload-style tarball: r-main/demo/SKILL.md plus a
// script dir, so whole-dir staging is observable.
let fixtureMtimeOverride: Date | null = null;

async function fixtureTarball(): Promise<Uint8Array> {
	const src = tmpDir("goblin-skillfixture-");
	mkdirSync(join(src, "r-main", "demo", "scripts"), { recursive: true });
	const skillFile = join(src, "r-main", "demo", "SKILL.md");
	const scriptFile = join(src, "r-main", "demo", "scripts", "run.sh");
	writeFileSync(
		skillFile,
		"---\nname: demo\ndescription: the demo skill\n---\n" + "pad ".repeat(2500) + "TAIL_SENTINEL",
	);
	writeFileSync(scriptFile, "echo hi\n");
	if (fixtureMtimeOverride !== null) {
		utimesSync(skillFile, fixtureMtimeOverride, fixtureMtimeOverride);
		utimesSync(scriptFile, fixtureMtimeOverride, fixtureMtimeOverride);
	}
	const outDir = tmpDir("goblin-skillfixout-");
	const ball = join(outDir, "b.tgz");
	const proc = Bun.spawn(
		[
			"bash",
			"-o",
			"pipefail",
			"-c",
			'tar --mtime=@0 --owner=0 --group=0 --numeric-owner --sort=name -cf - r-main | gzip -n > "$1"',
			"fixture-tarball",
			ball,
		],
		{ cwd: src },
	);
	if ((await proc.exited) !== 0) throw new Error("fixture tar failed");
	return await Bun.file(ball).bytes();
}
