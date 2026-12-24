// Wake dispatcher — the delivery half of durable wakes: commit once,
// submitPersisted, link the claimed wake to the journal run that
// actually owns its trigger (initial claim, resume queue claim,
// steer join, resume/overflow retarget), settle on the run's terminal
// stamp. Fakes live at the edges: the model is scripted, the runtime
// is real, the store/journal/wake store are real SQLite.

import { foldSummary } from "./testkit/fake-summary.ts";
import { describe, expect, spyOn, test as bunTest } from "bun:test";
import { defineTool, type Tools } from "./tool.ts";
import type { Message } from "./message.ts";
import { appAddress } from "./conversation-address.ts";
import { HANDOVER_WORK_PART } from "./handover-message.ts";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { Runtime, type RuntimeDeps, userMessage } from "./runtime.ts";

import type { TurnToolMaker } from "./turn/tool-authority.ts";
import { openTurnJournal, type TurnJournal } from "./turn-journal.ts";
import { deferred, HeadlessSink, RecordingSink, sleep, tmpDb, waitUntil } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import type { ScriptedModel } from "./testkit/turn-script.ts";
import { makeWakeDispatcher, type WakeDispatcher } from "./wake-dispatcher.ts";
import { openWakeStore, type ReconcilePlan, type WakeStore } from "./wake-store.ts";
import type { Config } from "./config-schema.ts";
import { lastUserSeq } from "./test-helpers/last-user-seq.ts";

setLogFile(null);

const adapters = [sdkScript, claudeScript] as const;
const appConfig = {
	model: "unused/m",
	thinking: "medium",
	providers: {},
	tts: false,
	favorites: [],
	modelFallbacks: [],
	operators: [],
	allowedUsers: [],
	telegram: { enabled: false, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
} as unknown as Config;
const engineName = (make: (typeof adapters)[number]) =>
	make === sdkScript ? "ai-sdk" : "claude-code";

type Store = ReturnType<typeof openStore>;
type Conv = ReturnType<Store["resolve"]>;

interface Rig {
	store: Store;
	conv: Conv;
	journal: TurnJournal;
	wakes: WakeStore;
	runtime: Runtime;
	dispatcher: WakeDispatcher;
}

// The composition's shape: a real Runtime with the journal and the
// ownership hooks mounted after the dispatcher exists — same stage order
// index.ts builds, minus Telegram.
function createRig(
	opts: {
		model?: ScriptedModel;
		adapter?: (typeof adapters)[number];
		tools?: Tools;
		makeTools?: TurnToolMaker;
		store?: Store;
		buildStep?: RuntimeDeps["buildStep"];
		compaction?: NonNullable<RuntimeDeps["compaction"]>;
		captureConversation?: RuntimeDeps["captureConversation"];
		wrapWakes?: (wakes: WakeStore) => WakeStore;
	} = {},
): Rig {
	const model = opts.model ?? (opts.adapter ?? sdkScript)();
	if (opts.model === undefined) {
		model.script({ kind: "reply", parts: [{ type: "text", text: "ok" }] });
	}
	const store = opts.store ?? openStore(tmpDb("goblin-wd-"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	const journal = openTurnJournal(store.db);
	const wakes = opts.wrapWakes?.(openWakeStore(store.db)) ?? openWakeStore(store.db);
	let dispatcher!: WakeDispatcher;
	const runtime = new Runtime({
		engines: model.engines,
		store,
		turnJournal: journal,
		buildStep: opts.buildStep ?? (() => model.step()),
		...(opts.compaction === undefined ? {} : { compaction: opts.compaction }),
		...(opts.captureConversation === undefined
			? {}
			: { captureConversation: opts.captureConversation }),
	});
	dispatcher = makeWakeDispatcher({
		store,
		wakes,
		journal,
		runtime,
		sinkFor: () => new HeadlessSink(),
	});
	runtime.mount({
		makeTools: opts.makeTools ?? (() => opts.tools ?? {}),
		runOwnership: dispatcher.hooks,
	});
	return { store, conv, journal, wakes, runtime, dispatcher };
}

const dev = (r: Rig, key: string, text = "worker went idle") =>
	r.dispatcher.record({
		sourceKey: key,
		conversationId: r.conv.id,
		kind: "done-candidate",
		text,
		facts: {},
		origin: "observer",
	});

const wake = (r: Rig, wakeId: number) => r.wakes.get(wakeId)!;
const texts = (r: Rig) =>
	r.store
		.historyEntries(r.conv.id)
		.filter((e) => e.message.role === "user")
		.map((e) => e.message);

// A wake claimed and appended but never submitted — the crash window
// between commit and submitPersisted, staged by hand.
function claimedOnly(r: Rig, key: string, text = "the one line") {
	const rec = r.wakes.record({
		sourceKey: key,
		conversationId: r.conv.id,
		kind: "done-candidate",
		text,
		facts: {},
		origin: "observer",
	});
	const claimed = r.wakes.commit(rec.wakeId, (t) => {
		const message: Message = { id: t.id, role: "user", parts: [{ type: "text", text: t.text }] };
		r.store.append(r.conv.id, [message]);
	});
	return claimed;
}

for (const make of adapters) {
describe(`wake dispatcher — ${engineName(make)}`, () => {
	const rig = (opts: Parameters<typeof createRig>[0] = {}) =>
		createRig({ ...opts, adapter: make });
	function test(name: string, run: () => void | Promise<void>) {
		bunTest(`${engineName(make)}: ${name}`, run);
	}
	test("a pending wake recorded for an old roll is delivered to the newest roll", async () => {
		const r = rig();
		const a = r.store.rollApp(appConfig);
		const rec = r.wakes.record({
			sourceKey: "roll-pending-pump",
			conversationId: a.id,
			kind: "done",
			text: "newest only",
			facts: {},
			origin: "test",
		});
		const b = r.store.rollApp(appConfig);
		r.dispatcher.pump();
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "retargeted wake settled");
		expect(r.store.history(a.id)).toEqual([]);
		expect(r.store.history(b.id).some((m) => m.id === wake(r, rec.wakeId).messageId)).toBe(true);
		expect(r.store.db.query("SELECT run_id FROM turn_runs WHERE conversation_id = ?").all(a.id)).toEqual([]);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a delivered mail watch wake is stamped with its kind", async () => {
		const r = rig();
		const rec = r.dispatcher.record({
			sourceKey: "watch-mail-stamp",
			conversationId: r.conv.id,
			kind: "watch",
			text: "[watch #7 fired] Mail arrived in inbox: hi\n\nFrom: stranger@example.test\nSubject: meet at noon",
			facts: {},
			origin: "mailbox-watcher",
		});
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "mail watch wake settled");
		const delivered = r.store.history(r.conv.id).find((m) => m.id === wake(r, rec.wakeId).messageId);
		expect(delivered?.metadata).toEqual({ goblinOrigin: "watch" });
		expect(delivered?.parts[0]).toEqual({
			type: "text",
			text: "[watch #7 fired] Mail arrived in inbox: hi\n\nFrom: stranger@example.test\nSubject: meet at noon",
		});
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a wake claimed before a new roll stays and runs in its original roll", async () => {
		const r = rig();
		const a = r.store.rollApp(appConfig);
		const rec = r.wakes.record({
			sourceKey: "roll-claimed-pump",
			conversationId: a.id,
			kind: "done",
			text: "already claimed",
			facts: {},
			origin: "test",
		});
		r.wakes.commit(rec.wakeId, (t) => {
			r.store.append(t.conversationId, [{
				id: t.id,
				role: "user",
				parts: [{ type: "text", text: t.text }],
			}]);
		});
		const b = r.store.rollApp(appConfig);
		r.dispatcher.pump();
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "original wake settled");
		expect(r.store.history(a.id).some((m) => m.id === wake(r, rec.wakeId).messageId)).toBe(true);
		expect(r.store.history(b.id)).toEqual([]);
		expect(r.store.db.query("SELECT run_id FROM turn_runs WHERE conversation_id = ?").all(a.id)).toHaveLength(1);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a pending old-roll wake steers into the newest roll's live turn", async () => {
		const gate = deferred<void>();
		const model = make();
		model.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "held" }] },
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
		);
		const r = rig({
			model,
			tools: {
				probe: defineTool({
					description: "test tool",
					input: z.object({}),
					execute: async () => {
						await gate.promise;
						return { ok: true };
					},
				}),
			},
		});
		const a = r.store.rollApp(appConfig);
		const b = r.store.rollApp(appConfig);
		const sink = new RecordingSink();
		r.runtime.submit(b, userMessage([{ type: "text", text: "hold this turn" }]), sink);
		await sink.firstToolCall;
		const rec = r.wakes.record({
			sourceKey: "roll-steer",
			conversationId: a.id,
			kind: "done",
			text: "steer newest",
			facts: {},
			origin: "test",
		});
		r.dispatcher.pump();
		gate.resolve();
		await sink.done;
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "steered wake settled");
		expect(wake(r, rec.wakeId).conversationId).toBe(b.id);
		expect(r.store.history(a.id)).toEqual([]);
		expect(r.store.history(b.id).some((m) => m.id === wake(r, rec.wakeId).messageId)).toBe(true);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("/stop before journal creation never resubmits the canceled wake", async () => {
		const model = make();
		model.script({ kind: "reply", parts: [{ type: "text", text: "must not run" }] });
		const r = rig({ model });
		const rec = dev(r, "immediate-stop");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		await r.runtime.stop(r.conv.id).settled;
		await waitUntil(
			() => !r.runtime.isAdmitted(r.conv.id, wake(r, rec.wakeId).messageId),
			"canceled admission drained",
		);
		r.dispatcher.pump();
		expect(wake(r, rec.wakeId).state).toBe("failed");
		// Reopening the store must preserve the cancellation fence.
		const reopened = openWakeStore(r.store.db);
		expect(reopened.reconcile(new Date().toISOString(), () => null).toResubmit).toHaveLength(0);
		expect(model.calls()).toBe(0);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a pre-run failure fails the wake closed — no re-admission loop", async () => {
		const model = make();
		model.script({ kind: "reply", parts: [{ type: "text", text: "must not run" }] });
		// The attempt dies before its run row begins — the window where
		// reconcile has no run to read and would re-admit every pump.
		const r = rig({
			model,
			makeTools: () => {
				throw new Error("project dir vanished");
			},
		});
		const rec = dev(r, "prerun:1");
		await waitUntil(
			() => wake(r, rec.wakeId).state === "failed",
			"pre-run failure failed the wake",
		);
		expect(wake(r, rec.wakeId).state).toBe("failed");
		expect(wake(r, rec.wakeId).lastError).toContain("project dir vanished");
		// The trigger landed exactly once and nothing re-admits it.
		const submissions = texts(r).length;
		expect(submissions).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 20));
		r.dispatcher.pump();
		r.dispatcher.pump();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(texts(r).length).toBe(submissions);
		expect(wake(r, rec.wakeId).state).toBe("failed");
		expect(model.calls()).toBe(0);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a refused admission fails the wake closed — no re-admission loop", async () => {
		const model = make();
		model.script({ kind: "reply", parts: [{ type: "text", text: "must not run" }] });
		let captures = 0;
		const r = rig({
			model,
			// Settings admission dies before the run row exists — the same
			// unlinked-claim window as a pre-run crash, and reconcile has
			// nothing to read either way.
			captureConversation: () => {
				captures += 1;
				throw new Error("settings store wedged");
			},
		});
		const rec = dev(r, "admission:1");
		await waitUntil(() => wake(r, rec.wakeId).state === "failed", "wake failed closed");
		expect(wake(r, rec.wakeId).lastError).toContain("settings store wedged");
		// No pump re-admits the trigger: the capture side effect would fire
		// once per admitted attempt, so a resubmission loop shows here.
		r.dispatcher.pump();
		r.dispatcher.pump();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(captures).toBe(1);
		expect(model.calls()).toBe(0);
		expect(wake(r, rec.wakeId).state).toBe("failed");
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a wedged pre-run closure write fences resubmission until the store heals", async () => {
		const model = make();
		model.script({ kind: "reply", parts: [{ type: "text", text: "must not run" }] });
		let builds = 0;
		let closures = 0;
		let healed = false;
		const r = rig({
			model,
			makeTools: () => {
				builds += 1;
				throw new Error("project dir vanished");
			},
			wrapWakes: (base) => ({
				...base,
				failUnlinked: (wakeId, error) => {
					closures += 1;
					if (healed) return base.failUnlinked(wakeId, error);
					throw new Error("wake store wedged");
				},
			}),
		});
		const rec = dev(r, "prerun:wedged");
		await waitUntil(() => builds === 1, "first attempt died pre-run");
		await waitUntil(
			() => !r.runtime.isAdmitted(r.conv.id, wake(r, rec.wakeId).messageId),
			"failed attempt settled",
		);
		// The terminal write refuses: the wake stays claimed, but the
		// process-local fence turns each pump into a closure retry —
		// never a resubmission.
		r.dispatcher.pump();
		r.dispatcher.pump();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(builds).toBe(1);
		expect(closures).toBeGreaterThanOrEqual(3);
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		healed = true;
		r.dispatcher.pump();
		expect(wake(r, rec.wakeId).state).toBe("failed");
		expect(wake(r, rec.wakeId).lastError).toContain("turn failed before its run started");
		r.dispatcher.pump();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(builds).toBe(1);
		expect(model.calls()).toBe(0);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a refused pre-run closure logs one severity on the first attempt and on every retry", async () => {
		const captured: string[] = [];
		setLogFile("wake-dispatcher-closure-log-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		try {
			const model = make();
			let builds = 0;
			let healed = false;
			const r = rig({
				model,
				makeTools: () => {
					builds += 1;
					throw new Error("project dir vanished");
				},
				wrapWakes: (base) => ({
					...base,
					failUnlinked: (wakeId, error) => (healed ? base.failUnlinked(wakeId, error) : false),
				}),
			});
			const rec = dev(r, "prerun:refused");
			await waitUntil(() => builds === 1, "first attempt died pre-run");
			await waitUntil(
				() => !r.runtime.isAdmitted(r.conv.id, wake(r, rec.wakeId).messageId),
				"failed attempt settled",
			);
			r.dispatcher.pump();
			r.dispatcher.pump();
			expect(builds).toBe(1);
			healed = true;
			r.dispatcher.pump();
			await r.runtime.shutdown();
			r.store.close();
			const lines = captured
				.map((line) => JSON.parse(line) as { level: string; msg: string })
				.filter((l) => l.msg.includes("wake ownership closure"));
			expect(lines.length).toBeGreaterThanOrEqual(3);
			for (const line of lines) expect(line.level).toBe("error");
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
	});

	test("a pending orphan fails terminally without stalling other deliveries", async () => {
		const model = make();
		model.script({ kind: "reply", parts: [{ type: "text", text: "ok" }] });
		const r = rig({ model });
		const orphanConv = r.store.resolve({ kind: "dm", chatId: 2 }, "/w");
		const orphan = r.wakes.record({
			sourceKey: "orphan:1",
			conversationId: orphanConv.id,
			kind: "done-candidate",
			text: "gone",
			facts: {},
			origin: "observer",
		});
		// Out-of-band surgery — deleteConversation would have swept the wake.
		r.store.db.run("PRAGMA foreign_keys = OFF");
		r.store.db.run("DELETE FROM conversations WHERE id = ?", [orphanConv.id]);
		r.store.db.run("PRAGMA foreign_keys = ON");
		// The healthy dev's record() pumps: the orphan takes its terminal
		// failOrphan transition while the healthy wake delivers.
		const healthy = dev(r, "healthy:1");
		expect(wake(r, orphan.wakeId).state).toBe("failed");
		expect(wake(r, orphan.wakeId).lastError).toBe("wake conversation row is missing");
		await waitUntil(() => wake(r, healthy.wakeId).state === "settled", "healthy wake settled");
		expect(model.calls()).toBe(1);
		await r.runtime.shutdown();
		r.store.close();
	});

	if (make === sdkScript) test("overflow keeps wake claimed until its successful successor delivers", async () => {
		const model = make();
		model.script(
			{
				kind: "fail",
				parts: [],
				error: {
					message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
					status: 400,
				},
			},
			{ kind: "reply", parts: [{ type: "text", text: "recovered" }] },
		);
		const continuation = deferred<void>();
		let builds = 0;
		const r = rig({
			buildStep: async () => {
				// Admission, then the post-compaction successor — parked
				// mid-build so the assertions below see the claimed wake
				// while the successor's prompt is still forming.
				if (++builds === 2) await continuation.promise;
				const step = model.step();
				if (step.engine !== "ai-sdk") throw new Error("overflow test requires ai-sdk");
				return { ...step, contextWindow: 1000 };
			},
			compaction: {
				modelRef: () => "m",
				contextWindow: () => 1000,
				summarize: async (_c, _s, prompt) => foldSummary("folded era", prompt),
			},
		});
		for (let i = 0; i < 3; i++) {
			r.store.append(r.conv.id, [
				userMessage([{ type: "text", text: `${"x".repeat(600)} q${i}` }]),
			]);
			r.store.append(
				r.conv.id,
				[
					{
						id: `seed-${i}`,
						role: "assistant",
						parts: [{ type: "text", text: `${"x".repeat(600)} a${i}` }],
					},
				],
				{ anchorSeq: lastUserSeq(r.store, r.conv.id) },
			);
		}
		const rec = dev(r, "overflow-recovery");
		await waitUntil(() => builds === 2, "successor admission held");
		const firstRun = r.store.db
			.query<{ run_id: string }, []>("SELECT run_id FROM turn_runs WHERE status = 'error'")
			.get()!.run_id;
		expect(r.journal.get(firstRun)?.delivery).toBe("undelivered");
		r.dispatcher.pump(); // ticker while the successor is still building its prompt
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		continuation.resolve();
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "successor delivered");
		expect(wake(r, rec.wakeId).runId).not.toBe(firstRun);
		expect(r.journal.get(wake(r, rec.wakeId).runId!)?.delivery).toBe("delivered");
		expect(model.calls()).toBe(2);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("record → pump appends the trigger once, links the real run, settles on completion", async () => {
		const r = rig();
		const rec = dev(r, "poll:1", "the development");
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		const users = texts(r);
		expect(users).toHaveLength(1);
		expect(users[0]!.id).toBe(wake(r, rec.wakeId).messageId);
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "wake settled");
		const done = wake(r, rec.wakeId);
		expect(done.runId).not.toBeNull();
		expect(r.journal.get(done.runId!)?.status).toBe("completed");
		// The reply landed under the same run — exactly one turn ran.
		expect(r.journal.interrupted()).toHaveLength(0);
		r.store.close();
	});

	test("a sweep's developments coalesce into one trigger, one turn, one settle", async () => {
		const r = rig();
		const [a, b] = r.dispatcher.recordAll([
			{
				sourceKey: "poll:1",
				conversationId: r.conv.id,
				kind: "done-candidate",
				text: "line one",
				facts: {},
				origin: "observer",
			},
			{
				sourceKey: "poll:2",
				conversationId: r.conv.id,
				kind: "done-candidate",
				text: "line two",
				facts: {},
				origin: "observer",
			},
		]);
		expect(b!.wakeId).toBe(a!.wakeId);
		expect(texts(r)).toHaveLength(1);
		await waitUntil(() => wake(r, a!.wakeId).state === "settled", "wake settled");
		const entries = r.store.historyEntries(r.conv.id);
		const trigger = entries.find((e) => e.message.id === wake(r, a!.wakeId).messageId)!;
		expect(trigger.message.parts.slice(0, -1)).toEqual([{ type: "text", text: "line one\nline two" }]);
		r.store.close();
	});

	// Claude gives a later wake its own run: with no tool boundary it cannot fold the steer (preemptFold is ai-sdk only).
	if (make === sdkScript) test("a development recorded against an already-claimed wake gets its own wake", async () => {
		// Coalescing is the pending window only — once the trigger is
		// committed history it can't change, so a later development is a
		// new wake that steers into the running turn.
		const r = rig();
		const a = dev(r, "poll:1", "line one");
		const b = dev(r, "poll:2", "line two");
		expect(b.wakeId).not.toBe(a.wakeId);
		await waitUntil(
			() => wake(r, a.wakeId).state === "settled" && wake(r, b.wakeId).state === "settled",
			"both wakes settled",
		);
		expect(wake(r, a.wakeId).runId).toBe(wake(r, b.wakeId).runId);
		r.store.close();
	});

	test("a claimed-but-never-submitted wake resubmits without a second append", async () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1");
		expect(r.store.historyEntries(r.conv.id)).toHaveLength(1);
		// Boot's pump: resubmit only — the append must not repeat.
		r.dispatcher.pump();
		await waitUntil(() => wake(r, claimed.wakeId).state === "settled", "wake settled");
		const users = texts(r);
		expect(users.filter((m) => m.id === claimed.messageId)).toHaveLength(1);
		expect(r.store.historyEntries(r.conv.id)).toHaveLength(2); // trigger + reply
		r.store.close();
	});

	test("a run's terminal failure fails the wake — never a blind resend", async () => {
		const edge = make();
		edge.script({ kind: "fail", parts: [], error: { message: "provider down" } });
		const r = rig({ model: edge });
		const rec = dev(r, "poll:1");
		await waitUntil(() => wake(r, rec.wakeId).state === "failed", "wake failed");
		expect(wake(r, rec.wakeId).lastError).toContain("error");
		r.store.close();
	});

	test("a fenced run fails the wake's delivery", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const slow = make();
		slow.script({ kind: "hold", parts: [{ type: "text", text: "slow" }], gate });
		const r = rig({ model: slow });
		const rec = dev(r, "poll:1");
		await waitUntil(() => wake(r, rec.wakeId).runId !== null, "wake linked");
		r.runtime.stop(r.conv.id);
		release();
		await waitUntil(() => wake(r, rec.wakeId).state === "failed", "wake failed");
		r.store.close();
	});

	test("a wake submitted mid-turn steers into the live run — real ownership", async () => {
		const gate = deferred<void>();
		const edge = make();
		edge.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "c1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "adjusted" }] },
		);
		const r = rig({
			model: edge,
			tools: {
				probe: defineTool({
					description: "test tool",
					input: z.object({}),
					execute: async () => {
						await gate.promise;
						return { ok: true };
					},
				}),
			},
		});
		const s1 = new RecordingSink();
		r.runtime.submit(r.conv, userMessage([{ type: "text", text: "start" }]), s1);
		await s1.firstToolCall; // turn is running, parked in the gated tool
		const rec = dev(r, "poll:1", "mid-turn development");
		gate.resolve();
		expect(await s1.done).toEqual({ kind: "completed" });
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "wake settled");
		const done = wake(r, rec.wakeId);
		// The wake's trigger was processed by the RUNNING turn — the run
		// that carried it is the same one that answered "start".
		const runs = r.journal.interrupted().length;
		expect(runs).toBe(0);
		expect(done.runId).not.toBeNull();
		expect(r.journal.get(done.runId!)?.status).toBe("completed");
		// One trigger in history, folded into the live turn.
		const prompts = edge.requests();
		expect(prompts).toHaveLength(make === sdkScript ? 2 : 1);
		if (make === sdkScript) expect(prompts[1]).toContain("mid-turn development");
		const trigger = r.store.historyEntries(r.conv.id).find((entry) => entry.message.id === done.messageId);
		expect(trigger).toBeDefined();
		expect(trigger!.message.parts.some((part) =>
			part.type === "text" && part.text.includes("mid-turn development"),
		)).toBe(true);
		expect(r.journal.get(done.runId!)?.ownedInputSeqs).toContain(trigger!.seq);
		r.store.close();
	});

	test("pump resubmits of a queued wake deduplicate — the trigger is processed once", async () => {
		const gate = deferred<void>();
		const edge = make();
		edge.script(
			{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {}, toolCallId: "c1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "adjusted" }] },
		);
		const r = rig({
			model: edge,
			tools: {
				probe: defineTool({
					description: "test tool",
					input: z.object({}),
					execute: async () => {
						await gate.promise;
						return { ok: true };
					},
				}),
			},
		});
		const s1 = new RecordingSink();
		r.runtime.submit(r.conv, userMessage([{ type: "text", text: "start" }]), s1);
		await s1.firstToolCall;
		const rec = dev(r, "poll:1", "dedupe marker");
		r.dispatcher.pump();
		r.dispatcher.pump();
		gate.resolve();
		expect(await s1.done).toEqual({ kind: "completed" });
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "wake settled");
		const done = wake(r, rec.wakeId);
		expect(done.runId).not.toBeNull();
		expect(r.journal.get(done.runId!)?.status).toBe("completed");
		const prompts = edge.requests();
		expect(prompts).toHaveLength(make === sdkScript ? 2 : 1);
		if (make === sdkScript) expect(prompts[1]!.split("dedupe marker").length - 1).toBe(1);
		const trigger = r.store.historyEntries(r.conv.id).find((entry) => entry.message.id === done.messageId);
		expect(trigger).toBeDefined();
		expect(trigger!.message.parts.some((part) =>
			part.type === "text" && part.text.includes("dedupe marker"),
		)).toBe(true);
		expect(r.journal.get(done.runId!)?.ownedInputSeqs?.filter((seq) => seq === trigger!.seq)).toHaveLength(1);
		expect(texts(r).filter((m) => m.id === done.messageId)).toHaveLength(1);
		r.store.close();
	});

	test("a resubmit during async admission startup deduplicates before the run row exists", async () => {
		const edge = make();
		edge.script({ kind: "reply", parts: [{ type: "text", text: "ok" }] });
		const r = rig({ model: edge });
		const rec = dev(r, "poll:1", "startup marker");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		r.dispatcher.pump();
		r.dispatcher.pump();
		expect(wake(r, rec.wakeId).runId).toBeNull();
		await waitUntil(() => wake(r, rec.wakeId).state === "settled", "wake settled");
		const done = wake(r, rec.wakeId);
		expect(done.runId).not.toBeNull();
		expect(r.journal.get(done.runId!)?.status).toBe("completed");
		expect(edge.calls()).toBe(1);
		const prompt = edge.requests()[0]!;
		expect(prompt.split("startup marker").length - 1).toBe(1);
		expect(texts(r).filter((m) => m.id === done.messageId)).toHaveLength(1);
		r.store.close();
	});

	test("a fresh runtime admits a claimed-but-unlinked wake — the registry is process-local", async () => {
		const dbPath = tmpDb("goblin-wd-");
		const r1 = rig({ store: openStore(dbPath) });
		const claimed = claimedOnly(r1, "poll:1");
		r1.store.close();
		const r2 = rig({ store: openStore(dbPath) });
		r2.dispatcher.pump();
		await waitUntil(() => r2.wakes.get(claimed.wakeId)?.state === "settled", "wake settled");
		const rec = r2.wakes.get(claimed.wakeId)!;
		expect(rec.runId).not.toBeNull();
		expect(r2.journal.get(rec.runId!)?.status).toBe("completed");
		expect(r2.store.historyEntries(r2.conv.id)).toHaveLength(2);
		r2.store.close();
	});

	test("a continuation retargets the wake to the successor run; settle follows the chain", async () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1");
		// r1 dies mid-turn: begin a run row, link the wake, then reopen
		// the journal so 'running' reclassifies 'interrupted' — the real
		// crash boundary.
		r.journal.beginRun({
			runId: "r1",
			conversationId: r.conv.id,
			epoch: r.conv.epoch,
			anchorSeq: null,
			steerMark: null,
			convSnapshot: { model: null, thinking: null },
			toolNames: [],
			startedAt: new Date().toISOString(),
		});
		r.wakes.linkRun(claimed.wakeId, "r1");
		const journal2 = openTurnJournal(r.store.db);
		expect(journal2.get("r1")?.status).toBe("interrupted");
		// A continuation admitted from the dead attempt: the begin hook
		// retargets the wake through inheritFrom.
		journal2.beginRun({
			runId: "r2",
			conversationId: r.conv.id,
			epoch: r.conv.epoch,
			anchorSeq: null,
			steerMark: null,
			convSnapshot: { model: null, thinking: null },
			toolNames: [],
			startedAt: new Date().toISOString(),
			inheritFrom: ["r1"],
		});
		r.dispatcher.hooks.begin({
			runId: "r2",
			conversationId: r.conv.id,
			memberSeqs: [claimed.historySeq!],
			inheritFrom: ["r1"],
		});
		expect(wake(r, claimed.wakeId).runId).toBe("r2");
		// The successor completes — the wake settles.
		journal2.finishRun("r2", "completed", "delivered");
		r.dispatcher.pump();
		expect(wake(r, claimed.wakeId).state).toBe("settled");
		r.store.close();
	});

	for (const [when, landed, state] of [
		["before the reply landed", false, "failed"],
		["after the reply landed", true, "settled"],
	] as const) test(`a wake whose run was interrupted ${when} ends ${state}`, () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1");
		r.journal.beginRun({
			runId: "r1",
			conversationId: r.conv.id,
			epoch: r.conv.epoch,
			anchorSeq: null,
			steerMark: null,
			convSnapshot: { model: null, thinking: null },
			toolNames: [],
			startedAt: new Date().toISOString(),
		});
		r.wakes.linkRun(claimed.wakeId, "r1");
		if (landed) r.store.db.run("UPDATE turn_runs SET reply_landed = 1 WHERE run_id = 'r1'");
		openTurnJournal(r.store.db);
		r.dispatcher.pump();
		expect(wake(r, claimed.wakeId).state).toBe(state);
		r.store.close();
	});

	test("a wake stranded on a consumed source settles through the successor", async () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1");
		for (const runId of ["r1", "r2", "r3"]) {
			r.journal.beginRun({
				runId,
				conversationId: r.conv.id,
				epoch: r.conv.epoch,
				anchorSeq: null,
				steerMark: null,
				convSnapshot: { model: null, thinking: null },
				toolNames: [],
				startedAt: new Date().toISOString(),
			});
		}
		r.wakes.linkRun(claimed.wakeId, "r1");
		// Chain: r1 consumed by r2, r2 consumed by r3 — all by direct
		// stamps, the crash-window state the retarget sweep repairs.
		r.store.db.run("UPDATE turn_runs SET status = 'resumed' WHERE run_id IN ('r1','r2')");
		r.store.db.run("UPDATE turn_runs SET resumed_from = 'r1' WHERE run_id = 'r2'");
		r.store.db.run("UPDATE turn_runs SET resumed_from = 'r2' WHERE run_id = 'r3'");
		r.journal.finishRun("r3", "completed", "delivered");
		r.dispatcher.pump();
		expect(wake(r, claimed.wakeId).state).toBe("settled");
		r.store.close();
	});

	test("a failed ownership link fails the wake closed — the trigger never runs twice", async () => {
		const edge = make();
		edge.script({ kind: "reply", parts: [{ type: "text", text: "ran once" }] });
		let failLink = true;
		const r = rig({
			model: edge,
			wrapWakes: (base) => ({
				...base,
				linkRun: (wakeId, runId) => {
					if (failLink) throw new Error("ownership write wedged");
					base.linkRun(wakeId, runId);
				},
			}),
		});
		const rec = dev(r, "poll:1");
		// The begin hook could not persist ownership, so the wake takes
		// its terminal fail-closed transition instead of staying an
		// unlinked claim reconcile would resubmit.
		await waitUntil(() => wake(r, rec.wakeId).state === "failed", "wake failed closed");
		expect(wake(r, rec.wakeId).lastError).toContain("ownership link");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		// The turn itself was never gated: the trigger ran exactly once.
		await waitUntil(
			() => !r.runtime.isAdmitted(r.conv.id, wake(r, rec.wakeId).messageId),
			"run drained",
		);
		// No later pump resubmits it — healed store included.
		failLink = false;
		r.dispatcher.pump();
		r.dispatcher.pump();
		expect(edge.calls()).toBe(1);
		await r.runtime.shutdown();
		expect(texts(r).filter((m) => m.id === wake(r, rec.wakeId).messageId)).toHaveLength(1);
		r.store.close();
	});

	test("a persistently failing ownership write fences resubmission until the store heals", async () => {
		const edge = make();
		edge.script({ kind: "reply", parts: [{ type: "text", text: "ran once" }] });
		let healed = false;
		const r = rig({
			model: edge,
			wrapWakes: (base) => ({
				...base,
				linkRun: () => {
					throw new Error("ownership write wedged");
				},
				failUnlinked: (wakeId, error) => {
					if (healed) return base.failUnlinked(wakeId, error);
					throw new Error("ownership write wedged");
				},
			}),
		});
		const rec = dev(r, "poll:1");
		// The turn is never gated; the run completes with the trigger.
		await waitUntil(() => edge.calls() === 1, "trigger ran once");
		await r.runtime.shutdown();
		// Every pump while the write path refuses: the submit stays
		// fenced — no second admission of the same trigger.
		r.dispatcher.pump();
		r.dispatcher.pump();
		expect(edge.calls()).toBe(1);
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		// The store heals: the next pump lands the durable closure.
		healed = true;
		r.dispatcher.pump();
		expect(wake(r, rec.wakeId).state).toBe("failed");
		expect(wake(r, rec.wakeId).lastError).toContain("ownership link");
		r.dispatcher.pump();
		expect(edge.calls()).toBe(1);
		r.store.close();
	});

	test("a transient submit failure backs off, then delivers when the gate opens", async () => {
		const store = openStore(tmpDb("goblin-wd-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const journal = openTurnJournal(store.db);
		const wakes = openWakeStore(store.db);
		let now = 1_000_000;
		let calls = 0;
		const failThenOk = {
			accepting: () => true,
			isAdmitted: () => false,
			markOutside: () => {},
			submitPersisted: () => {
				calls += 1;
				if (calls === 1) throw new Error("submit boom");
				return true;
			},
		} as unknown as Runtime;
		const d = makeWakeDispatcher({
			store,
			wakes,
			journal,
			runtime: failThenOk,
			sinkFor: () => new HeadlessSink(),
			backoff: { baseMs: 100, capMs: 10_000 },
			now: () => now,
		});
		const rec = d.record({
			sourceKey: "poll:1",
			conversationId: conv.id,
			kind: "done-candidate",
			text: "line",
			facts: {},
			origin: "observer",
		});
		expect(calls).toBe(1);
		const w = wakes.get(rec.wakeId)!;
		expect(w.attempts).toBe(1);
		expect(w.nextAttemptAt).not.toBeNull();
		// Backoff gate holds while the clock sits inside it.
		d.pump();
		expect(calls).toBe(1);
		now += 200;
		d.pump();
		expect(calls).toBe(2);
		store.close();
	});

	test("the ticker retries a backed-off wake with no manual pump, and stops when told", async () => {
		const store = openStore(tmpDb("goblin-wd-"));
		const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		let now = 1_000_000;
		let calls = 0;
		const failThenOk = {
			accepting: () => true,
			isAdmitted: () => false,
			markOutside: () => {},
			submitPersisted: () => {
				calls += 1;
				if (calls === 1) throw new Error("submit boom");
				return true;
			},
		} as unknown as Runtime;
		const d = makeWakeDispatcher({
			store,
			wakes: openWakeStore(store.db),
			journal: openTurnJournal(store.db),
			runtime: failThenOk,
			sinkFor: () => new HeadlessSink(),
			backoff: { baseMs: 100, capMs: 10_000 },
			now: () => now,
		});
		d.record({
			sourceKey: "poll:1",
			conversationId: conv.id,
			kind: "done-candidate",
			text: "line",
			facts: {},
			origin: "observer",
		});
		expect(calls).toBe(1);
		now += 200;
		const pumps = spyOn(d, "pump");
		const stop = d.startTicker(5);
		try {
			await waitUntil(() => calls === 2, "the ticker pumps the opened backoff gate");
		} finally {
			stop();
		}
		const seen = pumps.mock.calls.length;
		await sleep(30);
		expect(pumps.mock.calls.length).toBe(seen);
		store.close();
	});

	test("a tick whose pump throws is an error line with the ticker's label", async () => {
		const unreadable = {
			toAppend: [],
			toResubmit: [],
			waitingBackoff: [],
			toFail: [],
			preserved: [],
			toSettle: {
				[Symbol.iterator](): never {
					throw new Error("plan unreadable");
				},
			},
		} as unknown as ReconcilePlan;
		const captured: string[] = [];
		setLogFile("wake-dispatcher-ticker-fail-test.log");
		setLogWriter((_path, line) => {
			captured.push(line);
		});
		const r = createRig({
			wrapWakes: (base) => ({ ...base, reconcile: () => unreadable }),
		});
		const stop = r.dispatcher.startTicker(5);
		try {
			await waitUntil(
				() => captured.some((line) => (JSON.parse(line) as { msg?: string }).msg === "timer callback failed"),
				"the failed tick logs through every()",
			);
		} finally {
			stop();
			setLogFile(null);
			setLogWriter(null);
			r.store.close();
		}
		const lines = captured.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines).toContainEqual(
			expect.objectContaining({
				level: "error",
				msg: "timer callback failed",
				error: "plan unreadable",
				timer: "wake ticker",
			}),
		);
	});

	test("claimedForEvents matches seq + conversation — never a reused client id", () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1");
		// A second conversation's claimed wake — seq namespaces are
		// per-conversation, so the values coincide deliberately.
		const otherConv = r.store.resolve({ kind: "dm", chatId: 2 }, "/w");
		const foreign = r.wakes.record({
			sourceKey: "poll:foreign",
			conversationId: otherConv.id,
			kind: "done-candidate",
			text: "elsewhere",
			facts: {},
			origin: "observer",
		});
		const foreignClaimed = r.wakes.commit(foreign.wakeId, (t) => {
			r.store.append(otherConv.id, [
				{ id: t.id, role: "user", parts: [{ type: "text", text: t.text }] },
			]);
		});
		expect(foreignClaimed.historySeq).toBe(claimed.historySeq);
		// A different event in the same conversation reuses the trigger's
		// client-visible id — a distinct seq, so it cannot name the wake.
		const impostorSeqs = r.store.append(r.conv.id, [
			{ id: claimed.messageId, role: "user", parts: [{ type: "text", text: "impostor" }] },
		]);
		// Terminal — excluded alongside pending.
		const settled = claimedOnly(r, "poll:settled");
		r.wakes.settle(settled.wakeId, "settled");
		// Still pending — recorded AFTER the settle so nothing coalesces
		// into it; the query is claimed-only.
		const pending = r.wakes.record({
			sourceKey: "poll:pending",
			conversationId: r.conv.id,
			kind: "done-candidate",
			text: "other",
			facts: {},
			origin: "observer",
		});
		expect(wake(r, pending.wakeId).state).toBe("pending");

		expect(
			r.wakes
				.claimedForEvents(r.conv.id, [claimed.historySeq!, impostorSeqs[0]!, settled.historySeq!])
				.map((w) => w.wakeId),
		).toEqual([claimed.wakeId]);
		expect(
			r.wakes.claimedForEvents(otherConv.id, [foreignClaimed.historySeq!]).map((w) => w.wakeId),
		).toEqual([foreign.wakeId]);
		expect(r.wakes.claimedForEvents("conv-gone", [claimed.historySeq!])).toEqual([]);
		expect(r.wakes.claimedForEvents(r.conv.id, [])).toEqual([]);
		expect(r.wakes.claimedForEvents(r.conv.id, [999])).toEqual([]);
		expect(pending.wakeId).not.toBe(claimed.wakeId);
		r.store.close();
	});

	test("a same-id message completing in another lane never owns the queued wake", async () => {
		// Lane A is held mid final response — no prepareStep left — so
		// the wake's trigger queues behind it as an admitted member of
		// the lane, not a steer into the running turn.
		const laneHeld = deferred<void>();
		const laneStarted = deferred<void>();
		const edge = make();
		edge.script(
			{
				kind: "hold",
				parts: [{ type: "text", text: "first answer" }],
				gate: laneHeld.promise,
				entered: () => laneStarted.resolve(),
			},
			{ kind: "reply", parts: [{ type: "text", text: "unrelated done" }] },
		);
		const r = rig({ model: edge });
		const conv2 = r.store.resolve({ kind: "dm", chatId: 2 }, "/w");
		r.runtime.submit(r.conv, userMessage([{ type: "text", text: "start" }]), new HeadlessSink());
		await laneStarted.promise;
		const rec = dev(r, "poll:1", "queued wake trigger");
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		// One user event fills lane B's seq space so the impostor below
		// lands on the SAME seq value as the wake's history_seq —
		// conversation scoping is what saves it.
		r.store.append(conv2.id, [userMessage([{ type: "text", text: "filler" }])]);
		const impostor = new HeadlessSink();
		r.runtime.submit(
			conv2,
			{
				id: wake(r, rec.wakeId).messageId,
				role: "user",
				parts: [{ type: "text", text: "unrelated" }],
			},
			impostor,
		);
		expect(await impostor.done).toEqual({ kind: "completed" });
		const impostorSeq = r.store
			.historyEntries(conv2.id)
			.find((e) => e.message.id === wake(r, rec.wakeId).messageId)!.seq;
		expect(impostorSeq).toBe(wake(r, rec.wakeId).historySeq!);
		// The other lane's run began and completed: the wake it never
		// processed was never linked and never settled.
		expect(wake(r, rec.wakeId).state).toBe("claimed");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		// Stopping the original lane drops the queued trigger unrun —
		// the wake fails closed; it never settles on a foreign run.
		r.runtime.stop(r.conv.id);
		r.dispatcher.pump();
		expect(wake(r, rec.wakeId).state).toBe("failed");
		expect(wake(r, rec.wakeId).runId).toBeNull();
		// The trigger never reached the original lane's model.
		expect(edge.calls()).toBe(2);
		expect(edge.requests()[0]).not.toContain("queued wake trigger");
		laneHeld.resolve();
		await r.runtime.shutdown();
		r.store.close();
	});

	test("an admitted same-id event in the same conversation cannot stand in for the wake", async () => {
		const laneHeld = deferred<void>();
		const laneStarted = deferred<void>();
		const edge = make();
		edge.script({
			kind: "hold",
			parts: [],
			gate: laneHeld.promise,
			entered: () => laneStarted.resolve(),
		});
		const r = rig({ model: edge });
		r.runtime.submit(r.conv, userMessage([{ type: "text", text: "start" }]), new HeadlessSink());
		await laneStarted.promise;
		// Claimed-but-never-submitted: the crash window, staged directly.
		const claimed = claimedOnly(r, "poll:1", "same-conversation collision");
		// An unrelated admitted turn in the SAME conversation reuses the
		// trigger's client id — a different event (different seq).
		r.runtime.submit(
			r.conv,
			{
				id: claimed.messageId,
				role: "user",
				parts: [{ type: "text", text: "not the wake" }],
			},
			new HeadlessSink(),
		);
		// Loose matching calls the wake admitted — seq matching does not.
		expect(r.runtime.isAdmitted(r.conv.id, claimed.messageId)).toBe(true);
		expect(r.runtime.isAdmitted(r.conv.id, claimed.messageId, claimed.historySeq!)).toBe(false);
		// The pump admits the wake's own event — an id-only dedup would
		// have suppressed it behind the impostor's admission.
		r.dispatcher.pump();
		expect(r.runtime.isAdmitted(r.conv.id, claimed.messageId, claimed.historySeq!)).toBe(true);
		laneHeld.resolve();
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a same-conversation event reusing the trigger id cannot link or fail the wake", async () => {
		const r = rig();
		const claimed = claimedOnly(r, "poll:1", "wake line");
		// A different event in the same conversation reuses the trigger's
		// client-visible id — negative seq matching across all three
		// ownership seams.
		const impostorSeqs = r.store.append(r.conv.id, [
			{ id: claimed.messageId, role: "user", parts: [{ type: "text", text: "impostor" }] },
		]);
		expect(impostorSeqs[0]).not.toBe(claimed.historySeq);
		r.dispatcher.hooks.begin({
			runId: "other-run",
			conversationId: r.conv.id,
			memberSeqs: impostorSeqs,
		});
		expect(wake(r, claimed.wakeId).runId).toBeNull();
		r.dispatcher.hooks.members("other-run", r.conv.id, impostorSeqs);
		expect(wake(r, claimed.wakeId).runId).toBeNull();
		r.dispatcher.hooks.preRunFailure?.({
			conversationId: r.conv.id,
			memberSeqs: impostorSeqs,
			error: "dead before run",
		});
		expect(wake(r, claimed.wakeId).state).toBe("claimed");
		expect(wake(r, claimed.wakeId).runId).toBeNull();
		// The real seq still links and settles the wake normally.
		r.dispatcher.hooks.begin({
			runId: "real-run",
			conversationId: r.conv.id,
			memberSeqs: [claimed.historySeq!],
		});
		expect(wake(r, claimed.wakeId).runId).toBe("real-run");
		r.store.close();
	});
});
}

describe("wake delivery edges", () => {
	function edge(
		opts: {
			submit?: (trigger: Message) => boolean;
			deferStart?: boolean;
			now?: () => number;
			wrapWakes?: (wakes: WakeStore) => WakeStore;
		} = {},
	) {
		const store = openStore(tmpDb("goblin-wd-edge-"));
		const conv = store.resolve(appAddress("wake-edge"), "/w");
		const journal = openTurnJournal(store.db);
		const wakes = opts.wrapWakes?.(openWakeStore(store.db)) ?? openWakeStore(store.db);
		const marked: string[] = [];
		const submitted: { conversationId: string; trigger: Message; markedFirst: boolean }[] = [];
		const runtime = {
			accepting: () => true,
			isAdmitted: () => false,
			markOutside: (conversationId: string) => marked.push(conversationId),
			submitPersisted: (to: { id: string }, trigger: Message) => {
				submitted.push({ conversationId: to.id, trigger, markedFirst: marked.includes(to.id) });
				return opts.submit?.(trigger) ?? true;
			},
		} as unknown as Runtime;
		const dispatcher = makeWakeDispatcher({
			store,
			wakes,
			journal,
			runtime,
			sinkFor: () => new HeadlessSink(),
			backoff: { baseMs: 1_000, capMs: 3_000 },
			...(opts.now ? { now: opts.now } : {}),
			...(opts.deferStart ? { deferStart: true } : {}),
		});
		const input = (sourceKey: string, conversationId = conv.id, kind = "poll", facts: unknown = {}) => ({
			sourceKey,
			conversationId,
			kind,
			text: sourceKey,
			facts,
			origin: "test",
		});
		return { store, conv, wakes, dispatcher, submitted, input };
	}

	bunTest("work recorded before boot finishes is delivered when the dispatcher starts, not before", () => {
		const r = edge({ deferStart: true });
		r.dispatcher.record(r.input("poll:1"));
		expect(r.submitted).toEqual([]);
		const stop = r.dispatcher.start();
		expect(r.submitted).toHaveLength(1);
		stop();
		r.store.close();
	});

	bunTest("a wake marks its chat before the turn, and runs the trigger as history holds it", () => {
		const r = edge();
		r.dispatcher.record(r.input("poll:1"));
		expect(r.submitted[0]!.markedFirst).toBe(true);
		expect(r.submitted[0]!.trigger).toEqual(r.store.history(r.conv.id).at(-1)!);
		r.store.close();
	});

	bunTest("one wake that cannot be appended does not hold back the others", () => {
		let broken = 0;
		const r = edge({
			wrapWakes: (wakes) => ({
				...wakes,
				commit: (wakeId, append) => {
					if (wakeId === broken) throw new Error("database is locked");
					return wakes.commit(wakeId, append);
				},
			}),
		});
		const other = r.store.resolve(appAddress("wake-edge-2"), "/w");
		broken = r.wakes.record(r.input("poll:1")).wakeId;
		r.dispatcher.record(r.input("poll:2", other.id));
		expect(r.submitted.map((s) => s.conversationId)).toEqual([other.id]);
		r.store.close();
	});

	bunTest("a delivery that keeps failing waits longer each time, up to the cap", () => {
		let clock = 1_000_000;
		const r = edge({
			now: () => clock,
			submit: () => {
				throw new Error("settings unreadable");
			},
		});
		const { wakeId } = r.dispatcher.record(r.input("poll:1"));
		const waits: number[] = [];
		for (let attempt = 0; attempt < 4; attempt++) {
			const next = Date.parse(r.wakes.get(wakeId)!.nextAttemptAt!);
			waits.push(next - clock);
			clock = next + 1;
			r.dispatcher.pump();
		}
		expect(waits).toEqual([1_000, 2_000, 3_000, 3_000]);
		r.store.close();
	});

	bunTest("a watch on handed-over work carries that work into the turn", () => {
		const r = edge();
		r.dispatcher.record(r.input("watch:1", r.conv.id, "watch", { handoverRoots: ["root-1"] }));
		expect(r.submitted[0]!.trigger.parts).toContainEqual({ type: HANDOVER_WORK_PART, data: ["root-1"] });
		r.store.close();
	});
});
