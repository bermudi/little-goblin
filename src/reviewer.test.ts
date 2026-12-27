import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { scriptedModel } from "./testkit/fake-model.ts";
import { openStore, type ConversationStore } from "./conversation.ts";
import { System1Error } from "./system1.ts";
import { SkillSources } from "./skill-provenance.ts";
import { defineTool } from "./tool.ts";
import { z } from "zod";
import { setLogFile } from "./log.ts";
import {
	summarize,
	toolOk,
	type CompletedTurn,
	type EvidenceLimits,
	type PriorTurnContext,
	type ToolCallDigest,
} from "./reviewer-evidence.ts";
import { buildGateState } from "./reviewer-gate.ts";
import { confineTools, reviewTools, stagingRoot } from "./reviewer-staging.ts";
import { Reviewer, type ReviewerDeps } from "./reviewer.ts";
import { deferred, tmpDir, waitUntil } from "./testkit.ts";

afterEach(() => {
	setLogFile(null);
});

// Fake skills-ref: records its argv + cwd, exits the planted code.
function fakeSkillsRef(dir: string, code: number, failSkill?: string): string {
	const bin = join(dir, "skills-ref");
	writeFileSync(
		bin,
		`#!/bin/sh\necho "$PWD $@" >> "$(dirname "$0")/calls"\n${failSkill === undefined ? "" : `case "$@" in *${failSkill}*) exit 1;; esac\n`}exit ${code}\n`,
	);
	chmodSync(bin, 0o755);
	return bin;
}
function skillsRefCalls(dir: string): string[] {
	try {
		return readFileSync(join(dir, "calls"), "utf8")
			.trim()
			.split("\n")
			.filter((l) => l !== "");
	} catch {
		return [];
	}
}

// Fake the review model at the edge: scripted doGenerate steps — tool
// calls, then text. generateText drives it like any provider. The
// optional hook runs before each step (tests park a review mid-flight);
// `prompts`, when passed, records every serialized prompt for payload
// assertions.
function fakeReviewModel(
	script: { text?: string; calls?: { name: string; input: unknown }[]; error?: string }[],
	beforeStep?: () => Promise<void>,
	prompts?: string[],
): LanguageModel {
	let call = 0;
	return scriptedModel([], {
		modelId: "fake-review",
		onGenerate: async (options, step) => {
			if (options.abortSignal?.aborted) {
				throw new Error("aborted before provider call");
			}
			if (beforeStep !== undefined) await beforeStep();
			if (prompts !== undefined) {
				prompts.push(JSON.stringify(options.prompt ?? null));
			}
			const s = script[Math.min(step, script.length - 1)]!;
			if (s.error !== undefined) throw new Error(s.error);
			const content: LanguageModelV4GenerateResult["content"] = [];
			if (s.text !== undefined) content.push({ type: "text", text: s.text });
			for (const c of s.calls ?? []) {
				content.push({
					type: "tool-call",
					toolCallId: `call-${++call}`,
					toolName: c.name,
					input: JSON.stringify(c.input),
				});
			}
			return {
				content,
				finishReason:
					(s.calls?.length ?? 0) > 0
						? { unified: "tool-calls", raw: undefined }
						: { unified: "stop", raw: undefined },
				usage: {
					inputTokens: {
						total: 10,
						noCache: undefined,
						cacheRead: undefined,
						cacheWrite: undefined,
					},
					outputTokens: { total: 5, text: undefined, reasoning: undefined },
				},
				warnings: [],
			};
		},
	}).model;
}

const SKILL_MD = (name: string, extra = "") =>
	`---\nname: ${name}\ndescription: test skill\n---\n\n# ${name}\n${extra}\n`;

const EVIDENCE: EvidenceLimits = { calls: 8, argChars: 300, outChars: 300 };

interface Harness {
	store: ConversationStore;
	convId: string;
	workspace: string;
	skills: string;
	proposed: string;
	staging: string;
	notified: { conversationId: string; skills: string[] }[];
	asked: string[][];
	depsFor(o: {
		nouls?: { correction: number; procedure: number } | System1Error | Error;
		reuse?: number | System1Error | Error;
		script?: { text?: string; calls?: { name: string; input: unknown }[]; error?: string }[];
		validateCode?: number;
		validateFailSkill?: string;
		queueCap?: number;
		evidence?: EvidenceLimits;
		thresholds?: { correction: number; procedure: number };
		prompts?: string[];
	}): ReviewerDeps;
}

function harness(): Harness {
	const root = tmpDir("goblin-test-");
	const workspace = join(root, "ws");
	const skills = join(workspace, "skills");
	const proposed = join(workspace, "skills-proposed");
	mkdirSync(skills, { recursive: true });
	const store = openStore(join(root, "goblin.sqlite"));
	const conv = store.resolve({ kind: "dm", chatId: 1 }, "/w");
	const notified: Harness["notified"] = [];
	const asked: string[][] = [];
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	return {
		store,
		convId: conv.id,
		workspace,
		skills,
		proposed,
		staging: stagingRoot(workspace),
		notified,
		asked,
		depsFor(o) {
			const gate = {
				decide: async (_state: string, questions: Record<string, unknown>) => {
					const ids = Object.keys(questions);
					asked.push(ids);
					const n = ids.includes("reuse")
						? (o.reuse ?? 1)
						: (o.nouls ?? { correction: 0, procedure: 0 });
					if (n instanceof Error) throw n;
					return {
						answers: typeof n === "number" ? { reuse: n } : { ...n },
						inputTokens: 100,
						cost: 0.00001,
					};
				},
			};
			return {
				gate,
				thresholds: { ...(o.thresholds ?? { correction: 0.8, procedure: 0.8 }), reuse: 0.6 },
				queueCap: o.queueCap ?? 3,
				evidence: o.evidence ?? EVIDENCE,
				reviewModel: async () => ({
					ref: "fake/review",
					model: fakeReviewModel(o.script ?? [{ text: "nothing to do" }], undefined, o.prompts),
				}),
				store,
				skillsDir: skills,
				proposedDir: proposed,
				workspaceDir: workspace,
				notify: async (conversationId, skills) => {
					notified.push({ conversationId, skills });
				},
				skillsRefBin: fakeSkillsRef(binDir, o.validateCode ?? 0, o.validateFailSkill),
			};
		},
	};
}

const digestEntry = (over: Partial<ToolCallDigest> = {}): ToolCallDigest => ({
	tool: "bash",
	args: '{"cmd":"ls"}',
	result: "ok",
	ok: true,
	...over,
});

const turn = (over: Partial<CompletedTurn> = {}): CompletedTurn => ({
	conversationId: "dm:1",
	turnSeq: 1,
	operatorTexts: ["do the thing"],
	replyText: "did the thing",
	toolNames: ["bash"],
	toolDigest: [digestEntry()],
	toolInventory: [],
	...over,
});

const prior = (over: Partial<PriorTurnContext> = {}): PriorTurnContext => ({
	operatorTexts: ["sort the pdfs"],
	replyText: "sorted them wrongly",
	toolDigest: [digestEntry({ tool: "read_file", result: "file not found", ok: false })],
	...over,
});

// The fake model records its serialized prompt; pull the text back out
// for substring assertions.
function promptText(recorded: string): string {
	const parsed = JSON.parse(recorded) as unknown;
	if (!Array.isArray(parsed)) return String(parsed);
	return parsed
		.map((m) => {
			const content = (m as { content?: unknown }).content;
			return Array.isArray(content)
				? content
						.map((c) =>
							typeof (c as { text?: unknown }).text === "string"
								? (c as { text: string }).text
								: "",
						)
						.join("\n")
				: "";
		})
		.join("\n");
}

describe("reviewer gate", () => {
	test("below threshold on both questions — no review, model never resolved", async () => {
		const h = harness();
		const deps = h.depsFor({ nouls: { correction: 0.1, procedure: 0.2 } });
		deps.reviewModel = async () => {
			throw new Error("must not resolve a model when the gate says no");
		};
		await new Reviewer(deps).considerTurn(turn());
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("either question at threshold reviews", async () => {
		for (const nouls of [
			{ correction: 0.8, procedure: 0.0 },
			{ correction: 0.0, procedure: 0.95 },
		]) {
			const h = harness();
			let resolved = false;
			const deps = h.depsFor({ nouls, script: [{ text: "nothing worth saving" }] });
			const inner = deps.reviewModel;
			deps.reviewModel = async (conv) => {
				resolved = true;
				return inner(conv);
			};
			await new Reviewer(deps).considerTurn(turn());
			expect(resolved).toBe(true);
			h.store.close();
		}
	});

	test("per-question thresholds are independent", async () => {
		const h = harness();
		const deps = h.depsFor({
			nouls: { correction: 0.85, procedure: 0.4 },
			thresholds: { correction: 0.9, procedure: 0.5 },
		});
		deps.reviewModel = async () => {
			throw new Error("correction below its own threshold — must not review");
		};
		await new Reviewer(deps).considerTurn(turn());
		const h2 = harness();
		const deps2 = h2.depsFor({
			nouls: { correction: 0.0, procedure: 0.6 },
			thresholds: { correction: 0.9, procedure: 0.5 },
			script: [{ text: "nothing worth saving" }],
		});
		let resolved = false;
		const inner = deps2.reviewModel;
		deps2.reviewModel = async (conv) => {
			resolved = true;
			return inner(conv);
		};
		await new Reviewer(deps2).considerTurn(turn());
		expect(resolved).toBe(true);
		h.store.close();
		h2.store.close();
	});

	test("gate failure falls back to the tool-count rule", async () => {
		const quiet = harness();
		await new Reviewer(
			quiet.depsFor({ nouls: new System1Error("timeout"), script: [{ text: "x" }] }),
		).considerTurn(turn({ toolNames: ["bash"] }));
		expect(quiet.notified).toEqual([]);
		quiet.store.close();
		const busy = harness();
		const deps = busy.depsFor({
			nouls: new System1Error("http", 500),
			script: [{ text: "nothing" }],
		});
		let resolved = false;
		const inner = deps.reviewModel;
		deps.reviewModel = async (conv) => {
			resolved = true;
			return inner(conv);
		};
		await new Reviewer(deps).considerTurn(turn({ toolNames: new Array(8).fill("bash") }));
		expect(resolved).toBe(true);
		busy.store.close();
	});

	test("a non-gate error propagates — bugs stay loud, never fall back", async () => {
		const h = harness();
		await expect(
			new Reviewer(h.depsFor({ nouls: new Error("boom") })).considerTurn(turn()),
		).rejects.toThrow("boom");
		h.store.close();
	});

	test("the gate line carries tool names, thresholds, and the fallback streak", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({ nouls: new System1Error("timeout"), script: [{ text: "x" }] });
		const reviewer = new Reviewer(deps);
		await reviewer.considerTurn(turn({ toolNames: ["bash", "read_file", "bash"] }));
		await reviewer.considerTurn(turn({ toolNames: ["bash"] }));
		deps.gate = {
			decide: async () => ({
				answers: { correction: 0.1, procedure: 0.1 },
				inputTokens: 100,
				cost: 0,
			}),
		};
		await reviewer.considerTurn(turn({ toolNames: ["bash", "send"] }));
		const gates = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((e) => e.msg === "reviewer gate");
		expect(gates).toHaveLength(3);
		expect(gates[0]).toMatchObject({
			fallback: true,
			fallbackStreak: 1,
			tools: ["bash", "read_file"],
		});
		expect(gates[1]).toMatchObject({ fallback: true, fallbackStreak: 2 });
		expect(gates[2]).toMatchObject({ fallback: false, fallbackStreak: 2, tools: ["bash", "send"] });
		expect(gates[2]!.thresholds).toEqual({ correction: 0.8, procedure: 0.8 });
		h.store.close();
	});

	test("a success with no prior fallback logs a zero fallback streak", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		await new Reviewer(h.depsFor({ nouls: { correction: 0.1, procedure: 0.1 } })).considerTurn(turn());
		const gates = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((e) => e.msg === "reviewer gate");
		expect(gates).toHaveLength(1);
		expect(gates[0]).toMatchObject({ fallback: false, fallbackStreak: 0 });
		h.store.close();
	});
});

describe("review run — staging and publication", () => {
	const writeSkill = (name: string, extra = "") => ({
		name: "write_file",
		input: { path: `${name}/SKILL.md`, content: SKILL_MD(name, extra) },
	});
	const writes = (...calls: ReturnType<typeof writeSkill>[]) => [{ calls }, { text: "saved" }];
	const captureLog = (h: Harness) => {
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		return (msg: string) =>
			readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as Record<string, unknown>)
				.filter((e) => e.msg === msg);
	};

	test.each([
		["procedure", { correction: 0, procedure: 0.9 }, 1],
		["correction", { correction: 0.9, procedure: 0 }, 1],
		["outage fallback", new System1Error("timeout"), 8],
	])("reuse below the cutoff holds a new skill (%s trigger)", async (_label, nouls, calls) => {
		const h = harness();
		const lines = captureLog(h);
		const deps = h.depsFor({ nouls, reuse: 0.59, script: writes(writeSkill("one-off")) });
		const recorded: string[][] = [];
		deps.recordSources = (_conv, _review, skills) => recorded.push(skills);
		await new Reviewer(deps).considerTurn(turn({ toolNames: Array<string>(calls).fill("bash") }));
		expect(existsSync(join(h.proposed, "one-off"))).toBe(false);
		expect(h.store.history(h.convId)).toHaveLength(0);
		expect(h.notified).toEqual([]);
		expect(recorded).toEqual([]);
		expect(skillsRefCalls(join(deps.workspaceDir, "..", "bin"))).toEqual([]);
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.asked).toEqual([["correction", "procedure"], ["reuse"]]);
		const [gate] = lines("reviewer gate");
		expect(gate!.thresholds).toEqual({ correction: 0.8, procedure: 0.8 });
		expect(lines("reviewer reuse")).toMatchObject([
			{
				review_id: gate!.review_id,
				conversation: "dm:1",
				skills: ["one-off"],
				reuse: 0.59,
				threshold: 0.6,
				held: true,
				fallback: false,
				inputTokens: 100,
				cost: 0.00001,
			},
		]);
		h.store.close();
	});

	test("reuse exactly at the cutoff proposes a new skill", async () => {
		const h = harness();
		const lines = captureLog(h);
		const deps = h.depsFor({
			nouls: { correction: 0, procedure: 0.9 },
			reuse: 0.6,
			script: writes(writeSkill("routine")),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(existsSync(join(h.proposed, "routine", "SKILL.md"))).toBe(true);
		expect(lines("reviewer reuse")).toMatchObject([
			{ skills: ["routine"], reuse: 0.6, threshold: 0.6, held: false, fallback: false },
		]);
		h.store.close();
	});

	test.each(["installed skill", "pending draft"])(
		"an edit never asks the reuse question (%s)",
		async (kind) => {
			const h = harness();
			const base = kind === "pending draft" ? h.proposed : h.skills;
			mkdirSync(join(base, "existing"), { recursive: true });
			writeFileSync(join(base, "existing", "SKILL.md"), SKILL_MD("existing"));
			const deps = h.depsFor({
				nouls: { correction: 0.9, procedure: 0 },
				reuse: 0,
				script: writes(writeSkill("existing", "updated")),
			});
			await new Reviewer(deps).considerTurn(turn());
			expect(h.asked).toEqual([["correction", "procedure"]]);
			expect(readFileSync(join(h.proposed, "existing", "SKILL.md"), "utf8")).toContain("updated");
			h.store.close();
		},
	);

	test("holding an invalid new skill still proposes the edit beside it", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "existing"), { recursive: true });
		writeFileSync(join(h.skills, "existing", "SKILL.md"), SKILL_MD("existing"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			reuse: 0.1,
			validateFailSkill: "new-invalid",
			script: writes(writeSkill("existing", "updated"), writeSkill("new-invalid")),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.proposed, "existing", "SKILL.md"), "utf8")).toContain("updated");
		expect(existsSync(join(h.proposed, "new-invalid"))).toBe(false);
		expect(h.notified).toEqual([{ conversationId: h.convId, skills: ["existing"] }]);
		h.store.close();
	});

	test("an unanswered reuse question lets the new skill through", async () => {
		const h = harness();
		const lines = captureLog(h);
		const deps = h.depsFor({
			nouls: { correction: 0, procedure: 0.9 },
			reuse: new System1Error("timeout"),
			script: writes(writeSkill("outage")),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(existsSync(join(h.proposed, "outage", "SKILL.md"))).toBe(true);
		expect(lines("reviewer reuse")).toMatchObject([
			{ reuse: null, held: false, fallback: true, reason: "System1 timeout failure" },
		]);
		h.store.close();
	});

	test("a bug in the reuse call propagates without proposing", async () => {
		const h = harness();
		const deps = h.depsFor({
			nouls: { correction: 0, procedure: 0.9 },
			reuse: new Error("unexpected"),
			script: writes(writeSkill("error")),
		});
		await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow("unexpected");
		expect(existsSync(join(h.proposed, "error"))).toBe(false);
		h.store.close();
	});

	test("a validated skill is proposed — parked in skills-proposed/, never installed, landed in history, and notified", async () => {
		const h = harness();
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "pdf-tables/SKILL.md", content: SKILL_MD("pdf-tables") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		// Proposed, not installed: the draft parks in skills-proposed/ — the
		// live catalog never sees it (ruling 2026-10-10).
		expect(readFileSync(join(h.proposed, "pdf-tables", "SKILL.md"), "utf8")).toContain(
			"name: pdf-tables",
		);
		expect(existsSync(join(h.skills, "pdf-tables"))).toBe(false);
		// Validated from the review's staging copy, one skill, then told.
		const binDir = join(deps.workspaceDir, "..", "bin");
		const calls = skillsRefCalls(binDir);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatch(/validate \.\/skills\/pdf-tables$/);
		expect(calls[0]).toContain(".reviewer-staging");
		// Staging is single-use — cleaned after the proposal.
		expect(readdirSync(h.staging)).toEqual([]);
		const history = h.store.history(h.convId);
		expect(history).toHaveLength(1);
		expect(history[0]!.role).toBe("system");
		expect((history[0]!.parts[0] as { text: string }).text).toContain("proposed skill: pdf-tables");
		expect((history[0]!.parts[0] as { text: string }).text).toContain(
			"skills-proposed/pdf-tables/",
		);
		expect((history[0]!.parts[0] as { text: string }).text).toContain(
			"a discard means moving it to skills-discarded/<name>.<timestamp>/, never deleting it",
		);
		expect(h.notified).toEqual([{ conversationId: h.convId, skills: ["pdf-tables"] }]);
		h.store.close();
	});

	test("a proposal announces its chat once the note is stored", async () => {
		const h = harness();
		const announced: { conversationId: string; notes: number }[] = [];
		const deps = {
			...h.depsFor({ nouls: { correction: 0.9, procedure: 0.1 }, script: writes(writeSkill("announced")) }),
			changed: (conversationId: string) => void announced.push({ conversationId, notes: h.store.history(conversationId).length }),
		};
		await new Reviewer(deps).considerTurn(turn());
		expect(announced).toEqual([{ conversationId: h.convId, notes: 1 }]);
		h.store.close();
	});

	test("a proposal records provenance — conversation, review id, proposed skills", async () => {
		const h = harness();
		const recorded: { conversationId: string; reviewId: string; skills: string[] }[] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "pdf-tables/SKILL.md", content: SKILL_MD("pdf-tables") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		deps.recordSources = (conversationId, reviewId, skills) => {
			recorded.push({ conversationId, reviewId, skills });
		};
		await new Reviewer(deps).considerTurn(turn());
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ conversationId: h.convId, skills: ["pdf-tables"] });
		expect(recorded[0]!.reviewId).toMatch(/^[0-9a-f-]{36}$/);
		h.store.close();
	});

	test("a review that proposes nothing records no provenance", async () => {
		const h = harness();
		const recorded: unknown[][] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [{ text: "nothing to do" }],
		});
		deps.recordSources = (...args: unknown[]) => recorded.push(args);
		await new Reviewer(deps).considerTurn(turn());
		expect(recorded).toEqual([]);
		h.store.close();
	});

	test("a delayed proposal notification and later backfill preserve a subsequent turn's provenance", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const sources = new SkillSources(h.store.db);
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "pdf-tables/SKILL.md", content: SKILL_MD("pdf-tables") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		deps.notify = async () => {
			entered.resolve();
			await released.promise;
		};
		deps.recordSources = (conversationId, reviewId, skills) => {
			for (const skill of skills)
				sources.record(conversationId, skill, "reviewer", undefined, reviewId);
		};
		const reviewing = new Reviewer(deps).considerTurn(turn());
		let turnAt = "";
		try {
			try {
				await entered.promise;
				expect(sources.forConversation(h.convId)[0]?.kind).toBe("reviewer");
				turnAt = new Date(Date.now() + 1).toISOString();
				sources.record(h.convId, "pdf-tables", "turn", turnAt);
				await waitUntil(
					() => Date.now() > Date.parse(turnAt),
					"notification completes after the turn write",
				);
			} finally {
				released.resolve();
				await reviewing;
			}
			expect(sources.forConversation(h.convId)[0]).toMatchObject({
				kind: "turn",
				lastAt: turnAt,
			});
			const done = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { msg: string; ts: string; review_id: string })
				.find((line) => line.msg === "reviewer review done");
			expect(done).toBeDefined();
			expect(Date.parse(done!.ts)).toBeLessThan(Date.parse(turnAt));
			sources.recordInitial(h.convId, "pdf-tables", done!.ts, done!.review_id);
			expect(sources.forConversation(h.convId)[0]).toMatchObject({ kind: "turn", lastAt: turnAt });
		} finally {
			h.store.close();
		}
	});

	for (const failure of ["provenance", "notification"] as const) {
		test(`proposal ${failure} failure propagates without undoing the durable proposal`, async () => {
			const h = harness();
			const deps = h.depsFor({
				nouls: { correction: 0.9, procedure: 0.1 },
				script: [
					{
						calls: [
							{
								name: "write_file",
								input: { path: "pdf-tables/SKILL.md", content: SKILL_MD("pdf-tables") },
							},
						],
					},
					{ text: "saved" },
				],
			});
			const sources = new SkillSources(h.store.db);
			deps.recordSources = (conversationId, reviewId, skills) => {
				if (failure === "provenance") throw new Error("provenance unavailable");
				for (const skill of skills)
					sources.record(conversationId, skill, "reviewer", undefined, reviewId);
			};
			deps.notify = async () => {
				throw new Error("notification unavailable");
			};
			try {
				await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow(
					`${failure} unavailable`,
				);
				expect(existsSync(join(h.proposed, "pdf-tables", "SKILL.md"))).toBe(true);
				if (failure === "notification") {
					expect(sources.forConversation(h.convId)[0]?.kind).toBe("reviewer");
					expect(h.store.history(h.convId)).toHaveLength(1);
				} else {
					expect(h.store.history(h.convId)).toHaveLength(0);
				}
			} finally {
				h.store.close();
			}
		});
	}

	test("a review sees and revises an undecided same-name draft", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		mkdirSync(join(h.proposed, "tide"), { recursive: true });
		writeFileSync(join(h.proposed, "tide", "SKILL.md"), SKILL_MD("tide", "draft-only detail"));
		const prompts: string[] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "edit_file",
							input: {
								path: "tide/SKILL.md",
								old_string: "draft-only detail",
								new_string: "draft-only detail plus review edit",
							},
						},
					],
				},
				{ text: "saved" },
			],
			prompts,
		});
		let stagedContent = "";
		const originalModel = deps.reviewModel;
		deps.reviewModel = async (conv) => {
			const resolved = await originalModel(conv);
			return {
				...resolved,
				model: fakeReviewModel(
					[
						{
							calls: [
								{
									name: "edit_file",
									input: {
										path: "tide/SKILL.md",
										old_string: "draft-only detail",
										new_string: "draft-only detail plus review edit",
									},
								},
							],
						},
						{ text: "saved" },
					],
					async () => {
						const id = readdirSync(h.staging)[0]!;
						stagedContent = readFileSync(join(h.staging, id, "skills/tide/SKILL.md"), "utf8");
					},
					prompts,
				),
			};
		};
		await new Reviewer(deps).considerTurn(turn());
		expect(stagedContent).toContain("draft-only detail");
		expect(promptText(prompts[0]!)).toContain(
			"- tide — test skill (pending draft, not installed — edit it in place)",
		);
		expect(readFileSync(join(h.proposed, "tide", "SKILL.md"), "utf8")).toContain(
			"draft-only detail plus review edit",
		);
		expect(existsSync(join(h.skills, "tide"))).toBe(false);
		expect(readFileSync(logFile, "utf8")).toContain("reviewer proposal revised a pending draft");
		h.store.close();
	});

	test("a turn-authored pending draft is the base of a reviewer edit", async () => {
		const h = harness();
		mkdirSync(join(h.proposed, "tide"), { recursive: true });
		writeFileSync(join(h.proposed, "tide", "SKILL.md"), SKILL_MD("tide", "learned on turn"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "edit_file",
							input: {
								path: "tide/SKILL.md",
								old_string: "learned on turn",
								new_string: "learned on turn; refined by review",
							},
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		const proposal = readFileSync(join(h.proposed, "tide", "SKILL.md"), "utf8");
		expect(proposal).toContain("learned on turn; refined by review");
		h.store.close();
	});

	test("a pending draft edited during review is skipped and left untouched", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		mkdirSync(join(h.proposed, "tide"), { recursive: true });
		writeFileSync(join(h.proposed, "tide", "SKILL.md"), SKILL_MD("tide", "original draft"));
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		deps.reviewModel = async () => ({
			ref: "fake/review",
			model: fakeReviewModel(
				[
					{
						calls: [
							{
								name: "edit_file",
								input: {
									path: "tide/SKILL.md",
									old_string: "original draft",
									new_string: "review edit",
								},
							},
						],
					},
					{ text: "saved" },
				],
				async () => writeFileSync(
					join(h.proposed, "tide", "SKILL.md"),
					SKILL_MD("tide", "operator update"),
				),
			),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.proposed, "tide", "SKILL.md"), "utf8")).toContain("operator update");
		const entries = readFileSync(logFile, "utf8").trim().split("\n").map((line) =>
			JSON.parse(line) as { msg?: string; reason?: string },
		);
		expect(
			entries.some((e) => e.msg === "reviewer proposal skipped — pending draft changed mid-review"),
		).toBe(true);
		expect(entries.some((e) => e.reason === "draft-changed")).toBe(true);
		h.store.close();
	});

	test("a pending draft that appears during review is skipped and left untouched", async () => {
		const h = harness();
		mkdirSync(h.proposed, { recursive: true });
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		deps.reviewModel = async () => ({
			ref: "fake/review",
			model: fakeReviewModel(
				[
					{
						calls: [
							{
								name: "write_file",
								input: { path: "tide/SKILL.md", content: SKILL_MD("tide", "review write") },
							},
						],
					},
					{ text: "saved" },
				],
				async () => {
					mkdirSync(join(h.proposed, "tide"), { recursive: true });
					writeFileSync(join(h.proposed, "tide", "SKILL.md"), SKILL_MD("tide", "new turn draft"));
				},
			),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.proposed, "tide", "SKILL.md"), "utf8")).toContain("new turn draft");
		h.store.close();
	});

	test("an untouched overlaid draft is not proposed", async () => {
		const h = harness();
		mkdirSync(join(h.proposed, "tide"), { recursive: true });
		const draft = SKILL_MD("tide", "unchanged");
		writeFileSync(join(h.proposed, "tide", "SKILL.md"), draft);
		await new Reviewer(
			h.depsFor({
				nouls: { correction: 0.9, procedure: 0 },
				script: [{ text: "nothing worth changing" }],
			}),
		).considerTurn(turn());
		expect(readFileSync(join(h.proposed, "tide", "SKILL.md"), "utf8")).toBe(draft);
		expect(h.notified).toEqual([]);
		h.store.close();
	});

	test("a failed swap restores the earlier proposal it was replacing", async () => {
		const h = harness();
		// First review lands a proposal for `dup`.
		await new Reviewer(
			h.depsFor({
				nouls: { correction: 0.9, procedure: 0 },
				script: [
					{
						calls: [
							{
								name: "write_file",
								input: { path: "dup/SKILL.md", content: SKILL_MD("dup", "first take") },
							},
						],
					},
					{ text: "saved" },
				],
			}),
		).considerTurn(turn());
		// Second review: the staged source vanishes between validation and
		// the swap — after the target moved to trash, the swap throws and
		// the rollback must bring the FIRST proposal back.
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "dup/SKILL.md", content: SKILL_MD("dup", "second take") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		const bin = deps.skillsRefBin!;
		writeFileSync(
			bin,
			'#!/bin/sh\nif [ "$2" = "./skills/dup" ]; then mv "$PWD/skills/dup" "$PWD/skills/moved"; fi\n',
		);
		chmodSync(bin, 0o755);
		await expect(new Reviewer(deps).considerTurn(turn({ turnSeq: 2 }))).rejects.toThrow();
		expect(readFileSync(join(h.proposed, "dup", "SKILL.md"), "utf8")).toContain("first take");
		expect(readdirSync(h.staging)).toEqual([]);
		h.store.close();
	});

	test("a symlink parked on a proposal target is operator state — skipped, never trashed", async () => {
		const h = harness();
		const truth = join(h.workspace, "..", "truth");
		mkdirSync(truth, { recursive: true });
		writeFileSync(join(truth, "SKILL.md"), SKILL_MD("linked", "operator's draft"));
		mkdirSync(h.proposed, { recursive: true });
		symlinkSync(truth, join(h.proposed, "linked"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "linked/SKILL.md", content: SKILL_MD("linked", "review's take") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(lstatSync(join(h.proposed, "linked")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(h.proposed, "linked", "SKILL.md"), "utf8")).toContain(
			"operator's draft",
		);
		expect(h.notified).toEqual([]);
		h.store.close();
	});

	test("a symlinked proposals dir refuses the swap wholesale — live tree and link untouched", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		mkdirSync(join(h.skills, "linked"), { recursive: true });
		writeFileSync(join(h.skills, "linked", "SKILL.md"), SKILL_MD("linked", "source of truth"));
		symlinkSync(h.skills, h.proposed);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: {
								path: "linked/SKILL.md",
								content: SKILL_MD("linked", "review's take"),
							},
						},
					],
				},
				{ text: "saved" },
			],
		});
		await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow(/proposals dir.*symlink/);
		expect(lstatSync(h.proposed).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(h.skills, "linked", "SKILL.md"), "utf8")).toContain("source of truth");
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		expect(readFileSync(logFile, "utf8")).toContain("reviewer proposal failed");
		h.store.close();
	});

	test("a broken symlink at the proposals dir refuses proposals — the link is left alone", async () => {
		const h = harness();
		symlinkSync(join(h.workspace, "missing-target"), h.proposed);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "fresh/SKILL.md", content: SKILL_MD("fresh") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow(/proposals dir.*symlink/);
		expect(lstatSync(h.proposed).isSymbolicLink()).toBe(true);
		expect(existsSync(join(h.workspace, "missing-target"))).toBe(false);
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("a regular file at the proposals dir path refuses proposals — the file is left alone", async () => {
		const h = harness();
		writeFileSync(h.proposed, "occupied");
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "fresh/SKILL.md", content: SKILL_MD("fresh") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow(
			/proposals dir.*not a directory/,
		);
		expect(readFileSync(h.proposed, "utf8")).toBe("occupied");
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("proposing an edited skill preserves the executable mode of copied helpers", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "existing"));
		writeFileSync(join(h.skills, "existing", "SKILL.md"), SKILL_MD("existing", "before"));
		const helper = join(h.skills, "existing", "helper.sh");
		writeFileSync(helper, "#!/bin/sh\nexit 0\n");
		chmodSync(helper, 0o755);
		await new Reviewer(
			h.depsFor({
				nouls: { correction: 0.9, procedure: 0 },
				script: [
					{
						calls: [
							{
								name: "write_file",
								input: {
									path: "existing/SKILL.md",
									content: SKILL_MD("existing", "after"),
								},
							},
						],
					},
					{ text: "saved" },
				],
			}),
		).considerTurn(turn());
		// The proposal is a full copy of the staged skill: the executable
		// helper keeps its mode, while the live tree keeps its original.
		expect(readFileSync(join(h.proposed, "existing", "SKILL.md"), "utf8")).toContain("after");
		expect(lstatSync(join(h.proposed, "existing", "helper.sh")).mode & 0o777).toBe(0o755);
		expect(readFileSync(join(h.skills, "existing", "SKILL.md"), "utf8")).toContain("before");
		h.store.close();
	});

	test("an earlier proposed skill is recorded when a later swap fails", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{ name: "write_file", input: { path: "a/SKILL.md", content: SKILL_MD("a") } },
						{ name: "write_file", input: { path: "b/SKILL.md", content: SKILL_MD("b") } },
					],
				},
				{ text: "saved" },
			],
		});
		// Simulate a mechanical failure between validation and the swap:
		// a validates and is proposed, but b's staged source goes missing.
		const bin = deps.skillsRefBin!;
		writeFileSync(
			bin,
			'#!/bin/sh\nif [ "$2" = "./skills/b" ]; then mv "$PWD/skills/b" "$PWD/skills/moved"; fi\n',
		);
		chmodSync(bin, 0o755);
		await expect(new Reviewer(deps).considerTurn(turn())).rejects.toThrow();
		expect(readFileSync(join(h.proposed, "a", "SKILL.md"), "utf8")).toContain("name: a");
		expect(existsSync(join(h.proposed, "b"))).toBe(false);
		expect(existsSync(join(h.skills, "a"))).toBe(false);
		expect(h.store.history(h.convId)).toHaveLength(1);
		expect((h.store.history(h.convId)[0]!.parts[0] as { text: string }).text).toContain(
			"proposed skill: a",
		);
		expect(h.notified).toEqual([{ conversationId: h.convId, skills: ["a"] }]);
		expect(readFileSync(logFile, "utf8")).toContain("reviewer proposal failed");
		h.store.close();
	});

	test("the live catalog is untouched until the review finishes — writes land only in staging", async () => {
		const h = harness();
		let step = 0;
		let release!: () => void;
		const parked = new Promise<void>((r) => {
			release = r;
		});
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.9 } });
		deps.reviewModel = async () => ({
			ref: "fake/park",
			model: fakeReviewModel(
				[
					{
						calls: [
							{ name: "write_file", input: { path: "fresh/SKILL.md", content: SKILL_MD("fresh") } },
						],
					},
					{ text: "saved" },
				],
				async () => {
					if (++step === 2) await parked;
				},
			),
		});
		const p = new Reviewer(deps).considerTurn(turn());
		await waitUntil(
			() => existsSync(h.staging) && readdirSync(h.staging).length > 0,
			"staged write lands",
		);
		const stagedFile = join(h.staging, readdirSync(h.staging)[0]!, "skills", "fresh", "SKILL.md");
		// The staged write exists; the live catalog has never seen it.
		expect(readFileSync(stagedFile!, "utf8")).toContain("name: fresh");
		expect(() => readFileSync(join(h.skills, "fresh", "SKILL.md"))).toThrow();
		release();
		await p;
		// Proposed only after the (parked) review completed — and the live
		// catalog still never sees it.
		expect(readFileSync(join(h.proposed, "fresh", "SKILL.md"), "utf8")).toContain("name: fresh");
		expect(existsSync(join(h.skills, "fresh"))).toBe(false);
		h.store.close();
	});

	test("no tool calls means no save, no note, no history", async () => {
		const h = harness();
		await new Reviewer(
			h.depsFor({
				nouls: { correction: 0.0, procedure: 0.99 },
				script: [{ text: "nothing worth saving" }],
			}),
		).considerTurn(turn());
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("an invalid SKILL.md write tells the review what is wrong, and the fixed skill is proposed", async () => {
		const h = harness();
		const prompts: string[] = [];
		const broken = "---\nname: fresh\ndescription: Podcasts: from articles\n---\nbody\n";
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			prompts,
			script: [
				{ calls: [{ name: "write_file", input: { path: "fresh/SKILL.md", content: broken } }] },
				{ calls: [{ name: "write_file", input: { path: "fresh/SKILL.md", content: SKILL_MD("fresh") } }] },
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(prompts[1]).toContain("fresh/SKILL.md is not valid");
		expect(prompts[1]).toContain("invalid YAML frontmatter");
		expect(readFileSync(join(h.proposed, "fresh", "SKILL.md"), "utf8")).toBe(SKILL_MD("fresh"));
		expect(h.notified).toHaveLength(1);
		h.store.close();
	});

	test("a failed validation discards staging — the live catalog never saw a byte", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "existing"), { recursive: true });
		writeFileSync(join(h.skills, "existing", "SKILL.md"), SKILL_MD("existing", "original"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			validateCode: 1,
			script: [
				{
					calls: [
						{ name: "write_file", input: { path: "fresh/SKILL.md", content: SKILL_MD("fresh") } },
						{
							name: "edit_file",
							input: { path: "existing/SKILL.md", old_string: "original", new_string: "ruined" },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(() => readFileSync(join(h.skills, "fresh", "SKILL.md"))).toThrow();
		expect(readFileSync(join(h.skills, "existing", "SKILL.md"), "utf8")).toBe(
			SKILL_MD("existing", "original"),
		);
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("a model failure after writes discards staging and logs", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "partial/SKILL.md", content: SKILL_MD("partial") },
						},
					],
				},
				{ error: "provider exploded mid-review" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(() => readFileSync(join(h.skills, "partial", "SKILL.md"))).toThrow();
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		const lines = readFileSync(logFile, "utf8").trim().split("\n");
		const discarded = lines
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.find((e) => e.msg === "reviewer write discarded — model call failed");
		expect(discarded).toMatchObject({ conversation: "dm:1" });
		expect(String(discarded?.error)).toContain("provider exploded mid-review");
		h.store.close();
	});

	test("a reviewModel rejection is contained, logged with the review id, staging discarded", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.9 } });
		deps.reviewModel = async () => {
			throw new Error("review model auth rejected");
		};
		// Model resolve/auth failure must not escape to the runtime
		// backstop's uncorrelatable {conversation}-only line — it answers
		// to its review id like every other review line.
		await new Reviewer(deps).considerTurn(turn());
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		const lines = readFileSync(logFile, "utf8").trim().split("\n");
		const discarded = lines
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.find((e) => e.msg === "reviewer write discarded — review model resolution failed");
		expect(discarded).toMatchObject({ conversation: "dm:1" });
		expect(typeof discarded?.review_id).toBe("string");
		expect(String(discarded?.error)).toContain("review model auth rejected");
		h.store.close();
	});

	test("a write over the byte budget is discarded unvalidated", async () => {
		const h = harness();
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "big/SKILL.md", content: `x`.repeat(120 * 1024) },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(() => readFileSync(join(h.skills, "big", "SKILL.md"))).toThrow();
		expect(readdirSync(h.staging)).toEqual([]);
		const binDir = join(deps.workspaceDir, "..", "bin");
		expect(skillsRefCalls(binDir)).toEqual([]);
		h.store.close();
	});

	test("a byte-identical rewrite is a no-op — no validation, no announce", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "same"), { recursive: true });
		writeFileSync(join(h.skills, "same", "SKILL.md"), SKILL_MD("same"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{ name: "write_file", input: { path: "same/SKILL.md", content: SKILL_MD("same") } },
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		const binDir = join(deps.workspaceDir, "..", "bin");
		expect(skillsRefCalls(binDir)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("proposing an edited skill swaps whole directories — no mixed-content window", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "editme"), { recursive: true });
		writeFileSync(join(h.skills, "editme", "SKILL.md"), SKILL_MD("editme", "old body"));
		writeFileSync(join(h.skills, "editme", "helper.md"), "old helper");
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "editme/SKILL.md", content: SKILL_MD("editme", "new body") },
						},
						{ name: "write_file", input: { path: "editme/helper.md", content: "new helper" } },
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.proposed, "editme", "SKILL.md"), "utf8")).toContain("new body");
		expect(readFileSync(join(h.proposed, "editme", "helper.md"), "utf8")).toBe("new helper");
		// Never installed without the operator's yes: the live tree keeps
		// its old bytes.
		expect(readFileSync(join(h.skills, "editme", "SKILL.md"), "utf8")).toContain("old body");
		expect(readFileSync(join(h.skills, "editme", "helper.md"), "utf8")).toBe("old helper");
		expect(h.notified).toEqual([{ conversationId: h.convId, skills: ["editme"] }]);
		h.store.close();
	});

	test("provenance records only the skills that actually proposed — a drift-skipped skill is not provenance", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "clash"), { recursive: true });
		writeFileSync(join(h.skills, "clash", "SKILL.md"), SKILL_MD("clash", "original"));
		const recorded: string[][] = [];
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.1 } });
		let step = 0;
		deps.reviewModel = async () => ({
			ref: "fake/review",
			model: fakeReviewModel(
				[
					{
						calls: [
							{
								name: "write_file",
								input: { path: "clash/SKILL.md", content: SKILL_MD("clash", "review's take") },
							},
							{
								name: "write_file",
								input: { path: "fresh-skill/SKILL.md", content: SKILL_MD("fresh-skill") },
							},
						],
					},
					{ text: "saved" },
				],
				async () => {
					if (++step === 2) {
						writeFileSync(
							join(h.skills, "clash", "SKILL.md"),
							SKILL_MD("clash", "operator's edit"),
						);
					}
				},
			),
		});
		deps.recordSources = (_conversationId, _reviewId, skills) => {
			recorded.push(skills);
		};
		await new Reviewer(deps).considerTurn(turn());
		// The clash proposal skipped (live drift); only fresh-skill is
		// provenance — the panel must not claim a skill never proposed.
		expect(recorded).toEqual([["fresh-skill"]]);
		expect(readFileSync(join(h.proposed, "fresh-skill", "SKILL.md"), "utf8")).toContain(
			"name: fresh-skill",
		);
		h.store.close();
	});

	test("an operator edit to the same skill mid-review skips the proposal, never clobbers", async () => {
		const h = harness();
		mkdirSync(join(h.skills, "clash"), { recursive: true });
		writeFileSync(join(h.skills, "clash", "SKILL.md"), SKILL_MD("clash", "original"));
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.1 } });
		let step = 0;
		deps.reviewModel = async () => ({
			ref: "fake/review",
			model: fakeReviewModel(
				[
					{
						calls: [
							{
								name: "write_file",
								input: { path: "clash/SKILL.md", content: SKILL_MD("clash", "review's take") },
							},
						],
					},
					{ text: "saved" },
				],
				async () => {
					// Between the staged write and the proposal — exactly when a
					// hand edit can land in the live tree.
					if (++step === 2) {
						writeFileSync(
							join(h.skills, "clash", "SKILL.md"),
							SKILL_MD("clash", "operator's edit"),
						);
					}
				},
			),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.skills, "clash", "SKILL.md"), "utf8")).toContain("operator's edit");
		expect(existsSync(join(h.proposed, "clash"))).toBe(false);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		const skipped = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.find((e) => e.msg === "reviewer proposal skipped — live state conflicts");
		expect(skipped).toMatchObject({ conversation: "dm:1" });
		h.store.close();
	});

	test("a symlinked live skill conflicts at propose — the link and its target survive", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		// The operator links a skill in from elsewhere (a dots repo, say).
		// The drift check must not resolve it: even matching content
		// through the link would, once approved, replace it and fork the source.
		const truth = join(h.workspace, "..", "truth");
		mkdirSync(truth, { recursive: true });
		writeFileSync(join(truth, "SKILL.md"), SKILL_MD("linked", "source of truth"));
		symlinkSync(truth, join(h.skills, "linked"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "linked/SKILL.md", content: SKILL_MD("linked", "review's take") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		// Still a link, still the operator's bytes — nothing forked.
		expect(lstatSync(join(h.skills, "linked")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(h.skills, "linked", "SKILL.md"), "utf8")).toContain("source of truth");
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		const skipped = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as {
						msg: string;
						skipped?: { skill: string; reason: string; drifted: string[] }[];
					},
			)
			.find((e) => e.msg === "reviewer proposal skipped — live state conflicts");
		expect(skipped?.skipped).toEqual([
			{ skill: "linked", reason: "conflict", drifted: ["linked"] },
		]);
		h.store.close();
	});

	test("a symlinked file inside a live skill conflicts at propose, never swaps the dir", async () => {
		const h = harness();
		const notes = join(h.workspace, "..", "notes.md");
		writeFileSync(notes, "operator's notes");
		mkdirSync(join(h.skills, "partly"));
		writeFileSync(join(h.skills, "partly", "SKILL.md"), SKILL_MD("partly", "original"));
		symlinkSync(notes, join(h.skills, "partly", "notes.md"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.1 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "partly/SKILL.md", content: SKILL_MD("partly", "review's take") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		await new Reviewer(deps).considerTurn(turn());
		// The whole-dir swap is refused: original bytes, link intact.
		expect(readFileSync(join(h.skills, "partly", "SKILL.md"), "utf8")).toContain("original");
		expect(lstatSync(join(h.skills, "partly", "notes.md")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(h.skills, "partly", "notes.md"), "utf8")).toBe("operator's notes");
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("a skill appearing live mid-review is neither validated nor announced", async () => {
		const h = harness();
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.1 } });
		deps.reviewModel = async () => ({
			ref: "fake/review",
			model: fakeReviewModel([{ text: "nothing worth saving" }], async () => {
				mkdirSync(join(h.skills, "unrelated"), { recursive: true });
				writeFileSync(join(h.skills, "unrelated", "SKILL.md"), SKILL_MD("unrelated"));
			}),
		});
		await new Reviewer(deps).considerTurn(turn());
		expect(readFileSync(join(h.skills, "unrelated", "SKILL.md"), "utf8")).toContain(
			"name: unrelated",
		);
		const binDir = join(deps.workspaceDir, "..", "bin");
		expect(skillsRefCalls(binDir)).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("a broken symlink in the live tree is logged and skipped, not fatal", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		symlinkSync(join(h.skills, "missing"), join(h.skills, "broken"));
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(deps).considerTurn(turn());
		// The review still ran; the dead link is still live — one
		// unresolvable entry doesn't veto the whole review.
		expect(lstatSync(join(h.skills, "broken")).isSymbolicLink()).toBe(true);
		expect(readdirSync(h.staging)).toEqual([]);
		const msgs = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { msg: string })
			.map((e) => e.msg);
		expect(msgs).toContain("reviewer staging skipped unresolved skills-tree entry");
		expect(msgs).toContain("reviewer review done");
		expect(msgs).not.toContain("reviewer review skipped — skills tree copy failed");
		h.store.close();
	});

	test("staging refuses external file and directory links but flattens in-root links", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const outside = join(h.workspace, "..", "private");
		mkdirSync(outside);
		writeFileSync(join(outside, "secret.md"), "private data");
		symlinkSync(join(outside, "secret.md"), join(h.skills, "external.md"));
		symlinkSync(outside, join(h.skills, "external-dir"));
		writeFileSync(join(h.skills, "safe.md"), "in-root data");
		symlinkSync(join(h.skills, "safe.md"), join(h.skills, "internal.md"));
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		const original = deps.reviewModel;
		deps.reviewModel = async (conv) => {
			const staged = join(h.staging, readdirSync(h.staging)[0]!, "skills");
			expect(readdirSync(staged).sort()).toEqual(["internal.md", "safe.md"]);
			expect(readFileSync(join(staged, "internal.md"), "utf8")).toBe("in-root data");
			return original(conv);
		};
		await new Reviewer(deps).considerTurn(turn());
		const skipped = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { msg: string; path?: string })
			.filter((e) => e.msg === "reviewer staging skipped out-of-root skills-tree entry")
			.map((e) => e.path);
		expect(skipped.sort()).toEqual(["external-dir", "external.md"]);
		h.store.close();
	});

	test("an over-budget tree keeps the budget label — policy, not mechanical failure", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		// 513 files crosses MAX_STAGING_FILES (512) without any of them
		// being unreadable — a policy stop, not a copy failure.
		for (let i = 0; i <= 512; i++) writeFileSync(join(h.skills, `f${i}.txt`), "x");
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		await new Reviewer(deps).considerTurn(turn());
		expect(readdirSync(h.staging)).toEqual([]);
		const binDir = join(deps.workspaceDir, "..", "bin");
		expect(skillsRefCalls(binDir)).toEqual([]);
		const msgs = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { msg: string })
			.map((e) => e.msg);
		expect(msgs).toContain("reviewer review skipped — skills tree over staging budget");
		expect(msgs).not.toContain("reviewer review skipped — skills tree copy failed");
		h.store.close();
	});
});

describe("review queue", () => {
	test("a later gate cannot start a review before an earlier gate decides", async () => {
		const h = harness();
		const prompts: string[] = [];
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 }, prompts });
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		const reviewer = new Reviewer(deps);
		const instantGate = deps.gate;
		deps.gate = {
			decide: async () => {
				await held;
				return { answers: { correction: 0.9 }, inputTokens: 1, cost: 0 };
			},
		};
		const first = reviewer.considerTurn(turn({ turnSeq: 1, operatorTexts: ["FIRST"] }));
		deps.gate = instantGate;
		const second = reviewer.considerTurn(turn({ turnSeq: 2, operatorTexts: ["SECOND"] }));
		await Bun.sleep(20);
		expect(prompts).toEqual([]);
		release();
		await Promise.all([first, second]);
		expect(prompts.map((p) => (p.includes("FIRST") ? 1 : 2))).toEqual([1, 2]);
		h.store.close();
	});

	test("concurrent reviews never overlap — the second starts only after the first finished", async () => {
		const h = harness();
		const events: string[] = [];
		let parked = false;
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const hanging = fakeReviewModel(
			[
				{ calls: [{ name: "write_file", input: { path: "a/SKILL.md", content: SKILL_MD("a") } }] },
				{ text: "saved" },
			],
			async () => {
				if (!parked) {
					parked = true;
					await gate;
				}
			},
		);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			script: [{ text: "nothing worth saving" }],
		});
		const inner = deps.reviewModel;
		let resolves = 0;
		deps.reviewModel = async (conv) => {
			resolves += 1;
			events.push(`review ${resolves} started`);
			return resolves === 1 ? { ref: "fake/hang", model: hanging } : inner(conv);
		};
		const reviewer = new Reviewer(deps);
		const p1 = reviewer.considerTurn(turn());
		const p2 = reviewer.considerTurn(turn({ turnSeq: 2 }));
		await waitUntil(() => parked, "review parks");
		expect(parked).toBe(true);
		await Bun.sleep(20);
		expect(events).toEqual(["review 1 started"]);
		release();
		await p1;
		await p2;
		expect(events).toEqual(["review 1 started", "review 2 started"]);
		expect(readFileSync(join(h.proposed, "a", "SKILL.md"), "utf8")).toContain("name: a");
		expect(existsSync(join(h.skills, "a"))).toBe(false);
		expect(h.notified).toEqual([{ conversationId: h.convId, skills: ["a"] }]);
		h.store.close();
	});

	test("a full queue drops the incoming review and logs why", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		let parked = false;
		let release!: () => void;
		const park = new Promise<void>((r) => {
			release = r;
		});
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			queueCap: 2,
			script: [{ text: "nothing worth saving" }],
		});
		let resolves = 0;
		const inner = deps.reviewModel;
		deps.reviewModel = async (conv) => {
			const n = ++resolves;
			return inner(conv).then((r) => {
				if (n === 1) {
					parked = true;
					return {
						ref: r.ref,
						model: fakeReviewModel([{ text: "hang" }], async () => {
							await park;
						}),
					};
				}
				return r;
			});
		};
		// Four firing turns against cap 2: one runs, two queue, one drops.
		const reviewer = new Reviewer(deps);
		const ps = [
			reviewer.considerTurn(turn({ turnSeq: 1 })),
			reviewer.considerTurn(turn({ turnSeq: 2 })),
			reviewer.considerTurn(turn({ turnSeq: 3 })),
			reviewer.considerTurn(turn({ turnSeq: 4 })),
		];
		await waitUntil(() => parked, "review parks");
		const dropped = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.find((e) => e.msg === "reviewer queue full — review dropped");
		expect(dropped).toMatchObject({ conversation: "dm:1", queued: 2, cap: 2, seq: 4 });
		release();
		await Promise.all(ps);
		expect(resolves).toBe(3); // the dropped turn's model never resolved
		h.store.close();
	});

	test("reviews serialize by turn completion order, not gate-resolution order", async () => {
		const h = harness();
		const prompts: string[] = [];
		let releasePark!: () => void;
		const parked = new Promise<void>((r) => {
			releasePark = r;
		});
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			prompts,
			script: [{ text: "nothing worth saving" }],
		});
		// One shared fake: its first doGenerate parks until released, so
		// review 1 runs (parked) while the others queue.
		deps.reviewModel = async () => ({
			ref: "fake/park",
			model: fakeReviewModel([{ text: "done" }], () => parked, prompts),
		});
		const reviewer = new Reviewer(deps);
		const p1 = reviewer.considerTurn(turn({ turnSeq: 1, operatorTexts: ["ONE"] }));
		await Bun.sleep(30); // review 1 in-flight at its model call
		// seq 5's gate is instant — it enqueues FIRST.
		const p5 = reviewer.considerTurn(turn({ turnSeq: 5, operatorTexts: ["FIVE"] }));
		await Bun.sleep(30);
		// seq 3's gate is held, then released — it enqueues SECOND,
		// after 5, despite completing earlier.
		let releaseGate!: () => void;
		const gateHold = new Promise<void>((r) => {
			releaseGate = r;
		});
		deps.gate = {
			decide: async () => {
				await gateHold;
				return { answers: { correction: 0.9, procedure: 0 }, inputTokens: 1, cost: 0 };
			},
		};
		const p3 = reviewer.considerTurn(turn({ turnSeq: 3, operatorTexts: ["THREE"] }));
		await Bun.sleep(20);
		releaseGate();
		await Bun.sleep(30); // 3 is queued behind 5 by arrival
		releasePark();
		await Promise.all([p1, p3, p5]);
		// Execution order: ONE (already running), then THREE (earlier
		// completion wins the queue), then FIVE.
		const order = prompts.map((p) => (p.includes("THREE") ? 3 : p.includes("FIVE") ? 5 : 1));
		expect(order).toEqual([1, 3, 5]);
		h.store.close();
	});

	test("a failed review doesn't poison the queue — the next one still runs", async () => {
		const h = harness();
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0.9 },
			script: [{ text: "nothing worth saving" }],
		});
		const inner = deps.reviewModel;
		let resolves = 0;
		deps.reviewModel = async (conv) => {
			resolves += 1;
			if (resolves === 1) throw new Error("model resolve failed");
			return inner(conv);
		};
		// The rejection is contained — it must not escape to the caller,
		// and the settled review must not hold the queue.
		const reviewer = new Reviewer(deps);
		await reviewer.considerTurn(turn());
		expect(readdirSync(h.staging)).toEqual([]);
		await reviewer.considerTurn(turn({ turnSeq: 2 }));
		expect(resolves).toBe(2);
		h.store.close();
	});

	// Permission bits can't make a file unreadable for root (uid 0 reads
	// through 0o000). Use an in-root unreadable file: external links are
	// deliberately refused before any read.
	test.skipIf(process.geteuid?.() === 0)(
		"a failed staging copy removes its partial tree and logs the real cause",
		async () => {
			const h = harness();
			const logFile = join(h.workspace, "goblin.log");
			setLogFile(logFile);
			// An unreadable file kills the copy after the staging dir exists —
			// a mechanical failure that must not wear the budget label.
			writeFileSync(join(h.skills, "secret.md"), "unreadable");
			chmodSync(join(h.skills, "secret.md"), 0o000);
			const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
			await new Reviewer(deps).considerTurn(turn());
			expect(readdirSync(h.staging)).toEqual([]);
			const binDir = join(deps.workspaceDir, "..", "bin");
			expect(skillsRefCalls(binDir)).toEqual([]);
			const msgs = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { msg: string })
				.map((e) => e.msg);
			expect(msgs).toContain("reviewer review skipped — skills tree copy failed");
			expect(msgs).not.toContain("reviewer review skipped — skills tree over staging budget");
			h.store.close();
		},
	);
});

describe("/stop cancellation", () => {
	test("stop while the reuse decision is held prevents proposal and notification", async () => {
		const h = harness();
		const deps = h.depsFor({
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "stopped-reuse/SKILL.md", content: SKILL_MD("stopped-reuse") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		const atReuse = deferred<void>();
		const held = deferred<void>();
		deps.gate = {
			decide: async (_state, questions) => {
				if ("reuse" in questions) {
					atReuse.resolve();
					await held.promise;
					return { answers: { reuse: 1 }, inputTokens: 1, cost: 0 };
				}
				return { answers: { correction: 0.9, procedure: 0 }, inputTokens: 1, cost: 0 };
			},
		};
		const reviewer = new Reviewer(deps);
		const pending = reviewer.considerTurn(turn());
		await atReuse.promise;
		expect(reviewer.cancelReviews("dm:1")).toBe(1);
		held.resolve();
		await pending;
		expect(existsSync(join(h.proposed, "stopped-reuse"))).toBe(false);
		expect(h.notified).toEqual([]);
		expect(skillsRefCalls(join(deps.workspaceDir, "..", "bin"))).toEqual([]);
		h.store.close();
	});

	test("a held gate resolving after stop cannot start a review", async () => {
		const h = harness();
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		deps.gate = {
			decide: async () => {
				await held;
				return { answers: { correction: 0.9 }, inputTokens: 1, cost: 0 };
			},
		};
		deps.reviewModel = async () => {
			throw new Error("cancelled gate started a review");
		};
		const reviewer = new Reviewer(deps);
		const pending = reviewer.considerTurn(turn());
		expect(reviewer.cancelReviews(h.convId)).toBe(1);
		release();
		await pending;
		expect(h.notified).toEqual([]);
		expect(existsSync(h.staging)).toBe(false);
		h.store.close();
	});

	test("shutdown drops every conversation's queued work without starting the next one", async () => {
		const h = harness();
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		let started = 0;
		deps.reviewModel = async () => {
			started++;
			throw new Error("shutdown started a review");
		};
		const reviewer = new Reviewer(deps);
		const instantGate = deps.gate;
		deps.gate = {
			decide: async () => {
				await held;
				return { answers: { correction: 0.9 }, inputTokens: 1, cost: 0 };
			},
		};
		const first = reviewer.considerTurn(turn({ turnSeq: 1 }));
		deps.gate = instantGate;
		const second = reviewer.considerTurn(turn({ conversationId: "dm:2", turnSeq: 2 }));
		const third = reviewer.considerTurn(turn({ conversationId: "dm:3", turnSeq: 3 }));
		await Bun.sleep(10);
		expect(reviewer.cancelAllReviews()).toBe(3);
		release();
		await Promise.all([first, second, third]);
		expect(started).toBe(0);
		h.store.close();
	});

	test("shutdown cancellation aborts a review without a live lane", async () => {
		const h = harness();
		const prompts: string[] = [];
		let release!: () => void;
		let started!: () => void;
		const parked = new Promise<void>((r) => {
			release = r;
		});
		const atModel = new Promise<void>((r) => {
			started = r;
		});
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			prompts,
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "shutdown/SKILL.md", content: SKILL_MD("shutdown") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		const inner = deps.reviewModel;
		deps.reviewModel = async (conv) => {
			const result = await inner(conv);
			started();
			await parked;
			return result;
		};
		const reviewer = new Reviewer(deps);
		const pending = reviewer.considerTurn(turn());
		await atModel;
		expect(reviewer.cancelAllReviews()).toBe(1);
		release();
		await pending;
		expect(readdirSync(h.skills)).not.toContain("shutdown");
		expect(h.notified).toEqual([]);
		h.store.close();
	});

	test("stop while skills-ref validates discards staging instead of proposing", async () => {
		const h = harness();
		const binDir = tmpDir("goblin-test-");
		const started = join(binDir, "started");
		const release = join(binDir, "release");
		const bin = join(binDir, "skills-ref");
		writeFileSync(
			bin,
			`#!/bin/sh\ntouch "${started}"\nwhile [ ! -e "${release}" ]; do sleep 0.01; done\nexit 0\n`,
		);
		chmodSync(bin, 0o755);
		const deps = h.depsFor({
			nouls: { correction: 0.9, procedure: 0 },
			script: [
				{
					calls: [
						{
							name: "write_file",
							input: { path: "stopped/SKILL.md", content: SKILL_MD("stopped") },
						},
					],
				},
				{ text: "saved" },
			],
		});
		deps.skillsRefBin = bin;
		const reviewer = new Reviewer(deps);
		const pending = reviewer.considerTurn(turn());
		try {
			await waitUntil(() => existsSync(started), "gate starts", 2_000);
			// Await the marker rather than a timer: the validator has started.
			expect(existsSync(started)).toBe(true);
			expect(reviewer.cancelReviews(h.convId)).toBe(1);
		} finally {
			writeFileSync(release, "go");
			await pending;
		}
		expect(readdirSync(h.skills)).not.toContain("stopped");
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		h.store.close();
	});
	test("abort during model resolution reaches the provider", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0 } });
		let release!: () => void;
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const inner = deps.reviewModel;
		let resolving = false;
		deps.reviewModel = async (conv) => {
			resolving = true;
			await parked;
			return inner(conv);
		};
		const reviewer = new Reviewer(deps);
		const pending = reviewer.considerTurn(turn());
		await waitUntil(() => resolving, "resolution starts");
		expect(resolving).toBe(true);
		expect(reviewer.cancelReviews(h.convId)).toBe(1);
		release();
		await pending;
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		const messages = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => (JSON.parse(line) as { msg: string }).msg);
		expect(messages).toContain("reviewer review cancelled — staging discarded");
		expect(messages).not.toContain("review model call");
		h.store.close();
	});
	test("queued reviews are dropped and the in-flight one aborts — staging discarded, live untouched", async () => {
		const h = harness();
		const logFile = join(h.workspace, "goblin.log");
		setLogFile(logFile);
		let release!: () => void;
		const park = new Promise<void>((r) => {
			release = r;
		});
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.9 } });
		const inner = deps.reviewModel;
		let resolves = 0;
		deps.reviewModel = async (conv) => {
			resolves += 1;
			const n = resolves;
			if (n === 1) {
				return {
					ref: "fake/hang",
					model: fakeReviewModel(
						[
							{
								calls: [
									{
										name: "write_file",
										input: { path: "doomed/SKILL.md", content: SKILL_MD("doomed") },
									},
								],
							},
							{ text: "saved" },
						],
						() => park,
					),
				};
			}
			return inner(conv);
		};
		const reviewer = new Reviewer(deps);
		const p1 = reviewer.considerTurn(turn({ turnSeq: 1 }));
		await waitUntil(() => resolves >= 1, "resolution lands");
		await Bun.sleep(20); // review 1 in-flight at its write step
		const p2 = reviewer.considerTurn(turn({ turnSeq: 2 }));
		await Bun.sleep(20); // review 2 queued behind the parked one
		expect(reviewer.cancelReviews("dm:1")).toBe(2);
		release();
		await p1; // cancelled — resolves, not rejects
		await p2;
		// The queued review never started; the in-flight one aborted and
		// discarded its staging; the live catalog never saw a byte.
		expect(resolves).toBe(1);
		expect(() => readFileSync(join(h.skills, "doomed", "SKILL.md"))).toThrow();
		expect(readdirSync(h.staging)).toEqual([]);
		expect(h.notified).toEqual([]);
		const cancelled = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((e) => typeof e.msg === "string" && e.msg.startsWith("reviewer review cancelled"))
			.map((e) => e.msg);
		expect(cancelled).toContain("reviewer review cancelled — dropped from queue");
		expect(cancelled).toContain("reviewer review cancelled — aborting in-flight");
		expect(cancelled).toContain("reviewer review cancelled — staging discarded");
		h.store.close();
	});

	test("cancelling one conversation leaves another's reviews alone", async () => {
		const h = harness();
		let release!: () => void;
		const park = new Promise<void>((r) => {
			release = r;
		});
		const deps = h.depsFor({ nouls: { correction: 0.9, procedure: 0.9 } });
		deps.reviewModel = async () => ({
			ref: "fake/hang",
			model: fakeReviewModel([{ text: "idle" }], () => park),
		});
		const reviewer = new Reviewer(deps);
		const p1 = reviewer.considerTurn(turn({ conversationId: "dm:1", turnSeq: 1 }));
		await Bun.sleep(50); // review in-flight, parked
		expect(reviewer.cancelReviews("dm:99")).toBe(0);
		release();
		await p1;
		h.store.close();
	});
});

describe("reviewer evidence payload", () => {
	test("the payload carries tool name, truncated args, truncated result, and ok/fail", async () => {
		const h = harness();
		const prompts: string[] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.1, procedure: 0.95 },
			prompts,
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(deps).considerTurn(
			turn({
				toolDigest: [
					digestEntry(),
					digestEntry({
						tool: "read_file",
						args: '{"path":"a.pdf"}',
						result: "binary file (a.pdf)",
						ok: true,
					}),
					digestEntry({
						tool: "bash",
						args: '{"cmd":"rm -rf x"}',
						result: "command failed: nope",
						ok: false,
					}),
				],
			}),
		);
		const prompt = prompts.map(promptText).join("\n");
		expect(prompt).toContain("- bash — ok");
		expect(prompt).toContain('args: {"cmd":"ls"}');
		expect(prompt).toContain("result: ok");
		expect(prompt).toContain("- read_file — ok");
		expect(prompt).toContain("- bash — FAILED");
		expect(prompt).toContain("command failed: nope");
		expect(prompt).toContain("Current skills catalog:");
		h.store.close();
	});

	test("the turn's built-in tool inventory rides the review prompt", async () => {
		const h = harness();
		const prompts: string[] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.95, procedure: 0 },
			prompts,
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(deps).considerTurn(
			turn({
				toolInventory: [
					{ name: "bash", description: "run a shell command" },
					{ name: "transcribe", description: "transcribe an attached audio file" },
				],
			}),
			prior(),
		);
		const prompt = promptText(prompts[0]!);
		expect(prompt).toContain("Built-in tools the turn could call");
		expect(prompt).toContain("- bash — run a shell command");
		expect(prompt).toContain("- transcribe — transcribe an attached audio file");
		// The no-wrapper rule is the point of the inventory — it rides
		// the system prompt (promptText reads message contents only).
		expect(prompts[0]).toContain("Never propose a wrapper for machinery that already exists");
		h.store.close();
	});

	test("a correction trigger includes the prior turn; a procedure trigger does not", async () => {
		const h = harness();
		const prompts: string[] = [];
		const correctionDeps = h.depsFor({
			nouls: { correction: 0.95, procedure: 0.1 },
			prompts,
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(correctionDeps).considerTurn(turn(), prior());
		expect(prompts).toHaveLength(1);
		const correctionPrompt = promptText(prompts[0]!);
		expect(correctionPrompt).toContain("The turn this correction refers back to:");
		expect(correctionPrompt).toContain("sort the pdfs");
		expect(correctionPrompt).toContain("sorted them wrongly");
		expect(correctionPrompt).toContain("- read_file — FAILED");

		const procedurePrompts: string[] = [];
		const procedureDeps = h.depsFor({
			nouls: { correction: 0.1, procedure: 0.95 },
			prompts: procedurePrompts,
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(procedureDeps).considerTurn(turn(), prior());
		expect(promptText(procedurePrompts[0]!)).not.toContain("refers back to");
		h.store.close();
	});

	test("the latest operator message and the current answer are always present", async () => {
		const h = harness();
		const prompts: string[] = [];
		const deps = h.depsFor({
			nouls: { correction: 0.95, procedure: 0 },
			prompts,
			script: [{ text: "nothing worth saving" }],
		});
		await new Reviewer(deps).considerTurn(
			turn({
				operatorTexts: [`OLDHEAD ${"old noise ".repeat(2000)}TAILMARKER`, "the actual correction"],
				replyText: `HEAD${"x".repeat(20_000)}`,
				toolDigest: new Array(8).fill(digestEntry()),
			}),
			prior(),
		);
		const prompt = promptText(prompts[0]!);
		expect(prompt).toContain("the actual correction");
		expect(prompt).toContain("HEAD");
		// The old message survives only as its bounded tail — its head
		// (and everything older) is dropped first.
		expect(prompt).not.toContain("OLDHEAD");
		h.store.close();
	});

	test("summarize truncates to the limit and marks the cut; toolOk reads the tool shapes", () => {
		const long = "y".repeat(500);
		const cut = summarize({ cmd: long }, 40);
		expect(cut.length).toBeLessThanOrEqual(41);
		expect(cut.endsWith("…")).toBe(true);
		expect(summarize("short", 40)).toBe("short");
		expect(toolOk({ error: "nope" })).toBe(false);
		expect(toolOk({ exit_code: 1 })).toBe(false);
		expect(toolOk({ exit_code: 0 })).toBe(true);
		expect(toolOk({ text: "fine" })).toBe(true);
		expect(toolOk("plain")).toBe(true);
	});
});

describe("reviewer confinement", () => {
	test("absolute and parent-relative paths refuse; inside paths pass", async () => {
		const h = harness();
		const tools = reviewTools(h.skills);
		const write = tools.write_file as unknown as { execute: (i: unknown) => Promise<unknown> };
		expect(
			await write.execute({ path: join(h.workspace, "..", "evil.txt"), content: "x" }),
		).toEqual({
			error: expect.stringContaining("escapes the skills directory"),
		});
		expect(await write.execute({ path: "../evil.txt", content: "x" })).toEqual({
			error: expect.stringContaining("escapes the skills directory"),
		});
		expect(await write.execute({ path: "ok/SKILL.md", content: SKILL_MD("ok") })).toEqual({
			path: join(h.skills, "ok", "SKILL.md"),
			bytes: expect.any(Number),
		});
		h.store.close();
	});

	test("a deep, not-yet-existing path inside the root passes", async () => {
		const h = harness();
		const tools = reviewTools(h.skills);
		const write = tools.write_file as unknown as { execute: (i: unknown) => Promise<unknown> };
		expect(await write.execute({ path: "brand/new/SKILL.md", content: SKILL_MD("brand") })).toEqual(
			{
				path: join(h.skills, "brand", "new", "SKILL.md"),
				bytes: expect.any(Number),
			},
		);
		h.store.close();
	});

	test("a symlink inside skills pointing outside is refused for read and write", async () => {
		const h = harness();
		const outside = join(h.workspace, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "secret.md"), "operator data");
		symlinkSync(outside, join(h.skills, "link"));
		const tools = reviewTools(h.skills);
		const read = tools.read_file as unknown as { execute: (i: unknown) => Promise<unknown> };
		const write = tools.write_file as unknown as { execute: (i: unknown) => Promise<unknown> };
		expect(await read.execute({ path: "link/secret.md" })).toEqual({
			error: expect.stringContaining("escapes the skills directory"),
		});
		expect(await write.execute({ path: "link/new.md", content: "nope" })).toEqual({
			error: expect.stringContaining("escapes the skills directory"),
		});
		expect(() => readFileSync(join(outside, "new.md"))).toThrow();
		h.store.close();
	});

	test("an escaping review writes nothing and proposes nothing", async () => {
		const h = harness();
		const outside = join(h.workspace, "..", "escaped.txt");
		await new Reviewer(
			h.depsFor({
				nouls: { correction: 0.9, procedure: 0.1 },
				script: [
					{ calls: [{ name: "write_file", input: { path: outside, content: "nope" } }] },
					{ text: "done" },
				],
			}),
		).considerTurn(turn());
		expect(() => readFileSync(outside)).toThrow();
		expect(h.notified).toEqual([]);
		expect(h.store.history(h.convId)).toHaveLength(0);
		h.store.close();
	});

	test("confineTools leaves tool-less entries alone", () => {
		const tools = confineTools(
			{
				plain: defineTool({
					description: "plain",
					input: z.object({}),
					execute: () => "ok",
				}),
			},
			"/root",
		);
		expect(tools.plain).toMatchObject({ description: "plain" });
	});
});

describe("buildGateState", () => {
	test("bounded, tail-first operator text, counted tools", () => {
		const state = buildGateState(
			turn({
				operatorTexts: [`HEADMARKER ${"old ".repeat(5000)}CORRECTION`, "latest"],
				replyText: `HEAD${"x".repeat(20_000)}TAILMARKER`,
				toolNames: ["bash", "read_file", "bash", "bash"],
			}),
		);
		expect(state.length).toBeLessThan(24_000);
		expect(state).toContain("CORRECTION");
		expect(state).toContain("latest");
		expect(state).not.toContain("HEADMARKER");
		expect(state).toContain("HEAD");
		expect(state).not.toContain("TAILMARKER");
		expect(state).toContain("tools: bash ×3, read_file (4 total)");
	});

	test("empty turns still shape a state", () => {
		const state = buildGateState(
			turn({ operatorTexts: [], replyText: "", toolNames: [], toolDigest: [] }),
		);
		expect(state).toContain("tools: (none) (0 total)");
	});
});
