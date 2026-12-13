import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { openActionRequests } from "./action-requests.ts";
import { writeFileTool } from "./agent/tools/write.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { openSources } from "./sources.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { deferred, RecordingSink, tmpDb, tmpDir, useHome } from "./testkit.ts";
import { defineTool, isHosted, type Tools } from "./tool.ts";
import { replayKey } from "./turn-journal.ts";
import type { RetryGuard } from "./turn/retry-guard.ts";
import { fenceTools } from "./turn/tool-fence.ts";
import type { TurnJournal } from "./turn-journal.ts";
import { withScript } from "./agent/tools/script.ts";

function rig(options: {
	app?: boolean;
	child?: boolean;
	marked?: boolean;
	toolMaker?: (conversationId: string, sources: ReturnType<typeof openSources>) => Tools;
	actionStore?: ReturnType<typeof openActionRequests>;
} = {}) {
	useHome("goblin-action-requests-");
	const store = openStore(tmpDb("goblin-action-requests-"));
	const conv = store.resolve(
		options.app === false ? { kind: "dm", chatId: 712 } : appAddress("action-requests"),
		paths.workspace(),
	);
	if (options.child) {
		store.db.run("UPDATE conversations SET agent_type = 'computer' WHERE id = ?", [conv.id]);
	}
	const conversation = store.get(conv.id)!;
	const sources = openSources(store.db);
	if (options.marked !== false) sources.markConversation(conv.id, ["web:example.test"]);
	const actionRequests = options.actionStore ?? openActionRequests(store.db, () => new Date());
	const script = sdkScript();
	const runtime = new Runtime({
		store,
		sources,
		actionRequests,
		noteRevision: () => null,
		engines: script.engines,
		buildStep: () => script.step(),
	});
	const makeTools =
		options.toolMaker ??
		((conversationId: string, sourceStore: ReturnType<typeof openSources>) => ({
			write_file: writeFileTool(
				paths.workspace(),
				undefined,
				(abs, content) => sourceStore.recordWrite("file", realpathSync(abs), content, conversationId),
			),
		}));
	runtime.mount({ makeTools: () => makeTools(conversation.id, sources) });
	return { store, conv: conversation, sources, actionRequests, script, runtime };
}

async function submitTool(
	r: ReturnType<typeof rig>,
	input: unknown,
	callId = "action-call",
	tool = "write_file",
) {
	r.script.script(
		{ kind: "reply", parts: [{ type: "tool-call", toolName: tool, input: input as never, toolCallId: callId }] },
		{ kind: "reply", parts: [{ type: "text", text: "Waiting for the operator." }] },
	);
	const sink = new RecordingSink();
	r.runtime.submit(r.conv, userMessage([{ type: "text", text: "do the action" }]), sink);
	return sink.done;
}

function pending(r: ReturnType<typeof rig>) {
	return r.actionRequests.pending();
}

function requestFor(r: ReturnType<typeof rig>, tool: string, args: unknown, target: unknown | null = null) {
	return r.actionRequests.file({
		conversationId: r.conv.id,
		runId: "manual-run",
		toolCallId: `manual-${Math.random()}`,
		epoch: r.conv.epoch,
		tool,
		args,
		target,
		origins: r.sources.originsOf(r.conv.id),
	});
}

describe("runtime action requests", () => {
	test("a marked chat refuses ui without filing a request", async () => {
		const r = rig({
			toolMaker: () => ({
				ui: defineTool({
					description: "show ui",
					input: z.unknown(),
					execute: async () => "shown",
				}),
			}),
		});
		try {
			await submitTool(r, { root: "pick", elements: { pick: { type: "choices", props: { options: ["x"] } } } }, "ui-call", "ui");
			expect(pending(r)).toHaveLength(0);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("needs the operator's approval");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a marked app chat files once, does not write, marks a card, and lands tools-off", async () => {
		const r = rig();
		const path = join(tmpDir("goblin-action-target-"), "not-written.txt");
		try {
			const done = await submitTool(r, { path, content: "not yet" });
			expect(done).toEqual({ kind: "completed", forced: "approval" });
			const rows = pending(r);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.tool).toBe("write_file");
			expect(rows[0]?.args).toEqual({ path, content: "not yet" });
			expect(existsSync(path)).toBe(false);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain(`"pending":${rows[0]!.id}`);
			expect(r.store.history(r.conv.id)).toContainEqual(expect.objectContaining({
				role: "system",
				parts: [{ type: "data-approval", data: { kind: "action", id: rows[0]!.id } }],
			}));
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("Tools are off now");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("the same filing key returns the same request id and keeps one row", () => {
		const r = rig();
		try {
			const input = {
				conversationId: r.conv.id,
				runId: "same-run",
				toolCallId: "same-call",
				epoch: r.conv.epoch,
				tool: "write_file",
				args: { path: "/tmp/exact", content: "x" },
				target: null,
				origins: ["web:example.test"],
			};
			const one = r.actionRequests.file(input);
			const two = r.actionRequests.file(input);
			expect(two.id).toBe(one.id);
			expect(r.actionRequests.pending()).toHaveLength(1);
		} finally {
			void r.runtime.shutdown();
			r.store.close();
		}
	});

	test("Telegram, agent child and a full queue refuse without filing", async () => {
		for (const opts of [{ app: false }, { child: true }]) {
			const r = rig(opts);
			try {
				const done = await submitTool(r, { path: "/tmp/refused", content: "x" });
				expect(done.kind).toBe("completed");
				expect(pending(r)).toHaveLength(0);
				expect(JSON.stringify(r.store.history(r.conv.id))).toContain("continue this in the app to approve it");
			} finally {
				await r.runtime.shutdown();
				r.store.close();
			}
		}
		const r = rig();
		try {
			for (let i = 0; i < 5; i++) requestFor(r, "write_file", { path: `/tmp/${i}`, content: "x" });
			await submitTool(r, { path: "/tmp/sixth", content: "x" });
			expect(pending(r)).toHaveLength(5);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("too many requests are waiting in this chat; stop");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a script-nested write refuses and does not file", async () => {
		const r = rig({
			toolMaker: () =>
				withScript(
					{
						write_file: defineTool({
							description: "write",
							input: z.object({ path: z.string(), content: z.string() }),
							execute: () => ({ ok: true }),
						}),
					},
					{ conversation: "app/action-requests", maxCalls: 5 },
				),
		});
		try {
			const code = `await tools.write_file({path:"/tmp/nested",content:"x"});`;
			await submitTool(r, { code }, "script-action", "script");
			expect(pending(r)).toHaveLength(0);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("needs the operator's approval");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a non-object action input refuses to file", async () => {
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.unknown(),
					execute: () => ({ ok: true }),
				}),
			}),
		});
		try {
			await submitTool(r, null);
			expect(pending(r)).toHaveLength(0);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("this action can't be filed for approval");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("approval runs the raw write once, keeps the mark and records an untrusted source", async () => {
		const r = rig();
		const path = join(tmpDir("goblin-approved-write-"), "approved.txt");
		try {
			await submitTool(r, { path, content: "approved bytes" });
			const request = pending(r)[0]!;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
			expect(readFileSync(path, "utf8")).toBe("approved bytes");
			expect(r.actionRequests.get(request.id)?.state).toBe("done");
			expect(r.sources.isMarked(r.conv.id)).toBe(true);
			expect(r.sources.lookup("file", realpathSync(path), "approved bytes").trust).toBe("untrusted");
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain(`Approved action ${request.id} (write_file) ran.`);
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("settled");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("two approvals racing on one request execute exactly once", async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		let executions = 0;
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: async () => {
						executions++;
						entered.resolve();
						await release.promise;
						return { ok: true };
					},
				}),
			}),
		});
		try {
			const request = requestFor(r, "write_file", { path: "/tmp/race", content: "once" });
			const first = r.runtime.runActionRequest(request.id, "app");
			await entered.promise;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("settled");
			release.resolve();
			expect(await first).toBe("done");
			expect(executions).toBe(1);
		} finally {
			release.resolve();
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an epoch change after claim expires the approval before execution", async () => {
		let executions = 0;
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: () => {
						executions++;
						return { ok: true };
					},
				}),
			}),
		});
		try {
			const request = requestFor(r, "write_file", { path: "/tmp/epoch", content: "x" });
			const base = r.actionRequests;
			const racingStore = new Proxy(base, {
				get(target, key) {
					if (key === "claim") {
						return (id: number, actor: string) => {
							const claimed = target.claim(id, actor);
							r.store.bumpEpoch(r.conv.id);
							return claimed;
						};
					}
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			(r.runtime as unknown as { deps: { actionRequests: typeof racingStore } }).deps.actionRequests = racingStore;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(executions).toBe(0);
			expect(r.actionRequests.get(request.id)?.reason).toBe("the chat changed");
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("Nothing ran.");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a changed file target expires without running the tool", async () => {
		let executions = 0;
		const r = rig({
			toolMaker: (conversationId, sources) => ({
				write_file: writeFileTool(
					paths.workspace(),
					() => { executions++; },
					(abs, content) => sources.recordWrite("file", realpathSync(abs), content, conversationId),
				),
			}),
		});
		const path = join(tmpDir("goblin-changed-target-"), "target.txt");
		try {
			await submitTool(r, { path, content: "approved version" });
			const request = pending(r)[0]!;
			writeFileSync(path, "changed after review");
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(readFileSync(path, "utf8")).toBe("changed after review");
			expect(r.actionRequests.get(request.id)?.reason).toBe("the target changed");
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("Nothing ran.");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("tool errors fail and thrown errors become uncertain; neither can be approved twice", async () => {
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: ({ content }) => content === "return-error" ? { error: "blocked" } : Promise.reject(new Error("lost result")),
				}),
			}),
		});
		try {
			const failed = requestFor(r, "write_file", { path: "/tmp/fail", content: "return-error" });
			expect(await r.runtime.runActionRequest(failed.id, "app")).toBe("failed");
			expect(await r.runtime.runActionRequest(failed.id, "app")).toBe("settled");
			const uncertain = requestFor(r, "write_file", { path: "/tmp/uncertain", content: "throw" });
			expect(await r.runtime.runActionRequest(uncertain.id, "app")).toBe("uncertain");
			expect(await r.runtime.runActionRequest(uncertain.id, "app")).toBe("settled");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a durable SQLite store recovers approved and running requests", () => {
		const r = rig();
		try {
			const approved = requestFor(r, "write_file", { path: "/tmp/approved", content: "x" });
			const running = requestFor(r, "write_file", { path: "/tmp/running", content: "x" });
			r.actionRequests.claim(approved.id, "app");
			r.actionRequests.claim(running.id, "app");
			r.actionRequests.start(running.id);
			const reopened = openActionRequests(r.store.db, () => new Date());
			reopened.recover();
			expect(reopened.get(approved.id)?.state).toBe("pending");
			expect(reopened.get(running.id)?.state).toBe("uncertain");
		} finally {
			void r.runtime.shutdown();
			r.store.close();
		}
	});

	test("steer and recovery refusals do not file a request", async () => {
		const store = openStore(tmpDb("goblin-fence-order-"));
		const conv = store.resolve(appAddress("fence-order"), paths.workspace());
		const sources = openSources(store.db);
		sources.markConversation(conv.id, ["web:example.test"]);
		let filed = 0;
		let ran = 0;
		const tools: Tools = {
			write_file: defineTool({
				description: "write",
				input: z.object({ path: z.string() }),
				execute: () => { ran++; return { ok: true }; },
			}),
		};
		const base = {
			tools,
			convId: conv.id,
			epoch: conv.epoch,
			journal: undefined,
			checkAuthority: () => {},
			sources,
			fileActionRequest: () => { filed++; return { id: 1 }; },
		};
		try {
			const steered = fenceTools({ ...base, steerWaiting: () => true });
			const steeredTool = steered.write_file;
			if (steeredTool === undefined || isHosted(steeredTool)) throw new Error("write tool missing");
			await steeredTool.execute({ path: "/tmp/steer" }, { toolCallId: "steer" });
			expect(filed).toBe(0);
			const key = replayKey("write_file", { path: "/tmp/recovery" });
			const guard: RetryGuard = new Map([[key, [{ toolCallId: "old", state: "completed", resolutionNote: null }]]]);
			const journal = {
				noteToolResult() {},
				noteToolDispatch() {},
			} as unknown as TurnJournal;
			const recovered = fenceTools({
				...base,
				journal,
				runId: "retry",
				guard,
			});
			const recoveredTool = recovered.write_file;
			if (recoveredTool === undefined || isHosted(recoveredTool)) throw new Error("write tool missing");
			await recoveredTool.execute({ path: "/tmp/recovery" }, { toolCallId: "retry-call" });
			expect(filed).toBe(0);
			expect(ran).toBe(0);
		} finally {
			store.close();
		}
	});
});
