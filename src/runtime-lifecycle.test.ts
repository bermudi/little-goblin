import { describe, expect, test } from "bun:test";
import { openStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import { HANDOVER_PART, type HandoverCard } from "./handover-message.ts";
import type { Message } from "./message.ts";
import { Reviewer } from "./reviewer.ts";
import { type ConversationEvent } from "./runtime-lanes.ts";
import { Runtime, type RuntimeDeps, userMessage } from "./runtime.ts";
import { foldSummary } from "./testkit/fake-summary.ts";
import { deferred, RecordingSink, sleep, tmpDb, tmpDir, useHome, waitUntil } from "./testkit.ts";
import type { ScriptedModel } from "./testkit/turn-script.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { appendInterruptedProgress } from "./turn/unlanded-progress.ts";

function rig(deps: Partial<RuntimeDeps> = {}) {
	useHome("goblin-runtime-lifecycle-");
	const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
	const conv = store.resolve(appAddress("lifecycle"), "/w");
	const script = sdkScript();
	const runtime = new Runtime({ store, engines: script.engines, buildStep: () => script.step(), ...deps });
	runtime.mount({ makeTools: () => ({}) });
	return { store, conv, script, runtime };
}

function say(text: string): Message {
	return userMessage([{ type: "text", text }]);
}

function reply(script: ScriptedModel, text: string): void {
	script.script({ kind: "reply", parts: [{ type: "text", text }] });
}

function hold(script: ScriptedModel, text: string) {
	const entered = deferred<void>();
	const gate = deferred<void>();
	script.script({ kind: "hold", parts: [{ type: "text", text }], gate: gate.promise, entered: () => entered.resolve() });
	return { entered: entered.promise, release: () => gate.resolve() };
}

function submit(r: ReturnType<typeof rig>, message: Message): RecordingSink {
	const sink = new RecordingSink();
	r.runtime.submit(r.conv, message, sink);
	return sink;
}

const idle = (r: ReturnType<typeof rig>) => waitUntil(() => !r.runtime.busy(r.conv.id), "lane drains");

function userTexts(r: ReturnType<typeof rig>): string[] {
	return r.store
		.history(r.conv.id)
		.filter((message) => message.role === "user")
		.map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
}

describe("queued app input", () => {
	test("can only be queued while the chat is working", async () => {
		const r = rig();
		expect(() => r.runtime.submitPending(r.conv, say("later"), "followUp", new RecordingSink())).toThrow("idle");
		expect(r.runtime.listPending(r.conv.id)).toEqual([]);
		r.store.close();
	});

	test("the open app hears when it starts and when a stop strands it", async () => {
		const r = rig();
		const events: ConversationEvent["type"][] = [];
		r.runtime.subscribeConversation(r.conv.id, (event) => events.push(event.type));
		try {
			const first = hold(r.script, "one");
			const second = hold(r.script, "two");
			submit(r, say("first"));
			await first.entered;
			r.runtime.submitPending(r.conv, say("second"), "followUp", new RecordingSink());
			events.length = 0;
			first.release();
			await second.entered;
			expect(events).toContain("pending");
			expect(r.runtime.listPending(r.conv.id)).toEqual([]);

			r.runtime.submitPending(r.conv, say("third"), "followUp", new RecordingSink());
			events.length = 0;
			const stopped = r.runtime.stop(r.conv.id);
			expect(stopped.notSent.map((item) => item.message.parts)).toEqual([say("third").parts]);
			expect(events).toContain("pending");
			second.release();
			await stopped.active;
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("is not lost when writing it into the chat fails mid-turn", async () => {
		useHome("goblin-runtime-lifecycle-");
		const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
		const conv = store.resolve(appAddress("claim-fails"), "/w");
		const script = sdkScript();
		let failures = 1;
		const flaky = new Proxy(store, {
			get(target, key) {
				if (key === "append") {
					return (...args: Parameters<typeof store.append>) => {
						const text = args[1].flatMap((m) => m.parts).some((part) => part.type === "text" && part.text === "second");
						if (text && failures-- > 0) throw new Error("disk full");
						return target.append(...args);
					};
				}
				const value: unknown = Reflect.get(target, key);
				return typeof value === "function" ? (value.bind(target) as unknown) : value;
			},
		});
		const runtime = new Runtime({ store: flaky, engines: script.engines, buildStep: () => script.step() });
		runtime.mount({ makeTools: () => ({}) });
		try {
			const entered = deferred<void>();
			const gate = deferred<void>();
			script.script(
				{ kind: "hold", parts: [{ type: "tool-call", toolName: "absent", input: {} }], gate: gate.promise, entered: () => entered.resolve() },
				{ kind: "reply", parts: [{ type: "text", text: "two" }] },
				{ kind: "reply", parts: [{ type: "text", text: "spare" }] },
			);
			runtime.submit(conv, say("first"), new RecordingSink());
			await entered.promise;
			const second = new RecordingSink();
			runtime.submitPending(conv, say("second"), "steer", second);
			gate.resolve();
			await second.done;
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			const written = store.history(conv.id).filter((m) => m.role === "user").length;
			expect(written).toBe(2);
			expect(runtime.listPending(conv.id)).toEqual([]);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("shows as not sent when writing it into the chat fails at the start of its turn", async () => {
		useHome("goblin-runtime-lifecycle-");
		const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
		const conv = store.resolve(appAddress("claim-fails-first"), "/w");
		const script = sdkScript();
		const full = new Proxy(store, {
			get(target, key) {
				if (key === "append") {
					return (...args: Parameters<typeof store.append>) => {
						const text = args[1].flatMap((m) => m.parts).some((part) => part.type === "text" && part.text === "second");
						if (text) throw new Error("disk full");
						return target.append(...args);
					};
				}
				const value: unknown = Reflect.get(target, key);
				return typeof value === "function" ? (value.bind(target) as unknown) : value;
			},
		});
		const runtime = new Runtime({ store: full, engines: script.engines, buildStep: () => script.step() });
		runtime.mount({ makeTools: () => ({}) });
		try {
			const first = hold(script, "one");
			runtime.submit(conv, say("first"), new RecordingSink());
			await first.entered;
			const second = new RecordingSink();
			runtime.submitPending(conv, say("second"), "followUp", second);
			first.release();
			expect(await second.done).toEqual({ kind: "error", message: "that message was not sent: disk full" });
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			expect(runtime.listPending(conv.id).map((input) => input.status)).toEqual(["notSent"]);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("stays queued when removing it fails", async () => {
		const r = rig();
		try {
			const first = hold(r.script, "one");
			reply(r.script, "two");
			submit(r, say("first"));
			await first.entered;
			const sink = new RecordingSink();
			const id = r.runtime.submitPending(r.conv, say("second"), "followUp", sink);
			r.store.db.run("CREATE TEMP TRIGGER stuck BEFORE DELETE ON app_pending_input BEGIN SELECT RAISE(ABORT, 'locked'); END");
			expect(() => r.runtime.dequeuePending(r.conv.id, id)).toThrow("locked");
			expect(r.runtime.listPending(r.conv.id).map((row) => row.status)).toEqual(["waiting"]);
			r.store.db.run("DROP TRIGGER stuck");
			first.release();
			expect((await sink.done).kind).toBe("completed");
			await idle(r);
			expect(userTexts(r)).toEqual(["first", "second"]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
});

test("a handover card gets its own turn, not one shared with the message waiting ahead of it", async () => {
	const r = rig();
	try {
		const first = hold(r.script, "one");
		reply(r.script, "about the question");
		reply(r.script, "about the card");
		submit(r, say("first"));
		await first.entered;
		const card: Message = {
			id: "card",
			role: "user",
			parts: [{ type: HANDOVER_PART, data: { direction: "received", from: "builder", to: "goblin", request: "the build is green", chains: ["chain-1"] } satisfies HandoverCard }],
		};
		const asked = submit(r, say("unrelated question"));
		const carded = submit(r, card);
		first.release();
		await Promise.all([asked.done, carded.done]);
		expect(asked.text).toBe("about the question");
		expect(carded.text).toBe("about the card");
	} finally {
		await r.runtime.shutdown();
		r.store.close();
	}
});

test("shutdown waits for a running turn to finish writing", async () => {
	const r = rig();
	const entered = deferred<void>();
	const gate = deferred<void>();
	const building = rig({
		buildStep: async () => {
			entered.resolve();
			await gate.promise;
			return r.script.step();
		},
	});
	submit(building, say("work"));
	await entered.promise;
	let down = false;
	const shutdown = building.runtime.shutdown().then(() => {
		down = true;
	});
	await sleep(20);
	expect(down).toBe(false);
	gate.resolve();
	await shutdown;
	expect(building.runtime.busy(building.conv.id)).toBe(false);
	building.store.close();
	r.store.close();
});

describe("background skill review", () => {
	function reviewing(r: ReturnType<typeof rig>, gate: Promise<void>, atGate: () => void) {
		let reviews = 0;
		r.runtime.setReviewer(
			new Reviewer({
				gate: {
					decide: async () => {
						atGate();
						await gate;
						return { answers: { correction: 1 }, inputTokens: 1, cost: 0 };
					},
				},
				thresholds: { correction: 0.8, procedure: 0.8, reuse: 0.6 },
				queueCap: 3,
				evidence: { calls: 8, argChars: 300, outChars: 300 },
				reviewModel: async () => {
					reviews++;
					throw new Error("no review model");
				},
				store: r.store,
				skillsDir: tmpDir("goblin-runtime-lifecycle-skills-"),
				proposedDir: tmpDir("goblin-runtime-lifecycle-proposed-"),
				workspaceDir: tmpDir("goblin-runtime-lifecycle-workspace-"),
				notify: async () => {},
			}),
		);
		return () => reviews;
	}

	test.each(["nothing", "stop", "shutdown"] as const)("a finished turn is reviewed unless stopped: %s", async (how) => {
		const r = rig();
		const gate = deferred<void>();
		const atGate = deferred<void>();
		const reviews = reviewing(r, gate.promise, () => atGate.resolve());
		reply(r.script, "answer");
		expect((await submit(r, say("save this")).done).kind).toBe("completed");
		await atGate.promise;
		await idle(r);
		if (how === "stop") expect(r.runtime.stop(r.conv.id).reviewsCancelled).toBe(1);
		if (how === "shutdown") await r.runtime.shutdown();
		gate.resolve();
		if (how === "nothing") await waitUntil(() => reviews() === 1, "the review starts");
		else await sleep(50);
		expect(reviews()).toBe(how === "nothing" ? 1 : 0);
		await r.runtime.shutdown();
		r.store.close();
	});
});

describe("a turn that crashes", () => {
	test("leaves the failure in the chat and tells the open reply why", async () => {
		useHome("goblin-runtime-lifecycle-");
		const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
		const conv = store.resolve(appAddress("crash"), "/w");
		const script = sdkScript();
		const broken = new Proxy(store, {
			get(target, key) {
				if (key === "getCompaction") {
					return () => {
						throw new Error("compaction table unreadable");
					};
				}
				const value: unknown = Reflect.get(target, key);
				return typeof value === "function" ? (value.bind(target) as unknown) : value;
			},
		});
		const runtime = new Runtime({
			store: broken,
			engines: script.engines,
			buildStep: () => script.step(),
			turnJournal: openTurnJournal(store.db),
		});
		runtime.mount({ makeTools: () => ({}) });
		const ended: string[] = [];
		runtime.subscribeConversation(conv.id, (event) => {
			if (event.type !== "turn-start") return;
			runtime.attachLiveChunks(conv.id, () => {}, (done) => ended.push(done.kind === "error" ? done.message : done.kind));
		});
		const sink = new RecordingSink();
		runtime.submit(conv, say("hello"), sink);
		expect(await sink.done).toMatchObject({ kind: "error", message: "compaction table unreadable" });
		await waitUntil(() => !runtime.busy(conv.id), "lane drains");
		expect(ended).toEqual(["compaction table unreadable"]);
		expect(JSON.stringify(store.history(conv.id))).toContain("compaction table unreadable");
		store.close();
	});
});

test("an app watching the reply still counts as watching when the turn ends", async () => {
	const r = rig();
	try {
		const held = hold(r.script, "answer");
		const atEnd = deferred<boolean>();
		const sink = new RecordingSink();
		const done = sink.onDone.bind(sink);
		sink.onDone = (outcome) => {
			atEnd.resolve(r.runtime.turnHadWatchersAtEnd(r.conv.id));
			return done(outcome);
		};
		r.runtime.submit(r.conv, say("hello"), sink);
		await held.entered;
		expect(r.runtime.attachLiveChunks(r.conv.id, () => {}, () => {})).not.toBeNull();
		held.release();
		expect(await atEnd.promise).toBe(true);
		await idle(r);
		expect(r.runtime.turnHadWatchersAtEnd(r.conv.id)).toBe(false);
	} finally {
		await r.runtime.shutdown();
		r.store.close();
	}
});

describe("a message steered into a running turn", () => {
	test("is reported as part of that run, so a wake is not sent a second time", async () => {
		useHome("goblin-runtime-lifecycle-");
		const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
		const conv = store.resolve(appAddress("steered"), "/w");
		const script = sdkScript();
		const runtime = new Runtime({
			store,
			engines: script.engines,
			buildStep: () => script.step(),
			turnJournal: openTurnJournal(store.db),
		});
		const joined: { runId: string; seqs: number[] }[] = [];
		let started = "";
		runtime.mount({
			makeTools: () => ({}),
			runOwnership: {
				begin: (run) => {
					started ||= run.runId;
				},
				members: (runId, _conversationId, seqs) => joined.push({ runId, seqs }),
				end() {},
			},
		});
		try {
			const entered = deferred<void>();
			const gate = deferred<void>();
			script.script(
				{ kind: "hold", parts: [{ type: "tool-call", toolName: "absent", input: {} }], gate: gate.promise, entered: () => entered.resolve() },
				{ kind: "reply", parts: [{ type: "text", text: "both" }] },
			);
			runtime.submit(conv, say("first"), new RecordingSink());
			await entered.promise;
			const second = new RecordingSink();
			runtime.submit(conv, say("second"), second);
			gate.resolve();
			await second.done;
			const steered = store.historyDetail(conv.id).filter((entry) => entry.message.role === "user")[1]!;
			expect(joined).toEqual([{ runId: started, seqs: [steered.seq] }]);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});
});

describe("a reply that was cut off", () => {
	function journaled(deps: Partial<RuntimeDeps> = {}) {
		useHome("goblin-runtime-lifecycle-");
		const store = openStore(tmpDb("goblin-runtime-lifecycle-"));
		const conv = store.resolve(appAddress("cut-off"), "/w");
		const script = sdkScript();
		const journal = openTurnJournal(store.db);
		const runtime = new Runtime({
			store,
			engines: script.engines,
			buildStep: () => script.step(),
			turnJournal: journal,
			...deps,
		});
		runtime.mount({ makeTools: () => ({}) });
		const status = () =>
			store.db.query<{ status: string }, []>("SELECT status FROM turn_runs").all().map((row) => row.status);
		const recorded = () =>
			store
				.history(conv.id)
				.filter((message) => message.role === "system")
				.flatMap((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])))
				.join("\n");
		return { store, conv, script, runtime, status, recorded };
	}

	test("by a restart is left for the next start to report", async () => {
		const r = journaled();
		const model = hold(r.script, "half");
		r.runtime.submit(r.conv, say("work"), new RecordingSink());
		await model.entered;
		const down = r.runtime.shutdown();
		model.release();
		await down;
		expect(r.status()).toEqual(["running"]);
		expect(r.recorded()).toBe("");
		r.store.close();
	});

	test("by Stop is recorded as stopped, not as a restart", async () => {
		const r = journaled();
		const model = hold(r.script, "half");
		r.runtime.submit(r.conv, say("work"), new RecordingSink());
		await model.entered;
		const stopped = r.runtime.stop(r.conv.id);
		model.release();
		await stopped.active;
		await waitUntil(() => !r.runtime.busy(r.conv.id), "lane drains");
		expect(r.status()).toEqual(["fenced"]);
		expect(r.recorded()).toContain("was stopped");
		expect(r.recorded()).not.toContain("shutting down");
		await r.runtime.shutdown();
		r.store.close();
	});

	test("by a restart during a fold is left for the next start to report", async () => {
		const folding = deferred<void>();
		const fold = deferred<void>();
		const r = journaled({
			compaction: {
				modelRef: () => "m",
				contextWindow: () => 1000,
				summarize: async (_conv, _system, prompt) => {
					folding.resolve();
					await fold.promise;
					return foldSummary("older talk", prompt);
				},
			},
		});
		for (let i = 0; i < 3; i++) {
			r.store.append(r.conv.id, [say(`older question ${i} ${"x".repeat(2_000)}`)]);
			r.store.append(r.conv.id, [
				{ id: `old-${i}`, role: "assistant", parts: [{ type: "text", text: "y".repeat(2_000) }] },
			]);
		}
		r.script.script({
			kind: "fail",
			parts: [],
			error: { status: 400, message: "This model's maximum context length is 1000 tokens. However, your messages resulted in 1300 tokens." },
		});
		r.runtime.submit(r.conv, say("work"), new RecordingSink());
		await folding.promise;
		const down = r.runtime.shutdown();
		fold.resolve();
		await down;
		expect(r.status()).toEqual(["running"]);
		r.store.close();
	});
});

test.each([
	["stop", "aborted", 0],
	["restart alone", "interrupted", 1],
] as const)("a restart during a reply after %s records it as %s", async (how, kind, rings) => {
	useHome("goblin-runtime-lifecycle-");
	const dbPath = tmpDb("goblin-runtime-lifecycle-");
	const store = openStore(dbPath);
	const conv = store.resolve(appAddress("cut"), "/w");
	const script = sdkScript();
	const runtime = new Runtime({
		store,
		engines: script.engines,
		buildStep: () => script.step(),
		turnJournal: openTurnJournal(store.db),
	});
	runtime.mount({ makeTools: () => ({}) });
	const held = hold(script, "half");
	runtime.submit(conv, say("go"), new RecordingSink());
	await held.entered;
	if (how === "stop") runtime.stop(conv.id);
	const down = runtime.shutdown();
	held.release();
	await down;
	store.close();

	const next = openStore(dbPath);
	const journal = openTurnJournal(next.db, {
		onInterrupted: (run, calls) => appendInterruptedProgress(next, run, calls),
	});
	const records = next.history(conv.id).filter((message) => message.role === "system");
	expect(records.map((message) => message.metadata)).toMatchObject([{ unlanded: { kind } }]);
	expect(journal.pendingRings()).toHaveLength(rings);
	next.close();
});
