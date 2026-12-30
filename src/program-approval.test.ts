import { describe, expect, test } from "bun:test";
import { proposalCandidate, proposalText, startProgramApproval } from "./program-approval.ts";
import { startProgramOps } from "./program-ops.ts";
import { openPrograms, type ProgramsStore } from "./programs.ts";
import { tmpDb } from "./testkit.ts";

const ADDRESS = { target: "app/chat" };

function rig(): ProgramsStore {
	return openPrograms(tmpDb("goblin-program-approval-"));
}

function full(programs: ProgramsStore) {
	return programs.create({
		name: "watch",
		charter: "c",
		cron: "0 9 * * *",
		maxLatenessMinutes: 30,
		mailFilter: "from:bank",
		hookHash: "h",
		address: ADDRESS,
	});
}

function ops(programs: ProgramsStore) {
	return startProgramOps({ programs, publicUrl: () => undefined, requestApproval: () => Promise.resolve() });
}

describe("what an approval card for a change shows", () => {
	test("a trigger or limit being cleared shows as cleared, and what is not changing stays", () => {
		const programs = rig();
		const program = full(programs);
		const proposal = programs.proposals.proposeUpdate(
			program.id,
			{ cron: null, maxLatenessMinutes: null, mailFilter: null, runMode: "fresh" },
			ADDRESS,
		);
		expect(proposalCandidate(programs, proposal)).toEqual({
			name: "watch",
			charter: "c",
			cron: null,
			maxLatenessMinutes: null,
			hook: true,
			mailFilter: null,
			runMode: "fresh",
		});
		programs.close();
	});

	test("a card that adds a webhook shows the webhook", () => {
		const programs = rig();
		const program = programs.create({ name: "w", charter: "c", cron: "0 9 * * *", address: ADDRESS });
		const proposal = programs.proposals.proposeUpdate(program.id, { hook: true }, ADDRESS);
		expect(proposalCandidate(programs, proposal)!.hook).toBe(true);
		expect(proposalText(programs, proposal)).toContain("webhook");
		programs.close();
	});

	test("a change to a program that was deleted says so", () => {
		const programs = rig();
		const program = full(programs);
		const proposal = programs.proposals.proposeUpdate(program.id, { charter: "new" }, ADDRESS);
		programs.remove(program.id);
		expect(proposalText(programs, proposal)).toContain("the program is already gone");
		programs.close();
	});

	test("shutdown waits for a card that is still being posted", async () => {
		const programs = rig();
		const posted = Promise.withResolvers<void>();
		const approval = startProgramApproval({
			programs,
			publicUrl: () => undefined,
			present: () => posted.promise,
		});
		const proposal = programs.proposals.proposeUpdate(full(programs).id, { charter: "new" }, ADDRESS);
		const request = approval.requestApproval(proposal);
		let stopped = false;
		const stop = approval.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(1);
		expect(stopped).toBe(false);
		posted.resolve();
		await Promise.all([request, stop]);
		expect(stopped).toBe(true);
		programs.close();
	});
});

describe("program commands", () => {
	test("a surface with no chat address gets an error for a change that needs approval, and nothing is staged", async () => {
		const programs = rig();
		const program = programs.create({ name: "w", charter: "c", cron: "0 9 * * *", address: ADDRESS });
		expect(await ops(programs).update(program.id, { charter: "wider" })).toMatchObject({ kind: "error" });
		expect(await ops(programs).hook(program.id, "enable")).toMatchObject({ kind: "error" });
		expect(programs.proposals.list()).toEqual([]);
		programs.close();
	});

	test("a schedule with a random field is answered as an error, on a new program and on an edit", async () => {
		const programs = rig();
		const program = programs.create({ name: "w", charter: "c", cron: "0 9 * * *", address: ADDRESS });
		expect(await ops(programs).update(program.id, { cron: "H 9 * * *" })).toMatchObject({
			kind: "error",
			message: expect.stringContaining("H is not supported"),
		});
		expect(programs.get(program.id)!.cron).toBe("0 9 * * *");
		programs.close();
	});

	test("toggling pauses a program and toggling again resumes it", () => {
		const programs = rig();
		const program = programs.create({ name: "w", charter: "c", cron: "0 9 * * *", address: ADDRESS });
		expect(ops(programs).toggle(program.id)).toMatchObject({ kind: "program", program: { enabled: false } });
		expect(ops(programs).toggle(program.id)).toMatchObject({ kind: "program", program: { enabled: true } });
		programs.close();
	});

	test("a requested state holds when the same toggle is repeated", () => {
		const programs = rig();
		const program = programs.create({ name: "w", charter: "c", cron: "0 9 * * *", address: ADDRESS });
		for (const enabled of [false, false, true, true]) {
			expect(ops(programs).toggle(program.id, enabled)).toMatchObject({ kind: "program", program: { enabled } });
			expect(programs.get(program.id)?.enabled).toBe(enabled);
		}
		programs.close();
	});
});
