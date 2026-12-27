import type { MailboxSender } from "../mailbox.ts";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { appAddress } from "../conversation-address.ts";
import { openActionRequests, type ActionRequest } from "../action-requests.ts";
import { makeBotProposals } from "../bot-proposals.ts";
import { paths } from "../home-layout.ts";
import { makeAppMailLane, presentProgramApproval } from "../app-approvals.ts";
import { startMailApproval, type MailApproval } from "../mail-approval.ts";
import { makeGmailMcpSender, type GmailMcpSender } from "../mail-mcp.ts";
import { openOutbox } from "../mail-outbox.ts";
import { AmbiguousSendError, type MailDraft } from "../mail.ts";
import { startProgramApproval, type ProgramApproval } from "../program-approval.ts";
import type { ProgramDraft } from "../program-proposals.ts";
import { openPrograms } from "../programs.ts";
import { APP_ACTOR, telegramActor, telegramTarget } from "../targets.ts";
import { deferred, tmpDb } from "../testkit.ts";
import { fakeApi } from "../testkit/fake-api.ts";
import { FAKE_FORM_TITLE, fakeGmailMcp } from "../testkit/fake-gmail-mcp.ts";
import { startTelegramMailApproval } from "../tg/mail-approval.ts";
import { startTelegramProgramApproval } from "../tg/program-approval.ts";
import type { AppApprovalDecisionResponse, AppApprovalsResponse, AppAttentionResponse, AppMailDecisionResponse } from "./app-wire.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import { publicLookupTool } from "../agent/tools/public-lookup.ts";
import { defineTool } from "../tool.ts";

const NOW = new Date("2026-10-21T10:00:00Z");

const draft = (overrides: Partial<ProgramDraft> = {}): ProgramDraft => ({
	name: "reports",
	charter: "Own the weekly report.",
	cron: "0 9 * * 1",
	maxLatenessMinutes: 60,
	hook: false,
	mailFilter: null,
	runMode: "chat",
	...overrides,
});

const lane = {
	present: async () => ({ kind: "posted", messageId: null, surface: "test" }) as const,
	notice: async () => {},
	settle: async () => {},
	strip: async () => {},
};

type FakeSend = (draft: MailDraft) => Promise<{ id: string; threadId: string }>;

function harness(opts: { publicUrl?: string; send?: FakeSend; mcpSender?: GmailMcpSender; smtpSender?: MailboxSender; makeTools?: NonNullable<Parameters<typeof setup>[0]>["makeTools"] } = {}) {
	const programsPath = tmpDb("goblin-app-approvals-");
	const programs = openPrograms(programsPath);
	const outboxPath = tmpDb("goblin-app-approvals-");
	const outbox = openOutbox(outboxPath);
	const sent: unknown[] = [];
	const send: FakeSend = opts.send ?? (async (mailDraft) => {
		sent.push(mailDraft);
		return { id: `sent-${sent.length}`, threadId: "thread-1" };
	});
	const mcpSender: GmailMcpSender = opts.mcpSender ?? {
		async sendWithApproval(mailDraft, authorize) {
			authorize();
			return { kind: "sent", ...await send(mailDraft) };
		},
	};
	const mail: MailApproval = startMailApproval(
		{
			outbox,
			mcpSender: () => mcpSender,
			smtpSender: () => opts.smtpSender ?? null,
			reader: () => null,
			lanes: { app: lane, telegram: lane },
			now: () => NOW,
		},
		60_000,
	);
	const program: ProgramApproval = startProgramApproval({
		programs,
		publicUrl: () => opts.publicUrl,
		present: async () => {},
	});
	const app = setup({
		token: APP_TOKEN_NAME,
		approvals: { program, mail },
		...(opts.makeTools === undefined ? {} : { makeTools: opts.makeTools }),
	});
	const bot = makeBotProposals(
		app.store.db,
		app.store.bots,
		app.store,
		paths.workspace,
		() => ({ model: app.configRef.current.model, thinking: app.configRef.current.thinking, providers: app.configRef.current.providers }),
		() => new Date("2026-11-28T01:02:03Z"),
	);
	const action = openActionRequests(app.store.db, () => new Date());
	app.appDeps.approvals = { program, mail, bot, action };
	return { ...app, programs, programsPath, outbox, outboxPath, program, mail, sent, botProposals: bot, action };
}

test("an approval that arrives during shutdown is refused and stays pending", async () => {
	const h = harness();
	try {
		const conv = h.store.resolve(appAddress("action-restart"), paths.workspace());
		const request = h.action.file({
			conversationId: conv.id,
			runId: "run-action",
			toolCallId: "call-action",
			epoch: conv.epoch,
			tool: "write_file",
			args: { path: "/tmp/example", content: "exact" },
			target: null,
			origins: [],
		});
		await h.runtime.shutdown();
		const answer = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "approve", key: request.key }),
		});
		expect(answer.status).toBe(503);
		expect(await answer.json()).toEqual({ error: "Goblin is restarting — approve it again in a moment" });
		expect(h.action.get(request.id)?.state).toBe("pending");
	} finally {
		await cleanup(h);
	}
});

test("approvals lists exact pending action requests and the action route validates decisions", async () => {
	const h = harness();
	try {
		const conv = h.store.resolve(appAddress("action-chat"), paths.workspace());
		const request = h.action.file({
			conversationId: conv.id,
			runId: "run-action",
			toolCallId: "call-action",
			epoch: conv.epoch,
			tool: "write_file",
			args: { path: "/tmp/example", content: "exact" },
			target: { path: "/tmp/example", sha256: null },
			origins: ["web:example.test"],
		});
		const listed = await (await h.call("/api/app/approvals")).json() as AppApprovalsResponse;
		expect(listed.actions).toEqual([{
			id: request.id,
			conversationId: conv.id,
			conversationTitle: conv.title,
			tool: "write_file",
			args: { path: "/tmp/example", content: "exact" },
			target: { path: "/tmp/example", sha256: null },
			origins: ["web:example.test"],
			key: request.key,
			state: "pending",
			createdAt: request.createdAt,
		}]);
		expect((await h.call("/api/app/approvals/action/not-an-id", {
			method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"approve"}',
		})).status).toBe(400);
		expect((await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"approve","extra":true}',
		})).status).toBe(400);
		const detail = await h.call(`/api/app/approvals/action/${request.id}`, { method: "GET" });
		expect(detail.status).toBe(200);
		expect(await detail.json()).toMatchObject({ id: request.id, tool: "write_file", state: "pending" });
		const declined = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"decline"}',
		});
		expect(declined.status).toBe(200);
		expect(await declined.json()).toEqual({ status: "declined" });
		expect(h.action.get(request.id)?.state).toBe("declined");
		expect(JSON.stringify(h.store.history(conv.id))).toContain(`Declined: action ${request.id} (write_file) did not run.`);
		const repeatedDecline = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"decline"}',
		});
		expect(await repeatedDecline.json()).toEqual({ status: "settled" });
		const unknown = await h.call("/api/app/approvals/action/999999", {
			method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"approve"}',
		});
		expect(await unknown.json()).toEqual({ status: "gone" });
		const deletedChatRequest = h.action.file({
			conversationId: conv.id,
			runId: "delete-run",
			toolCallId: "delete-call",
			epoch: conv.epoch,
			tool: "write_file",
			args: { path: "/tmp/deleted", content: "never" },
			target: null,
			origins: ["web:example.test"],
		});
		expect((await h.call("/api/app/conversations/action-chat", { method: "DELETE" })).status).toBe(200);
		expect(h.action.get(deletedChatRequest.id)).toBeNull();
		const goneAfterDelete = await h.call(`/api/app/approvals/action/${deletedChatRequest.id}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"action":"approve"}',
		});
		expect(await goneAfterDelete.json()).toEqual({ status: "gone" });
	} finally {
		await cleanup(h);
	}
});

test("declining a public_lookup through the HTTP route never spawns", async () => {
	const spawnCalls: unknown[][] = [];
	let actionRequestOf: (id: number) => ActionRequest | null = () => null;
	let epochOfFn: (id: string) => number | null = () => null;
	const h = harness({
		makeTools: (conv) => ({
			public_lookup: publicLookupTool({
				spawnPublic: async (...args: unknown[]) => {
					spawnCalls.push(args);
					return { child: { conversationId: "app/agent-public" }, queued: false };
				},
				actionRequest: (id) => actionRequestOf(id),
				epochOf: (id) => epochOfFn(id),
			}, conv),
		}),
	});
	try {
		actionRequestOf = (id) => h.action.get(id);
		epochOfFn = (id) => h.store.epochOf(id);
		(h.runtime as unknown as { deps: { actionRequests: typeof h.action } }).deps.actionRequests = h.action;
		const conv = h.store.resolve(appAddress("public-decline"), paths.workspace());
		const brief = "Attention Is All You Need arXiv";
		const request = h.action.file({
			conversationId: conv.id,
			runId: "run-public",
			toolCallId: "call-public",
			epoch: conv.epoch,
			tool: "public_lookup",
			args: { brief },
			target: null,
			origins: [],
		});
		const declined = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "decline", key: request.key, brief }),
		});
		expect(await declined.json()).toEqual({ status: "declined" });
		expect(h.action.get(request.id)?.state).toBe("declined");
		expect(spawnCalls).toEqual([]);
		const approveAfter = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve", key: request.key, brief }),
		});
		expect(await approveAfter.json()).toEqual({ status: "settled" });
		expect(spawnCalls).toEqual([]);
	} finally {
		await cleanup(h);
	}
});

describe("keyed action decisions", () => {
	function keyedHarness(spawnCalls: unknown[][], writeCalls: unknown[][]) {
		let actionRequestOf: (id: number) => ActionRequest | null = () => null;
		let epochOfFn: (id: string) => number | null = () => null;
		const h = harness({
			makeTools: (conv) => ({
				public_lookup: publicLookupTool({
					spawnPublic: async (...args: unknown[]) => {
						spawnCalls.push(args);
						return { child: { conversationId: "app/agent-public" }, queued: false };
					},
					actionRequest: (id) => actionRequestOf(id),
					epochOf: (id) => epochOfFn(id),
				}, conv),
				write_file: defineTool({
					description: "write",
					input: z.object({ path: z.string(), content: z.string() }),
					execute: async (input: unknown) => { writeCalls.push([input]); return { ok: true }; },
				}),
			}),
		});
		actionRequestOf = (id) => h.action.get(id);
		epochOfFn = (id) => h.store.epochOf(id);
		(h.runtime as unknown as { deps: { actionRequests: typeof h.action } }).deps.actionRequests = h.action;
		return h;
	}

	const filePublic = (
		h: ReturnType<typeof keyedHarness>,
		conv: ReturnType<typeof h.store.resolve>,
		brief: string,
		call: string,
	) => h.action.file({
		conversationId: conv.id,
			runId: "run-keyed",
			toolCallId: call,
			epoch: conv.epoch,
			tool: "public_lookup",
			args: { brief },
			target: null,
			origins: [],
	});

	const post = (h: ReturnType<typeof keyedHarness>, id: number, body: unknown) => h.call(`/api/app/approvals/action/${id}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

	test("an old card cannot approve a new public request that reused its id", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chatA = h.store.resolve(appAddress("swap-public-a"), paths.workspace());
			const oldBrief = "Attention Is All You Need";
			const old = filePublic(h, chatA, oldBrief, "old-call");
			expect((await h.call("/api/app/conversations/swap-public-a", { method: "DELETE" })).status).toBe(200);
			expect(h.action.get(old.id)).toBeNull();
			const chatB = h.store.resolve(appAddress("swap-public-b"), paths.workspace());
			const current = filePublic(h, chatB, "Different paper arXiv", "new-call");
			expect(current.id).toBe(old.id);
			expect(current.key).not.toBe(old.key);
			const res = await post(h, old.id, { action: "approve", key: old.key, brief: oldBrief });
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({ status: "mismatch" });
			expect(h.action.get(current.id)).toMatchObject({ state: "pending", key: current.key });
			expect(spawnCalls).toEqual([]);
			expect(writeCalls).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("an old public card cannot approve a non-public request that reused its id", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chatA = h.store.resolve(appAddress("swap-write-a"), paths.workspace());
			const oldBrief = "Attention Is All You Need";
			const old = filePublic(h, chatA, oldBrief, "old-call");
			expect((await h.call("/api/app/conversations/swap-write-a", { method: "DELETE" })).status).toBe(200);
			const chatB = h.store.resolve(appAddress("swap-write-b"), paths.workspace());
			const current = h.action.file({
				conversationId: chatB.id,
				runId: "run-keyed",
				toolCallId: "new-call",
				epoch: chatB.epoch,
				tool: "write_file",
				args: { path: "/tmp/never.txt", content: "never" },
				target: null,
				origins: [],
			});
			expect(current.id).toBe(old.id);
			const res = await post(h, old.id, { action: "approve", key: old.key, brief: oldBrief });
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({ status: "mismatch" });
			expect(h.action.get(current.id)?.state).toBe("pending");
			expect(spawnCalls).toEqual([]);
			expect(writeCalls).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("a public request needs its key and exact brief; the right pair spawns once", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chat = h.store.resolve(appAddress("keyed-public"), paths.workspace());
			const brief = "Attention Is All You Need";
			const request = filePublic(h, chat, brief, "call-1");
			for (const body of [
				{ action: "approve" },
				{ action: "approve", key: request.key, brief: "Wrong brief" },
				{ action: "approve", key: "22222222-2222-4222-8222-222222222222", brief },
				{ action: "approve", brief },
				{ action: "approve", key: request.key },
			]) {
				const res = await post(h, request.id, body);
				expect(res.status, JSON.stringify(body)).toBe(409);
				expect(await res.json()).toEqual({ status: "mismatch" });
				expect(h.action.get(request.id)?.state).toBe("pending");
			}
			expect(spawnCalls).toEqual([]);
			const ok = await post(h, request.id, { action: "approve", key: request.key, brief });
			expect(ok.status).toBe(200);
			expect(await ok.json()).toMatchObject({ status: "done" });
			expect(spawnCalls).toHaveLength(1);
			expect((spawnCalls[0]![0] as { id: string }).id).toBe(chat.id);
			expect(spawnCalls[0]![1]).toBe(brief);
			expect(h.action.get(request.id)?.state).toBe("done");
		} finally {
			await cleanup(h);
		}
	});

	test("declining a public request is bound the same way", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chat = h.store.resolve(appAddress("keyed-decline"), paths.workspace());
			const brief = "Attention Is All You Need";
			const request = filePublic(h, chat, brief, "call-1");
			const wrong = await post(h, request.id, { action: "decline", key: "22222222-2222-4222-8222-222222222222", brief });
			expect(wrong.status).toBe(409);
			expect(h.action.get(request.id)?.state).toBe("pending");
			const ok = await post(h, request.id, { action: "decline", key: request.key, brief });
			expect(await ok.json()).toEqual({ status: "declined" });
			expect(h.action.get(request.id)?.state).toBe("declined");
			expect(spawnCalls).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("a malformed public brief can be declined with its key but never approved", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chat = h.store.resolve(appAddress("keyed-malformed"), paths.workspace());
			const malformed = h.action.file({
				conversationId: chat.id,
				runId: "run-keyed",
				toolCallId: "call-malformed",
				epoch: chat.epoch,
				tool: "public_lookup",
				args: { brief: "bad\u202e", extra: "hidden" },
				target: null,
				origins: [],
			});
			const wrongKeyDecline = await post(h, malformed.id, {
				action: "decline",
				key: "22222222-2222-4222-8222-222222222222",
			});
			expect(wrongKeyDecline.status).toBe(409);
			expect(await wrongKeyDecline.json()).toEqual({ status: "mismatch" });
			expect(h.action.get(malformed.id)?.state).toBe("pending");
			const approve = await post(h, malformed.id, { action: "approve", key: malformed.key });
			expect(approve.status).toBe(409);
			expect(await approve.json()).toEqual({ status: "mismatch" });
			expect(h.action.get(malformed.id)?.state).toBe("pending");
			const decline = await post(h, malformed.id, { action: "decline", key: malformed.key });
			expect(await decline.json()).toEqual({ status: "declined" });
			expect(h.action.get(malformed.id)?.state).toBe("declined");
			expect(spawnCalls).toEqual([]);
			expect(writeCalls).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("a non-public request with no key still approves as before; a wrong key mismatches", async () => {
		const spawnCalls: unknown[][] = [];
		const writeCalls: unknown[][] = [];
		const h = keyedHarness(spawnCalls, writeCalls);
		try {
			const chat = h.store.resolve(appAddress("keyed-write"), paths.workspace());
			const request = h.action.file({
				conversationId: chat.id,
				runId: "run-keyed",
				toolCallId: "call-1",
				epoch: chat.epoch,
				tool: "write_file",
				args: { path: "/tmp/keyed.txt", content: "exact" },
				target: null,
				origins: [],
			});
			const wrong = await post(h, request.id, { action: "approve", key: "22222222-2222-4222-8222-222222222222" });
			expect(wrong.status).toBe(409);
			expect(h.action.get(request.id)?.state).toBe("pending");
			expect(writeCalls).toEqual([]);
			const ok = await post(h, request.id, { action: "approve" });
			expect(await ok.json()).toEqual({ status: "done", outcome: h.action.get(request.id)!.outcome });
			const again = await post(h, request.id, { action: "approve" });
			expect(await again.json()).toEqual({ status: "settled" });
			expect(writeCalls).toHaveLength(1);
		} finally {
			await cleanup(h);
		}
	});
});

test("a notice append failure keeps the action done and the decision response reports done", async () => {
	let executions = 0;
	const h = harness({
		makeTools: () => ({
			write_file: defineTool({
				description: "write",
				input: z.object({ value: z.string() }),
				execute: () => { executions++; return { ok: true }; },
			}),
		}),
	});
	try {
		const conv = h.store.resolve(appAddress("notice-failure"), paths.workspace());
		const request = h.action.file({
			conversationId: conv.id,
			runId: "notice-failure",
			toolCallId: "write",
			epoch: conv.epoch,
			tool: "write_file",
			args: { value: "exact" },
			target: null,
			origins: [],
		});
		(h.runtime as unknown as { deps: { actionRequests: typeof h.action } }).deps.actionRequests = h.action;
		const append = h.store.append.bind(h.store);
		h.store.append = ((id, messages, opts) => {
			if (JSON.stringify(messages).includes(`Approved action ${request.id}`)) throw new Error("append failed");
			return append(id, messages, opts);
		}) as typeof h.store.append;
		const response = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"action":"approve"}',
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ status: "done" });
		expect(h.action.get(request.id)?.state).toBe("done");
		expect(executions).toBe(1);
		expect(JSON.stringify(h.store.history(conv.id))).not.toContain("Check before trying again");
	} finally {
		await h.runtime.shutdown();
		h.store.close();
	}
});

test("a running action stays announced as working until it finishes", async () => {
	const h = harness();
	try {
		const conv = h.store.resolve(appAddress("working-action"), paths.workspace());
		const request = h.action.file({
			conversationId: conv.id,
			runId: "working",
			toolCallId: "write",
			epoch: conv.epoch,
			tool: "write_file",
			args: { value: "exact" },
			target: null,
			origins: [],
		});
		const read = async () => {
			const res = await h.call("/api/app/approvals");
			const body = await res.json() as AppApprovalsResponse;
			return { pending: body.actions.map(({ id }) => id), working: body.workingActions, version: res.headers.get("x-goblin-version") };
		};
		expect(await read()).toMatchObject({ pending: [request.id], working: [] });
		h.action.claim(request.id, "app");
		expect(await read()).toMatchObject({ pending: [], working: [request.id] });
		h.action.start(request.id);
		const running = await read();
		expect(running).toMatchObject({ pending: [], working: [request.id] });
		h.action.finish(request.id, "done", { ok: true });
		const finished = await read();
		expect(finished).toMatchObject({ pending: [], working: [] });
		expect(finished.version).not.toBe(running.version);
	} finally {
		await cleanup(h);
	}
});

test("an open chat hears about a declined action after the note is stored", async () => {
	const h = harness();
	try {
		const conv = h.store.resolve(appAddress("declined-action"), paths.workspace());
		const request = h.action.file({
			conversationId: conv.id,
			runId: "declined",
			toolCallId: "write",
			epoch: conv.epoch,
			tool: "write_file",
			args: { value: "exact" },
			target: null,
			origins: [],
		});
		const seen: boolean[] = [];
		h.runtime.subscribeConversation(conv.id, (event) => {
			if (event.type === "history") seen.push(JSON.stringify(h.store.history(conv.id)).includes(`Declined: action ${request.id}`));
		});
		const response = await h.call(`/api/app/approvals/action/${request.id}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"action":"decline"}',
		});
		expect(await response.json()).toEqual({ status: "declined" });
		expect(seen).toEqual([true]);
	} finally {
		await cleanup(h);
	}
});

test("an open chat hears about each decided bot proposal once, after the note is stored", async () => {
	const h = harness();
	try {
		const chat = h.store.resolve(appAddress("bot-announce"), paths.workspace());
		const seen: string[] = [];
		h.runtime.subscribeConversation(chat.id, (event) => {
			if (event.type === "history") seen.push(JSON.stringify(h.store.history(chat.id).at(-1)?.parts));
		});
		for (const [name, action] of [["Research", "approve"], ["Later", "decline"]] as const) {
			const proposal = h.botProposals.propose({ conversationId: chat.id, name, instructions: "Keep notes.", model: null, thinking: null });
			if (proposal === null) throw new Error("expected a proposal");
			for (let i = 0; i < 2; i += 1) {
				await h.call(`/api/app/approvals/bot/${proposal.id}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action }),
				});
			}
		}
		expect(seen).toHaveLength(2);
		expect(seen[0]).toContain("was created");
		expect(seen[1]).toContain("was declined");
	} finally {
		await cleanup(h);
	}
});

async function cleanup(h: ReturnType<typeof harness>): Promise<void> {
	h.http.stop();
	await h.mail.stop();
	h.programs.close();
	h.outbox.close();
}

function gmailHarness(opts?: Parameters<typeof fakeGmailMcp>[0]) {
	const google = fakeGmailMcp(opts);
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: google.fetch });
	const base = server.url.origin;
	const app = harness({ mcpSender: makeGmailMcpSender({
		auth: { resolve: async (name) => name, has: () => true, names: () => [] },
		clientId: "fixture-client",
		clientSecretAuth: "fixture-client-secret",
		sendAuth: "fixture-send-refresh",
		oauthBase: base,
		mcpEndpoint: `${base}/mcp/v1`,
	}) });
	const row = app.outbox.queue({
		to: ["a@example.com"], cc: ["b@example.com"], subject: "Test subject", body: "Test body",
		address: { target: "app/chat-01" },
	}, NOW);
	const post = (body: object) => app.call(`/api/app/approvals/mail/${row.id}`, {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	});
	const start = async () => {
		const first = await post({ action: "send" });
		expect(first.headers.get("cache-control")).toBe("no-store");
		const result = await first.json() as AppMailDecisionResponse;
		if (result.status !== "form") throw new Error(JSON.stringify(result));
		return result;
	};
	return {
		...app, google, row, post, start,
		async close() {
			await cleanup(app);
			await server.stop(true);
		},
	};
}

describe("Gmail MCP app approvals", () => {
	test.each([false, true, "split-crlf" as const, "trailing-cr" as const, "open-cr" as const])("shows the server form and only the tapped choice can send (SSE %s)", async (eventStream) => {
		const h = gmailHarness({ eventStream });
		try {
			await h.call("/api/app/approvals");
			expect(h.google.calls).toHaveLength(0);
			const form = await h.start();
			expect(form).toMatchObject({
				form: {
					title: FAKE_FORM_TITLE,
					message: "**To:** a@example.com\n\n**Subject:** Test subject\n\n**Body:**\n\nTest body",
					choices: [
						{ label: "Allow once", value: "ALLOW_ONCE" },
						{ label: "Don't allow", value: "DENY_ONCE" },
					],
				},
			});
			expect(JSON.stringify(form)).not.toContain("fake-request-state");
			expect(h.outbox.get(h.row.id)?.status).toBe("pending");
			expect(h.google.delivered).toEqual([]);
			const answer = { action: "answer", formId: form.formId, choice: "ALLOW_ONCE" };
			expect((await h.post({ ...answer, choice: "ALLOW_TOOL_ALWAYS" })).status).toBe(422);
			expect(await (await h.post(answer)).json()).toMatchObject({ status: "sent" });
			expect(await (await h.post(answer)).json()).toMatchObject({ status: "settled" });
			expect(h.google.calls).toHaveLength(2);
			expect(h.google.calls[1]).toMatchObject({
				...h.google.calls[0],
				requestState: "fake-request-state-1",
				inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
			});
			expect(h.google.delivered).toEqual([{
				to: ["a@example.com"], cc: ["b@example.com"], subject: "Test subject", body: "Test body",
			}]);
			expect(h.outbox.get(h.row.id)).toMatchObject({ status: "sent", sentId: "fixture-sent-1", decidedBy: APP_ACTOR });
			expect(h.sent).toEqual([]);
		} finally {
			await h.close();
		}
	});

	test("denies the current form and never reuses a superseded form", async () => {
		const h = gmailHarness();
		try {
			const old = await h.start();
			const current = await h.start();
			expect(old.formId).not.toBe(current.formId);
			expect(await (await h.post({ action: "answer", formId: old.formId, choice: "ALLOW_ONCE" })).json())
				.toMatchObject({ status: "stale-form" });
			expect(await (await h.post({ action: "answer", formId: current.formId, choice: "DENY_ONCE" })).json())
				.toMatchObject({ status: "cancelled" });
			expect(h.google.calls[2]?.inputResponses?.approval_choice.content.approval_choice).toBe("DENY_ONCE");
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)).toMatchObject({ status: "cancelled", decidedBy: APP_ACTOR });
		} finally {
			await h.close();
		}
	});

	test("a JSON-RPC header mismatch keeps the draft pending, without a REST fallback", async () => {
		const h = gmailHarness({ headerMismatch: true });
		try {
			expect(await (await h.post({ action: "send" })).json()).toMatchObject({ status: "retry" });
			expect(h.outbox.get(h.row.id)?.status).toBe("pending");
			expect(h.google.mints).toBe(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.sent).toEqual([]);
		} finally {
			await h.close();
		}
	});

	test("editing the draft while the retry waits for OAuth prevents the next Gmail POST", async () => {
		const minting = deferred();
		const release = deferred();
		const h = gmailHarness({
			beforeMint: async (count) => {
				if (count === 2) {
					minting.resolve();
					await release.promise;
				}
			},
		});
		const editor = new Database(h.outboxPath);
		try {
			const form = await h.start();
			const answer = h.post({ action: "answer", formId: form.formId, choice: "ALLOW_ONCE" });
			await minting.promise;
			editor.run("UPDATE mail_outbox SET body = ? WHERE id = ?", ["changed while waiting", h.row.id]);
			release.resolve();
			expect(await (await answer).json()).toMatchObject({ status: "stale-form" });
			expect(h.google.calls).toHaveLength(1);
			expect(h.google.delivered).toEqual([]);
			expect(h.outbox.get(h.row.id)).toMatchObject({ status: "pending", body: "changed while waiting" });
			const fresh = await h.start();
			expect(fresh.form.message).toContain("changed while waiting");
		} finally {
			release.resolve();
			editor.close();
			await h.close();
		}
	});
});

describe("app approval routes", () => {
	test("bot proposals appear in approvals and resolve as approve, decline, settled, or gone", async () => {
		const h = harness();
		try {
			const chat = h.store.resolve(appAddress("bot-approval-source"), paths.workspace());
			const proposal = h.botProposals.propose({
				conversationId: chat.id,
				name: "Research",
				instructions: "Keep research notes.",
				model: null,
				thinking: null,
			});
			if (proposal === null) throw new Error("expected a proposal");
			const body = await (await h.call("/api/app/approvals")).json() as AppApprovalsResponse;
			expect(body.bots.map(({ id }) => id)).toContain(proposal.id);
			const post = (id: number, action: "approve" | "decline") => h.call(`/api/app/approvals/bot/${id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action }),
			});
			expect(await (await post(proposal.id, "approve")).json()).toMatchObject({ status: "activated" });
			expect(await (await post(proposal.id, "decline")).json()).toMatchObject({ status: "settled" });
			const declined = h.botProposals.propose({
				conversationId: chat.id,
				name: "Later",
				instructions: "Keep later notes.",
				model: null,
				thinking: null,
			});
			if (declined === null) throw new Error("expected a proposal");
			expect(await (await post(declined.id, "decline")).json()).toMatchObject({ status: "rejected" });
			expect(await (await post(999999, "approve")).json()).toMatchObject({ status: "gone" });
		} finally {
			await cleanup(h);
		}
	});

	test("decided program, mail and bot items can be read by id with the same id checks as actions", async () => {
		const h = harness();
		try {
			const proposal = h.programs.proposals.proposeCreate(draft(), { target: "app/chat-01" }, NOW);
			const approved = await h.call(`/api/app/approvals/program/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(approved.status).toBe(200);
			const program = await h.call(`/api/app/approvals/program/${proposal.id}`, { method: "GET" });
			expect(program.status).toBe(200);
			expect(program.headers.get("cache-control")).toBe("no-store");
			expect(await program.json()).toMatchObject({
				id: proposal.id,
				state: "approved",
				candidate: { name: "reports" },
			});

			const rejected = h.programs.proposals.proposeCreate(draft({ name: "rejected one" }), { target: "app/chat-01" }, NOW);
			await h.call(`/api/app/approvals/program/${rejected.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "reject" }),
			});
			expect(await (await h.call(`/api/app/approvals/program/${rejected.id}`)).json()).toMatchObject({
				state: "rejected",
				candidate: { name: "rejected one" },
			});

			const live = h.programs.list()[0]!;
			const update = h.programs.proposals.proposeUpdate(live.id, { charter: "look harder" }, { target: "app/chat-01" }, NOW);
			if (!("id" in update)) throw new Error("expected an update proposal");
			await h.call(`/api/app/approvals/program/${update.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "reject" }),
			});
			h.programs.remove(live.id);
			expect(await (await h.call(`/api/app/approvals/program/${update.id}`)).json()).toMatchObject({
				state: "rejected",
				candidate: { name: "reports" },
			});

			const row = h.outbox.queue(
				{ to: ["a@x.com"], subject: "Quarterly report", body: "secret body", address: { target: "app/chat-01" } },
				NOW,
			);
			await h.call(`/api/app/approvals/mail/${row.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "cancel" }),
			});
			const mailRes = await h.call(`/api/app/approvals/mail/${row.id}`, { method: "GET" });
			expect(mailRes.status).toBe(200);
			const mail = (await mailRes.json()) as Record<string, unknown>;
			expect(mail).toMatchObject({ id: row.id, subject: "Quarterly report", status: "cancelled" });
			expect(mail).not.toHaveProperty("body");

			const chat = h.store.resolve(appAddress("bot-result-source"), paths.workspace());
			const botProposal = h.botProposals.propose({
				conversationId: chat.id,
				name: "Gardener",
				instructions: "Water things.",
				model: null,
				thinking: null,
			});
			if (botProposal === null) throw new Error("expected a proposal");
			await h.call(`/api/app/approvals/bot/${botProposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "decline" }),
			});
			expect(await (await h.call(`/api/app/approvals/bot/${botProposal.id}`)).json()).toMatchObject({
				id: botProposal.id,
				name: "Gardener",
				state: "declined",
			});

			for (const kind of ["program", "mail", "bot"] as const) {
				expect((await h.call(`/api/app/approvals/${kind}/not-an-id`)).status).toBe(400);
				expect((await h.call(`/api/app/approvals/${kind}/999999`)).status).toBe(404);
				expect((await h.call(`/api/app/approvals/${kind}/1`, { method: "PUT" })).status).toBe(405);
			}
		} finally {
			await cleanup(h);
		}
	});

	test("approving a bot proposal whose name was taken answers 409 and leaves it pending", async () => {
		const h = harness();
		try {
			const chat = h.store.resolve(appAddress("bot-name-race-source"), paths.workspace());
			const proposal = h.botProposals.propose({
				conversationId: chat.id,
				name: "Research",
				instructions: "Keep notes.",
				model: null,
				thinking: null,
			});
			if (proposal === null) throw new Error("expected a proposal");
			h.store.bots.create({
				id: "33333333-3333-4333-8333-333333333333",
				name: "research",
				instructions: "",
				folder: "/tmp/research",
				model: null,
				thinking: null,
				createdAt: NOW,
			}, { model: "zai/m", thinking: "medium" });
			const res = await h.call(`/api/app/approvals/bot/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({ error: "A bot with this name already exists" });
			expect(h.botProposals.get(proposal.id)?.state).toBe("pending");
			expect(h.store.bots.list()).toHaveLength(1);
		} finally {
			await cleanup(h);
		}
	});

	test("corrupt pending proposals fail the approval and attention requests rather than disappear", async () => {
		const h = harness();
		try {
			const proposal = h.programs.proposals.proposeCreate(draft(), { target: "app/chat-01" }, NOW);
			const db = new Database(h.programsPath);
			db.query("UPDATE program_proposals SET payload = '{bad' WHERE id = ?").run(proposal.id);
			db.close();
			expect((await h.call("/api/app/approvals")).status).toBe(500);
			expect((await h.call("/api/app/attention")).status).toBe(500);
		} finally {
			await cleanup(h);
		}
	});

	test("a failed send answers the tap with the reason, not a pointer to the chat", async () => {
		const h = harness();
		try {
			const row = h.outbox.queue(
				{ to: ["a@x.com"], subject: "reply", body: "hello", replyToId: "gone", address: { target: "app/chat-01" } },
				new Date(),
			);
			const send = await h.call(`/api/app/approvals/mail/${row.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "send" }),
			});
			const body = (await send.json()) as { status: string; message: string };
			expect(body.status).toBe("retry");
			expect(body.message).toStartWith("⚠️ ");
			expect(body.message).not.toContain("see the notice");
		} finally {
			await cleanup(h);
		}
	});

	test("a surviving send claim remains visible and can be abandoned, never resent", async () => {
		const h = harness();
		try {
			const row = h.outbox.queue(
				{
					to: ["a@x.com"],
					subject: "recover",
					body: "hello",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			expect(h.outbox.claimSend(row.id)).toBe(true);
			const res = await h.call("/api/app/approvals");
			const body = (await res.json()) as AppApprovalsResponse;
			expect(body.mail).toMatchObject([{ id: row.id, status: "sending" }]);
			const attention = await h.call("/api/app/attention");
			const attentionBody = await attention.text();
			expect(attentionBody).toContain("send outcome unresolved");
			const send = await h.call(`/api/app/approvals/mail/${row.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "send" }),
			});
			expect(await send.json()).toMatchObject({ status: "unknown" });
			expect(h.sent).toEqual([]);
			const cancel = await h.call(`/api/app/approvals/mail/${row.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "cancel" }),
			});
			expect(await cancel.json()).toMatchObject({ status: "cancelled" });
			expect(h.outbox.get(row.id)).toMatchObject({ status: "cancelled", decidedBy: APP_ACTOR });
			expect(
				((await (await h.call("/api/app/approvals")).json()) as AppApprovalsResponse).mail,
			).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("a mailbox draft sends only for the copy the card showed", async () => {
		const delivered: string[] = [];
		const h = harness({
			smtpSender: {
				id: "a".repeat(64),
				address: "goblin@example.test",
				send: async (mailDraft, authorize) => {
					authorize();
					delivered.push(mailDraft.subject);
					return { kind: "sent", id: "m-1" };
				},
			},
		});
		try {
			const queued = h.outbox.queue({
				to: ["recipient@example.test"], subject: "Report", body: "hello", address: { target: "app/chat-01" },
				sender: { address: "goblin@example.test", id: "a".repeat(64) },
			}, NOW);
			const listed = await (await h.call("/api/app/approvals")).json() as AppApprovalsResponse;
			const send = (draftVersion: string | undefined) => h.call(`/api/app/approvals/mail/${queued.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "send", draftVersion }),
			});
			await send("0".repeat(64));
			expect(delivered).toEqual([]);
			expect(h.outbox.get(queued.id)?.status).toBe("pending");
			await send(listed.mail[0]?.draftVersion);
			expect(delivered).toEqual(["Report"]);
		} finally {
			await cleanup(h);
		}
	});

	test("closing a question twice says the second tap closed nothing", async () => {
		const h = harness();
		try {
			const chat = h.store.resolve(appAddress("ask-twice"), paths.workspace());
			const ask = h.asks.open({ conversationId: chat.id, question: "Now?", options: ["yes", "no"] });
			if ("error" in ask) throw new Error(ask.error);
			const close = async () => (await h.call(`/api/app/asks/${ask.id}/close`, {
				method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ by: "tap" }),
			})).json();
			expect(await close()).toEqual({ ok: true, closed: true });
			expect(await close()).toEqual({ ok: true, closed: false });
		} finally {
			await cleanup(h);
		}
	});

	test("Needs-you names the right delivery check for an unresolved send", async () => {
		const h = harness();
		try {
			const queue = (subject: string, sender?: { address: string; id: string }) => h.outbox.queue({
				to: ["recipient@example.test"], subject, body: "hello", address: { target: "app/chat-01" },
				...(sender === undefined ? {} : { sender }),
			}, NOW);
			const gmail = queue("Gmail report");
			const mailbox = queue("Mailbox report", { address: "goblin@example.test", id: "a".repeat(64) });
			expect(h.outbox.claimSend(gmail.id)).toBe(true);
			expect(h.outbox.claimSend(mailbox.id)).toBe(true);
			const response = await h.call("/api/app/attention");
			expect(response.status).toBe(200);
			const body = await response.json() as AppAttentionResponse;
			const detail = (id: number) => body.items.find((item) => item.id === `mail-approval:${id}`)?.detail;
			expect(detail(gmail.id)).toContain("check Gmail Sent");
			expect(detail(mailbox.id)).toContain("verify delivery with the recipient or mail host");
			expect(detail(mailbox.id)).not.toContain("Gmail");
			const cards = await h.call("/api/app/approvals");
			expect(cards.status).toBe(200);
			const { mail } = await cards.json() as AppApprovalsResponse;
			for (const id of [gmail.id, mailbox.id]) {
				const check = mail.find((row) => row.id === id)?.sendCheck;
				expect(check).toBeDefined();
				expect(detail(id)).toContain(check!);
			}
		} finally {
			await cleanup(h);
		}
	});

	test("an ambiguous send answers unknown — check Sent mail, not a race", async () => {
		const h = harness({
			send: async () => {
				throw new AmbiguousSendError("the send response was lost", new Error("gmail: HTTP 502"));
			},
		});
		try {
			const row = h.outbox.queue(
				{
					to: ["a@x.com"],
					subject: "hi",
					body: "hello",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			const res = await h.call(`/api/app/approvals/mail/${row.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "send" }),
			});
			// The POST may have landed and no decision raced for the row:
			// the verdict is "unknown" and says to check Sent mail.
			expect(await res.json()).toEqual({
				status: "unknown",
				message: "send outcome unknown — check Sent mail before re-queuing",
			});
			expect(h.outbox.get(row.id)).toMatchObject({ status: "sending" });
		} finally {
			await cleanup(h);
		}
	});

	test("the pending list carries the complete program candidate and mail draft", async () => {
		const h = harness();
		try {
			const proposal = h.programs.proposals.proposeCreate(
				draft({ hook: true, mailFilter: "from:bank" }),
				{ target: "app/chat-01" },
				NOW,
			);
			const row = h.outbox.queue(
				{
					to: ["a@x.com"],
					cc: ["b@y.com"],
					subject: "hi",
					body: "hello",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			const res = await h.call("/api/app/approvals");
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("no-store");
			const body = (await res.json()) as AppApprovalsResponse;
			expect(body.programs).toHaveLength(1);
			expect(body.programs[0]).toMatchObject({
				id: proposal.id,
				target: "app/chat-01",
				state: "pending",
				candidate: {
					name: "reports",
					charter: "Own the weekly report.",
					cron: "0 9 * * 1",
					hook: true,
					mailFilter: "from:bank",
				},
			});
			expect(body.mail).toHaveLength(1);
			expect(body.mail[0]).toMatchObject({
				id: row.id,
				to: ["a@x.com"],
				cc: ["b@y.com"],
				subject: "hi",
				body: "hello",
				target: "app/chat-01",
				status: "pending",
			});
		} finally {
			await cleanup(h);
		}
	});

	test("an update proposal lists what changes versus the running program", async () => {
		const h = harness();
		try {
			const program = h.programs.create(
				{
					name: "digest",
					charter: "Summarise the inbox.\nNever send mail.",
					cron: "0 9 * * *",
					maxLatenessMinutes: 30,
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			const proposal = h.programs.proposals.proposeUpdate(
				program.id,
				{
					cron: "0 7 * * *",
					maxLatenessMinutes: 120,
					charter: "Summarise the inbox.\nNever send mail.\nMay reply to family.",
				},
				{ target: "app/chat-01" },
				NOW,
			);
			const body = (await (await h.call("/api/app/approvals")).json()) as AppApprovalsResponse;
			const changes = body.programs.find((p) => p.id === proposal.id)!.changes!;
			expect(changes.map((c) => c.field)).toEqual(["charter", "cron", "maxLatenessMinutes"]);
			expect(changes.find((c) => c.field === "cron")).toMatchObject({
				before: "0 9 * * *",
				after: "0 7 * * *",
			});
			expect(changes.find((c) => c.field === "charter")!.lines).toContainEqual({
				op: "add",
				text: "May reply to family.",
			});
			const attention = await (await h.call("/api/app/attention")).text();
			expect(attention).toContain("changes instructions, schedule, allowed lateness");
		} finally {
			await cleanup(h);
		}
	});

	test("a program approval activates once through the app door and reveals the hook only there", async () => {
		const h = harness({ publicUrl: "https://g.ts.net" });
		try {
			const proposal = h.programs.proposals.proposeCreate(
				draft({ cron: null, maxLatenessMinutes: null, hook: true }),
				{ target: "app/chat-01" },
				NOW,
			);
			const res = await h.call(`/api/app/approvals/program/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as AppApprovalDecisionResponse;
			expect(body.status).toBe("activated");
			expect(body.hookUrl).toMatch(/^https:\/\/g\.ts\.net\/hook\//);
			expect(body.programId).toBe(h.programs.list()[0]!.id);
			expect(h.programs.list()).toHaveLength(1);
			expect(h.programs.proposals.get(proposal.id)).toMatchObject({
				state: "approved",
				decidedBy: APP_ACTOR,
			});
			const again = await h.call(`/api/app/approvals/program/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			const second = (await again.json()) as AppApprovalDecisionResponse;
			expect(second).toMatchObject({ status: "refused" });
			expect(second.hookUrl).toBeUndefined();
			expect(h.programs.list()).toHaveLength(1);
		} finally {
			await cleanup(h);
		}
	});

	test("a hook approval without publicUrl stays pending and answers 422", async () => {
		const h = harness();
		try {
			const proposal = h.programs.proposals.proposeCreate(
				draft({ cron: null, maxLatenessMinutes: null, hook: true }),
				{ target: "app/chat-01" },
				NOW,
			);
			const res = await h.call(`/api/app/approvals/program/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(res.status).toBe(422);
			expect(await res.json()).toMatchObject({
				status: "needs-public-url",
				message: "publicUrl isn't set — add it to goblin.json5 and restart Goblin, then approve again; the proposal stays pending",
			});
			expect(h.programs.proposals.get(proposal.id)!.state).toBe("pending");
			expect(h.programs.list()).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("a stale update refuses and keeps the live edit", async () => {
		const h = harness();
		try {
			const program = h.programs.create(
				{
					name: "p",
					charter: "old",
					cron: "0 9 * * *",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			const proposal = h.programs.proposals.proposeUpdate(
				program.id,
				{ charter: "wider" },
				{ target: "app/chat-01" },
				NOW,
			);
			h.programs.update(program.id, { name: "edited" });
			const res = await h.call(`/api/app/approvals/program/${proposal.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({ status: "refused" });
			expect(h.programs.get(program.id)).toMatchObject({ name: "edited", charter: "old" });
			expect(h.programs.proposals.get(proposal.id)!.state).toBe("pending");
		} finally {
			await cleanup(h);
		}
	});

	test("the app and Telegram doors race one proposal to exactly one grant", async () => {
		const h = harness();
		const answers: Array<string | undefined> = [];
		const api = fakeApi({
			handlers: {
				answerCallbackQuery: async (_id: string, opts?: { text?: string }) => {
					answers.push(opts?.text);
					return true;
				},
				editMessageReplyMarkup: async () => true,
				editMessageText: async () => true,
			},
		});
		const telegram = startTelegramProgramApproval({
			api: api.api,
			approval: h.program,
			programs: h.programs,
			sendPrivate: async () => {},
		});
		try {
			const proposal = h.programs.proposals.proposeCreate(
				draft(),
				{ target: telegramTarget(-100, 7) },
				NOW,
			);
			const [res] = await Promise.all([
				h.call(`/api/app/approvals/program/${proposal.id}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "approve" }),
				}),
				telegram.handleTap({
					id: "q-1",
					data: `program:approve:${proposal.id}`,
					from: { id: 7 },
					message: { message_id: 50, chat: { id: -100 } },
				}),
			]);
			const body = (await res.json()) as AppApprovalDecisionResponse;
			expect(["activated", "refused"]).toContain(body.status);
			expect(h.programs.list()).toHaveLength(1);
			const decided = h.programs.proposals.get(proposal.id)!;
			expect(decided.state).toBe("approved");
			expect(decided.decidedBy === APP_ACTOR || decided.decidedBy === telegramActor(7)).toBe(true);
			expect(decided.activatedId).not.toBeNull();
			expect(h.programs.list()[0]!.id).toBe(decided.activatedId!);
			expect(answers.length).toBe(1);
		} finally {
			await cleanup(h);
		}
	});

	test("the app and Telegram doors race one draft to exactly one send", async () => {
		const h = harness();
		const api = fakeApi({
			handlers: {
				answerCallbackQuery: async () => true,
				editMessageReplyMarkup: async () => true,
				editMessageText: async () => true,
			},
		});
		const telegram = startTelegramMailApproval({ api: api.api, approval: h.mail });
		try {
			const row = h.outbox.queue(
				{
					to: ["a@x.com"],
					subject: "hi",
					body: "hello",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			const [res] = await Promise.all([
				h.call(`/api/app/approvals/mail/${row.id}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "send" }),
				}),
				telegram.handleTap({
					id: "q-mail",
					data: `mail:send:${row.id}`,
					from: { id: 7 },
					message: { message_id: 60, chat: { id: -100 } },
				}),
			]);
			const body = (await res.json()) as AppApprovalDecisionResponse;
			expect(["sent", "busy", "settled"]).toContain(body.status);
			expect(h.sent).toHaveLength(1);
			expect(h.outbox.get(row.id)).toMatchObject({
				status: "sent",
				sentId: "sent-1",
			});
			const decidedBy = h.outbox.get(row.id)!.decidedBy;
			expect(decidedBy === APP_ACTOR || decidedBy === telegramActor(7)).toBe(true);
		} finally {
			await cleanup(h);
		}
	});

	test("app presentation writes durable approval markers to the conversation transcript", async () => {
		const h = harness();
		try {
			h.store.resolve(appAddress("chat-01"), "/w");
			const proposal = h.programs.proposals.proposeCreate(draft(), { target: "app/chat-01" }, NOW);
			presentProgramApproval(h.store, proposal);
			const row = h.outbox.queue(
				{
					to: ["a@x.com"],
					subject: "hi",
					body: "hello",
					address: { target: "app/chat-01" },
				},
				NOW,
			);
			await makeAppMailLane(h.store).present(row);
			const parts = h.store
				.history("app/chat-01")
				.flatMap((message) => message.parts)
				.filter((part) => part.type === "data-approval");
			expect(parts).toEqual([
				{ type: "data-approval", data: { kind: "program", id: proposal.id } },
				{ type: "data-approval", data: { kind: "mail", id: row.id } },
			]);
		} finally {
			await cleanup(h);
		}
	});

	test("a program card for a chat that has since rolled is posted in the current chat", async () => {
		const h = harness();
		try {
			const old = h.store.rollApp(h.configRef.current);
			const proposal = h.programs.proposals.proposeCreate(draft(), { target: old.id }, NOW);
			const current = h.store.rollApp(h.configRef.current);
			presentProgramApproval(h.store, proposal);
			const cards = (id: string) =>
				h.store.history(id).flatMap((message) => message.parts).filter((part) => part.type === "data-approval");
			expect(cards(current.id)).toHaveLength(1);
			expect(cards(old.id)).toEqual([]);
		} finally {
			await cleanup(h);
		}
	});

	test("missing approval wiring answers 503, not a transport fallback", async () => {
		const h = setup({ token: APP_TOKEN_NAME });
		try {
			expect((await h.call("/api/app/approvals")).status).toBe(503);
			const res = await h.call("/api/app/approvals/program/1", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "approve" }),
			});
			expect(res.status).toBe(503);
		} finally {
			h.http.stop();
		}
	});
});
