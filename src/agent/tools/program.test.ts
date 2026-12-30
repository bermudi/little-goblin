import { localTime } from "../../local-time.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../conversation.ts";
import { appAddress } from "../../conversation-address.ts";
import { z } from "zod";
import { hookTokenHash } from "../../program-hook.ts";
import type { ProgramProposal } from "../../program-proposals.ts";
import { makePrivateSender, programInputSchema, programTool } from "./program.ts";
import { openPrograms, type ProgramsStore } from "../../programs.ts";

let dirs: string[] = [];
afterEach(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

function toolFor(
	chatId = -100,
	threadId: number | null = 7,
	publicUrl?: string,
	opts: { operatorIds?: number[]; sendError?: string; approvalError?: string } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
	dirs.push(dir);
	const programs = openPrograms(join(dir, "goblin.sqlite"));
	const store = openStore(join(dir, "conv.sqlite"));
	const sent: Array<{ chatId: number; text: string }> = [];
	const approvals: ProgramProposal[] = [];
	let posts = 0;
	const tool = programTool({
		programs,
		chatId,
		threadId,
		publicUrl: () => publicUrl,
		sendPrivate: makePrivateSender(
			async (chatId, text) => {
				if (opts.sendError) throw new Error(opts.sendError);
				sent.push({ chatId, text });
			},
			() => opts.operatorIds ?? [42],
		),
		requestApproval: async (proposal) => {
			// A post failure fires once — the review path's repost succeeds.
			posts++;
			if (opts.approvalError && posts === 1) throw new Error(opts.approvalError);
			approvals.push(proposal);
		},
	});
	return { programs, store, sent, approvals, tool };
}

const exec = (t: ReturnType<typeof programTool>, input: unknown) =>
	// the tool's execute is the boundary under test
	(t as unknown as { execute: (i: unknown) => Promise<unknown> }).execute(input);

// Approving through the store is the operator-tap's store half — the
// full callback path lives in tg/program-approval.test.ts.
const grant = (
	programs: ProgramsStore,
	proposal: { id: number },
	hookHash?: string,
): ReturnType<ProgramsStore["get"]> => {
	const outcome = programs.proposals.approve(
		proposal.id,
		42,
		hookHash === undefined ? {} : { hookHash },
	);
	if (outcome.kind !== "activated") throw new Error(`approval refused: ${outcome.refusal}`);
	return outcome.program;
};

describe("program tool", () => {
	test("bad action arguments return the friendly error shape", async () => {
		expect(await exec(toolFor().tool, {})).toMatchObject({
			error: expect.stringContaining("invalid arguments —"),
		});
	});

	test("provider sees an object schema; missing action arguments still fail validation", () => {
		const wire = z.toJSONSchema(programInputSchema);
		expect(wire.type).toBe("object");
		expect(wire.properties?.action).toEqual({
			type: "string",
			enum: ["list", "create", "update", "delete", "toggle", "hook", "review", "withdraw", "report"],
		});
		expect(wire.required).toContain("action");
		expect(programInputSchema.safeParse({}).success).toBe(false);
		expect(programInputSchema.safeParse({ action: "create" }).success).toBe(false);
		expect(programInputSchema.safeParse({ action: "create", name: "x" }).success).toBe(false);
		expect(
			programInputSchema.safeParse({ action: "create", name: "x", charter: "y", cron: null })
				.success,
		).toBe(false);
		expect(
			programInputSchema.safeParse({ action: "create", name: "x", charter: "y" }).success,
		).toBe(true);
		expect(programInputSchema.safeParse({ action: "update", id: 1, cron: null }).success).toBe(
			true,
		);
		expect(
			programInputSchema.safeParse({
				action: "create",
				name: "x",
				charter: "y",
				cron: "0 9 * * *",
				maxLatenessMinutes: 30,
			}).success,
		).toBe(true);
		expect(
			programInputSchema.safeParse({ action: "update", id: 1, maxLatenessMinutes: null }).success,
		).toBe(true);
		expect(
			programInputSchema.safeParse({
				action: "create",
				name: "x",
				charter: "y",
				cron: "0 9 * * *",
				maxLatenessMinutes: -1,
			}).success,
		).toBe(false);
		expect(
			programInputSchema.safeParse({
				action: "update",
				id: 1,
				maxLatenessMinutes: 1.5,
			}).success,
		).toBe(false);
		expect(programInputSchema.safeParse({ action: "toggle", id: 3 }).success).toBe(true);
		expect(programInputSchema.safeParse({ action: "review", id: 3 }).success).toBe(true);
		// Grant is the operator's tap — there is deliberately no
		// model-side approve action or approved flag.
		expect(programInputSchema.safeParse({ action: "approve", id: 3 }).success).toBe(false);
		expect(
			programInputSchema.safeParse({ action: "create", name: "x", charter: "y", approved: true })
				.success,
		).toBe(false);
	});

	test("create stages a pending proposal — nothing activates before the operator approves", async () => {
		const { tool, programs, approvals } = toolFor();
		const out = (await exec(tool, {
			action: "create",
			name: "morning brief",
			charter: "brief me on the day",
			cron: "30 8 * * 1-5",
			maxLatenessMinutes: 45,
		})) as Record<string, unknown> & { proposal: { id: number; kind: string; state: string } };
		expect(out).toHaveProperty("proposal");
		expect(out).not.toHaveProperty("program");
		expect(out).toMatchObject({ status: expect.stringContaining("pending") });
		expect(out.proposal).toMatchObject({ kind: "create", state: "pending" });
		// No active row, and no trigger path can reach it.
		expect(programs.list()).toEqual([]);
		expect(programs.due(new Date("2999-01-01"))).toEqual([]);
		expect(programs.withMailFilter()).toEqual([]);
		expect(approvals.map((p) => p.id)).toEqual([out.proposal.id]);
		// The approval post carried the staged row; approving it creates
		// exactly the shown candidate at the pinned address.
		const program = grant(programs, out.proposal)!;
		expect(program).toMatchObject({
			name: "morning brief",
			charter: "brief me on the day",
			cron: "30 8 * * 1-5",
			maxLatenessMinutes: 45,
			chatId: -100,
			threadId: 7,
			enabled: true,
		});
		expect(program.nextRun).not.toBeNull();
	});

	test("replacing a waiting request leaves one card, and the old one can no longer be approved", async () => {
		const { tool, programs, approvals } = toolFor();
		const first = { action: "create", name: "weather", charter: "Send the weather.", cron: "0 7 * * 1-5" };
		const old = (await exec(tool, first)) as { proposal: { id: number } };
		const next = (await exec(tool, { ...first, cron: "30 6 * * 1-5", replaces: old.proposal.id })) as { proposal: { id: number } };
		expect(programs.proposals.pending().map((p) => p.id)).toEqual([next.proposal.id]);
		expect(approvals.map((p) => p.id)).toEqual([old.proposal.id, next.proposal.id]);
		expect(programs.proposals.approve(old.proposal.id, 42)).toMatchObject({ kind: "refused", refusal: "superseded" });
		expect(grant(programs, next.proposal)).toMatchObject({ cron: "30 6 * * 1-5" });

		expect(await exec(tool, { ...first, replaces: next.proposal.id })).toMatchObject({
			error: expect.stringContaining("not a waiting request"),
		});
		expect(programs.proposals.pending()).toEqual([]);
		expect(programs.list()).toHaveLength(1);
	});

	test("withdraw cancels a waiting request once and activates nothing", async () => {
		const { tool, programs } = toolFor();
		const { proposal } = (await exec(tool, {
			action: "create", name: "weather", charter: "Send the weather.", cron: "0 7 * * 1-5",
		})) as { proposal: { id: number } };
		expect(await exec(tool, { action: "withdraw", id: proposal.id })).toMatchObject({ withdrawn: proposal.id });
		expect(programs.proposals.get(proposal.id)).toMatchObject({ state: "rejected", decidedBy: "goblin" });
		expect(programs.proposals.approve(proposal.id, 42)).toMatchObject({ kind: "refused", refusal: "decided" });
		expect(await exec(tool, { action: "withdraw", id: proposal.id })).toMatchObject({ error: expect.stringContaining("already rejected") });
		expect(await exec(tool, { action: "withdraw", id: 999 })).toMatchObject({ error: "no proposal 999" });
		expect(programs.list()).toEqual([]);
	});

	test("a charter update leaves the live charter intact until approved", async () => {
		const { tool, programs } = toolFor();
		const seeded = programs.create({
			name: "x",
			charter: "original",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "update",
			id: seeded.id,
			charter: "rewritten",
		})) as Record<string, unknown> & { proposal: { id: number } };
		expect(out).toHaveProperty("proposal");
		expect(out).not.toHaveProperty("program");
		expect(programs.get(seeded.id)!.charter).toBe("original");
		const program = grant(programs, out.proposal)!;
		expect(program.charter).toBe("rewritten");
	});

	test("a staged update carries its entire requested patch — no partial application", async () => {
		const { tool, programs } = toolFor();
		const seeded = programs.create({
			name: "old name",
			charter: "original",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "update",
			id: seeded.id,
			name: "new name",
			charter: "new charter",
		})) as { proposal: { id: number; request: Record<string, unknown> } };
		expect(out.proposal.request).toEqual({ name: "new name", charter: "new charter" });
		// Even the approval-free half of the patch waits for the tap.
		const live = programs.get(seeded.id)!;
		expect(live.name).toBe("old name");
		expect(live.charter).toBe("original");
		const program = grant(programs, out.proposal)!;
		expect(program).toMatchObject({ name: "new name", charter: "new charter" });
	});

	test("safe edits stay direct: reschedule, rename, lateness, identical charter, trigger removal", async () => {
		const { tool, programs, approvals } = toolFor();
		const seeded = programs.create({
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "existing-hook",
			address: { chatId: -100, threadId: 7 },
		});
		for (const input of [
			{ action: "update", id: seeded.id, cron: "0 10 * * *" },
			{ action: "update", id: seeded.id, name: "renamed" },
			{ action: "update", id: seeded.id, maxLatenessMinutes: 30 },
			{ action: "update", id: seeded.id, charter: "c" },
			{ action: "update", id: seeded.id, cron: null },
		]) {
			const out = (await exec(tool, input)) as { program?: { id: number }; error?: string };
			expect(out.error).toBeUndefined();
			expect(out.program?.id).toBe(seeded.id);
		}
		const live = programs.get(seeded.id)!;
		expect(live).toMatchObject({ name: "renamed", cron: null, maxLatenessMinutes: 30 });
		expect(approvals).toEqual([]);
	});

	test("trigger-kind additions and a changed non-null mail filter stage", async () => {
		const { tool, programs, approvals } = toolFor();
		const cronOnly = programs.create({
			name: "a",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const staged = (await exec(tool, {
			action: "update",
			id: cronOnly.id,
			mailFilter: "from:bank",
		})) as { proposal: { id: number; kind: string } };
		expect(staged.proposal.kind).toBe("update");
		expect(programs.get(cronOnly.id)!.mailFilter).toBeNull();

		const hookOnly = programs.create({
			name: "b",
			charter: "c",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const stagedCron = (await exec(tool, {
			action: "update",
			id: hookOnly.id,
			cron: "0 9 * * *",
		})) as { proposal: { id: number; kind: string } };
		expect(stagedCron.proposal.kind).toBe("update");
		expect(programs.get(hookOnly.id)!.cron).toBeNull();

		grant(programs, staged.proposal);
		const filtered = programs.get(cronOnly.id)!;
		expect(filtered.mailFilter).toBe("from:bank");
		const changed = (await exec(tool, {
			action: "update",
			id: cronOnly.id,
			mailFilter: "from:bank is:important",
		})) as { proposal: { id: number; kind: string } };
		expect(changed.proposal.kind).toBe("update");
		expect(programs.get(cronOnly.id)!.mailFilter).toBe("from:bank");
		expect(approvals).toHaveLength(3);
	});

	test("create pins the live conversation's address onto the program", async () => {
		const { tool, programs } = toolFor(-100, 7);
		const out = (await exec(tool, {
			action: "create",
			name: "morning brief",
			charter: "brief me on the day",
			cron: "30 8 * * 1-5",
			maxLatenessMinutes: 45,
		})) as { proposal: { id: number; request: Record<string, unknown> } };
		expect(out.proposal.request).not.toHaveProperty("chat_id");
		expect(out.proposal.request).not.toHaveProperty("thread_id");
		const program = grant(programs, out.proposal)!;
		expect(new Date(program.nextRun!).getTime()).toBeGreaterThan(Date.now());
		expect(program.maxLatenessMinutes).toBe(45);
		expect(programs.list()).toHaveLength(1);
		expect(programs.list()[0]).toMatchObject({ chatId: -100, threadId: 7 });
	});

	test("an app turn pins the app conversation target onto the proposal and program", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const approvals: ProgramProposal[] = [];
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			sendPrivate: async () => {},
			requestApproval: async (proposal) => {
				approvals.push(proposal);
			},
		});
		const out = (await exec(tool, {
			action: "create",
			name: "app brief",
			charter: "brief the app",
			cron: "30 8 * * 1-5",
		})) as { proposal: { id: number } };
		expect(approvals[0]?.target).toBe("app/chat-01");
		const program = grant(programs, out.proposal)!;
		expect(program.target).toBe("app/chat-01");
		expect(program.chatId).toBe(0);
		expect(program.threadId).toBeNull();
		programs.close();
	});

	test("an invalid cron is a tool error — no row and no proposal exists", async () => {
		const { tool, programs } = toolFor();
		const out = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "61 8 * * *",
		})) as { error: string };
		expect(out.error).toContain("invalid cron");
		expect(programs.list()).toEqual([]);
		expect(programs.proposals.list()).toEqual([]);
	});

	test("a dm conversation pins without a thread id", async () => {
		const { tool, programs } = toolFor(42, null);
		const out = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		const program = grant(programs, out.proposal)!;
		expect(program.chatId).toBe(42);
		expect(program.threadId).toBeNull();
	});

	test("scheduled reports require active turn ownership and an enabled program", async () => {
		const { programs, tool } = toolFor();
		const program = programs.create({
			name: "check",
			charter: "check",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const now = new Date();
		const runId = programs.runs.start(program.id, now, now);
		const report = { action: "report", runId, outcome: "blocked", reason: "Missing access" };
		expect(await exec(tool, report)).toHaveProperty("error");
		const owned = programTool({ programs, publicUrl: () => undefined, ownsScheduledRun: id => id === runId });
		expect(await exec(owned, { ...report, runId: runId + 1 })).toHaveProperty("error");
		expect(await exec(owned, { ...report, reason: " " })).toHaveProperty("error");
		expect(await exec(owned, report)).toEqual({ reported: "blocked", runId });
		expect(await exec(owned, { ...report, outcome: "done" })).toHaveProperty("error");
		programs.update(program.id, { enabled: false });
		expect(await exec(owned, { ...report, outcome: "done" })).toHaveProperty("error");
		expect(programs.runs.get(runId)).toMatchObject({ outcome: "blocked", reason: "Missing access" });
	});

	test("list shows active programs and pending proposals separately", async () => {
		const { tool, programs } = toolFor();
		const seeded = programs.create({
			name: "live",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const now = new Date();
		const earlier = new Date(now.getTime() - 86_400_000);
		const previous = programs.runs.start(seeded.id, earlier, earlier);
		const run = programs.runs.start(seeded.id, now, now);
		programs.runs.finish(run, "turn_completed", now);
		programs.runs.finish(previous, "turn_failed", now);
		expect(await exec(tool, { action: "list", id: seeded.id })).toMatchObject({
			scheduled_executions: [{ status: "turn_completed" }, { status: "turn_failed" }],
		});
		const staged = (await exec(tool, {
			action: "create",
			name: "pending one",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		const listed = (await exec(tool, { action: "list" })) as {
			programs: Array<{ id: number; name: string }>;
			proposals: Array<{ id: number; name?: string; state: string }>;
		};
		expect(listed.programs.map((p) => p.id)).toEqual([seeded.id]);
		expect(listed.programs[0]).toMatchObject({
			last_scheduled_execution: {
				status: "turn_completed",
				task_outcome: "unconfirmed",
				scheduled_for: localTime(now.toISOString()),
			},
		});
		expect(listed.proposals.map((p) => p.id)).toEqual([staged.proposal.id]);
		// Decided proposals leave the pending list.
		grant(programs, staged.proposal);
		const relisted = (await exec(tool, { action: "list" })) as {
			programs: Array<{ id: number }>;
			proposals: Array<{ id: number }>;
		};
		expect(relisted.programs).toHaveLength(2);
		expect(relisted.proposals).toEqual([]);
	});

	test("name/cron update, toggle and delete round-trip on an approved program", async () => {
		const { tool, programs } = toolFor();
		const created = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		const program = grant(programs, created.proposal)!;

		const updated = (await exec(tool, {
			action: "update",
			id: program.id,
			name: "renamed",
			cron: "0 10 * * *",
		})) as { program: { name: string; cron: string } };
		expect(updated.program).toMatchObject({ name: "renamed", cron: "0 10 * * *" });

		const toggled = (await exec(tool, { action: "toggle", id: program.id })) as {
			program: { enabled: boolean };
		};
		expect(toggled.program.enabled).toBe(false);
		for (const view of [updated.program, toggled.program]) {
			expect(Object.keys(view!).sort()).toEqual([
				"charter",
				"cron",
				"enabled",
				"has_hook",
				"id",
				"last_run",
				"mail_filter",
				"max_lateness_minutes",
				"name",
				"next_run",
				"run_in",
			]);
		}

		const gone = (await exec(tool, { action: "delete", id: program.id })) as {
			deleted: number;
		};
		expect(gone.deleted).toBe(program.id);
		expect(programs.list()).toEqual([]);
	});

	test("toggle with an op sets that state, so a repeated call changes nothing", async () => {
		const { tool, programs } = toolFor();
		const created = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		const program = grant(programs, created.proposal)!;

		for (const [op, enabled] of [["disable", false], ["disable", false], ["enable", true], ["enable", true]] as const) {
			expect(await exec(tool, { action: "toggle", op, id: program.id })).toMatchObject({ program: { enabled } });
			expect(programs.get(program.id)?.enabled).toBe(enabled);
		}
		expect(programInputSchema.safeParse({ action: "toggle", op: "rotate", id: program.id }).success).toBe(false);
	});

	test("a missing id says replaces does not belong outside create", () => {
		const result = programInputSchema.safeParse({ action: "toggle", replaces: 3 });
		expect(result.error?.issues).toMatchObject([
			{ path: ["id"], message: expect.stringContaining("replaces is only for create; put the number in id") },
		]);
		expect(programInputSchema.safeParse({ action: "toggle" }).error?.issues[0]?.message).not.toContain("replaces");
	});

	test("actions on a missing program or proposal are errors, not throws", async () => {
		const { tool } = toolFor();
		const del = (await exec(tool, { action: "delete", id: 99 })) as { error: string };
		const upd = (await exec(tool, { action: "update", id: 99, charter: "x" })) as {
			error: string;
		};
		const rev = (await exec(tool, { action: "review", id: 99 })) as { error: string };
		const hook = (await exec(tool, { action: "hook", id: 99, op: "enable" })) as {
			error: string;
		};
		expect(del.error).toContain("no program 99");
		expect(upd.error).toContain("no program 99");
		expect(rev.error).toContain("no proposal 99");
		expect(hook.error).toContain("no program 99");
	});

	test("invalid update cron leaves the stored program unchanged and stages nothing", async () => {
		const { tool, programs } = toolFor();
		const program = programs.create({
			name: "x",
			cron: "0 9 * * *",
			charter: "c",
			address: { chatId: -100, threadId: 7 },
		});
		expect(
			await exec(tool, {
				action: "update",
				id: program.id,
				name: "changed",
				cron: "61 8 * * *",
			}),
		).toEqual({ error: expect.stringContaining("invalid cron") });
		expect(programs.get(program.id)).toEqual(program);
		expect(programs.proposals.list()).toEqual([]);
	});

	test("lateness override can be set and cleared; hook-only programs cannot have one", async () => {
		const { tool, programs } = toolFor(-100, 7, "https://goblin.example");
		const seeded = programs.create({
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		expect(seeded.maxLatenessMinutes).toBeNull();

		const limited = (await exec(tool, {
			action: "update",
			id: seeded.id,
			maxLatenessMinutes: 15,
		})) as { program: { max_lateness_minutes: number } };
		expect(limited.program.max_lateness_minutes).toBe(15);

		const reset = (await exec(tool, {
			action: "update",
			id: seeded.id,
			maxLatenessMinutes: null,
		})) as { program: { max_lateness_minutes: null } };
		expect(reset.program.max_lateness_minutes).toBeNull();

		const hookOnly = programs.create({
			name: "hook",
			charter: "c",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const refused = await exec(tool, {
			action: "update",
			id: hookOnly.id,
			maxLatenessMinutes: 10,
		});
		expect(refused).toEqual({ error: "maxLatenessMinutes requires a cron trigger" });
	});

	test("update validates before storage and propagates storage failures", async () => {
		const { tool, programs } = toolFor();
		programs.close();
		expect(
			await exec(tool, {
				action: "update",
				id: 1,
				cron: "61 8 * * *",
			}),
		).toEqual({ error: expect.stringContaining("invalid cron") });
		await expect(
			exec(tool, {
				action: "update",
				id: 1,
				cron: "0 9 * * *",
			}),
		).rejects.toThrow();
	});

	test("a storage failure that merely sounds like a rule violation propagates", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const store = openPrograms(join(dir, "goblin.sqlite"));
		const seeded = store.create({
			name: "x",
			cron: "0 9 * * *",
			charter: "c",
			address: { chatId: -100, threadId: 7 },
		});
		const failing = {
			...store,
			update: (): never => {
				throw new Error(
					"sqlite: disk full — maxLatenessMinutes requires a cron trigger, a program needs at least one trigger",
				);
			},
		};
		const tool = programTool({
			programs: failing,
			chatId: -100,
			threadId: 7,
			publicUrl: () => undefined,
			sendPrivate: async () => {},
			requestApproval: async () => {},
		});
		await expect(
			exec(tool, { action: "update", id: seeded.id, cron: "0 10 * * *", maxLatenessMinutes: 5 }),
		).rejects.toThrow("disk full");
		store.close();
	});

	test("a mail filter alone is a trigger; clearing the last one is refused", async () => {
		const { tool, programs } = toolFor();
		const staged = (await exec(tool, {
			action: "create",
			name: "bank watch",
			charter: "flag bank mail",
			mailFilter: "from:bank is:important",
		})) as { proposal: { id: number } };
		const program = grant(programs, staged.proposal)!;
		expect(program.mailFilter).toBe("from:bank is:important");
		expect(program.nextRun).toBeNull();
		expect(programs.withMailFilter()).toHaveLength(1);

		const cleared = (await exec(tool, {
			action: "update",
			id: program.id,
			mailFilter: null,
		})) as { error: string };
		expect(cleared.error).toContain("at least one trigger");
		expect(programs.get(program.id)!.mailFilter).toBe("from:bank is:important");
	});

	test("hook enable on a hookless program stages a proposal — no credential exists before approval", async () => {
		const { tool, programs, approvals } = toolFor(-100, 7, "https://goblin.ts.net/");
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "hook",
			id: seeded.id,
			op: "enable",
		})) as { proposal: { id: number; request: Record<string, unknown> } };
		expect(out.proposal.request).toEqual({ hook: true });
		expect(programs.get(seeded.id)!.hookHash).toBeNull();
		expect(approvals).toHaveLength(1);
		// The approval adapter mints the token and injects the hash —
		// exercised end to end in tg/program-approval.test.ts.
		const program = grant(programs, out.proposal, hookTokenHash("minted-token"))!;
		expect(program.hookHash).toBe(hookTokenHash("minted-token"));
	});

	test("hook rotation on an existing hook stays direct and private; the token never reaches the model", async () => {
		const { tool, programs, store, sent } = toolFor(-100, 7, "https://goblin.ts.net/");
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: hookTokenHash("old-token"),
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "hook",
			id: seeded.id,
			op: "rotate",
		})) as { hook: string; url_sent: boolean };
		expect(out).toEqual({ hook: "rotated", url_sent: true });
		expect(sent).toHaveLength(1);
		const url = sent[0]!.text.match(/https:\/\/goblin\.ts\.net\/hook\/(\S+)/);
		expect(url).not.toBeNull();
		const token = url![1]!;
		expect(programs.get(seeded.id)!.hookHash).toBe(hookTokenHash(token));
		expect(programs.findByHook(hookTokenHash(token))!.id).toBe(seeded.id);
		expect(programs.findByHook(hookTokenHash("old-token"))).toBeNull();
		expect(JSON.stringify(out)).not.toContain(token);
		for (const m of store.history("topic:-100:7")) {
			expect(JSON.stringify(m)).not.toContain(token);
		}
		expect(sent[0]!.text).toContain("Keep it secret");
	});

	test("a disabled Telegram lane refuses rotation before the stored credential can change", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "old-hash",
			address: { chatId: -100, threadId: 7 },
		});
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => "https://g.ts.net",
			requestApproval: async () => {},
		});
		expect(await exec(tool, { action: "hook", id: seeded.id, op: "rotate" })).toEqual({
			error:
				"telegram channel is disabled — rotate or reveal the hook from Programs in the app instead",
		});
		expect(programs.get(seeded.id)!.hookHash).toBe("old-hash");
		programs.close();
	});

	test("hook rotation DMs every operator, never the topic chat", async () => {
		const { tool, programs, sent } = toolFor(-100, 7, "https://g.ts.net", {
			operatorIds: [42, 7],
		});
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "hook",
			id: seeded.id,
			op: "rotate",
		})) as { hook: string; url_sent: boolean };
		expect(out).toEqual({ hook: "rotated", url_sent: true });
		expect(sent.map((s) => s.chatId)).toEqual([42, 7]);
	});

	test("all DMs failing on a rotation is an error — hook stays set, token unseen", async () => {
		const { tool, programs, sent } = toolFor(-100, 7, "https://g.ts.net", {
			operatorIds: [42, 7],
			sendError: "chat not found",
		});
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "hook",
			id: seeded.id,
			op: "rotate",
		})) as { error: string };
		expect(out.error).toContain("couldn't DM");
		expect(out.error).toContain("rotate");
		expect(programs.get(seeded.id)!.hookHash).not.toBeNull();
		expect(JSON.stringify(out)).not.toContain("/hook/");
		expect(sent).toEqual([]);
	});

	test("hook disable reduces authority — direct; on a cron-less program it refuses", async () => {
		const { tool, programs } = toolFor(-100, 7, "https://g.ts.net");
		const hooked = programs.create({
			name: "a",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const off = (await exec(tool, { action: "hook", id: hooked.id, op: "disable" })) as {
			program: { has_hook: boolean };
		};
		expect(off.program.has_hook).toBe(false);
		expect(programs.get(hooked.id)!.hookHash).toBeNull();

		const cronless = programs.create({
			name: "b",
			charter: "c",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const refused = (await exec(tool, { action: "hook", id: cronless.id, op: "disable" })) as {
			error: string;
		};
		expect(refused.error).toContain("at least one trigger");
		expect(programs.get(cronless.id)!.hookHash).toBe("h");
	});

	test("hook rotate needs publicUrl — unset is an error, no row change", async () => {
		const { tool, programs, sent } = toolFor(-100, 7);
		const seeded = programs.create({
			name: "ci",
			charter: "c",
			cron: "0 9 * * *",
			hookHash: "h",
			address: { chatId: -100, threadId: 7 },
		});
		const out = (await exec(tool, {
			action: "hook",
			id: seeded.id,
			op: "rotate",
		})) as { error: string };
		expect(out.error).toContain("publicUrl");
		expect(programs.get(seeded.id)!.hookHash).toBe("h");
		expect(sent).toEqual([]);
	});

	test("a failed approval post keeps the proposal pending with review guidance", async () => {
		const { tool, programs, approvals } = toolFor(-100, 7, undefined, {
			approvalError: "telegram down",
		});
		const out = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number; state: string }; error: string };
		expect(out.proposal.state).toBe("pending");
		expect(out.error).toContain(`proposal #${out.proposal.id}`);
		expect(out.error).toContain("review");
		expect(programs.list()).toEqual([]);
		expect(programs.proposals.pending().map((p) => p.id)).toEqual([out.proposal.id]);
		expect(approvals).toEqual([]);

		// Delivery recovered — review re-posts the SAME proposal.
		approvals.length = 0;
		const reposted = (await exec(tool, { action: "review", id: out.proposal.id })) as {
			proposal: { id: number };
			status: string;
		};
		expect(reposted.proposal.id).toBe(out.proposal.id);
		expect(reposted.status).toContain("pending");
		expect(approvals.map((p) => p.id)).toEqual([out.proposal.id]);
	});

	test("an aborted staging turn forwards the signal to the gate and reports review guidance", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const controller = new AbortController();
		const signals: Array<AbortSignal | undefined> = [];
		const tool = programTool({
			programs,
			chatId: -100,
			threadId: 7,
			publicUrl: () => undefined,
			sendPrivate: async () => {},
			requestApproval: async (_proposal, signal) => {
				signals.push(signal);
				controller.abort();
				if (signal?.aborted) {
					throw new Error("turn stopped before the approval card finished posting");
				}
			},
		});
		const out = (await (
			tool as unknown as {
				execute: (i: unknown, o?: { abortSignal?: AbortSignal }) => Promise<unknown>;
			}
		).execute(
			{ action: "create", name: "x", charter: "c", cron: "0 9 * * *" },
			{ abortSignal: controller.signal },
		)) as {
			proposal: { id: number; state: string };
			error: string;
		};
		// The gate saw the turn's own signal, fenced itself, and the tool
		// degraded to pending-proposal guidance instead of throwing.
		expect(signals).toHaveLength(1);
		expect(signals[0]).toBe(controller.signal);
		expect(out.proposal.state).toBe("pending");
		expect(out.error).toContain("review");
	});

	test("create defaults run mode by target and rejects fresh on Telegram", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const appTool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			requestApproval: async () => {},
		});
		const appCreated = (await exec(appTool, {
			action: "create",
			name: "app brief",
			charter: "brief",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		expect(grant(programs, appCreated.proposal)!.runMode).toBe("fresh");
		const appChat = (await exec(appTool, {
			action: "create",
			name: "reminder",
			charter: "remind",
			cron: "0 9 * * *",
			runIn: "chat",
		})) as { proposal: { id: number } };
		expect(grant(programs, appChat.proposal)!.runMode).toBe("chat");

		const telegram = toolFor();
		const dm = (await exec(telegram.tool, {
			action: "create",
			name: "dm brief",
			charter: "brief",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		expect(grant(telegram.programs, dm.proposal)!.runMode).toBe("chat");
		const rejected = (await exec(telegram.tool, {
			action: "create",
			name: "dm fresh",
			charter: "brief",
			cron: "0 9 * * *",
			runIn: "fresh",
		})) as { error: string };
		expect(rejected.error).toContain("fresh runs need an app target");
		expect(telegram.programs.list()).toHaveLength(1);
		programs.close();
		telegram.programs.close();
	});

	test("update runIn applies directly and Telegram refuses fresh", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const programs = openPrograms(join(dir, "goblin.sqlite"));
		const approvals: ProgramProposal[] = [];
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			requestApproval: async (proposal) => {
				approvals.push(proposal);
			},
		});
		const seeded = programs.create({
			name: "app",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
		});
		const out = (await exec(tool, {
			action: "update",
			id: seeded.id,
			runIn: "fresh",
		})) as { program: { run_in: string } };
		expect(out.program.run_in).toBe("fresh");
		expect(programs.get(seeded.id)!.runMode).toBe("fresh");
		expect(approvals).toEqual([]);
		const back = (await exec(tool, {
			action: "update",
			id: seeded.id,
			runIn: "chat",
		})) as { program: { run_in: string } };
		expect(back.program.run_in).toBe("chat");

		const telegram = toolFor();
		const dm = telegram.programs.create({
			name: "dm",
			charter: "c",
			cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const refused = (await exec(telegram.tool, {
			action: "update",
			id: dm.id,
			runIn: "fresh",
		})) as { error: string };
		expect(refused.error).toContain("fresh runs need an app target");
		expect(telegram.programs.get(dm.id)!.runMode).toBe("chat");
		programs.close();
		telegram.programs.close();
	});

	test("report stores an optional message and execution views carry conversation ids", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const path = join(dir, "goblin.sqlite");
		const store = openStore(path);
		const programs = openPrograms(path);
		const runChat = store.resolve(appAddress("run-1"), "/w");
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			ownsScheduledRun: () => true,
		});
		const program = programs.create({
			name: "check",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
			runMode: "fresh",
		});
		const now = new Date();
		const runId = programs.runs.start(program.id, now, now);
		programs.runs.attachConversation(runId, runChat.id);
		expect(
			await exec(tool, {
				action: "report",
				runId,
				outcome: "done",
				reason: "Checked",
				message: "All clear",
			}),
		).toEqual({ reported: "done", runId });
		expect(programs.runs.get(runId)).toMatchObject({
			outcome: "done",
			message: "All clear",
			conversationId: runChat.id,
		});
		const listed = (await exec(tool, { action: "list", id: program.id })) as {
			program: { run_in: string };
			scheduled_executions: Array<{ conversation_id: string | null }>;
		};
		expect(listed.program.run_in).toBe("fresh");
		expect(listed.scheduled_executions[0]!.conversation_id).toBe(runChat.id);
		programs.close();
		store.close();
	});

	test("report refuses a message when the run has no run chat", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const path = join(dir, "goblin.sqlite");
		const store = openStore(path);
		const programs = openPrograms(path);
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			ownsScheduledRun: () => true,
		});
		const program = programs.create({
			name: "check",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
			runMode: "chat",
		});
		const now = new Date();
		const runId = programs.runs.start(program.id, now, now);
		const refused = await exec(tool, {
			action: "report",
			runId,
			outcome: "blocked",
			reason: "Missing access",
			message: "Need the login",
		});
		expect(refused).toMatchObject({ error: expect.stringContaining("fresh runs only") });
		expect(programs.runs.get(runId)).toMatchObject({ outcome: null, message: null });
		expect(
			await exec(tool, { action: "report", runId, outcome: "blocked", reason: "Missing access" }),
		).toEqual({ reported: "blocked", runId });
		programs.close();
		store.close();
	});

	test("a report message between 1001 and 3999 characters is stored whole", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const path = join(dir, "goblin.sqlite");
		const store = openStore(path);
		const programs = openPrograms(path);
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			ownsScheduledRun: () => true,
		});
		const program = programs.create({
			name: "check",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
			runMode: "fresh",
		});
		const now = new Date();
		for (const [index, length] of [1001, 3999].entries()) {
			const runChat = store.resolve(appAddress(`run-limit-${index}`), "/w");
			const at = new Date(now.getTime() + index * 60_000);
			const runId = programs.runs.start(program.id, at, at);
			programs.runs.attachConversation(runId, runChat.id);
			const message = `a${"b".repeat(length - 2)}c`;
			expect(message).toHaveLength(length);
			expect(
				await exec(tool, {
					action: "report",
					runId,
					outcome: "done",
					reason: "Checked",
					message,
				}),
			).toEqual({ reported: "done", runId });
			expect(programs.runs.get(runId)).toMatchObject({ outcome: "done", message });
		}
		programs.close();
		store.close();
	});

	test("a message at the 4000-character limit is refused, then a shorter report is accepted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const path = join(dir, "goblin.sqlite");
		const store = openStore(path);
		const programs = openPrograms(path);
		const tool = programTool({
			programs,
			target: "app/chat-01",
			publicUrl: () => undefined,
			ownsScheduledRun: () => true,
		});
		const program = programs.create({
			name: "check",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
			runMode: "fresh",
		});
		const now = new Date();
		const runChat = store.resolve(appAddress("run-limit"), "/w");
		const runId = programs.runs.start(program.id, now, now);
		programs.runs.attachConversation(runId, runChat.id);
		for (const message of ["x".repeat(4000), `${"x".repeat(3999)} `, `\n${"x".repeat(3999)}`]) {
			const input = programInputSchema.parse({
				action: "report",
				runId,
				outcome: "done",
				reason: "Checked",
				message,
			});
			expect(await exec(tool, input)).toEqual({
				error:
					"The message reached the 4000-character limit and may be cut off. Nothing was recorded. Report again with a shorter, complete message.",
			});
			expect(programs.runs.get(runId)).toMatchObject({ outcome: null, message: null });
		}
		expect(
			programInputSchema.safeParse({ action: "report", runId, outcome: "done", reason: "Checked", message: " \n " }).success,
		).toBe(false);
		expect(
			await exec(tool, {
				action: "report",
				runId,
				outcome: "done",
				reason: "Checked",
				message: " All clear\n",
			}),
		).toEqual({ reported: "done", runId });
		expect(programs.runs.get(runId)).toMatchObject({ outcome: "done", message: "All clear" });
		programs.close();
		store.close();
	});

	test("a run chat cannot create programs but keeps other program actions", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-programtool-"));
		dirs.push(dir);
		const path = join(dir, "goblin.sqlite");
		const store = openStore(path);
		const programs = openPrograms(path);
		const runChat = store.resolve(appAddress("run-chat"), "/w");
		store.db.run("UPDATE conversations SET program_run_id = ? WHERE id = ?", [9, runChat.id]);
		expect(store.get(runChat.id)!.programRunId).toBe(9);
		const existing = programs.create({
			name: "check",
			charter: "c",
			cron: "0 9 * * *",
			address: { target: "app/chat-01" },
		});
		const approvals: ProgramProposal[] = [];
		const tool = programTool({
			programs,
			target: runChat.id,
			programRunId: store.get(runChat.id)!.programRunId,
			publicUrl: () => undefined,
			ownsScheduledRun: () => true,
			requestApproval: async (proposal) => {
				approvals.push(proposal);
			},
		});
		expect(
			await exec(tool, { action: "create", name: "new one", charter: "c", cron: "0 9 * * *" }),
		).toEqual({
			error: "Create programs from the operator's chat, not from a scheduled run's chat.",
		});
		expect(programs.proposals.list()).toEqual([]);
		expect(approvals).toEqual([]);
		const listed = (await exec(tool, { action: "list" })) as { programs: Array<{ id: number }> };
		expect(listed.programs.map((p) => p.id)).toEqual([existing.id]);
		const updated = (await exec(tool, { action: "update", id: existing.id, name: "renamed" })) as {
			program: { name: string };
		};
		expect(updated.program.name).toBe("renamed");
		const now = new Date();
		const runId = programs.runs.start(existing.id, now, now);
		expect(await exec(tool, { action: "report", runId, outcome: "done", reason: "Checked" })).toEqual({
			reported: "done",
			runId,
		});
		programs.close();
		store.close();
	});

	test("review on a decided proposal reports its state without reposting", async () => {
		const { tool, programs, approvals } = toolFor();
		const staged = (await exec(tool, {
			action: "create",
			name: "x",
			charter: "c",
			cron: "0 9 * * *",
		})) as { proposal: { id: number } };
		expect(programs.proposals.reject(staged.proposal.id, 42).kind).toBe("rejected");
		const out = (await exec(tool, { action: "review", id: staged.proposal.id })) as {
			proposal: { id: number; state: string };
			status: string;
		};
		expect(out.proposal.state).toBe("rejected");
		expect(out.status).toContain("rejected");
		expect(approvals).toHaveLength(1); // only the original post
	});
});

describe("program tool — what a marked chat may do and what it is told", () => {
	test("only a change that waits for approval is marked as such", () => {
		const { programs } = toolFor();
		const program = programs.create({
			name: "watch", charter: "c", cron: "0 9 * * *",
			address: { chatId: -100, threadId: 7 },
		});
		const inChat = (target: string) => (input: unknown) =>
			programTool({ programs, target, publicUrl: () => undefined }).policyContext?.(input);
		const app = inChat("app/main");
		const waits = { approvalOnly: true };
		expect(app({ action: "create", name: "n", charter: "c" })).toEqual(waits);
		expect(app({ action: "update", id: program.id, charter: "wider" })).toEqual(waits);
		expect(app({ action: "update", id: program.id, mailFilter: "from:bank" })).toEqual(waits);
		for (const direct of [{ name: "n2" }, { cron: "0 10 * * *" }, { maxLatenessMinutes: 5 }, { runIn: "fresh" }, { charter: "c" }]) {
			expect(app({ action: "update", id: program.id, ...direct })).toEqual({});
		}
		expect(app({ action: "toggle", id: program.id })).toEqual({});
		expect(inChat("dm:5")({ action: "create", name: "n", charter: "c" })).toEqual({});
	});

	test("a stopped turn cannot report, and a blocked report needs a reason", async () => {
		const { programs } = toolFor();
		const program = programs.create({ name: "check", charter: "check", cron: "0 9 * * *", address: { chatId: -100, threadId: 7 } });
		const now = new Date();
		const runId = programs.runs.start(program.id, now, now);
		const tool = programTool({ programs, publicUrl: () => undefined, ownsScheduledRun: () => true });
		const run = (input: unknown, abortSignal?: AbortSignal) =>
			tool.execute(programInputSchema.parse(input), { toolCallId: "t", ...(abortSignal === undefined ? {} : { abortSignal }) });
		expect(await run({ action: "report", runId, outcome: "done", reason: "ok" }, AbortSignal.abort())).toHaveProperty("error");
		expect(await run({ action: "report", runId, outcome: "blocked" })).toEqual({ error: "Give a brief reason for this outcome." });
		expect(programs.runs.get(runId)?.outcome ?? null).toBeNull();
	});

	test("views name the hook and local times, and a hook can be switched off without Telegram", async () => {
		const { programs, tool, approvals } = toolFor(-100, 7, "https://goblin.example.test");
		await exec(tool, { action: "create", name: "hooked", charter: "c", hook: true });
		const [proposal] = approvals;
		expect(proposal?.draft).toMatchObject({ hook: true });
		const program = grant(programs, proposal!, hookTokenHash("token"))!;
		programs.update(program.id, { cron: "0 9 * * *" });
		const listed = await exec(tool, { action: "list", id: program.id });
		expect(listed).toMatchObject({ program: { has_hook: true, next_run: localTime(programs.get(program.id)!.nextRun!) } });
		expect(await exec(tool, { action: "list", id: 999 })).toEqual({ error: "program not found" });
		const noTelegram = programTool({ programs, chatId: -100, publicUrl: () => undefined });
		expect(await exec(noTelegram, { action: "hook", id: program.id, op: "disable" })).toMatchObject({ program: { has_hook: false } });
	});
});
