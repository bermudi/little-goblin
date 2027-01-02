import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRunNotice } from "../program-alerts.ts";
import { openPrograms, type ProgramsStore } from "../programs.ts";
import { startProgramOps } from "../program-ops.ts";
import { hookTokenHash } from "../program-hook.ts";
import { setLogFile, setLogWriter } from "../log.ts";
import { setup } from "./app-testing.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
});

function wired(opts: { publicUrl?: string; postFails?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "goblin-app-programs-"));
	dirs.push(dir);
	const dbPath = join(dir, "programs.sqlite");
	const programs = openPrograms(dbPath);
	const posted: number[] = [];
	const ops = startProgramOps({
		programs,
		publicUrl: () => opts.publicUrl,
		requestApproval: async (proposal) => {
			if (opts.postFails === true) throw new Error("chat is gone");
			posted.push(proposal.id);
		},
	});
	const { http, call } = setup({ programOps: ops, operator: { programs } });
	return { http, call, programs, posted, dbPath };
}

const patch = (call: ReturnType<typeof setup>["call"], id: number, body: unknown) =>
	call(`/api/app/programs/${id}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

function seed(programs: ProgramsStore, hook = false) {
	return programs.create({
		name: "reports",
		charter: "send reports",
		cron: "0 9 * * 1",
		...(hook ? { hookHash: "old-hook" } : {}),
		address: { target: "app/chat-01" },
	});
}

describe("app program operations", () => {
	test("a field that is too long is named in plain words", async () => {
		const { http, call, programs } = wired();
		try {
			const program = seed(programs);
			const said = async (body: unknown) => {
				const res = await patch(call, program.id, body);
				expect(res.status).toBe(422);
				return ((await res.json()) as { error: string }).error;
			};
			expect(await said({ name: "n".repeat(101) })).toBe("A program name can be at most 100 characters.");
			expect(await said({ charter: "c".repeat(20_001) })).toBe("Instructions can be at most 20,000 characters.");
			expect(await said({ mailFilter: "m".repeat(501) })).toBe("A mail filter can be at most 500 characters.");
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("a lateness limit without a schedule is refused in the form's words", async () => {
		const { http, call, programs } = wired();
		try {
			const program = seed(programs, true);
			const res = await patch(call, program.id, { cron: null, maxLatenessMinutes: 30 });
			expect(res.status).toBe(422);
			expect(((await res.json()) as { message: string }).message)
				.toBe("max lateness needs a cron schedule — clear max lateness too");
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("acting on a program deleted elsewhere says it was deleted", async () => {
		const { http, call, programs } = wired();
		try {
			for (const res of [
				await patch(call, 99, { name: "x" }),
				await call("/api/app/programs/99/toggle", { method: "POST" }),
				await call("/api/app/programs/99", { method: "DELETE" }),
			]) {
				expect(res.status).toBe(404);
				expect(await res.json()).toEqual({ status: "error", message: "That program was already deleted." });
			}
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("safe edits, toggle and delete apply directly against the live row", async () => {
		const { http, call, programs, posted } = wired();
		try {
			const program = seed(programs);
			const renamed = await patch(call, program.id, { name: "weekly reports" });
			expect(renamed.status).toBe(200);
			expect(programs.get(program.id)).toMatchObject({ name: "weekly reports" });
			expect(posted).toEqual([]);

			const toggled = await call(`/api/app/programs/${program.id}/toggle`, { method: "POST" });
			expect(toggled.status).toBe(200);
			expect(programs.get(program.id)?.enabled).toBe(false);

			const deleted = await call(`/api/app/programs/${program.id}`, { method: "DELETE" });
			expect(deleted.status).toBe(200);
			expect(programs.get(program.id)).toBeNull();
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("an edit whose card could not be posted tells the person where to approve it", async () => {
		const { http, call, programs } = wired({ postFails: true });
		try {
			const program = seed(programs);
			const res = await patch(call, program.id, { charter: "send broader reports" });
			const body = (await res.json()) as { message: string; proposalId: number };
			expect(body.message).toBe(
				`proposal #${body.proposalId} is waiting for your approval — its card could not be posted in the chat. Nothing changes until you approve it under Pending approvals.`,
			);
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("rotating a webhook without publicUrl says where it can be set", async () => {
		const { http, call, programs } = wired();
		try {
			const program = seed(programs, true);
			const res = await call(`/api/app/programs/${program.id}/hook`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ op: "rotate" }),
			});
			expect(await res.json()).toMatchObject({
				message: "publicUrl is not set — add it to goblin.json5 and restart Goblin first",
			});
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("a grant-shaped edit stages one pending proposal at the program's own target", async () => {
		const { http, call, programs, posted } = wired();
		try {
			const program = seed(programs);
			const res = await patch(call, program.id, {
				name: "renamed",
				charter: "send broader reports",
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { status: string; proposalId: number };
			expect(body.status).toBe("proposal");
			const proposal = programs.proposals.get(body.proposalId);
			expect(proposal).toMatchObject({
				targetId: program.id,
				target: "app/chat-01",
				state: "pending",
				patch: { name: "renamed", charter: "send broader reports" },
			});
			expect(programs.get(program.id)?.charter).toBe("send reports");
			expect(posted).toEqual([body.proposalId]);
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("hook enable stages; hook rotate returns the URL once and only stores its hash", async () => {
		const { http, call, programs, posted } = wired({ publicUrl: "https://goblin.example" });
		try {
			const program = seed(programs);
			const enable = await call(`/api/app/programs/${program.id}/hook`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ op: "enable" }),
			});
			expect(enable.status).toBe(200);
			const staged = (await enable.json()) as { status: string; proposalId: number };
			expect(staged.status).toBe("proposal");
			expect(posted).toEqual([staged.proposalId]);
			const approved = programs.proposals.approve(staged.proposalId, "app", {
				hookHash: "granted-hook",
			});
			expect(approved.kind).toBe("activated");

			const lines: string[] = [];
			setLogWriter((_path, line) => void lines.push(line));
			setLogFile("capture");
			const rotated = await call(`/api/app/programs/${program.id}/hook`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ op: "rotate" }),
			}).finally(() => {
				setLogFile(null);
				setLogWriter(null);
			});
			expect(rotated.status).toBe(200);
			const body = (await rotated.json()) as { status: string; hookUrl?: string };
			expect(body.status).toBe("rotated");
			expect(body.hookUrl).toMatch(/^https:\/\/goblin\.example\/hook\//);
			const token = body.hookUrl!.split("/hook/")[1]!;
			expect(programs.get(program.id)?.hookHash).toBe(hookTokenHash(token));
			const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(logged.filter(({ msg }) => msg === "program hook rotated")).toEqual([
				expect.objectContaining({ level: "info", program: program.id }),
			]);
			expect(lines.join("")).not.toContain(token);
			expect(lines.join("")).not.toContain(hookTokenHash(token));
			const detail = await call(`/api/app/programs/${program.id}`);
			expect(JSON.stringify(await detail.json())).not.toContain(token);
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("the app programs list carries the newest five executions with reported outcomes", async () => {
		const { http, call, programs, dbPath } = wired();
		try {
			const program = seed(programs);
			const base = Date.parse("2026-12-20T09:00:00.000Z");
			const ids: number[] = [];
			for (let i = 0; i < 7; i += 1) {
				const at = new Date(base + i * 60_000);
				const id = programs.runs.start(program.id, at, at);
				ids.push(id);
				const reportedAt = new Date(at.getTime() + 1_000);
				const finishedAt = new Date(at.getTime() + 5_000);
				if (i === 2) {
					programs.runs.report(id, "done", "sent the report", reportedAt);
					programs.runs.finish(id, "turn_completed", finishedAt);
				} else if (i === 3) {
					programs.runs.report(id, "needs_operator", "needs a login", reportedAt, "private run detail");
					programs.runs.finish(id, "turn_completed", finishedAt);
				} else if (i === 4) {
					programs.runs.finish(id, "turn_completed", finishedAt);
				} else if (i === 5) {
					programs.runs.finish(id, "skipped_late", finishedAt);
				} else if (i === 6) {
					programs.runs.finish(id, "turn_failed", finishedAt);
				}
			}
			const db = new Database(dbPath);
			try {
				recordRunNotice(db, ids[3]!, "app/notice-chat", "notice-message");
			} finally {
				db.close();
			}
			const res = await call("/api/app/programs");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				programs: Array<{
					id: number;
					recentRuns: Array<{
						id: number;
						scheduledFor: string;
						startedAt: string;
						updatedAt: string;
						status: string;
						outcome: string | null;
						reason: string | null;
						conversationId: string | null;
						notice: { conversationId: string; messageId: string } | null;
					}>;
				}>;
			};
			const runs = body.programs[0]!.recentRuns;
			expect(runs.map((run) => run.id)).toEqual(ids.slice(2).reverse());
			expect(runs[0]).toEqual({
				id: ids[6]!,
				scheduledFor: new Date(base + 6 * 60_000).toISOString(),
				startedAt: new Date(base + 6 * 60_000).toISOString(),
				updatedAt: new Date(base + 6 * 60_000 + 5_000).toISOString(),
				status: "turn_failed",
				outcome: null,
				reason: null,
				conversationId: null,
				notice: null,
			});
			expect(runs[2]).toMatchObject({
				status: "turn_completed",
				outcome: null,
				reason: null,
			});
			expect(runs[3]).toMatchObject({
				status: "turn_completed",
				outcome: "needs_operator",
				reason: "needs a login",
				notice: { conversationId: "app/notice-chat", messageId: "notice-message" },
			});
			expect(runs[3]).not.toHaveProperty("message");
			for (const run of runs) expect(run).not.toHaveProperty("message");
			expect(runs[4]).toMatchObject({
				status: "turn_completed",
				outcome: "done",
				reason: "sent the report",
			});
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("the run mode switches directly and fresh on Telegram is refused", async () => {
		const { http, call, programs, posted } = wired();
		try {
			const program = seed(programs);
			expect(program.runMode).toBe("chat");
			const fresh = await patch(call, program.id, { runMode: "fresh" });
			expect(fresh.status).toBe(200);
			expect((await fresh.json()) as { status: string }).toMatchObject({ status: "updated" });
			expect(programs.get(program.id)?.runMode).toBe("fresh");
			expect(posted).toEqual([]);
			const chat = await patch(call, program.id, { runMode: "chat" });
			expect(chat.status).toBe(200);
			expect(programs.get(program.id)?.runMode).toBe("chat");

			const telegram = programs.create({
				name: "dm reminder",
				charter: "remind me",
				cron: "0 9 * * *",
				address: { chatId: -100, threadId: 7 },
			});
			const refused = await patch(call, telegram.id, { runMode: "fresh" });
			expect(refused.status).toBe(422);
			const refusedBody = (await refused.json()) as { status: string; message: string };
			expect(refusedBody.status).toBe("error");
			expect(refusedBody.message).toContain("fresh runs need an app target");
			expect(programs.get(telegram.id)?.runMode).toBe("chat");
			expect(posted).toEqual([]);
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("missing program operation wiring answers 503", async () => {
		const { http, call } = setup();
		try {
			const res = await call("/api/app/programs/1/toggle", { method: "POST" });
			expect(res.status).toBe(503);
		} finally {
			http.stop();
		}
	});
});

describe("app program answers", () => {
	test("a short bad schedule is refused in words about the schedule", async () => {
		const { http, call, programs } = wired();
		try {
			const program = seed(programs);
			const response = await patch(call, program.id, { cron: "8am" });
			expect(response.status).toBe(422);
			expect(((await response.json()) as { message?: string }).message).toContain('invalid cron "8am"');
			expect(programs.get(program.id)?.cron).toBe("0 9 * * 1");
		} finally {
			http.stop();
			programs.close();
		}
	});

	test("an unknown program is a 404, a stray field is refused, and a webhook shows as on", async () => {
		const { http, call, programs } = wired();
		try {
			const program = seed(programs, true);
			expect((await call("/api/app/programs/999")).status).toBe(404);
			expect((await patch(call, 999, { name: "x" })).status).toBe(404);
			expect((await patch(call, program.id, { name: "x", enabled: false })).status).toBe(422);
			expect(programs.get(program.id)?.name).toBe("reports");
			const view = (await (await call(`/api/app/programs/${program.id}`)).json()) as { hasHook: boolean };
			expect(view.hasHook).toBe(true);
		} finally {
			http.stop();
			programs.close();
		}
	});
});
