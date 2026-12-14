import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./conversation.ts";
import { openSources } from "./sources.ts";
import {
	agentChildSystemPrompt,
	COMPUTER_AGENT_TYPE,
	GENERAL_AGENT_TYPE,
	loadAgentTypes,
} from "./agent-types.ts";
import { tmpDb, tmpDir, useHome } from "./testkit.ts";

function typeDir(): string {
	const dir = join(tmpDir("goblin-agent-types-"), "agents");
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("agent types", () => {
	test("missing dir is the built-in catalog", () => {
		useHome("goblin-agent-types-");
		const types = loadAgentTypes(join(tmpDir("goblin-agent-types-"), "absent"));
		expect([...types.keys()]).toEqual(["general", "computer"]);
		expect(types.get("general")).toBe(GENERAL_AGENT_TYPE);
		expect(types.get("computer")).toBe(COMPUTER_AGENT_TYPE);
	});

	test("the computer type carries the desktop tools, ask_operator and request_login", () => {
		expect(COMPUTER_AGENT_TYPE.tools).toEqual([
			"inspect",
			"act",
			"launch",
			"screenshot",
			"ask_operator",
			"request_login",
		]);
		expect(COMPUTER_AGENT_TYPE.systemPrompt).toContain("observation_id");
		expect(COMPUTER_AGENT_TYPE.systemPrompt).toContain("ask_operator");
	});

	test("operator files load and a general.md replaces the built-in", () => {
		const dir = typeDir();
		writeFileSync(
			join(dir, "code-reader.md"),
			"---\ndescription: Reads code.\n---\nYou read code.",
		);
		writeFileSync(
			join(dir, "general.md"),
			"---\ndescription: My own generalist.\nmodel: openrouter/x\ntools: [read, bash]\n---\nCustom body.",
		);
		const types = loadAgentTypes(dir);
		expect(types.get("code-reader")).toMatchObject({
			name: "code-reader",
			description: "Reads code.",
			systemPrompt: "You read code.",
		});
		expect(types.get("general")).toMatchObject({
			description: "My own generalist.",
			model: "openrouter/x",
			tools: ["read", "bash"],
			systemPrompt: "Custom body.",
		});
	});

	test("uncapped is off unless a type file sets it; the built-ins state it", () => {
		const dir = typeDir();
		writeFileSync(join(dir, "reader.md"), "---\ndescription: Reads long.\nuncapped: true\n---\nRead.");
		writeFileSync(join(dir, "plain.md"), "---\ndescription: Plain.\n---\nPlain.");
		writeFileSync(join(dir, "wrong.md"), "---\ndescription: W.\nuncapped: yes please\n---\nW.");
		expect(() => loadAgentTypes(dir)).toThrow(/wrong\.md: uncapped/);
		writeFileSync(join(dir, "wrong.md"), "---\ndescription: W.\nuncapped: false\n---\nW.");
		const types = loadAgentTypes(dir);
		expect(types.get("reader")?.uncapped).toBe(true);
		expect(types.get("plain")?.uncapped).toBe(false);
		expect(GENERAL_AGENT_TYPE.uncapped).toBe(false);
		expect(COMPUTER_AGENT_TYPE.uncapped).toBe(false);
	});

	test("a bad file fails loud naming the file", () => {
		const dir = typeDir();
		writeFileSync(join(dir, "broken.md"), "---\ndescription: x\nunknown: 1\n---\nBody.");
		expect(() => loadAgentTypes(dir)).toThrow(/agents\/broken\.md/);
	});

	test("missing description fails loud", () => {
		const dir = typeDir();
		writeFileSync(join(dir, "nodesc.md"), "---\nmodel: a/b\n---\nBody.");
		expect(() => loadAgentTypes(dir)).toThrow(/nodesc\.md: description/);
	});

	test("a malformed model ref fails loud", () => {
		const dir = typeDir();
		writeFileSync(join(dir, "badmodel.md"), "---\ndescription: d\nmodel: no-slash\n---\nBody.");
		expect(() => loadAgentTypes(dir)).toThrow(/badmodel\.md: model/);
	});

	test("an empty body and a bad name fail loud", () => {
		const dir = typeDir();
		writeFileSync(join(dir, "empty.md"), "---\ndescription: d\n---\n  \n");
		expect(() => loadAgentTypes(dir)).toThrow(/empty\.md: empty system prompt body/);
		const dir2 = typeDir();
		writeFileSync(join(dir2, "Bad_Name.md"), "---\ndescription: d\n---\nBody.");
		expect(() => loadAgentTypes(dir2)).toThrow(/Bad_Name\.md: type name/);
	});
});

describe("agent child system prompt", () => {
	test("child prompt markdown must match its exact reviewed bytes", () => {
		const home = useHome("goblin-agent-prompt-source-");
		const dir = typeDir();
		const path = join(dir, "researcher.md");
		const raw = "---\ndescription: Research.\n---\nResearch carefully.";
		writeFileSync(path, raw);
		const store = openStore(tmpDb("goblin-agent-prompt-source-"));
		const parent = store.resolve({ kind: "dm", chatId: 1 }, join(home, "w"));
		const sources = openSources(store.db);
		sources.recordReviewed("prompt", path, raw);
		const trustedChild = store.resolveAgentChild(parent, "researcher", "task", { model: "a/b", thinking: "low" }, "2026-11-16T00:00:00.000Z");
		agentChildSystemPrompt(store, trustedChild, dir, undefined, sources);
		expect(sources.isMarked(trustedChild.id)).toBe(false);

		writeFileSync(path, `${raw}\nchanged`);
		const changedChild = store.resolveAgentChild(parent, "researcher", "task", { model: "a/b", thinking: "low" }, "2026-11-16T00:00:00.000Z");
		agentChildSystemPrompt(store, changedChild, dir, undefined, sources);
		expect(sources.isMarked(changedChild.id)).toBe(true);
		expect(sources.originsOf(changedChild.id)).toContain(`agent-type:researcher`);
		store.close();
	});

	test("freezes per conversation and rebuilds after a clear", () => {
		const home = useHome("goblin-agent-prompt-");
		const store = openStore(tmpDb("goblin-agent-prompt-"));
		const sources = openSources(store.db);
		const parent = store.resolve({ kind: "dm", chatId: 1 }, join(home, "w"));
		const child = store.resolveAgentChild(parent, "general", "task", { model: "a/b", thinking: "low" }, "2026-11-16T00:00:00.000Z");
		const first = agentChildSystemPrompt(store, child, "/absent-dir", undefined, sources);
		expect(first.text).toBe(GENERAL_AGENT_TYPE.systemPrompt);
		expect(first.sources).toEqual(["agent-type:general"]);
		// Frozen: a second build with a CHANGED type file still serves the
		// snapshot byte-identically (cache stability, like prompt.ts).
		const dir = typeDir();
		writeFileSync(
			join(dir, "general.md"),
			"---\ndescription: changed.\n---\nChanged body.",
		);
		expect(agentChildSystemPrompt(store, child, dir, undefined, sources).text).toBe(first.text);
		// A compaction clear is the sanctioned rebuild boundary: the type
		// file as it stands now rebuilds it.
		store.clearPromptSnapshot(child.id);
		expect(agentChildSystemPrompt(store, child, dir, undefined, sources).text).toBe("Changed body.");
	});

	test("a child whose type vanished fails loud naming the file", () => {
		const home = useHome("goblin-agent-prompt-");
		const store = openStore(tmpDb("goblin-agent-prompt-"));
		const sources = openSources(store.db);
		const parent = store.resolve({ kind: "dm", chatId: 1 }, join(home, "w"));
		const child = store.resolveAgentChild(parent, "gone", "task", { model: "a/b", thinking: "low" }, "2026-11-16T00:00:00.000Z");
		expect(() => agentChildSystemPrompt(store, child, "/absent-dir", undefined, sources)).toThrow(
			/\/absent-dir\/gone\.md/,
		);
	});
});
