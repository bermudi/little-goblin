import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "../tool.ts";
import { z } from "zod";
import { buildSystemPrompt, PROMPT_SECTIONS } from "../agent/prompt.ts";
import { paths } from "../home-layout.ts";
import type { PromptMessage } from "../prompt-message.ts";
import { useHome } from "../testkit.ts";
import { estimateHistoryChars, measurePrompt, splitSystemPrompt } from "./itemize.ts";

const conv = {
	id: "dm-1",
	chatId: 1,
	threadId: null,
	title: null,
	titleImplicit: false,
	model: null,
	thinking: null,
	voice: false,
	memoryExcluded: false,
	memoryExcludedByProject: false,
	projectId: null,
	parentId: null,
	agentType: null,
	programRunId: null,
	persona: "personal" as const,
	archivedAt: null,
	pinnedAt: null,
	epoch: 0,
	createdAt: new Date().toISOString(),
};

const fullSystem = [
	"soul text here",
	"",
	PROMPT_SECTIONS.environment,
	"",
	"- Tools: bash.",
	"",
	`${PROMPT_SECTIONS.project}goblin`,
	"",
	"project instructions",
	"",
	PROMPT_SECTIONS.agents,
	"",
	"operating notes",
	"",
	PROMPT_SECTIONS.user,
	"",
	"operator model",
	"",
	PROMPT_SECTIONS.skills,
	"",
	"skills catalog",
].join("\n");

describe("splitSystemPrompt", () => {
	test("sections account for every character of the text", () => {
		const s = splitSystemPrompt(fullSystem);
		expect(s.identity + s.environment + s.project + s.agentsMd + s.userMd + s.skills).toBe(
			fullSystem.length,
		);
	});

	test("each chunk lands on the section that opened it", () => {
		const s = splitSystemPrompt(fullSystem);
		expect(fullSystem.slice(0, s.identity)).toBe("soul text here\n");
		expect(fullSystem.slice(fullSystem.length - s.skills)).toBe(
			`\n${PROMPT_SECTIONS.skills}\n\nskills catalog`,
		);
		expect(fullSystem.slice(s.identity, s.identity + s.environment)).toContain("- Tools: bash.");
		expect(
			fullSystem.slice(fullSystem.length - s.skills - s.userMd, fullSystem.length - s.skills),
		).toContain("operator model");
	});

	test("absent sections read zero and their would-be content joins the previous section", () => {
		const text = ["soul", "", PROMPT_SECTIONS.environment, "", "- Tools: bash."].join("\n");
		const s = splitSystemPrompt(text);
		expect(s.identity + s.environment).toBe(text.length);
		expect(s.project).toBe(0);
		expect(s.agentsMd).toBe(0);
		expect(s.userMd).toBe(0);
		expect(s.skills).toBe(0);
		expect(s.environment).toBeGreaterThan("soul\n".length);
	});

	test("a text with no markers is all identity", () => {
		const s = splitSystemPrompt("just a persona");
		expect(s.identity).toBe("just a persona".length);
		expect(s.environment + s.project + s.agentsMd + s.userMd + s.skills).toBe(0);
	});

	test("the real builder's output splits without residue", () => {
		const home = useHome("goblin-itemize-");
		process.env.GOBLIN_HOME = home;
		try {
			mkdirSync(paths.workspace(), { recursive: true });
			writeFileSync(paths.soul(), "I am goblin.\n");
			writeFileSync(paths.agents(), "Operating notes.\n");
			writeFileSync(paths.user(), "The operator.\n");
			const { text } = buildSystemPrompt(conv, ["bash"]);
			const s = splitSystemPrompt(text);
			expect(s.identity + s.environment + s.project + s.agentsMd + s.userMd + s.skills).toBe(
				text.length,
			);
			expect(s.agentsMd).toBeGreaterThan(0);
			expect(s.userMd).toBeGreaterThan(0);
		} finally {
			delete process.env.GOBLIN_HOME;
		}
	});
});

describe("measurePrompt", () => {
	const probe = defineTool({
		description: "probe things",
		input: z.object({ cmd: z.string() }),
		execute: async () => "probe-result",
	});

	test("tool definitions cost more than their descriptions alone", () => {
		const messages: PromptMessage[] = [{ role: "user", content: "hi" }];
		const bare = measurePrompt("sys", {}, messages);
		const withTool = measurePrompt("sys", { probe }, messages);
		expect(bare.toolDefs).toBe(0);
		expect(withTool.toolDefs).toBeGreaterThan("probe".length + "probe things".length);
	});

	test("tool-call inputs and tool results land in the history subset", () => {
		const messages: PromptMessage[] = [
			{ role: "user", content: "hello" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "running" },
					{ type: "tool-call", toolCallId: "c1", toolName: "probe", input: { cmd: "ls" } },
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "probe",
						output: { type: "text", value: "file.txt" },
					},
				],
			},
		];
		const s = measurePrompt("sys", {}, messages);
		expect(s.history).toBeGreaterThan(s.toolResults);
		expect(s.toolResults).toBe(JSON.stringify({ cmd: "ls" }).length + "file.txt".length);
		expect(s.history).toBe(
			"hello".length + "running".length + JSON.stringify({ cmd: "ls" }).length + "file.txt".length,
		);
	});

	test("binary media is charged at its base64 size, not JSON-of-bytes", () => {
		const messages: PromptMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "file", mediaType: "image/png", data: new Uint8Array(30) },
				],
			},
		];
		const s = measurePrompt("sys", {}, messages);
		expect(s.history).toBe("look".length + Math.ceil((30 * 4) / 3));
	});

	test("cyclic tool inputs fail instead of counting as zero characters", () => {
		const input: Record<string, unknown> = {};
		input.self = input;
		expect(() =>
			measurePrompt("sys", {}, [
				{
					role: "assistant",
					content: [{ type: "tool-call", toolCallId: "c1", toolName: "probe", input }],
				},
			]),
		).toThrow(TypeError);
	});

	test("bigint tool inputs fail instead of counting as zero characters", () => {
		expect(() =>
			measurePrompt("sys", {}, [
				{
					role: "assistant",
					content: [{ type: "tool-call", toolCallId: "c1", toolName: "probe", input: { n: 1n } }],
				},
			]),
		).toThrow(TypeError);
	});

	test("a tool's JSON schema is converted once per tool object, not per measure", () => {
		let accesses = 0;
		const counting = defineTool({
			description: "counting probe",
			get input() {
				accesses++;
				return z.object({ cmd: z.string() });
			},
			execute: () => "unused",
		});
		const tools = { counting };
		const first = measurePrompt("sys", tools, []);
		const second = measurePrompt("sys", tools, []);
		expect(second.toolDefs).toBe(first.toolDefs);
		expect(accesses).toBe(1);
	});

	test("tool schema conversion failures propagate", () => {
		const invalid = defineTool({
			description: "test tool",
			input: z.object({ date: z.date() }),
			execute: async () => "unused",
		});
		expect(() => measurePrompt("sys", { invalid }, [])).toThrow();
	});

	test("segments compose: system split + tools + history", () => {
		const messages: PromptMessage[] = [{ role: "user", content: "hi" }];
		const s = measurePrompt(fullSystem, { probe }, messages);
		expect(s.identity + s.environment + s.project + s.agentsMd + s.userMd + s.skills).toBe(
			fullSystem.length,
		);
		expect(s.history).toBe(2);
		expect(s.toolResults).toBe(0);
	});
});

describe("content tool outputs", () => {
	test("file parts charge media cost, never jsonLen of the bytes", () => {
		const png = new Uint8Array(900_000);
		const messages: PromptMessage[] = [
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "screenshot",
						output: {
							type: "content",
							value: [
								{ type: "text", text: "caption" },
								{
									type: "file",
									mediaType: "image/png",
									data: { type: "data", data: png },
								},
							],
						},
					},
				],
			},
		];
		expect(estimateHistoryChars(messages)).toBe(8000 + "caption".length);
	});
});

describe("the context meter", () => {
	test("does not take a heading quoted in an earlier section for the later section", () => {
		const system = [
			"identity",
			"## environment",
			"the folder has a ## skills note",
			"## AGENTS.md — your operating notes",
			"notes",
			"## skills",
			"a skill",
		].join("\n");
		const quoted = system.replace("a ## skills note", "a\n## skills\nnote");
		expect(splitSystemPrompt(quoted).skills).toBe("\n## skills\na skill".length);
	});
});

