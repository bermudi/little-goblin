import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { openActionRequests } from "./action-requests.ts";
import { editFileTool } from "./agent/tools/edit.ts";
import { writeFileTool } from "./agent/tools/write.ts";
import { sendFileTool } from "./agent/tools/send.ts";
import { appMediaSink, composeTurnSinks } from "./app-media.ts";
import { artifactTool } from "./agent/tools/artifact.ts";
import { noteTool } from "./agent/tools/note.ts";
import { postTool } from "./agent/tools/post.ts";
import { watchTool } from "./agent/tools/watch.ts";
import { mailboxTool } from "./agent/tools/mailbox.ts";
import { publicLookupTool, type PublicLookupDeps } from "./agent/tools/public-lookup.ts";
import { sandboxTool } from "./agent/tools/sandbox.ts";
import { desktopTool } from "./agent/tools/desktop.ts";
import { delegateTool } from "./agent/tools/delegate.ts";
import type { DelegationLifecycle } from "./delegation-lifecycle.ts";
import type { MailboxReader } from "./mailbox.ts";
import type { Sandboxes } from "./sandboxes.ts";
import type { Desktops } from "./desktops.ts";
import { openNotes } from "./notes.ts";
import { makePosts } from "./posts.ts";
import { makeWatches } from "./watches.ts";
import { makeReminders } from "./reminders.ts";
import { appAddress, type ConversationAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { openSources } from "./sources.ts";
import { claudeScript } from "./testkit/turn-script-claude.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { deferred, RecordingSink, tmpDb, tmpDir, useHome } from "./testkit.ts";
import { defineTool, isHosted, type Tools } from "./tool.ts";
import type { ScriptedModel } from "./testkit/turn-script.ts";
import { replayKey } from "./turn-journal.ts";
import type { RetryGuard } from "./turn/retry-guard.ts";
import { fenceTools } from "./turn/tool-fence.ts";
import type { TurnJournal } from "./turn-journal.ts";
import { withScript } from "./agent/tools/script.ts";

function rig(options: {
	app?: boolean;
	child?: boolean;
	marked?: boolean;
	toolMaker?: (conversationId: string, sources: ReturnType<typeof openSources>, store: ReturnType<typeof openStore>) => Tools;
	actionStore?: ReturnType<typeof openActionRequests>;
	model?: ScriptedModel;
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
	const script = options.model ?? sdkScript();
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
	runtime.mount({ makeTools: () => makeTools(conversation.id, sources, store) });
	return { store, conv: conversation, sources, actionRequests, script, runtime };
}

function publicLookupMaker(
	spawnCalls: unknown[][],
	opts: { hold?: Promise<void>; onSpawn?: () => void; spoilEpoch?: boolean } = {},
) {
	return (conversationId: string, _sources: ReturnType<typeof openSources>, store: ReturnType<typeof openStore>): Tools => {
		const conv = store.get(conversationId);
		if (conv === null) throw new Error(`missing conversation ${conversationId}`);
		const requests = openActionRequests(store.db, () => new Date());
		let spoiled = false;
		const deps: PublicLookupDeps = {
			spawnPublic: async (...args: unknown[]) => {
				spawnCalls.push(args);
				opts.onSpawn?.();
				if (opts.hold !== undefined) await opts.hold;
				return { child: { conversationId: "app/agent-public" }, queued: false };
			},
			actionRequest: (id) => {
				if (opts.spoilEpoch === true) spoiled = true;
				return requests.get(id);
			},
			epochOf: (id) => (spoiled ? 999_999 : store.epochOf(id)),
		};
		return { public_lookup: publicLookupTool(deps, conv) };
	};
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

function fakeSandboxes(catFile: Sandboxes["catFile"]): Sandboxes {
	return {
		exec: async () => { throw new Error("unused"); },
		execNetworkOff: async () => { throw new Error("unused"); },
		execArgv: async () => { throw new Error("unused"); },
		execBytesArgv: async () => { throw new Error("unused"); },
		cpIn: async () => ({}),
		catFile,
		setNetwork: async () => ({}),
		reset: async () => ({}),
	};
}

describe("runtime action requests", () => {
	test.each([
		["ai-sdk", sdkScript],
		["claude-code", claudeScript],
	] as const)("%s refuses a second action after filing the first", async (_name, makeScript) => {
		let writes = 0;
		let notes = 0;
		const model = makeScript();
		const r = rig({
			model,
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: () => { writes++; return { ok: true }; },
				}),
				note: defineTool({
					description: "note",
					input: z.object({ action: z.literal("create"), title: z.string() }),
					execute: () => { notes++; return { ok: true }; },
				}),
			}),
		});
		try {
			model.script({
				kind: "reply",
				parts: [
					{ type: "tool-call", toolName: "write_file", toolCallId: "first", input: { path: "/tmp/pending", content: "x" } },
					{ type: "tool-call", toolName: "note", toolCallId: "second", input: { action: "create", title: "must not run" } },
					{ type: "text", text: "Waiting." },
				],
			});
			if (model.engineId === "ai-sdk") {
				model.script({ kind: "reply", parts: [{ type: "text", text: "Waiting." }] });
			}
			const sink = new RecordingSink();
			r.runtime.submit(r.conv, userMessage([{ type: "text", text: "do both" }]), sink);
			await sink.done;
			expect(pending(r)).toHaveLength(1);
			expect(writes).toBe(0);
			expect(notes).toBe(0);
			expect(sink.toolCalls).toContain("write_file");
			expect(sink.toolCalls).toContain("note");
			if (model.engineId === "ai-sdk") {
				expect(model.requests().join("\n")).toContain("an approval request is waiting; stop here");
			}
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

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
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("ui can't run in a chat that read untrusted content");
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

	test("a request with characters the card cannot show is not filed", async () => {
		const r = rig();
		const path = join(tmpDir("goblin-action-target-"), "not-written.txt");
		try {
			await submitTool(r, { path, content: `not yet${String.fromCodePoint(0xe0041, 0xe0042)}` });
			expect(pending(r)).toHaveLength(0);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("cannot show");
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
				expect(JSON.stringify(r.store.history(r.conv.id))).toContain("start an app chat to request it");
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
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("call the tool directly so it can be filed for approval");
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

	test("an open chat hears about an approved action's result after the note is stored", async () => {
		const r = rig();
		const path = join(tmpDir("goblin-approved-announce-"), "approved.txt");
		try {
			await submitTool(r, { path, content: "approved bytes" });
			const request = pending(r)[0]!;
			const seen: boolean[] = [];
			r.runtime.subscribeConversation(r.conv.id, (event) => {
				if (event.type !== "history") return;
				seen.push(JSON.stringify(r.store.history(r.conv.id)).includes(`Approved action ${request.id} (write_file) ran.`));
			});
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
			expect(seen).toEqual([true]);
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

	test("deleting the chat during execution sweeps the request without a notice", async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ value: z.string() }),
					execute: async () => {
						entered.resolve();
						await release.promise;
						return { ok: true };
					},
				}),
			}),
		});
		try {
			const request = requestFor(r, "write_file", { value: "x" });
			const running = r.runtime.runActionRequest(request.id, "app");
			await entered.promise;
			r.store.deleteConversation(r.conv.id);
			expect(r.actionRequests.get(request.id)?.state).toBe("uncertain");
			release.resolve();
			expect(await running).toBe("done");
			expect(r.actionRequests.get(request.id)).toBeNull();
			expect(r.store.get(r.conv.id)).toBeNull();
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

	test("artifact approval expires when workspace bytes change", async () => {
		const workspace = paths.workspace();
		mkdirSync(workspace, { recursive: true });
		const path = join(workspace, "artifact-source-change.md");
		writeFileSync(path, "original bytes");
		const r = rig({
			toolMaker: (conversationId) => ({
				artifact: artifactTool({ conversation: conversationId, workspace }),
			}),
		});
		try {
			await submitTool(r, { source: { target: "workspace", path }, title: "Report" }, "artifact-change", "artifact");
			const request = pending(r)[0]!;
			expect(request.target).toMatchObject({ kind: "artifact", sha256: expect.any(String) });
			writeFileSync(path, "changed bytes");
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(r.actionRequests.get(request.id)?.reason).toBe("the target changed");
			const attachmentDir = paths.attachments();
			expect(existsSync(attachmentDir) ? readdirSync(attachmentDir) : []).toHaveLength(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("artifact approval publishes the exact workspace bytes hashed at filing", async () => {
		const workspace = paths.workspace();
		mkdirSync(workspace, { recursive: true });
		const path = join(workspace, "artifact-source-exact.md");
		const bytes = Buffer.from("# exact artifact bytes\n");
		writeFileSync(path, bytes);
		const r = rig({
			toolMaker: (conversationId) => ({
				artifact: artifactTool({ conversation: conversationId, workspace }),
			}),
		});
		try {
			await submitTool(r, { source: { target: "workspace", path }, title: "Report" }, "artifact-exact", "artifact");
			const request = pending(r)[0]!;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
			const artifact = z.object({ artifact: z.object({ path: z.string() }) }).parse(r.actionRequests.get(request.id)?.outcome).artifact;
			expect(readFileSync(artifact.path)).toEqual(bytes);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("artifact sandbox sources expire on change and publish the hashed bytes", async () => {
		for (const changed of [true, false]) {
			let sourceBytes = new Uint8Array([4, 5, 6]);
			const filedBytes = Buffer.from(sourceBytes);
			const sandbox = fakeSandboxes(async () => ({ data: sourceBytes }));
			const workspace = paths.workspace();
			const r = rig({
				toolMaker: (conversationId) => ({
					artifact: artifactTool({ conversation: conversationId, workspace, sandboxes: sandbox }),
				}),
			});
			try {
				await submitTool(r, {
					source: { target: "sandbox", path: "/work/report.bin" },
					title: "Sandbox report",
				}, `artifact-sandbox-${changed}`, "artifact");
				const request = pending(r)[0]!;
				if (changed) {
					sourceBytes = new Uint8Array([7, 8, 9]);
					expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
					expect(existsSync(paths.attachments()) ? readdirSync(paths.attachments()) : []).toHaveLength(0);
				} else {
					expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
					const artifact = z.object({ artifact: z.object({ path: z.string() }) }).parse(r.actionRequests.get(request.id)?.outcome).artifact;
					expect(readFileSync(artifact.path)).toEqual(filedBytes);
				}
			} finally {
				await r.runtime.shutdown();
				r.store.close();
			}
		}
	});

	test("every other approvable adapter executes once from a stored request", async () => {
		const workspace = paths.workspace();
		mkdirSync(workspace, { recursive: true });
		const writePath = join(workspace, "approved-tool-write.txt");
		const editPath = join(workspace, "approved-tool-edit.txt");
		writeFileSync(editPath, "before");
		let mailboxWatches = 0;
		let sandboxNetwork = false;
		let desktopReserved = false;
		let delegationStarted = false;
		const now = new Date();
		const row = {
			name: "d1",
			container: "goblin-desk-d1",
			image: "localhost/goblin-desktop:1",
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
			createdAt: 1,
			lastUsedAt: 1,
		};
		const desktops: Desktops = {
			close: () => {},
			allocate: async () => ({ row }),
			list: () => [row],
			get: () => row,
			claim: async () => row,
			release: async () => {},
			handoff: async () => {},
			takeControl: async () => row,
			renewControl: async () => {},
			openLiveView: async () => { throw new Error("unused"); },
			reserve: async (_name, reserved) => { desktopReserved = reserved; },
			setNetwork: async () => {},
			destroy: async () => {},
			screenshot: async () => ({ id: "shot", path: "/tmp/shot.png", bytes: new Uint8Array() }),
			inspect: async () => ({ id: "inspect", state: {} }),
			act: async () => ({ result: {} }),
			cpIn: async () => ({}),
			catFile: async () => ({ data: new Uint8Array() }),
		};
		const sandboxes: Sandboxes = {
			exec: async () => { throw new Error("unused"); },
			execNetworkOff: async () => { throw new Error("unused"); },
			execArgv: async () => { throw new Error("unused"); },
			execBytesArgv: async () => { throw new Error("unused"); },
			cpIn: async () => ({}),
			catFile: async () => ({ data: new Uint8Array() }),
			setNetwork: async (_conversationId, enabled) => { sandboxNetwork = enabled; return {}; },
			reset: async () => ({}),
		};
		const reader: MailboxReader = {
			id: "reader",
			address: "goblin@example.test",
			open: async () => { throw new Error("unused"); },
		};
		const lifecycle: DelegationLifecycle = {
			launch: async () => {
				delegationStarted = true;
				return {
					kind: "started",
					delegation: {
						id: 1, name: "audit", harness: "fake", cwd: workspace, task: "test",
						chatId: 1, threadId: null, appConversation: null, agentName: "fake-agent",
						workspaceId: "workspace", paneId: "pane", status: "running", baselineSeq: 1,
						promptedAt: new Date().toISOString(), promptPending: false,
						createdAt: new Date().toISOString(), finishedAt: null,
					},
				};
			},
			send: async () => { throw new Error("unused"); },
			answer: async () => { throw new Error("unused"); },
			stop: async () => { throw new Error("unused"); },
			stopByOperator: async () => { throw new Error("unused"); },
			read: async () => { throw new Error("unused"); },
			reportPath: () => "/tmp/report",
			list: () => [],
			tick: async () => {},
			stopTicker: async () => {},
		};
		const r = rig({
			toolMaker: (conversationId, sources, store) => ({
				write_file: writeFileTool(workspace),
				edit_file: editFileTool(workspace),
				artifact: artifactTool({ conversation: conversationId, workspace }),
				note: noteTool({ notes: openNotes(store), conversation: conversationId, sources }),
				post: postTool({ posts: makePosts(store.db, () => now), conversationId }),
				watch: watchTool({
					watches: makeWatches(store.db, () => now), reminders: makeReminders(store.db, makeWatches(store.db, () => now), () => now), conversationId,
					showThread: async () => null,
					readPr: async () => ({ state: "OPEN", headSha: "head", checks: [] }),
					now: () => now,
				}),
				mailbox: mailboxTool({
					reader: () => reader,
					conversationId,
					requestDraft: async () => ({ error: "unused" }),
					withdrawDraft: async () => ({ error: "unused" }),
					waitingDrafts: () => ({ drafts: [] }),
					addWatch: async () => {
						mailboxWatches++;
						return { id: 1, mailbox: reader.address, state: "active" };
					},
				}),
				sandbox: sandboxTool({ conversation: conversationId, workspace, sandboxes }),
				desktop: desktopTool({ conversation: conversationId, workspace, desktops, browserSignins: undefined }),
				delegate: delegateTool({
					lifecycle,
					config: { harnesses: { fake: { kind: "codex", args: [] } } },
					pin: () => ({ address: { chatId: 1, threadId: null } }),
					workspaceDir: workspace,
				}),
			}),
		});
		const cases: { tool: string; args: Record<string, unknown>; acted(): boolean }[] = [
			{ tool: "write_file", args: { path: writePath, content: "written" }, acted: () => readFileSync(writePath, "utf8") === "written" },
			{ tool: "edit_file", args: { path: editPath, old_string: "before", new_string: "after" }, acted: () => readFileSync(editPath, "utf8") === "after" },
			{ tool: "note", args: { action: "create", title: "Approved note", body: "body" }, acted: () => openNotes(r.store).list().some((note) => note.title === "Approved note") },
			{ tool: "post", args: { text: "approved post" }, acted: () => makePosts(r.store.db, () => now).recent(10).some((post) => post.text === "approved post") },
			{ tool: "watch", args: { action: "add", at: new Date(now.getTime() + 60_000).toISOString(), reason: "approved watch" }, acted: () => makeWatches(r.store.db, () => now).forConversation(r.conv.id).some((watch) => watch.reason === "approved watch") },
			{ tool: "mailbox", args: { action: "watch", reason: "approved mailbox watch" }, acted: () => mailboxWatches > 0 },
			{ tool: "sandbox", args: { action: "network", enabled: true }, acted: () => sandboxNetwork },
			{ tool: "desktop", args: { action: "reserve", name: "d1", reserved: true }, acted: () => desktopReserved },
			{ tool: "delegate", args: { action: "start", harness: "fake", task: "approved delegation" }, acted: () => delegationStarted },
		];
		try {
			for (const item of cases) {
				const request = requestFor(r, item.tool, item.args);
				expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
				expect(item.acted()).toBe(true);
			}
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("retargeting a parent symlink expires a missing-file approval", async () => {
		const r = rig();
		const dir = tmpDir("goblin-retargeted-parent-");
		const first = join(dir, "first");
		const second = join(dir, "second");
		const parent = join(dir, "parent");
		mkdirSync(first);
		mkdirSync(second);
		symlinkSync(first, parent);
		const path = join(parent, "new.txt");
		try {
			await submitTool(r, { path, content: "approved bytes" });
			const request = pending(r)[0]!;
			const target = r.actionRequests.get(request.id)?.target;
			expect(target).toMatchObject({ path: join(first, "new.txt"), sha256: null });
			const remove = await import("node:fs/promises");
			await remove.unlink(parent);
			symlinkSync(second, parent);
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(existsSync(join(second, "new.txt"))).toBe(false);
			expect(r.actionRequests.get(request.id)?.reason).toBe("the target changed");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a claim validation error expires the row instead of leaving it approved", async () => {
		const r = rig();
		try {
			const request = requestFor(r, "write_file", { path: "/tmp/claim-error", content: "x" });
			const base = r.actionRequests;
			const broken = new Proxy(base, {
				get(target, key) {
					if (key === "claim") return () => { throw new Error("claim failed"); };
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			(r.runtime as unknown as { deps: { actionRequests: typeof broken } }).deps.actionRequests = broken;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(r.actionRequests.get(request.id)?.state).toBe("expired");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an approved tool that is no longer available expires the row and never runs", async () => {
		const r = rig({ toolMaker: () => ({}) });
		try {
			const request = requestFor(r, "write_file", { path: "missing-tool.txt", content: "x" });
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			const row = r.actionRequests.get(request.id);
			expect(row?.state).toBe("expired");
			expect(r.actionRequests.pending().some((item) => item.id === request.id)).toBe(false);
			expect(existsSync(join(paths.workspace(), "missing-tool.txt"))).toBe(false);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a conversation lookup validation error expires the claimed row", async () => {
		const r = rig();
		try {
			const request = requestFor(r, "write_file", { path: "/tmp/lookup-error", content: "x" });
			const brokenStore = new Proxy(r.store, {
				get(target, key) {
					if (key === "get") return () => { throw new Error("conversation lookup failed"); };
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			(r.runtime as unknown as { deps: { store: typeof brokenStore } }).deps.store = brokenStore;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(r.actionRequests.get(request.id)?.state).toBe("expired");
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

	test("public_lookup files in unmarked and marked app chats, then approval spawns once with only the brief", async () => {
		for (const marked of [false, true]) {
			const spawnCalls: unknown[][] = [];
			const r = rig({ marked, toolMaker: publicLookupMaker(spawnCalls) });
			const brief = "Attention Is All You Need (Vaswani et al., 2017): find the arXiv page.";
			try {
				const done = await submitTool(r, { brief }, "public-call", "public_lookup");
				expect(done).toEqual({ kind: "completed", forced: "approval" });
				const rows = pending(r);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.tool).toBe("public_lookup");
				expect(rows[0]?.args).toEqual({ brief });
				expect(spawnCalls).toEqual([]);
				expect(JSON.stringify(r.store.history(r.conv.id))).toContain(`"pending":${rows[0]!.id}`);
				expect(r.store.history(r.conv.id)).toContainEqual(expect.objectContaining({
					role: "system",
					parts: [{ type: "data-approval", data: { kind: "action", id: rows[0]!.id } }],
				}));
				expect(await r.runtime.runActionRequest(rows[0]!.id, "app")).toBe("done");
				expect(spawnCalls).toHaveLength(1);
				expect(spawnCalls[0]).toHaveLength(2);
				expect((spawnCalls[0]![0] as { id: string }).id).toBe(r.conv.id);
				expect(spawnCalls[0]![1]).toBe(brief);
				expect(r.actionRequests.get(rows[0]!.id)?.state).toBe("done");
				expect(JSON.stringify(r.store.history(r.conv.id))).toContain(`Approved action ${rows[0]!.id} (public_lookup) ran.`);
				expect(await r.runtime.runActionRequest(rows[0]!.id, "app")).toBe("settled");
				expect(spawnCalls).toHaveLength(1);
			} finally {
				await r.runtime.shutdown();
				r.store.close();
			}
		}
	});

	test("two concurrent public_lookup approvals spawn exactly once", async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const spawnCalls: unknown[][] = [];
		const r = rig({
			marked: false,
			toolMaker: publicLookupMaker(spawnCalls, { hold: release.promise, onSpawn: () => entered.resolve() }),
		});
		try {
			const brief = "Graph Networks GitHub repo";
			const request = requestFor(r, "public_lookup", { brief });
			const first = r.runtime.runActionRequest(request.id, "app");
			await entered.promise;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("settled");
			release.resolve();
			expect(await first).toBe("done");
			expect(spawnCalls).toHaveLength(1);
		} finally {
			release.resolve();
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an epoch change after filing expires a public_lookup; a spoiled epoch at execute spawns nothing", async () => {
		const spawnCalls: unknown[][] = [];
		const r = rig({ marked: false, toolMaker: publicLookupMaker(spawnCalls) });
		try {
			const request = requestFor(r, "public_lookup", { brief: "Attention arXiv" });
			r.store.bumpEpoch(r.conv.id);
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(spawnCalls).toEqual([]);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
		const spoiledCalls: unknown[][] = [];
		const spoiled = rig({ marked: false, toolMaker: publicLookupMaker(spoiledCalls, { spoilEpoch: true }) });
		try {
			const request = requestFor(spoiled, "public_lookup", { brief: "Attention arXiv" });
			expect(await spoiled.runtime.runActionRequest(request.id, "app")).toBe("failed");
			expect(spoiledCalls).toEqual([]);
			expect(JSON.stringify(spoiled.store.history(spoiled.conv.id))).toContain("the chat changed since approval; nothing ran");
		} finally {
			await spoiled.runtime.shutdown();
			spoiled.store.close();
		}
	});

	test("a restart returns approved public lookups to pending and running ones to uncertain without spawning", () => {
		const spawnCalls: unknown[][] = [];
		const r = rig({ marked: false, toolMaker: publicLookupMaker(spawnCalls) });
		try {
			const approved = requestFor(r, "public_lookup", { brief: "Approved brief" });
			const running = requestFor(r, "public_lookup", { brief: "Running brief" });
			r.actionRequests.claim(approved.id, "app");
			r.actionRequests.claim(running.id, "app");
			r.actionRequests.start(running.id);
			const reopened = openActionRequests(r.store.db, () => new Date());
			reopened.recover();
			expect(reopened.get(approved.id)?.state).toBe("pending");
			expect(reopened.get(running.id)?.state).toBe("uncertain");
			expect(spawnCalls).toEqual([]);
		} finally {
			void r.runtime.shutdown();
			r.store.close();
		}
	});

	test("public_lookup filing is refused outside the app channel", async () => {
		const spawnCalls: unknown[][] = [];
		const r = rig({ app: false, marked: false, toolMaker: publicLookupMaker(spawnCalls) });
		try {
			await submitTool(r, { brief: "Attention arXiv" }, "telegram-public", "public_lookup");
			expect(pending(r)).toHaveLength(0);
			expect(spawnCalls).toEqual([]);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("start an app chat to request it");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a wrong approval key settles without spawning, and a keyless legacy row expires", async () => {
		const spawnCalls: unknown[][] = [];
		const r = rig({ marked: false, toolMaker: publicLookupMaker(spawnCalls) });
		try {
			const request = requestFor(r, "public_lookup", { brief: "Attention arXiv" });
			expect(request.key).not.toBeNull();
			expect(await r.runtime.runActionRequest(request.id, "app", "22222222-2222-4222-8222-222222222222")).toBe("settled");
			expect(r.actionRequests.get(request.id)?.state).toBe("pending");
			expect(spawnCalls).toEqual([]);
			expect(await r.runtime.runActionRequest(request.id, "app", request.key!)).toBe("done");
			expect(spawnCalls).toHaveLength(1);
			const legacy = requestFor(r, "public_lookup", { brief: "Legacy arXiv" });
			r.store.db.run("UPDATE action_requests SET key = NULL WHERE id = ?", [legacy.id]);
			expect(await r.runtime.runActionRequest(legacy.id, "app")).toBe("expired");
			expect(r.actionRequests.get(legacy.id)).toMatchObject({ state: "expired", reason: "the request predates approval keys" });
			expect(spawnCalls).toHaveLength(1);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a sixth pending public_lookup in one chat is refused", async () => {
		const spawnCalls: unknown[][] = [];
		const r = rig({ marked: false, toolMaker: publicLookupMaker(spawnCalls) });
		try {
			for (let i = 0; i < 5; i++) requestFor(r, "public_lookup", { brief: `brief ${i}` });
			await submitTool(r, { brief: "sixth brief" }, "sixth", "public_lookup");
			expect(pending(r)).toHaveLength(5);
			expect(spawnCalls).toEqual([]);
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("too many requests are waiting in this chat; stop");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an approved note edit expires when the note changed after filing", async () => {
		let runs = 0;
		const r = rig({
			toolMaker: () => ({
				note: defineTool({
					description: "note",
					input: z.object({ action: z.literal("edit"), id: z.string() }),
					execute: () => { runs++; return { ok: true }; },
				}),
			}),
		});
		try {
			(r.runtime as unknown as { deps: { noteRevision: (id: string) => number } }).deps.noteRevision = () => 4;
			const request = requestFor(r, "note", { action: "edit", id: "groceries" }, { note: "groceries", rev: 3 });
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(r.actionRequests.get(request.id)?.reason).toBe("the target changed");
			expect(runs).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("an approved artifact publishes the bytes it checked, not what the workspace holds afterwards", async () => {
		const workspace = paths.workspace();
		mkdirSync(workspace, { recursive: true });
		const path = join(workspace, "artifact-source-race.md");
		writeFileSync(path, "reviewed bytes");
		let approving = false;
		const r = rig({
			toolMaker: (conversationId) => {
				const real = artifactTool({ conversation: conversationId, workspace });
				if (isHosted(real) || real.approvalSnapshot === undefined) throw new Error("artifact tool has no snapshot");
				const snapshot = real.approvalSnapshot;
				return {
					artifact: {
						...real,
						approvalSnapshot: async (input: Parameters<typeof snapshot>[0]) => {
							const checked = await snapshot(input);
							if (approving) writeFileSync(path, "swapped bytes");
							return checked;
						},
					},
				};
			},
		});
		try {
			await submitTool(r, { source: { target: "workspace", path }, title: "Report" }, "artifact-race", "artifact");
			const request = pending(r)[0]!;
			approving = true;
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
			const artifact = z.object({ artifact: z.object({ path: z.string() }) }).parse(r.actionRequests.get(request.id)?.outcome).artifact;
			expect(readFileSync(artifact.path, "utf8")).toBe("reviewed bytes");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a request withdrawn while its target is checked does not run", async () => {
		let runs = 0;
		let withdraw = () => {};
		const r = rig({
			toolMaker: () => {
				const base = defineTool({
					description: "artifact",
					input: z.object({ title: z.string() }),
					execute: () => { runs++; return { ok: true }; },
				});
				return {
					artifact: {
						...base,
						approvalSnapshot: async () => {
							withdraw();
							return { target: { kind: "artifact", sha256: "same" }, snapshot: "bytes" };
						},
						executeApprovedSnapshot: async () => { runs++; return { ok: true }; },
					},
				};
			},
		});
		try {
			const request = requestFor(r, "artifact", { title: "Report" }, { kind: "artifact", sha256: "same" });
			withdraw = () => { r.actionRequests.expire(request.id, "the chat was deleted"); };
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("settled");
			expect(runs).toBe(0);
			expect(r.actionRequests.get(request.id)?.reason).toBe("the chat was deleted");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	function heldSnapshotRig() {
		const state = { runs: 0, duringSnapshot: () => {} };
		const r = rig({
			toolMaker: () => ({
				artifact: {
					...defineTool({
						description: "artifact",
						input: z.object({ title: z.string() }),
						execute: () => { state.runs++; return { ok: true }; },
					}),
					approvalSnapshot: async () => {
						await Promise.resolve();
						state.duringSnapshot();
						return { target: { kind: "artifact", sha256: "same" }, snapshot: "bytes" };
					},
					executeApprovedSnapshot: async () => { state.runs++; return { ok: true }; },
				},
			}),
		});
		return { r, state };
	}

	test("an approved artifact expires when the chat changes while its target is checked", async () => {
		const { r, state } = heldSnapshotRig();
		try {
			const request = requestFor(r, "artifact", { title: "Report" }, { kind: "artifact", sha256: "same" });
			state.duringSnapshot = () => { r.runtime.stop(r.conv.id); };
			expect(await r.runtime.runActionRequest(request.id, "app")).toBe("expired");
			expect(state.runs).toBe(0);
			expect(r.actionRequests.get(request.id)).toMatchObject({ state: "expired", reason: "the chat changed" });
			expect(JSON.stringify(r.store.history(r.conv.id))).toContain("expired: the chat changed. Nothing ran.");
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a turn stopped while an artifact is read for its request files no card", async () => {
		const { r, state } = heldSnapshotRig();
		try {
			let stopped = false;
			state.duringSnapshot = () => { stopped = true; r.runtime.stop(r.conv.id); };
			expect((await submitTool(r, { title: "Report" }, "stopped-filing", "artifact")).kind).toBe("fenced");
			expect(stopped).toBe(true);
			expect(pending(r)).toHaveLength(0);
			expect(JSON.stringify(r.store.history(r.conv.id))).not.toContain("data-approval");
			state.duringSnapshot = () => {};
			r.script.script({ kind: "reply", parts: [{ type: "text", text: "Still here." }] });
			const sink = new RecordingSink();
			r.runtime.submit(r.store.get(r.conv.id)!, userMessage([{ type: "text", text: "and now" }]), sink);
			expect((await sink.done).kind).toBe("completed");
			expect(state.runs).toBe(0);
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});

	test("a huge approved result reaches the chat cut short and still readable", async () => {
		const r = rig({
			toolMaker: () => ({
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: () => ({ text: `${"a".repeat(1_990)}😀${"b".repeat(5_000)}` }),
				}),
			}),
		});
		try {
			{
				const request = requestFor(r, "write_file", { path: "/tmp/huge", content: "x" });
				expect(await r.runtime.runActionRequest(request.id, "app")).toBe("done");
			}
			const notices = r.store.history(r.conv.id).map((message) => JSON.stringify(message));
			for (const notice of notices) {
				expect(notice.length).toBeLessThan(2_600);
				expect(notice).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
			}
		} finally {
			await r.runtime.shutdown();
			r.store.close();
		}
	});
});

describe("send_file from a marked chat", () => {
	const OPERATOR = 712;
	const GROUP = -100712;

	async function sendFrom(
		address: ConversationAddress,
		options: {
			persona?: "guest";
			agentType?: string;
			parent?: boolean;
			viaScript?: boolean;
			removedMidTurn?: boolean;
		} = {},
	) {
		useHome("goblin-own-chat-send-");
		const store = openStore(tmpDb("goblin-own-chat-send-"));
		const conv = store.resolve(address, paths.workspace());
		if (options.persona !== undefined) store.setMeta(conv.id, { persona: options.persona });
		if (options.agentType !== undefined) {
			store.db.run("UPDATE conversations SET agent_type = ? WHERE id = ?", [options.agentType, conv.id]);
		}
		if (options.parent === true) {
			const parent = store.resolve(appAddress("own-chat-parent"), paths.workspace());
			store.db.run("UPDATE conversations SET parent_conversation_id = ? WHERE id = ?", [parent.id, conv.id]);
		}
		const sources = openSources(store.db);
		sources.markConversation(conv.id, ["web:example.test"]);
		const script = sdkScript();
		const operators = [OPERATOR];
		const runtime = new Runtime({
			store,
			sources,
			actionRequests: openActionRequests(store.db, () => new Date()),
			operators: () => operators,
			engines: script.engines,
			buildStep: () => script.step(),
		});
		const workdir = tmpDir("goblin-own-chat-files-");
		writeFileSync(join(workdir, "report.txt"), "the report");
		const delivered: string[] = [];
		runtime.mount({
			makeTools: (_conv, _voice, _recording, deliverFile) => {
				if (options.removedMidTurn === true) operators.length = 0;
				const tools: Tools = {
					send_file: sendFileTool(workdir, async (file, callId) => {
						delivered.push(file.filename);
						await deliverFile?.(file, callId);
					}),
				};
				return options.viaScript === true ? withScript(tools, { conversation: conv.id, maxCalls: 5 }) : tools;
			},
		});
		script.script(
			{
				kind: "reply",
				parts: [options.viaScript === true
					? { type: "tool-call", toolName: "script", input: { code: 'return await tools.send_file({ path: "report.txt" })' }, toolCallId: "send" }
					: { type: "tool-call", toolName: "send_file", input: { path: "report.txt" }, toolCallId: "send" }],
			},
			{ kind: "reply", parts: [{ type: "text", text: "done" }] },
		);
		const stream = new RecordingSink();
		const sink = composeTurnSinks(
			stream,
			appMediaSink(conv.id, { append: (messages, opts) => store.append(conv.id, messages, opts) }),
		);
		runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text: "send me the report" }]), sink);
		await stream.done;
		const files = store.history(conv.id).flatMap((message) =>
			message.parts.filter((part) => part.type === "data-attachment"),
		);
		return { delivered, files, results: JSON.stringify(store.history(conv.id)) };
	}

	test.each([
		["an app chat", appAddress("own-chat")],
		["the operator's Telegram chat", { kind: "dm", chatId: OPERATOR }],
		["a topic of the operator's Telegram chat", { kind: "topic", chatId: OPERATOR, threadId: 4 }],
	] as const)("the file reaches %s", async (_name, address) => {
		const sent = await sendFrom(address);
		expect(sent.delivered).toEqual(["report.txt"]);
		expect(sent.files).toHaveLength(1);
	});

	test.each([
		["a Telegram group", { kind: "dm", chatId: GROUP }, {}],
		["a topic of a Telegram group", { kind: "topic", chatId: GROUP, threadId: 4 }, {}],
		["another person's Telegram chat", { kind: "dm", chatId: 999 }, {}],
		["a guest chat", { kind: "guest", chatId: OPERATOR, userId: OPERATOR }, {}],
		["a guest persona", appAddress("own-chat-guest"), { persona: "guest" }],
		["an agent child", appAddress("own-chat-child"), { agentType: "computer" }],
		["a child of another chat", appAddress("own-chat-nested"), { parent: true }],
		["a script", appAddress("own-chat-script"), { viaScript: true }],
		["the chat of an operator removed during the turn", { kind: "dm", chatId: OPERATOR }, { removedMidTurn: true }],
	] as const)("nothing is sent from %s", async (_name, address, options) => {
		const sent = await sendFrom(address, options);
		expect(sent.delivered).toEqual([]);
		expect(sent.files).toHaveLength(0);
	});
});
