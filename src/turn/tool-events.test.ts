import { describe, expect, test } from "bun:test";
import { openToolEvents, noteToolError, noteToolInput, noteToolOutput } from "./tool-events.ts";

describe("nested bash command records", () => {
	test("expands recorded command calls and ignores a bash output without records", () => {
		const state = openToolEvents({ toolCalls: [], digest: [] });
		const deps = {
			convId: "c1",
			evidence: { calls: 10, argChars: 200, outChars: 300 },
			skillWatch: undefined,
			onCompleted: () => {},
		};
		noteToolInput(state, { convId: "c1", evidence: deps.evidence }, "b1", "bash", { command: "goblin note list" });
		noteToolOutput(state, deps, "b1", {
			exit_code: 0,
			output: "{}",
			calls: [{ tool: "note", args: '{"action":"list"}', ok: true, result: "notes" }],
		});
		expect(state.toolCalls).toEqual(["bash", "bash.note"]);
		expect(state.digestRing.map((row) => row.id)).toEqual(["b1", "b1/1"]);
		expect(state.digestRing[1]!.entry).toMatchObject({
			tool: "bash.note",
			args: '{"action":"list"}',
			result: "notes",
			ok: true,
		});

		const clean = openToolEvents({ toolCalls: [], digest: [] });
		noteToolInput(clean, { convId: "c1", evidence: deps.evidence }, "b2", "bash", { command: "echo hello" });
		noteToolOutput(clean, deps, "b2", { exit_code: 0, output: "hello" });
		expect(clean.toolCalls).toEqual(["bash"]);
	});
});

describe("the record of tool calls the reviewer reads", () => {
	const evidence = { calls: 3, argChars: 200, outChars: 300 };

	test("holds only the newest calls, nested ones included", () => {
		const state = openToolEvents({ toolCalls: [], digest: [] });
		const deps = { convId: "c1", evidence, onCompleted: () => {} };
		for (const id of ["a", "b", "c", "d"]) noteToolInput(state, deps, id, "probe", {});
		expect(state.digestRing.map((row) => row.id)).toEqual(["b", "c", "d"]);
		noteToolInput(state, deps, "e", "bash", { command: "goblin note list" });
		noteToolOutput(state, deps, "e", {
			calls: [1, 2].map(() => ({ tool: "note", args: "{}", ok: true, result: "x" })),
		});
		expect(state.digestRing.map((row) => row.id)).toEqual(["e", "e/1", "e/2"]);
	});

	test("marks a call that failed, however it failed, and reports it", () => {
		const state = openToolEvents({ toolCalls: [], digest: [] });
		const completed: [string, boolean][] = [];
		const deps = {
			convId: "c1",
			evidence,
			onCompleted: (tool: string, _input: unknown, _result: unknown, failed: boolean) => {
				completed.push([tool, failed]);
			},
		};
		noteToolInput(state, deps, "ran", "bash", { command: "false" });
		noteToolOutput(state, deps, "ran", { exit_code: 1, output: "no" });
		noteToolInput(state, deps, "threw", "probe", {});
		noteToolError(state, deps, "threw", "it broke");
		expect(state.digestRing.map((row) => row.entry.ok)).toEqual([false, false]);
		expect(completed).toEqual([["bash", false], ["probe", true]]);
	});
});
