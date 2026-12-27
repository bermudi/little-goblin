import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import {
	callsTo,
	RESULT_TOOLS,
	resultChat,
	type ResultToolName,
	ROUTES,
	says,
	writeFrame,
} from "./test-helpers/tool-result-rig.ts";
import { tmpDb, tmpDir } from "./testkit.ts";
import { TOOL_RESULTS } from "./tool-results.ts";

function expectExtends(next: unknown[], previous: unknown[]): void {
	expect(JSON.stringify(next.slice(0, previous.length), null, 1)).toBe(JSON.stringify(previous, null, 1));
}

const allBut = (name: ResultToolName) => RESULT_TOOLS.filter((other) => other !== name);

describe("a tool result keeps its rendering", () => {
	for (const route of ROUTES) {
		for (const name of RESULT_TOOLS) {
			test(`${name} on the ${route} route, when the tool is turned off and on again`, async () => {
				const store = openStore(tmpDb("goblin-tool-results-"));
				const chat = resultChat(store, route, tmpDir("goblin-tool-results-"));
				try {
					const first = await chat.turn("one", RESULT_TOOLS, callsTo([name], "a"), says("done"));
					const off = await chat.turn("two", allBut(name), says("still here"));
					expectExtends(off.first, first.last);
					const on = await chat.turn("three", RESULT_TOOLS, says("back"));
					expectExtends(on.first, off.last);
				} finally {
					await chat.shutdown();
					store.close();
				}
			});
		}
	}

	for (const name of RESULT_TOOLS) {
		test(`a refused ${name} call reads the same on the next turn, off or on`, async () => {
			const store = openStore(tmpDb("goblin-tool-refusal-"));
			const chat = resultChat(store, "resend", tmpDir("goblin-tool-refusal-"));
			try {
				await chat.turn("one", RESULT_TOOLS, says("hello"));
				const refused = await chat.turn("two", allBut(name), callsTo([name], "b"), says("it is off"));
				expect(JSON.stringify(refused.last)).toContain(`${name} is turned off.`);
				const off = await chat.turn("three", allBut(name), says("still off"));
				expectExtends(off.first, refused.last);
				const on = await chat.turn("four", RESULT_TOOLS, says("on"));
				expectExtends(on.first, off.last);
			} finally {
				await chat.shutdown();
				store.close();
			}
		});
	}

	test("a frame goes as text to another model that takes no images", async () => {
		const store = openStore(tmpDb("goblin-tool-frame-"));
		let step = {};
		const chat = resultChat(store, "plain", tmpDir("goblin-tool-frame-"), { step: () => step });
		try {
			const first = await chat.turn("one", RESULT_TOOLS, callsTo(["screenshot"], "a"), says("done"));
			expect(JSON.stringify(first.last)).toContain("image/png");
			step = { inputModalities: new Set(["text"]) };
			const same = await chat.turn("two", allBut("screenshot"), says("same model"));
			expectExtends(same.first, first.last);
			step = { ...step, label: "fake/text-only" };
			const other = await chat.turn("three", allBut("screenshot"), says("other model"));
			expect(JSON.stringify(other.first)).not.toContain("image/png");
			expect(JSON.stringify(other.first)).toContain("obs-1");
		} finally {
			await chat.shutdown();
			store.close();
		}
	});
});

const savedChatSchema = z.object({
	events: z.array(
		z.object({
			seq: z.number(),
			role: z.string(),
			data: z.string(),
			anchor_seq: z.number().nullable(),
			created_at: z.string(),
		}),
	),
	lastTurnTools: z.string(),
	prompt: z.string(),
});
const savedSchema = z.object({ mounted: savedChatSchema, unmounted: savedChatSchema });

function openSaved(which: keyof z.infer<typeof savedSchema>) {
	const dir = tmpDir("goblin-tool-results-saved-");
	writeFrame(dir);
	const text = readFileSync(new URL("fixtures/tool-results-legacy.json", import.meta.url), "utf8");
	const saved = savedSchema.parse(JSON.parse(text.replaceAll("@@DIR@@", dir)))[which];
	const path = tmpDb("goblin-tool-results-saved-");
	const old = openStore(path);
	const conv = old.resolve({ kind: "dm", chatId: 1 }, "/w");
	for (const e of saved.events) {
		old.db.run(
			"INSERT INTO events (conversation_id, seq, role, data, anchor_seq, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			[conv.id, e.seq, e.role, e.data, e.anchor_seq, e.created_at],
		);
	}
	old.saveLastTurnTools(conv.id, conv.epoch, saved.lastTurnTools);
	old.db.run("DROP TABLE raw_tool_results");
	old.close();
	return { store: openStore(path), conv, dir, prompt: JSON.parse(saved.prompt) as unknown[] };
}

describe("history saved by an earlier release", () => {
	for (const which of ["mounted", "unmounted"] as const) {
		for (const next of [RESULT_TOOLS, []]) {
			test(`last sent with the tools ${which}, next turn with ${next.length} of them`, async () => {
				const { store, dir, prompt } = openSaved(which);
				const chat = resultChat(store, "plain", dir);
				try {
					const turn = await chat.turn("next", next, says("ok"));
					expectExtends(turn.first, prompt);
					const later = await chat.turn("later", RESULT_TOOLS, callsTo(RESULT_TOOLS, "new"), says("ok"));
					expectExtends(later.first, turn.last);
					const off = await chat.turn("off", [], says("ok"));
					expectExtends(off.first, later.last);
				} finally {
					await chat.shutdown();
					store.close();
				}
			});
		}
	}

	test("a branch keeps the old rendering for copied results only", () => {
		const { store, conv } = openSaved("unmounted");
		try {
			const whole = store.forkToApp(conv.id, "whole", "/w", "copy");
			expect(store.rawToolResults(whole.id)).toEqual(new Map(RESULT_TOOLS.map((name) => [name, 2])));
			const cut = store.forkToApp(conv.id, "cut", "/w", "copy", undefined, { throughSeq: 1 });
			const newest = store.historyEntries(cut.id).at(-1)!.seq;
			for (const throughSeq of store.rawToolResults(cut.id).values()) {
				expect(throughSeq).toBeLessThanOrEqual(newest);
			}
		} finally {
			store.close();
		}
	});
});

test("every tool that shapes its own result is in the result registry", async () => {
	const interfaces = new Set(["tool.ts", "turn/ai-sdk-tools.ts", "agent/claude-code/tools.ts", "turn/prefix-summary.ts"]);
	const registered: string[] = [];
	const unregistered: string[] = [];
	for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: import.meta.dir })) {
		if (/\.test\.ts$|^test/.test(file) || interfaces.has(file)) continue;
		const source = readFileSync(join(import.meta.dir, file), "utf8");
		const code = source.replaceAll(/^\s*\/\/.*$/gm, "");
		for (const [line] of code.matchAll(/^.*toModelOutput.*$/gm)) {
			const name = /^\s*toModelOutput: TOOL_RESULTS\.(\w+),$/.exec(line)?.[1];
			if (name === undefined) unregistered.push(`${file}: ${line.trim()}`);
			else registered.push(name);
		}
	}
	expect(unregistered).toEqual([]);
	expect(registered.sort()).toEqual(Object.keys(TOOL_RESULTS).sort());
	expect(Object.keys(TOOL_RESULTS).sort()).toEqual([...RESULT_TOOLS]);
});
