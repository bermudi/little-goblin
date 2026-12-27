// The agent-children engine's observable behaviour through a real
// Runtime with a scripted fake model at the edge: spawn/settle, the
// maxRunning cap with queueing, stop, send follow-ups, and boot
// recovery. The model provider is faked; nothing else is.

import { describe, expect, test } from "bun:test";
import { COMPUTER_AGENT_TYPE, GENERAL_AGENT_TYPE, PUBLIC_CHILD_TYPE } from "./agent-types.ts";
import { z } from "zod";
import { defineTool, type Tools } from "./tool.ts";
import { scopedAgentChildren, startAgentChildren, type AgentChildren, type AgentChild } from "./agent-children.ts";
import { DesktopError, type Desktops } from "./desktops.ts";
import { BoundaryError } from "./boundary-error.ts";
import { holderId, type DesktopRow, type LeaseHolder } from "./desktops-store.ts";
import { openStore } from "./conversation.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { tmpDb, useHome, waitUntil } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import type { ScriptCall, ScriptedModel } from "./testkit/turn-script.ts";
import type { TurnSink } from "./turn/sink.ts";
import { makeWakeDispatcher } from "./wake-dispatcher.ts";
import { openWakeStore, type DevelopmentInput } from "./wake-store.ts";
import { openTurnJournal } from "./turn-journal.ts";
import type { Config } from "./config-schema.ts";
import { openPublicGrantWriter, openSources } from "./sources.ts";
import type { Message } from "./message.ts";
import { CONTEXT_PART, contextPartDataSchema, contextText } from "./message-context.ts";

const adapters = [sdkScript, claudeScript] as const;
const engineName = (make: (typeof adapters)[number]) =>
	make === sdkScript ? "ai-sdk" : "claude-code";

// Unwrap an engine result union — the test wanted the child, not the error.
const childOf = (res: { child: AgentChild } | { error: string }): AgentChild => {
	if ("error" in res) throw new Error(res.error);
	return res.child;
};

function createReply(text: string): ScriptCall[] {
	return [{ kind: "reply", parts: [{ type: "text", text }] }];
}

// A model whose single call hangs until the test releases it — a child
// mid-task.
function createGate(text: string): { calls: ScriptCall[]; release: () => void } {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { calls: [{ kind: "hold", parts: [{ type: "text", text }], gate }], release };
}

// A stateful Desktops stub: claim/release/list over an in-memory row
// map with real lease semantics — the pool's podman half is
// desktops.test.ts's job. Far-future expiry keeps leaseLive true
// against the rig's frozen clock.
function fakeDesktops() {
	const rows = new Map<string, DesktopRow>();
	const events: string[] = [];
	const blank = (name: string): DesktopRow => ({
		name,
		container: `c-${name}`,
		image: "img",
		network: false,
		reserved: false,
		leaseKind: null,
		leaseId: null,
		leaseExpiresAt: null,
		lastObsId: null,
		lastObsUsed: false,
		lastObsHash: null,
		lastActSig: null,
		lastActFrameHash: null,
		shotSeq: 0,
		createdAt: 0,
		lastUsedAt: 0,
	});
	const desktops = {
		allocate: async () => {
			throw new Error("unused");
		},
		list: () => [...rows.values()],
		get: (name: string) => rows.get(name) ?? null,
		claim: async (name: string, holder: LeaseHolder) => {
			const row = rows.get(name) ?? blank(name);
			const live = row.leaseKind !== null && (row.leaseExpiresAt ?? 0) > Date.now();
			const mine =
				live &&
				row.leaseKind === holder.kind &&
				row.leaseId === holderId(holder);
			if (live && !mine) {
				throw new DesktopError(`desktop ${name} is controlled by ${row.leaseKind} ${row.leaseId}`);
			}
			row.leaseKind = holder.kind;
			row.leaseId = holderId(holder);
			row.leaseExpiresAt = 8_640_000_000_000;
			rows.set(name, row);
			events.push(`claim ${name} ${holder.kind}:${holderId(holder) ?? ""}`);
			return row;
		},
		release: async (name: string) => {
			const row = rows.get(name);
			events.push(`release ${name}`);
			if (row !== undefined) {
				row.leaseKind = null;
				row.leaseId = null;
				row.leaseExpiresAt = null;
			}
		},
		handoff: async () => undefined,
		reserve: async () => undefined,
		setNetwork: async () => undefined,
		destroy: async () => undefined,
		screenshot: async () => {
			throw new Error("unused");
		},
		inspect: async () => {
			throw new Error("unused");
		},
		act: async () => {
			throw new Error("unused");
		},
		cpIn: async () => {
			throw new Error("unused");
		},
		catFile: async () => {
			throw new Error("unused");
		},
	} as unknown as Desktops;
	return { desktops, events, rows };
}

interface Rig {
	store: ReturnType<typeof openStore>;
	parent: ReturnType<ReturnType<typeof openStore>["resolve"]>;
	runtime: Runtime;
	engine: AgentChildren;
	recorded: DevelopmentInput[];
	events: string[];
	queue: ScriptCall[][];
	model: ScriptedModel;
}

function createRig(opts: {
	maxRunning?: number;
	desktops?: Desktops | null;
	beforeLeaseRelease?: (child: string, desktop: string) => Promise<void>;
	onRecord?: (input: DevelopmentInput) => void;
	makeTools?: () => Tools;
	fallbacks?: string[];
	onBuildStep?: () => void;
}, make: (typeof adapters)[number]): Rig {
	useHome("goblin-agent-children-");
	const store = openStore(tmpDb("goblin-agent-children-"));
	// An app conversation — the one kind whose resolve persists settings,
	// so the parent carries the model the child inherits.
	const parent = store.resolve({ kind: "app", appId: "main", chatId: 0, threadId: 0 }, "/w", {
		model: "fake/parent",
		thinking: "low",
	});
	// One adapter instance drives the Runtime; each queued script is added
	// when that Runtime asks to build the next child turn's step.
	const queue: ScriptCall[][] = [];
	const model = make();
	const fallbacks = opts.fallbacks;
	const runtime = new Runtime({
		engines: model.engines,
		store,
		...(fallbacks !== undefined ? { modelFallbacks: () => fallbacks } : {}),
		buildStep: () => {
			const next = queue.shift();
			if (next === undefined) throw new Error("test rig: no scripted model left");
			opts.onBuildStep?.();
			model.script(...next);
			return model.step();
		},
	});
	runtime.mount({ makeTools: opts.makeTools ?? (() => ({})) });
	const recorded: DevelopmentInput[] = [];
	const events: string[] = [];
	const quiet: TurnSink = {
		delivery: "headless",
		onTextDelta() {},
		onReasoningDelta() {},
		onToolCall() {},
		onDone() {},
	};
	const engine = startAgentChildren({
		store,
		runtime,
		record: (input) => {
			events.push("record");
			recorded.push(input);
			opts.onRecord?.(input);
			return { eventId: recorded.length, wakeId: 0, created: true };
		},
		bell: () => quiet,
		maxRunning: () => opts.maxRunning ?? 3,
		now: () => new Date("2026-11-16T00:00:00.000Z"),
		...(opts.desktops !== undefined ? { desktops: () => opts.desktops ?? null } : {}),
		...(opts.beforeLeaseRelease !== undefined ? { beforeLeaseRelease: opts.beforeLeaseRelease } : {}),
	});
	return { store, parent, runtime, engine, recorded, events, queue, model };
}

const spawn = (r: Rig, task: string) =>
	r.engine.spawn({ parent: r.parent, type: GENERAL_AGENT_TYPE, task, tools: ["read_file"] });

for (const make of adapters) {
describe(`agent children engine — ${engineName(make)}`, () => {
	const rig = (opts: Parameters<typeof createRig>[0] = {}) => createRig(opts, make);
	const reply = (text: string) => createReply(text);
	const gated = (text: string) => createGate(text);
	const quietSink: TurnSink = {
		delivery: "headless",
		onTextDelta() {},
		onReasoningDelta() {},
		onToolCall() {},
		onDone() {},
	};
	const briefEntry = (r: Rig, id: string) => {
		const access = openSources(r.store.db).accessOf(id);
		if (access.kind !== "public") throw new Error(`conversation ${id} is not public`);
		const entry = r.store.historyEntries(id).find((e) => e.seq === access.briefSeq);
		if (entry === undefined) throw new Error(`brief entry missing for ${id}`);
		return { access, entry };
	};
	const userTexts = (r: Rig, id: string) =>
		r.store.history(id).filter((m) => m.role === "user")
			.map((m) => m.parts.flatMap((p) => (p.type === "text" ? [String(p.text)] : [])).join(""));
	test("spawn titles the child from the task's first line and caps it at 60 characters", async () => {
		const r = rig();
		r.queue.push(reply("done"), reply("done"));
		const first = await spawn(r, "  Compare\tprices  \nsecond line");
		expect(r.store.get(first.child.conversationId)).toMatchObject({
			title: "Compare prices",
			titleImplicit: true,
		});
		const long = await spawn(r, "x".repeat(200));
		expect(r.store.get(long.child.conversationId)?.title).toBe(`${"x".repeat(59)}…`);
		expect(r.store.get(long.child.conversationId)?.title?.length).toBe(60);
	});
	test("spawn runs the child, settles done, wakes the parent with the fenced result", async () => {
		const r = rig();
		r.queue.push(reply("CHILD RESULT"));
		const { child, queued } = await spawn(r, "do it");
		expect(queued).toBe(false);
		expect(child.status).toBe("running");
		// The child conversation carries the family marks.
		const conv = r.store.get(child.conversationId)!;
		expect(conv.parentId).toBe(r.parent.id);
		expect(conv.agentType).toBe("general");
		expect(conv.memoryExcluded).toBe(true);
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("CHILD RESULT");
		expect(openSources(r.store.db).isMarked(r.parent.id)).toBe(true);
		expect(openSources(r.store.db).originsOf(r.parent.id)).toContain("agent-result");
		// The wake: one durable development on the parent, fenced.
		expect(r.recorded).toHaveLength(1);
		const wake = r.recorded[0]!;
		expect(wake.conversationId).toBe(r.parent.id);
		expect(wake.kind).toBe("agent");
		expect(wake.sourceKey).toBe(`agent:${child.conversationId}:1`);
		expect(wake.text).toContain("[agent: general · done]");
		expect(wake.text).toContain('<event source="agent">');
		expect(wake.text).toContain("CHILD RESULT");
		// list and read see the settled child.
		expect(r.engine.list(r.parent.id).map((c) => c.conversationId)).toEqual([
			child.conversationId,
		]);
		const read = r.engine.read(child.conversationId)!;
		expect(read.child.status).toBe("done");
		expect(read.messages.at(-1)).toMatchObject({ role: "assistant", text: "CHILD RESULT" });
		// allowlistFor serves the persisted spawn-time tools.
		expect(r.engine.allowlistFor(child.conversationId)).toEqual(["read_file"]);
		expect(r.engine.allowlistFor(r.parent.id)).toBeNull();
	});

	test("an agent_children table that still has responsibility columns spawns and sends", async () => {
		const r = rig();
		r.store.db.run("DROP TABLE agent_children");
		r.store.db.run(`
			CREATE TABLE agent_children (
				conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
				parent_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
				type TEXT NOT NULL, status TEXT NOT NULL, task TEXT NOT NULL,
				tools_json TEXT NOT NULL, settlements INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL, started_at TEXT, settled_at TEXT,
				desktop TEXT, pending_ask TEXT,
				responsibility_id TEXT, responsibility_revision INTEGER
			)
		`);
		const { ensureAgentChildrenSchema } = await import("./agent-children.ts");
		ensureAgentChildrenSchema(r.store.db);
		r.queue.push(reply("first"), reply("follow-up"));
		const child = (await r.engine.spawn({
			parent: r.parent, type: GENERAL_AGENT_TYPE, task: "old table", tools: ["read_file"],
		})).child;
		await r.engine.awaitSettlement(child.conversationId);
		expect("error" in r.engine.send(child.conversationId, "continue")).toBe(false);
		expect((await r.engine.awaitSettlement(child.conversationId)).result).toBe("follow-up");
		const cols = r.store.db.query<{ name: string }, []>("PRAGMA table_info(agent_children)").all();
		expect(cols.map((col) => col.name)).toContain("responsibility_id");
	});

	test("over maxRunning the spawn queues; a freed slot pumps it", async () => {
		const r = rig({ maxRunning: 1 });
		const first = gated("A DONE");
		const second = gated("B DONE");
		r.queue.push(first.calls, second.calls);
		const a = await spawn(r, "a");
		expect(a.child.status).toBe("running");
		const b = await spawn(r, "b");
		expect(b.queued).toBe(true);
		expect(b.child.status).toBe("queued");
		// Settling A frees the slot; pump starts B without a nudge. B's
		// gate opens with A's — the queue, not the gate, is what holds it.
		first.release();
		second.release();
		const sa = await r.engine.awaitSettlement(a.child.conversationId);
		expect(sa.child.status).toBe("done");
		expect(sa.result).toBe("A DONE");
		const sb = await r.engine.awaitSettlement(b.child.conversationId);
		expect(sb.child.status).toBe("done");
		expect(sb.result).toBe("B DONE");
		expect(r.recorded).toHaveLength(2);
	});

	test("a capped child result never cuts an emoji in half", async () => {
		const r = rig();
		r.queue.push(reply(`${"a".repeat(16 * 1024 - 1)}\u{1F600}${"b".repeat(10)}`));
		const { child } = await spawn(r, "long");
		await r.engine.awaitSettlement(child.conversationId);
		expect(r.recorded[0]!.text).toContain("result capped");
		expect(r.recorded[0]!.text.isWellFormed()).toBe(true);
	});

	test("deleting a running child's chat releases the caller that waits for it", async () => {
		const r = rig();
		const gate = gated("NEVER SEEN");
		r.queue.push(gate.calls);
		const { child } = await spawn(r, "a");
		const waiting = r.engine.awaitSettlement(child.conversationId);
		await waitUntil(() => r.model.calls() === 1, "child model call");
		r.runtime.stop(child.conversationId);
		r.store.deleteConversationTree(child.conversationId);
		gate.release();
		await waitUntil(() => !r.runtime.busy(child.conversationId), "child lane drains");
		const settlement = await Promise.race([
			waiting,
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
		]);
		expect(settlement?.child.status).toBe("stopped");
		expect(r.recorded).toHaveLength(0);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("stop closes a running child and a queued one, with no parent wake", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("NEVER SEEN");
		const queuedModel = reply("QUEUED RUNS");
		r.queue.push(gate.calls, queuedModel);
		const a = await spawn(r, "a");
		const b = await spawn(r, "b");
		expect(childOf(r.engine.stop(b.child.conversationId)).status).toBe("stopped");
		expect(childOf(r.engine.stop(a.child.conversationId)).status).toBe("stopped");
		// The foreground waiter resolves from the stop itself.
		const settlement = await r.engine.awaitSettlement(a.child.conversationId);
		expect(settlement.child.status).toBe("stopped");
		await waitUntil(() => !r.runtime.busy(a.child.conversationId), "child lane drains");
		// The freed slot pumps the queue — but B is stopped, so nothing
		// runs and the parent is never woken.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(r.recorded).toHaveLength(0);
		gate.release();
		await r.runtime.shutdown();
	});

	test("send to a done child runs a follow-up that settles and wakes again", async () => {
		const r = rig();
		r.queue.push(reply("FIRST"));
		const { child } = await spawn(r, "one");
		await r.engine.awaitSettlement(child.conversationId);
		r.queue.push(reply("SECOND"));
		expect(childOf(r.engine.send(child.conversationId, "go again")).status).toBe("running");
		const second = await r.engine.awaitSettlement(child.conversationId);
		expect(second.child.status).toBe("done");
		expect(second.result).toBe("SECOND");
		expect(r.recorded).toHaveLength(2);
		expect(r.recorded[1]!.sourceKey).toBe(`agent:${child.conversationId}:2`);
	});

	test("a child started in an old roll reports its settlements to the newest roll", async () => {
		useHome("goblin-agent-children-");
		const store = openStore(tmpDb("goblin-agent-children-"));
		const config = { model: "fake/parent", thinking: "low" } as Config;
		const old = store.rollApp(config);
		const queue: ScriptCall[][] = [];
		const model = make();
		const journal = openTurnJournal(store.db);
		const wakes = openWakeStore(store.db);
		const runtime = new Runtime({
			engines: model.engines,
			store,
			turnJournal: journal,
			buildStep: () => {
				const next = queue.shift();
				if (next === undefined) throw new Error("no scripted turn left");
				model.script(...next);
				return model.step();
			},
		});
		const quiet: TurnSink = {
			delivery: "headless",
			onTextDelta() {},
			onReasoningDelta() {},
			onToolCall() {},
			onDone() {},
		};
		const dispatcher = makeWakeDispatcher({ store, wakes, journal, runtime, sinkFor: () => quiet });
		runtime.mount({ makeTools: () => ({}), runOwnership: dispatcher.hooks });
		dispatcher.start();
		const engine = startAgentChildren({
			store,
			runtime,
			record: (input) => dispatcher.record(input),
			bell: () => quiet,
			maxRunning: () => 3,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
		});
		const texts = (id: string) =>
			store
				.history(id)
				.flatMap((m) => m.parts.map((p) => (p.type === "text" ? String(p.text) : "")))
				.join("\n");
		const held = gated("FIRST RESULT");
		queue.push(held.calls);
		const { child } = await engine.spawn({
			parent: old,
			type: GENERAL_AGENT_TYPE,
			task: "look it up",
			tools: ["read_file"],
		});
		const second = store.rollApp(config);
		expect(engine.list(second.id).map(c => c.conversationId)).toEqual([child.conversationId]);
		expect(engine.list(child.conversationId)).toEqual([]);
		queue.push(reply("HEARD FIRST"));
		held.release();
		await waitUntil(() => texts(second.id).includes("HEARD FIRST"), "second roll answered");
		expect(texts(second.id)).toContain("FIRST RESULT");
		const third = store.rollApp(config);
		expect(engine.list(third.id).map(c => c.conversationId)).toEqual([child.conversationId]);
		queue.push(reply("SECOND RESULT"), reply("HEARD SECOND"));
		childOf(engine.send(child.conversationId, "go again"));
		await waitUntil(() => texts(third.id).includes("HEARD SECOND"), "third roll answered");
		expect(texts(third.id)).toContain("SECOND RESULT");
		expect(texts(second.id)).not.toContain("SECOND RESULT");
		expect(store.history(old.id)).toEqual([]);
		await runtime.shutdown();
		store.close();
	});

	test("send while the child runs rides that turn; the row settles once at its end", async () => {
		const r = rig();
		const gate = gated("STEER TARGET");
		r.queue.push(gate.calls);
		// No tool boundary sends this late input into Claude's query; it needs a follow-up reply.
		if (make === claudeScript) r.queue.push(reply("STEER TARGET"));
		const { child } = await spawn(r, "slow");
		expect(childOf(r.engine.send(child.conversationId, "and also this")).status).toBe("running");
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		// Both submitted sinks owe a done; the LAST one settles the row —
		// one wake, the child's final reply.
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("STEER TARGET");
		expect(r.recorded).toHaveLength(1);
	});

	test("a failed turn settles failed and names the error", async () => {
		const r = rig();
		r.queue.push([{ kind: "fail", parts: [], error: { message: "model exploded" } }]);
		const { child } = await spawn(r, "doomed");
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("failed");
		// A failed child's result slot carries the reason.
		expect(settlement.result).toBe("model exploded");
		const wake = r.recorded[0]!;
		expect(wake.text).toContain("[agent: general · failed]");
		expect(wake.text).toContain("model exploded");
	});

	test("boot recovery settles a cut child failed and pumps the queue", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("CUT SHORT");
		const queuedModel = reply("QUEUED AFTER BOOT");
		r.queue.push(gate.calls, queuedModel);
		const cut = await spawn(r, "was running");
		const waiting = await spawn(r, "was queued");
		expect(waiting.queued).toBe(true);
		// A fresh engine on the same store — the process restarted around
		// the same rows. The old runtime's lane is abandoned with its gate.
		const recorded: DevelopmentInput[] = [];
		const quiet: TurnSink = {
			delivery: "headless",
			onTextDelta() {},
			onReasoningDelta() {},
			onToolCall() {},
			onDone() {},
		};
		const after = startAgentChildren({
			store: r.store,
			runtime: r.runtime,
			record: (input) => {
				recorded.push(input);
				return { eventId: recorded.length, wakeId: 0, created: true };
			},
			bell: () => quiet,
			maxRunning: () => 1,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
		});
		after.recoverAtBoot();
		expect(after.get(cut.child.conversationId)!.status).toBe("failed");
		expect(recorded).toHaveLength(1);
		expect(recorded[0]!.text).toContain("[agent: general · failed]");
		expect(recorded[0]!.text).toContain("restart");
		// The queued child started on the freed slot.
		const settlement = await after.awaitSettlement(waiting.child.conversationId);
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("QUEUED AFTER BOOT");
		gate.release();
		await r.runtime.shutdown();
	});

	test("a computer spawn claims its desktop for the child conversation; settlement releases it", async () => {
		const fake = fakeDesktops();
		const r = rig({ desktops: fake.desktops });
		r.queue.push(reply("CLICKED IT"));
		const { child, spawnError } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "click the button on desk",
			tools: ["inspect", "act", "launch", "ask_operator"],
			desktop: "desk",
		});
		expect(spawnError).toBeUndefined();
		// The claim names the child conversation as holder — not the
		// parent, not a run id.
		expect(fake.events).toEqual([`claim desk conversation:${child.conversationId}`]);
		expect(r.engine.desktopFor(child.conversationId)).toBe("desk");
		expect(r.engine.desktopFor(r.parent.id)).toBeNull();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		// Settlement hands the desktop back.
		expect(fake.events).toEqual([
			`claim desk conversation:${child.conversationId}`,
			"release desk",
		]);
		expect(fake.rows.get("desk")!.leaseKind).toBeNull();
	});

	test("settlement clears an expired lease the child still holds and leaves another holder alone", async () => {
		const fake = fakeDesktops();
		await fake.desktops.claim("other", { kind: "operator" });
		fake.events.length = 0;
		const cleaned: string[] = [];
		const r = rig({
			desktops: fake.desktops,
			beforeLeaseRelease: async (child, desktop) => {
				cleaned.push(`${child} ${desktop}`);
			},
		});
		r.queue.push(reply("CLICKED IT"));
		const { child, spawnError } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "click the button",
			tools: ["inspect", "act"],
			desktop: "desk",
		});
		expect(spawnError).toBeUndefined();
		fake.rows.get("desk")!.leaseExpiresAt = 1;
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		await waitUntil(
			() => fake.rows.get("desk")!.leaseKind === null && cleaned.length === 1,
			"expired lease cleanup and release",
		);
		expect(cleaned).toEqual([`${child.conversationId} desk`]);
		expect(fake.events).toContain("release desk");
		expect(fake.events).not.toContain("release other");
		expect(fake.rows.get("other")!.leaseKind).toBe("operator");
		await r.runtime.shutdown();
	});

	test("a refused desktop claim fails the spawn before the child runs", async () => {
		const fake = fakeDesktops();
		// The operator holds the desktop — the child's claim must refuse.
		await fake.desktops.claim("desk", { kind: "operator" });
		fake.events.length = 0;
		const r = rig({ desktops: fake.desktops });
		const { child, queued, spawnError } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "click the button",
			tools: ["inspect", "act"],
			desktop: "desk",
		});
		expect(queued).toBe(false);
		expect(child.status).toBe("failed");
		expect(spawnError).toContain("controlled by operator");
		// No turn was submitted — the scripted-model queue stays empty
		// and nothing settles again.
		expect(r.recorded).toHaveLength(0);
		expect(r.engine.get(child.conversationId)!.status).toBe("failed");
		expect(r.engine.send(child.conversationId, "try again")).toEqual({
			error: `agent child ${child.conversationId} never started, so it has no task — spawn a new one`,
		});
		expect(r.engine.get(child.conversationId)!.status).toBe("failed");
		expect(r.store.history(child.conversationId)).toEqual([]);
	});

	test("a child whose row vanishes during its desktop claim is reported as stopped", async () => {
		const fake = fakeDesktops();
		const r = rig({ desktops: fake.desktops });
		fake.desktops.claim = async () => {
			r.store.db.run("DELETE FROM agent_children");
			throw new BoundaryError("podman", "transient", "daemon unavailable");
		};
		const { child, queued } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "inspect the desktop",
			tools: ["inspect", "act"],
			desktop: "desk",
		});
		expect(child.status).toBe("stopped");
		expect(queued).toBe(false);
	});

	test("a transient desktop claim keeps the computer run alive", async () => {
		const fake = fakeDesktops();
		fake.desktops.claim = async () => {
			throw new BoundaryError("podman", "transient", "daemon unavailable");
		};
		const r = rig({ desktops: fake.desktops });
		const gate = gated("waiting for user");
		r.queue.push(gate.calls);
		const { child, spawnError } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "inspect the desktop",
			tools: ["inspect", "act"],
			desktop: "desk",
		});
		expect(spawnError).toBeUndefined();
		expect(child.status).toBe("running");
		expect(r.engine.get(child.conversationId)!.status).toBe("running");
		gate.release();
		await r.engine.awaitSettlement(child.conversationId);
		await r.runtime.shutdown();
	});

	test("ask_operator parks the child needs-input, releases the desktop, and send resumes it", async () => {
		const fake = fakeDesktops();
		const r = rig({ desktops: fake.desktops });
		const gate = gated("never reached");
		r.queue.push(gate.calls, reply("DONE AFTER ANSWER"));
		const { child } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "pick a button",
			tools: ["inspect", "act", "ask_operator"],
			desktop: "desk",
		});
		expect(child.status).toBe("running");
		// The tool's engine call mid-turn records the question.
		expect(r.engine.askOperator(child.conversationId, "which button should I click?")).toEqual({
			ok: true,
		});
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		// needs-input: the question is the result the parent must answer.
		expect(settlement.child.status).toBe("needs-input");
		expect(settlement.result).toBe("which button should I click?");
		const wake = r.recorded[0]!;
		expect(wake.text).toContain("[agent: computer · needs-input]");
		expect(wake.text).toContain("which button should I click?");
		// Needs input released the desktop for the operator.
		expect(fake.rows.get("desk")!.leaseKind).toBeNull();
		// The operator's answer continues the same child.
		expect(childOf(r.engine.send(child.conversationId, "the red one")).status).toBe("running");
		const second = await r.engine.awaitSettlement(child.conversationId);
		expect(second.child.status).toBe("done");
		expect(second.result).toBe("DONE AFTER ANSWER");
	});

	test("stop releases the child's desktop lease", async () => {
		const fake = fakeDesktops();
		const r = rig({ desktops: fake.desktops });
		const gate = gated("NEVER");
		r.queue.push(gate.calls);
		const { child } = await r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task: "work",
			tools: ["inspect"],
			desktop: "desk",
		});
		expect(childOf(r.engine.stop(child.conversationId)).status).toBe("stopped");
		expect(fake.events).toContain("release desk");
		expect(fake.rows.get("desk")!.leaseKind).toBeNull();
		gate.release();
		await r.runtime.shutdown();
	});

	const heldClaims = (fake: ReturnType<typeof fakeDesktops>) => {
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const claim = fake.desktops.claim;
		fake.desktops.claim = async (...args) => {
			entered.resolve();
			await gate.promise;
			return await claim(...args);
		};
		return { entered: entered.promise, land: () => gate.resolve(), refuse: (why: string) => gate.reject(new DesktopError(why)) };
	};
	const spawnComputer = (r: Rig, task = "click the button") =>
		r.engine.spawn({
			parent: r.parent,
			type: COMPUTER_AGENT_TYPE,
			task,
			tools: ["inspect", "act"],
			desktop: "desk",
		});
	const claimingChild = (r: Rig) => {
		const child = r.engine.list(r.parent.id).find((c) => c.type === COMPUTER_AGENT_TYPE.name);
		if (child === undefined) throw new Error("no computer child");
		return child;
	};

	for (const [route, stop] of [
		["the parent chat's Stop", (r: Rig, _id: string) => void r.runtime.stop(r.parent.id)],
		["the agent tool's stop", (r: Rig, id: string) => void r.engine.stop(id)],
		["Stop on the child's own chat", (r: Rig, id: string) => void r.runtime.stop(id)],
	] as const) {
		test(`${route} during the desktop claim keeps the child from running and frees the desktop`, async () => {
			const fake = fakeDesktops();
			const held = heldClaims(fake);
			const r = rig({ desktops: fake.desktops });
			r.queue.push(reply("MUST NOT RUN"));
			const spawning = spawnComputer(r);
			await held.entered;
			const id = claimingChild(r).conversationId;
			let settlements = 0;
			const settled = r.engine.awaitSettlement(id).then((s) => {
				settlements++;
				return s;
			});
			stop(r, id);
			expect(r.engine.get(id)?.status).toBe("stopped");
			held.land();
			const spawned = await spawning;
			expect(spawned).toMatchObject({ child: { status: "stopped" }, queued: false });
			expect((await settled).child.status).toBe("stopped");
			await waitUntil(() => fake.rows.get("desk")!.leaseKind === null, "late lease released");
			await r.runtime.shutdown();
			expect(settlements).toBe(1);
			expect(r.engine.get(id)?.status).toBe("stopped");
			expect(r.model.calls()).toBe(0);
			expect(r.store.history(id)).toEqual([]);
			expect(r.recorded).toEqual([]);
		});

		test(`${route} keeps a child that waits for a slot from running`, async () => {
			const r = rig({ maxRunning: 1 });
			const gate = gated("FIRST DONE");
			r.queue.push(gate.calls, reply("MUST NOT RUN"));
			const first = await spawn(r, "hold slot");
			const waiting = await spawn(r, "wait");
			expect(waiting.queued).toBe(true);
			const id = waiting.child.conversationId;
			const settled = r.engine.awaitSettlement(id);
			stop(r, id);
			expect(r.engine.get(id)?.status).toBe("stopped");
			expect((await settled).child.status).toBe("stopped");
			gate.release();
			expect((await r.engine.awaitSettlement(first.child.conversationId)).child.status).toBe("done");
			await r.runtime.shutdown();
			expect(r.engine.get(id)?.status).toBe("stopped");
			expect(r.model.calls()).toBe(1);
		});
	}

	test("deleting a child during its desktop claim releases its waiter and the late lease", async () => {
		const fake = fakeDesktops();
		const held = heldClaims(fake);
		const r = rig({ desktops: fake.desktops });
		r.queue.push(reply("MUST NOT RUN"));
		const spawning = spawnComputer(r);
		await held.entered;
		const id = claimingChild(r).conversationId;
		const settled = r.engine.awaitSettlement(id);
		r.store.deleteConversation(id);
		held.land();
		expect((await spawning).child.status).toBe("stopped");
		expect((await settled).child.status).toBe("stopped");
		await waitUntil(() => fake.rows.get("desk")!.leaseKind === null, "late lease released");
		await r.runtime.shutdown();
		expect(r.model.calls()).toBe(0);
	});

	test("a slot freed during the desktop claim does not start the child early or twice", async () => {
		const fake = fakeDesktops();
		const held = heldClaims(fake);
		const r = rig({ maxRunning: 2, desktops: fake.desktops });
		const gate = gated("FIRST DONE");
		r.queue.push(gate.calls, reply("ONCE"), reply("TWICE"));
		const first = await spawn(r, "other work");
		const spawning = spawnComputer(r, "the only task");
		await held.entered;
		const id = claimingChild(r).conversationId;
		gate.release();
		await r.engine.awaitSettlement(first.child.conversationId);
		await waitUntil(() => !r.runtime.busy(first.child.conversationId), "first child idle");
		expect(r.engine.get(id)?.status).toBe("queued");
		held.land();
		expect((await spawning).child.status).toBe("running");
		expect((await r.engine.awaitSettlement(id)).result).toBe("ONCE");
		await r.runtime.shutdown();
		expect(userTexts(r, id).filter((text) => text.includes("the only task"))).toHaveLength(1);
		expect(r.model.calls()).toBe(2);
	});

	test("a claim refused after another child settled leaves the child failed and never run", async () => {
		const fake = fakeDesktops();
		const held = heldClaims(fake);
		const r = rig({ maxRunning: 2, desktops: fake.desktops });
		r.queue.push(reply("FIRST DONE"), reply("MUST NOT RUN"));
		const spawning = spawnComputer(r);
		await held.entered;
		const first = await spawn(r, "other work");
		await r.engine.awaitSettlement(first.child.conversationId);
		held.refuse("desktop desk is held");
		expect(await spawning).toMatchObject({ child: { status: "failed" }, spawnError: "desktop desk is held" });
		await r.runtime.shutdown();
		expect(r.model.calls()).toBe(1);
	});

	test("a spawn from a turn that was already stopped starts nothing", async () => {
		const r = rig();
		r.queue.push(reply("MUST NOT RUN"));
		r.runtime.stop(r.parent.id);
		await expect(spawn(r, "too late")).rejects.toThrow("parent was stopped");
		await r.runtime.shutdown();
		expect(r.engine.list(r.parent.id)).toEqual([]);
		expect(r.model.calls()).toBe(0);
	});

	test("the parent chat's Stop leaves a running child alone", async () => {
		const r = rig();
		const gate = gated("STILL DONE");
		r.queue.push(gate.calls);
		const { child } = await spawn(r, "keep going");
		r.runtime.stop(r.parent.id);
		gate.release();
		expect(await r.engine.awaitSettlement(child.conversationId)).toMatchObject({
			child: { status: "done" },
			result: "STILL DONE",
		});
		await r.runtime.shutdown();
	});

	test("Stop in the newest roll reaches a waiting child an older roll started", async () => {
		const r = rig({ maxRunning: 1 });
		const defaults = { model: "fake/parent", thinking: "low" } as Config;
		const old = r.store.rollApp(defaults);
		const gate = gated("HELD");
		r.queue.push(gate.calls, reply("MUST NOT RUN"));
		const first = await spawn(r, "hold slot");
		const waiting = await r.engine.spawn({
			parent: old, type: GENERAL_AGENT_TYPE, task: "wait", tools: ["read_file"],
		});
		const newest = r.store.rollApp(defaults);
		r.runtime.stop(old.id);
		const id = waiting.child.conversationId;
		expect(r.engine.get(id)?.status).toBe("stopped");
		const again = await r.engine.spawn({
			parent: r.store.get(old.id)!, type: GENERAL_AGENT_TYPE, task: "wait again", tools: ["read_file"],
		});
		expect(r.runtime.stop(newest.id).stopped).toBe(true);
		expect(r.runtime.stop(newest.id).stopped).toBe(false);
		expect(r.engine.get(again.child.conversationId)?.status).toBe("stopped");
		gate.release();
		await r.engine.awaitSettlement(first.child.conversationId);
		await r.runtime.shutdown();
		expect(r.model.calls()).toBe(1);
	});

	test("a graceful shutdown leaves a waiting child queued for the next boot", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("HELD");
		r.queue.push(gate.calls);
		await spawn(r, "hold slot");
		const { child } = await spawn(r, "wait");
		const shutdown = r.runtime.shutdown();
		r.runtime.stop(r.parent.id);
		gate.release();
		await shutdown;
		expect(r.engine.get(child.conversationId)?.status).toBe("queued");
	});

	test("boot fails a child the restart cut during its desktop claim, tells the parent and frees the desktop", async () => {
		const fake = fakeDesktops();
		const landing = Promise.withResolvers<void>();
		const claim = fake.desktops.claim;
		fake.desktops.claim = async (...args) => {
			await claim(...args);
			landing.resolve();
			return await new Promise<never>(() => {});
		};
		const r = rig({ desktops: fake.desktops });
		r.queue.push(reply("MUST NOT RUN"));
		void spawnComputer(r);
		await landing.promise;
		const id = claimingChild(r).conversationId;
		const recorded: DevelopmentInput[] = [];
		const after = startAgentChildren({
			store: r.store,
			runtime: r.runtime,
			record: (input) => {
				recorded.push(input);
				return { eventId: recorded.length, wakeId: 0, created: true };
			},
			bell: () => quietSink,
			maxRunning: () => 3,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
			desktops: () => fake.desktops,
		});
		after.recoverAtBoot();
		after.recoverAtBoot();
		expect(after.get(id)).toMatchObject({ status: "failed", startedAt: null });
		expect(recorded).toHaveLength(1);
		expect(recorded[0]!.conversationId).toBe(r.parent.id);
		expect(recorded[0]!.text).toContain("[agent: computer · failed]");
		expect(recorded[0]!.text).toContain("restart");
		expect(recorded[0]!.text).not.toContain("send verb");
		await waitUntil(() => fake.rows.get("desk")!.leaseKind === null, "lease released");
		await r.runtime.shutdown();
		expect(r.model.calls()).toBe(0);
	});

	test("spawnPublic runs one brief, revokes at settlement, and marks the parent before waking it", async () => {
		let rigRef: Rig | null = null;
		let parentOriginsAtRecord: string[] = [];
		const r = rig({
			onRecord: () => {
				parentOriginsAtRecord = openSources(rigRef!.store.db).originsOf(rigRef!.parent.id);
			},
		});
		rigRef = r;
		openSources(r.store.db).markConversation(r.parent.id, ["fetch"]);
		const gate = gated("PUBLIC RESULT");
		r.queue.push(gate.calls);
		const brief = "look up the price of widgets";
		const { child, queued } = await r.engine.spawnPublic(r.parent, brief);
		expect(queued).toBe(false);
		expect(child.type).toBe(PUBLIC_CHILD_TYPE);
		const sources = openSources(r.store.db);
		expect(sources.accessOf(child.conversationId)).toMatchObject({
			kind: "public",
			active: true,
			parentConversationId: r.parent.id,
		});
		expect(userTexts(r, child.conversationId)).toEqual([brief]);
		expect(sources.originsOf(child.conversationId)).toContain("public-brief");
		expect(sources.originsOf(child.conversationId)).toContain("fetch");
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("PUBLIC RESULT");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({
			kind: "public",
			active: false,
		});
		expect(parentOriginsAtRecord).toContain(`public-child:${child.conversationId}`);
		expect(parentOriginsAtRecord).toContain("public-brief");
		expect(parentOriginsAtRecord).toContain("fetch");
		expect(r.recorded).toHaveLength(1);
		const wake = r.recorded[0]!;
		expect(wake.text).toContain("[agent: public · done]");
		expect(wake.text).not.toContain("send verb");
		expect(wake.text).toContain("PUBLIC RESULT");
		expect(wake.facts).toMatchObject({ access: "public" });
	});

	test("a queued public child is not released until its slot frees, then runs once", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("A DONE");
		r.queue.push(gate.calls, reply("PUBLIC DONE"));
		const a = await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "public brief");
		expect(queued).toBe(true);
		expect(child.status).toBe("queued");
		const row = r.store.db
			.query<{ released_at: string | null }, [string]>("SELECT released_at FROM public_grants WHERE conversation_id = ?")
			.get(child.conversationId)!;
		expect(row.released_at).toBeNull();
		const { entry } = briefEntry(r, child.conversationId);
		const conv = r.store.get(child.conversationId)!;
		expect(() => r.runtime.submitPersisted(conv, entry.message, quietSink, entry.seq)).toThrow(
			"accepts only its approved brief",
		);
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("PUBLIC DONE");
		expect((await r.engine.awaitSettlement(a.child.conversationId)).child.status).toBe("done");
		expect(r.store.history(child.conversationId).filter((m) => m.role === "assistant")).toHaveLength(1);
	});

	test("wakes fail before append for running, queued and revoked public children", async () => {
		const r = rig({ maxRunning: 1 });
		const wakes = openWakeStore(r.store.db);
		const dispatcher = makeWakeDispatcher({
			store: r.store, runtime: r.runtime, wakes, journal: openTurnJournal(r.store.db), sinkFor: () => quietSink,
		});
		const gate = gated("FIRST DONE");
		r.queue.push(gate.calls, reply("SECOND DONE"));
		const first = await r.engine.spawnPublic(r.parent, "first brief");
		const second = await r.engine.spawnPublic(r.parent, "second brief");
		const refuseWake = (conversationId: string, phase: string) => {
			const before = r.store.historyEntries(conversationId);
			const { wakeId } = dispatcher.record({
				sourceKey: phase, conversationId, kind: "probe", text: "FOREIGN-WAKE-TEXT", facts: {}, origin: "probe",
			});
			dispatcher.pump();
			expect(r.store.historyEntries(conversationId)).toEqual(before);
			expect(wakes.get(wakeId)).toMatchObject({
				state: "failed", historySeq: -1, runId: null, attempts: 0, nextAttemptAt: null,
				lastError: "a public lookup takes no wake input",
			});
		};
		try {
			await waitUntil(() => r.model.calls() === 1, "first public child is running");
			expect(second.queued).toBe(true);
			refuseWake(first.child.conversationId, "running");
			refuseWake(second.child.conversationId, "queued");
		} finally {
			gate.release();
		}
		expect((await r.engine.awaitSettlement(first.child.conversationId)).result).toBe("FIRST DONE");
		expect((await r.engine.awaitSettlement(second.child.conversationId)).result).toBe("SECOND DONE");
		refuseWake(first.child.conversationId, "revoked");
		expect(r.model.calls()).toBe(2);
	});

	test("recovery ends an old public wake claim even during retry backoff", async () => {
		const r = rig();
		r.queue.push(reply("DONE"));
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		const conversationId = child.conversationId;
		await r.engine.awaitSettlement(conversationId);
		const wakes = openWakeStore(r.store.db);
		const { wakeId } = wakes.record({
			sourceKey: "legacy", conversationId, kind: "probe", text: "OLD-WAKE", facts: {}, origin: "probe",
		});
		const messageId = wakes.get(wakeId)!.messageId;
		const [seq] = r.store.append(conversationId, [{ id: messageId, role: "user", parts: [{ type: "text", text: "OLD-WAKE" }] }]);
		r.store.db.run(
			`UPDATE wake_deliveries SET state = 'claimed', history_seq = ?, claim_epoch = ?, claimed_at = created_at,
			 attempts = 1, next_attempt_at = '2999-01-01T00:00:00Z' WHERE wake_id = ?`,
			[seq!, r.store.epochOf(conversationId), wakeId],
		);
		const dispatcher = makeWakeDispatcher({
			store: r.store, runtime: r.runtime, wakes, journal: openTurnJournal(r.store.db), sinkFor: () => quietSink,
		});
		dispatcher.pump();
		expect(wakes.get(wakeId)).toMatchObject({ state: "failed", attempts: 1, nextAttemptAt: null, runId: null });
		expect(r.model.calls()).toBe(1);
	});

	test("runtime stop cancels a queued public child before it can run", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("FIRST DONE");
		r.queue.push(gate.calls, reply("MUST NOT RUN"));
		const first = await spawn(r, "hold slot");
		const queued = await r.engine.spawnPublic(r.parent, "approved brief");
		expect(queued.queued).toBe(true);
		r.runtime.stop(queued.child.conversationId);
		expect(openSources(r.store.db).accessOf(queued.child.conversationId)).toMatchObject({ kind: "public", active: false });
		gate.release();
		await r.engine.awaitSettlement(first.child.conversationId);
		expect((await r.engine.awaitSettlement(queued.child.conversationId)).child.status).toBe("stopped");
		expect(r.model.calls()).toBe(1);
	});

	test("public conversations refuse manual and idle compaction", async () => {
		const r = rig();
		r.queue.push(reply("DONE"));
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		await r.engine.awaitSettlement(child.conversationId);
		const conv = r.store.get(child.conversationId)!;
		expect(await r.runtime.compact(conv, "PRIVATE FOCUS")).toMatchObject({ kind: "noop", reason: "public lookups cannot be compacted" });
		expect(await r.runtime.idleFold(conv.id)).toBe("noop");
		expect(r.model.calls()).toBe(1);
		expect(r.store.getCompaction(conv.id)).toBeNull();
	});

	test("a public child takes no send and no runtime submit", async () => {
		const r = rig();
		const gate = gated("PUBLIC DONE");
		r.queue.push(gate.calls);
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		const sent = r.engine.send(child.conversationId, "follow up");
		if (!("error" in sent)) throw new Error("send unexpectedly accepted");
		expect(sent.error).toContain("takes no follow-up");
		const before = r.store.historyEntries(child.conversationId).length;
		const conv = r.store.get(child.conversationId)!;
		expect(() =>
			r.runtime.submit(conv, userMessage([{ type: "text", text: "sneaky" }]), quietSink),
		).toThrow("accepts only its approved brief");
		expect(r.store.historyEntries(child.conversationId)).toHaveLength(before);
		await waitUntil(() => r.runtime.busy(child.conversationId), "public child turn running");
		expect(() =>
			r.runtime.submitPending(conv, userMessage([{ type: "text", text: "steer in" }]), "steer", quietSink),
		).toThrow("accepts only its approved brief");
		expect(r.runtime.listPending(child.conversationId)).toEqual([]);
		gate.release();
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
	});

	test("stopping a running public child revokes its grant with no wake", async () => {
		const r = rig();
		const gate = gated("NEVER SEEN");
		r.queue.push(gate.calls);
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		expect(childOf(r.engine.stop(child.conversationId)).status).toBe("stopped");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({
			kind: "public",
			active: false,
		});
		gate.release();
		await waitUntil(() => !r.runtime.busy(child.conversationId), "child lane drains");
		expect(r.recorded).toHaveLength(0);
		await r.runtime.shutdown();
	});

	test("stopping a queued public child revokes its grant", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("A DONE");
		r.queue.push(gate.calls);
		const a = await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "brief");
		expect(queued).toBe(true);
		expect(childOf(r.engine.stop(child.conversationId)).status).toBe("stopped");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({
			kind: "public",
			active: false,
		});
		gate.release();
		expect((await r.engine.awaitSettlement(a.child.conversationId)).child.status).toBe("done");
		expect(r.recorded).toHaveLength(1);
		expect(r.recorded[0]!.text).not.toContain(child.conversationId);
	});

	test("graceful shutdown keeps queued public lookup for boot recovery", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("HELD");
		r.queue.push(gate.calls);
		await spawn(r, "hold capacity");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "approved brief");
		expect(queued).toBe(true);
		await waitUntil(() => r.model.calls() === 1, "first child running");
		await r.runtime.shutdown();
		expect(r.engine.get(child.conversationId)?.status).toBe("queued");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: true });
		expect(r.model.calls()).toBe(1);
		gate.release();
	});

	test("a public lookup queued behind a busy parent runs after a graceful shutdown", async () => {
		const r = rig({ maxRunning: 1 });
		const held = gated("HELD");
		const parentHeld = gated("PARENT");
		r.queue.push(held.calls, parentHeld.calls);
		await spawn(r, "hold capacity");
		const { child } = await r.engine.spawnPublic(r.parent, "approved brief");
		r.runtime.submit(r.parent, userMessage([{ type: "text", text: "go on" }]), quietSink);
		await waitUntil(() => r.model.calls() === 2, "child and parent running");
		const down = r.runtime.shutdown();
		held.release();
		parentHeld.release();
		await down;

		const model = make();
		model.script(...reply("PUBLIC DONE"));
		const runtime = new Runtime({ engines: model.engines, store: r.store, buildStep: () => model.step() });
		runtime.mount({ makeTools: () => ({}) });
		const after = startAgentChildren({
			store: r.store,
			runtime,
			record: () => ({ eventId: 1, wakeId: 0, created: true }),
			bell: () => quietSink,
			maxRunning: () => 1,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
		});
		after.recoverAtBoot();
		const settlement = await after.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("done");
		expect(settlement.result).toBe("PUBLIC DONE");
		await runtime.shutdown();
	});

	test("boot recovery settles a running public child failed and revokes it", async () => {
		const r = rig();
		const gate = gated("CUT SHORT");
		r.queue.push(gate.calls);
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		const recorded: DevelopmentInput[] = [];
		const after = startAgentChildren({
			store: r.store,
			runtime: r.runtime,
			record: (input) => {
				recorded.push(input);
				return { eventId: recorded.length, wakeId: 0, created: true };
			},
			bell: () => quietSink,
			maxRunning: () => 3,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
		});
		after.recoverAtBoot();
		expect(after.get(child.conversationId)!.status).toBe("failed");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({
			kind: "public",
			active: false,
		});
		expect(recorded).toHaveLength(1);
		expect(recorded[0]!.text).toContain("[agent: public · failed]");
		gate.release();
		await r.runtime.shutdown();
		expect(r.recorded).toHaveLength(0);
	});

	test("an ordinary spawn of a type named public gets no grant", async () => {
		const r = rig();
		r.queue.push(reply("ORDINARY RESULT"));
		const type = { ...GENERAL_AGENT_TYPE, name: "public", systemPrompt: "ordinary" };
		const { child } = await r.engine.spawn({ parent: r.parent, type, task: "ordinary public", tools: ["search"] });
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
		expect(openSources(r.store.db).accessOf(child.conversationId).kind).not.toBe("public");
		const row = r.store.db
			.query<{ conversation_id: string }, [string]>("SELECT conversation_id FROM public_grants WHERE conversation_id = ?")
			.get(child.conversationId);
		expect(row ?? null).toBeNull();
	});

	test("a public brief admits exactly once", async () => {
		const r = rig();
		r.queue.push(reply("PUBLIC DONE"));
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
		const { entry } = briefEntry(r, child.conversationId);
		const conv = r.store.get(child.conversationId)!;
		expect(() => r.runtime.submitPersisted(conv, entry.message, quietSink, entry.seq)).toThrow(
			"accepts only its approved brief",
		);
	});

	test("a public child's model never sees the parent's history", async () => {
		const r = rig();
		r.store.append(r.parent.id, [userMessage([{ type: "text", text: "PARENT-SECRET-7731" }])]);
		openSources(r.store.db).markConversation(r.parent.id, ["fetch"]);
		r.queue.push(reply("PUBLIC ANSWER"));
		const brief = "what is the widget price";
		const { child } = await r.engine.spawnPublic(r.parent, brief);
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
		const requests = r.model.requests().join("\n");
		expect(requests).toContain(brief);
		expect(requests).not.toContain("PARENT-SECRET-7731");
	});

	test("a public child runs only the fenced search at runtime", async () => {
		let searches = 0;
		let bashes = 0;
		const fakeSearch = defineTool({
			description: "search",
			input: z.object({}),
			execute: () => { searches++; return { result: "found" }; },
		});
		const fakeBash = defineTool({
			description: "bash",
			input: z.object({}),
			execute: () => { bashes++; return { output: "ran" }; },
		});
		const r = rig({ makeTools: () => ({ search: fakeSearch, bash: fakeBash }) });
		r.queue.push([
			{
				kind: "reply",
				parts: [
					{ type: "tool-call", toolName: "bash", input: {}, toolCallId: "b1" },
					{ type: "tool-call", toolName: "search", input: {}, toolCallId: "s1" },
				],
			},
			{ kind: "reply", parts: [{ type: "text", text: "DONE" }] },
		]);
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(bashes).toBe(0);
		expect(searches).toBe(1);
		expect(settlement.child.status).toBe("done");
	});

	test("a fork of a public child is not public", async () => {
		const r = rig();
		const gate = gated("PUBLIC DONE");
		r.queue.push(gate.calls);
		const { child } = await r.engine.spawnPublic(r.parent, "brief");
		const fork = r.store.forkToApp(child.conversationId, "pub-branch", "/w", null);
		expect(openSources(r.store.db).accessOf(fork.id).kind).not.toBe("public");
		gate.release();
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
	});

	test("a foreign row appended while queued fails the public child closed", async () => {
		let searches = 0;
		const fakeSearch = defineTool({
			description: "search",
			input: z.object({}),
			execute: () => { searches++; return { result: "found" }; },
		});
		const r = rig({ maxRunning: 1, makeTools: () => ({ search: fakeSearch }) });
		const gate = gated("A DONE");
		r.queue.push(gate.calls);
		const a = await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "public brief");
		expect(queued).toBe(true);
		r.store.append(child.conversationId, [userMessage([{ type: "text", text: "PRIVATE-PAYLOAD-5521" }])]);
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("failed");
		expect(r.model.requests().join("\n")).not.toContain("PRIVATE-PAYLOAD-5521");
		expect(searches).toBe(0);
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
		expect((await r.engine.awaitSettlement(a.child.conversationId)).child.status).toBe("done");
	});

	test("rewritten brief bytes at the original seq fail the public child closed", async () => {
		let searches = 0;
		const fakeSearch = defineTool({
			description: "search",
			input: z.object({}),
			execute: () => { searches++; return { result: "found" }; },
		});
		const r = rig({ maxRunning: 1, makeTools: () => ({ search: fakeSearch }) });
		const gate = gated("A DONE");
		r.queue.push(gate.calls);
		await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "public brief");
		expect(queued).toBe(true);
		const { entry } = briefEntry(r, child.conversationId);
		const row = r.store.db
			.query<{ data: string }, [string, number]>("SELECT data FROM events WHERE conversation_id = ? AND seq = ?")
			.get(child.conversationId, entry.seq)!;
		const parsed = JSON.parse(row.data) as { message: Message };
		parsed.message.parts = parsed.message.parts.map((p) =>
			p.type === "text" ? { ...p, text: "PRIVATE-PAYLOAD-5521" } : p,
		);
		r.store.db.run("UPDATE events SET data = ? WHERE conversation_id = ? AND seq = ?", [
			JSON.stringify(parsed),
			child.conversationId,
			entry.seq,
		]);
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("failed");
		expect(r.model.requests().join("\n")).not.toContain("PRIVATE-PAYLOAD-5521");
		expect(searches).toBe(0);
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
	});

	test("boot recovery refuses a queued public child carrying a foreign row", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("A DONE");
		r.queue.push(gate.calls);
		await spawn(r, "a");
		const { child } = await r.engine.spawnPublic(r.parent, "public brief");
		r.store.append(child.conversationId, [userMessage([{ type: "text", text: "PRIVATE-PAYLOAD-5521" }])]);
		const recorded: DevelopmentInput[] = [];
		const after = startAgentChildren({
			store: r.store,
			runtime: r.runtime,
			record: (input) => {
				recorded.push(input);
				return { eventId: recorded.length, wakeId: 0, created: true };
			},
			bell: () => quietSink,
			maxRunning: () => 1,
			now: () => new Date("2026-11-16T00:00:00.000Z"),
		});
		after.recoverAtBoot();
		expect(after.get(child.conversationId)!.status).toBe("failed");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
		expect(r.model.requests().join("\n")).not.toContain("PRIVATE-PAYLOAD-5521");
		expect(r.model.requests().join("\n")).not.toContain("public brief");
		gate.release();
		await r.runtime.shutdown();
	});

	test("a public child's model request carries the brief without its arrival stamp", async () => {
		const r = rig();
		r.queue.push(reply("PUBLIC ANSWER"));
		const brief = "what is the widget price";
		const { child } = await r.engine.spawnPublic(r.parent, brief);
		expect((await r.engine.awaitSettlement(child.conversationId)).child.status).toBe("done");
		const stored = r.store.history(child.conversationId)[0]!;
		const stamp = stored.parts.find((p) => p.type === CONTEXT_PART);
		if (stamp === undefined || stamp.type !== CONTEXT_PART) throw new Error("brief has no arrival stamp");
		const stampText = contextText(contextPartDataSchema.parse(stamp.data));
		const firstRequest = r.model.requests()[0]!;
		expect(firstRequest).toContain(brief);
		expect(firstRequest).not.toContain(stampText);
		expect(firstRequest).not.toContain(contextPartDataSchema.parse(stamp.data).at);
	});

	test("a foreign row between attempts fails the next attempt closed", async () => {
		let rigRef: Rig | null = null;
		let builds = 0;
		const r = rig({
			fallbacks: ["fake/fallback"],
			onBuildStep: () => {
				builds++;
				if (builds === 1) {
					const pub = rigRef!.engine.list(rigRef!.parent.id).find((c) => c.type === PUBLIC_CHILD_TYPE)!;
					rigRef!.store.append(pub.conversationId, [userMessage([{ type: "text", text: "PRIVATE-PAYLOAD-5521" }])]);
				}
			},
		});
		rigRef = r;
		r.queue.push(
			[{ kind: "fail", parts: [], error: { message: "boom" } }],
			reply("NEVER SEEN"),
		);
		const { child } = await r.engine.spawnPublic(r.parent, "public brief");
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("failed");
		expect(r.model.requests().join("\n")).not.toContain("PRIVATE-PAYLOAD-5521");
		expect(r.model.calls()).toBe(1);
	});

	test("a stopped parent stops a queued public child without a wake", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("A DONE");
		r.queue.push(gate.calls);
		const a = await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "public brief");
		expect(queued).toBe(true);
		r.runtime.stop(r.parent.id);
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("stopped");
		expect(r.recorded.some((w) => w.text.includes(child.conversationId))).toBe(false);
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
		expect(r.model.requests().join("\n")).not.toContain("public brief");
		expect((await r.engine.awaitSettlement(a.child.conversationId)).child.status).toBe("done");
	});

	test("a deleted parent stops a queued public child without running it", async () => {
		const r = rig({ maxRunning: 1 });
		const gate = gated("A DONE");
		r.queue.push(gate.calls, reply("A DONE"));
		await spawn(r, "a");
		const { child, queued } = await r.engine.spawnPublic(r.parent, "public brief");
		expect(queued).toBe(true);
		r.store.deleteConversation(r.parent.id);
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
		gate.release();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(settlement.child.status).toBe("stopped");
		expect(r.model.requests().join("\n")).not.toContain("public brief");
	});

	test("deleting the parent mid-turn revokes dispatch for a running public child", async () => {
		if (make === claudeScript) return;
		let searches = 0;
		const fakeSearch = defineTool({
			description: "search",
			input: z.object({}),
			execute: () => { searches++; return { result: "found" }; },
		});
		const r = rig({ makeTools: () => ({ search: fakeSearch }) });
		let releaseGate!: () => void;
		const gatePromise = new Promise<void>((resolve) => { releaseGate = resolve; });
		r.queue.push([
			{
				kind: "hold",
				parts: [
					{ type: "text", text: "looking" },
					{ type: "tool-call", toolName: "search", input: {}, toolCallId: "s1" },
				],
				gate: gatePromise,
			},
			{ kind: "reply", parts: [{ type: "text", text: "DONE" }] },
		]);
		const { child } = await r.engine.spawnPublic(r.parent, "public brief");
		await waitUntil(() => r.model.requests().length === 1, "public child model call");
		r.store.deleteConversation(r.parent.id);
		releaseGate();
		const settlement = await r.engine.awaitSettlement(child.conversationId);
		expect(searches).toBe(0);
		expect(settlement.child.status).toBe("done");
		expect(openSources(r.store.db).accessOf(child.conversationId)).toMatchObject({ kind: "public", active: false });
	});

	test("spawnPublic refuses invalid parents and briefs", async () => {
		const r = rig();
		await expect(r.engine.spawnPublic(r.parent, "  ")).rejects.toThrow("must not be empty");
		await expect(r.engine.spawnPublic(r.parent, "x".repeat(4001))).rejects.toThrow("over 4000");
		await expect(r.engine.spawnPublic({ ...r.parent, persona: "guest" }, "brief")).rejects.toThrow("guest");
		await expect(r.engine.spawnPublic({ ...r.parent, model: null }, "brief")).rejects.toThrow("no model");
		const kid = r.store.resolveAgentChild(r.parent, "general", "t", { model: "fake/model", thinking: "low" }, new Date().toISOString());
		await expect(r.engine.spawnPublic(kid, "brief")).rejects.toThrow("itself an agent child");
	});
});
}

describe("agent children — reach and restart", () => {
	test("a bot's chat reaches only its own bot's children; Little Goblin reaches all", async () => {
		const r = createRig({}, sdkScript);
		const config = { model: "fake/parent", thinking: "low" } as Config;
		const bot = (name: string) =>
			r.store.bots.create(
				{
					id: name,
					name,
					instructions: "",
					folder: "/w",
					model: null,
					thinking: null,
					createdAt: new Date("2026-11-16T00:00:00.000Z"),
				},
				{ model: "fake/parent", thinking: "low" },
			);
		const reach = (caller: string) => scopedAgentChildren(r.engine, r.store.bots, caller);
		const alpha = bot("alpha");
		const beta = bot("beta");
		r.queue.push(createReply("ALPHA ONLY"));
		const { child } = await r.engine.spawn({
			parent: r.store.get(alpha.mainConversationId)!,
			type: GENERAL_AGENT_TYPE,
			task: "look",
			tools: ["read_file"],
		});
		const id = child.conversationId;
		await r.engine.awaitSettlement(id);

		const other = reach(beta.mainConversationId);
		expect(other.read(id)).toBeNull();
		expect(other.send(id, "tell me")).toEqual({ error: `no agent child ${id}` });
		expect(other.stop(id)).toEqual({ error: `no agent child ${id}` });

		const rolled = r.store.rollBotMain(alpha.id, config);
		expect(reach(rolled.id).read(id)?.messages.at(-1)?.text).toBe("ALPHA ONLY");
		expect(reach(r.parent.id).read(id)?.child.conversationId).toBe(id);
		await r.runtime.shutdown();
		r.store.close();
	});

	test("a restart after a child's notice landed but its row stayed open still boots", async () => {
		let wakes: ReturnType<typeof openWakeStore> | null = null;
		let cut = true;
		const r = createRig(
			{
				onRecord: (input) => {
					wakes!.record(input);
					if (cut) throw new Error("cut after the notice");
				},
			},
			sdkScript,
		);
		wakes = openWakeStore(r.store.db);
		r.queue.push(createReply("RESULT"));
		const { child } = await spawn(r, "do it");
		await waitUntil(
			() => r.recorded.length === 1 && !r.runtime.busy(child.conversationId),
			"first settle attempt",
		);
		expect(r.engine.get(child.conversationId)?.status).toBe("running");
		cut = false;
		r.engine.recoverAtBoot();
		expect(r.engine.get(child.conversationId)?.status).toBe("failed");
		await r.runtime.shutdown();
		r.store.close();
	});
});
