import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import type { ConversationStore } from "./conversation.ts";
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
import { openWindowCapture } from "./window-capture.ts";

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

const branchesSchema = z.object({
	tables: z.record(z.string(), z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))),
	prompts: z.record(z.string(), z.string()),
});

function savedBranches(change: (old: ConversationStore) => void) {
	const dir = tmpDir("goblin-tool-results-branches-");
	writeFrame(dir);
	const text = readFileSync(new URL("fixtures/tool-results-legacy-branches.json", import.meta.url), "utf8");
	const { tables, prompts } = branchesSchema.parse(JSON.parse(text.replaceAll("@@DIR@@", dir)));
	const path = tmpDb("goblin-tool-results-branches-");
	const old = openStore(path);
	for (const table of ["conversations", "events", "last_turn_tools"]) {
		for (const row of tables[table] ?? []) {
			const columns = Object.keys(row);
			old.db.run(
				`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				Object.values(row),
			);
		}
	}
	change(old);
	old.db.run("DROP TABLE raw_tool_results");
	old.close();
	return { path, dir, prompts };
}

const emptySegments = () => ({
	identity: 0, environment: 0, project: 0, agentsMd: 0, userMd: 0, skills: 0, toolDefs: 0, history: 0, toolResults: 0,
});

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

	for (const branch of ["app/tools-on", "app/tools-off", "app/branch-of-branch", "app/two-on"]) {
		for (const parent of ["kept", "deleted"]) {
			test(`${branch}, its parent ${parent}, keeps what the parent last sent at the branch point`, async () => {
				for (const next of [RESULT_TOOLS, []]) {
					const { path, dir, prompts } = savedBranches((old) => {
						if (parent === "deleted") old.deleteConversation("dm:1");
					});
					const store = openStore(path);
					const chat = resultChat(store, "plain", dir, { conversation: branch });
					try {
						const turn = await chat.turn("next", next, says("ok"));
						expectExtends(turn.first, JSON.parse(prompts[branch]!) as unknown[]);
					} finally {
						await chat.shutdown();
						store.close();
					}
				}
			});
		}
	}

	for (const [known, sent, next] of [
		["its last captured window", "app/tools-off", RESULT_TOOLS],
		["its last captured window", "app/tools-off", []],
		["its last captured window", "app/tools-on", []],
		["nothing, so its tools count as on", "app/tools-on", []],
		["nothing, so its tools count as on", "app/tools-on", RESULT_TOOLS],
	] as const) {
		test(`a chat older than both tool records is read from ${known} (${sent}, next ${next.length})`, async () => {
			const { path, dir, prompts } = savedBranches((old) => {
				old.db.run("DELETE FROM last_turn_tools");
				old.db.run(`UPDATE events SET data = json_remove(data, '$.message.parts[0]')
					WHERE json_extract(data, '$.message.parts[0].type') = 'data-tools'`);
				if (known === "its last captured window") {
					openWindowCapture(old.db).record(sent, {
						model: "fake/fake-1",
						step: 0,
						recallVersion: 0,
						capture: {
							v: 1,
							system: "test",
							tools: (sent === "app/tools-on" ? RESULT_TOOLS : []).map((name) => ({
								name,
								description: name,
								parameters: {},
							})),
							messages: [],
							segments: emptySegments(),
						},
					});
				}
			});
			const store = openStore(path);
			const chat = resultChat(store, "plain", dir, { conversation: sent });
			try {
				const turn = await chat.turn("next", next, says("ok"));
				expectExtends(turn.first, JSON.parse(prompts[sent]!) as unknown[]);
			} finally {
				await chat.shutdown();
				store.close();
			}
		});
	}

	test("one unreadable tool record does not stop the database from opening", () => {
		const { path } = savedBranches((old) => {
			old.db.run(`UPDATE events SET data = replace(data, '"removed":', '"lost":') WHERE conversation_id = 'app/tools-off'`);
			old.db.run("INSERT INTO context_windows VALUES ('app/tools-off', 1, 'm', 0, x'00')");
		});
		const store = openStore(path);
		try {
			expect(store.rawToolResults("app/tools-off").size).toBe(0);
			expect(store.rawToolResults("app/branch-of-branch").size).toBe(4);
		} finally {
			store.close();
		}
	});

	test("a branch keeps the old rendering for copied results only", () => {
		const { store, conv } = openSaved("unmounted");
		try {
			const whole = store.forkToApp(conv.id, "whole", "/w", "copy");
			expect(store.rawToolResults(whole.id)).toEqual(
				new Map(
					RESULT_TOOLS.filter((name) => name !== "hand_screen").map((name) => [name, 2]),
				),
			);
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
	const interfaces = new Set(["tool.ts", "turn/ai-sdk-tools.ts", "agent/claude-code/tools.ts", "agent/tool-handlers.ts", "turn/prefix-summary.ts"]);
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
