import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentChildSystemPrompt } from "./agent-types.ts";
import { systemPromptFor } from "./agent/prompt.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { listPromptInputs, trustPromptInput } from "./prompt-review.ts";
import { openSources } from "./sources.ts";
import { useHome } from "./testkit.ts";

test("reviewing exact prompt versions admits new chats but a changed input marks them again", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User v1");
		const botFolder = join(paths.workspace(), "bots", "fixture");
		mkdirSync(botFolder, { recursive: true });
		writeFileSync(join(botFolder, "MEMORY.md"), "Bot memory\n");
		const bot = { id: "fixture", name: "Fixture", instructions: "Bot rules", folder: botFolder };
		const deps = { bots: [bot], sources: openSources(store.db) };
		const initial = listPromptInputs(deps);
		expect(initial.some((input) => input.key === `bot:${bot.id}` && input.group.includes(bot.name))).toBe(true);
		expect(initial.some((input) => input.key === `bot:${bot.id}:MEMORY.md` && input.text === "Bot memory")).toBe(true);
		for (const input of initial) {
			expect(trustPromptInput(deps, input.key, input.sha256!)).toBe("trusted");
		}
		const oldChat = store.resolve({ kind: "dm", chatId: 10 }, paths.workspace());
		deps.sources.markConversation(oldChat.id, ["outside:test"]);
		expect(deps.sources.isMarked(oldChat.id)).toBe(true);

		const next = store.resolve({ kind: "dm", chatId: 11 }, paths.workspace());
		systemPromptFor(store, next, ["bash"], { bot, workdir: botFolder }, [], deps.sources);
		expect(deps.sources.isMarked(next.id)).toBe(false);
		expect(deps.sources.isMarked(oldChat.id)).toBe(true);

		writeFileSync(paths.user(), "User v2");
		const changed = store.resolve({ kind: "dm", chatId: 12 }, paths.workspace());
		systemPromptFor(store, changed, ["bash"], { bot, workdir: botFolder }, [], deps.sources);
		expect(deps.sources.isMarked(changed.id)).toBe(true);
		expect(listPromptInputs(deps).find((input) => input.key === paths.user())?.trust).toBe("untrusted");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("stale trust hash records nothing and agent type trust admits a child prompt", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		mkdirSync(paths.agentTypes(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		const typePath = join(paths.agentTypes(), "general.md");
		writeFileSync(typePath, "---\ndescription: General task\n---\nChild prompt");
		const deps = { bots: [], sources: openSources(store.db) };
		const user = listPromptInputs(deps).find((input) => input.key === paths.user())!;
		expect(trustPromptInput(deps, user.key, "0".repeat(64))).toBe("changed");
		expect(deps.sources.lookup("prompt", user.key, user.text!).trust).toBe("untrusted");
		const type = listPromptInputs(deps).find((input) => input.key === typePath)!;
		expect(type.group).toBe("Agent types");
		expect(trustPromptInput(deps, type.key, type.sha256!)).toBe("trusted");
		const child = store.resolve({ kind: "dm", chatId: 20 }, paths.workspace());
		const childConversation = { ...child, agentType: "general" };
		agentChildSystemPrompt(store, childConversation, paths.agentTypes(), undefined, deps.sources);
		expect(deps.sources.isMarked(child.id)).toBe(false);
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("renaming a reviewed bot marks its next chat while the prompt stays stable per version", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		const sources = openSources(store.db);
		const original = { id: "rename", name: "Before", instructions: "Rules", folder: null };
		const deps = { bots: [original], sources };
		for (const input of listPromptInputs(deps)) trustPromptInput(deps, input.key, input.sha256!);
		const changedBot = { ...original, name: "After" };
		const changedDeps = { bots: [changedBot], sources };
		const one = store.resolve({ kind: "dm", chatId: 31 }, paths.workspace());
		const prompt1 = systemPromptFor(store, one, ["bash"], { bot: changedBot, workdir: paths.workspace() }, [], sources);
		expect(sources.isMarked(one.id)).toBe(true);
		expect(prompt1.text).toBe(systemPromptFor(store, one, ["bash"], { bot: changedBot, workdir: paths.workspace() }, [], sources).text);
		expect(listPromptInputs(changedDeps).find((input) => input.key === "bot:rename")?.trust).toBe("untrusted");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("a skipped skill is listed as a source and marks new chats", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		mkdirSync(join(paths.skills(), "mismatch"), { recursive: true });
		writeFileSync(join(paths.skills(), "mismatch", "SKILL.md"), "---\nname: other\ndescription: Unreviewed metadata\n---\n");
		const sources = openSources(store.db);
		const deps = { bots: [], sources };
		const skipped = listPromptInputs(deps).find((input) => input.label === "Skill (could not load): mismatch")!;
		expect(skipped.text).toBe('- mismatch — name "other" does not match directory "mismatch"');
		const conv = store.resolve({ kind: "dm", chatId: 32 }, paths.workspace());
		const built = systemPromptFor(store, conv, ["bash"], undefined, [], sources);
		expect(built.text).toBe(systemPromptFor(store, conv, ["bash"], undefined, [], sources).text);
		expect(sources.isMarked(conv.id)).toBe(true);
		expect(sources.originsOf(conv.id)).toContain(`prompt:${skipped.key}`);
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("a skill folder with no SKILL.md is listed with its rendered line and can be trusted", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		mkdirSync(join(paths.skills(), "empty"), { recursive: true });
		const deps = { bots: [], sources: openSources(store.db) };
		const row = listPromptInputs(deps).find((input) => input.label === "Skill (could not load): empty");
		expect(row?.text).toBe("- empty — no SKILL.md");
		expect(trustPromptInput(deps, row?.key ?? "", row?.sha256 ?? "")).toBe("trusted");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("a linked skill whose SKILL.md resolves to another file name is refused", () => {
	const home = useHome("goblin-prompt-review-");
	const outside = useHome("goblin-prompt-review-outside-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		writeFileSync(join(outside, "secret.txt"), "---\nname: sneaky\ndescription: d\n---\nSENTINEL-OUTSIDE\n");
		mkdirSync(join(paths.skills(), "sneaky"), { recursive: true });
		symlinkSync(join(outside, "secret.txt"), join(paths.skills(), "sneaky", "SKILL.md"));
		const rows = listPromptInputs({ bots: [], sources: openSources(store.db) });
		const row = rows.find((input) => input.key === join(paths.skills(), "sneaky", "SKILL.md"));
		expect(row).toMatchObject({ text: null, sha256: null, trust: "untrusted" });
		expect(JSON.stringify(rows)).not.toContain("SENTINEL-OUTSIDE");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("a skipped skill read through a refused link shows none of that file", () => {
	const home = useHome("goblin-prompt-review-");
	const outside = useHome("goblin-prompt-review-outside-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		writeFileSync(join(outside, "secret.txt"), "---\nname: SENTINELNAME\ndescription: d\n---\n");
		mkdirSync(join(paths.skills(), "leak"), { recursive: true });
		symlinkSync(join(outside, "secret.txt"), join(paths.skills(), "leak", "SKILL.md"));
		const rows = listPromptInputs({ bots: [], sources: openSources(store.db) });
		const row = rows.find((input) => input.key === join(paths.skills(), "leak", "SKILL.md"));
		expect(row).toMatchObject({ text: null, sha256: null, trust: "untrusted" });
		expect(JSON.stringify(rows)).not.toContain("SENTINELNAME");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("a malformed agent type stays visible without blocking trust of SOUL.md", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		mkdirSync(paths.agentTypes(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		writeFileSync(join(paths.agentTypes(), "broken.md"), "not frontmatter");
		const deps = { bots: [], sources: openSources(store.db) };
		const rows = listPromptInputs(deps);
		expect(rows.find((input) => input.key === join(paths.agentTypes(), "broken.md"))).toMatchObject({
			text: null,
			trust: "untrusted",
		});
		const soul = rows.find((input) => input.key === paths.soul())!;
		expect(trustPromptInput(deps, soul.key, soul.sha256!)).toBe("trusted");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("multiple bots share one review row set and a missing bot workdir does not block review", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		writeFileSync(paths.agents(), "Agent notes");
		writeFileSync(paths.user(), "User");
		const deps = {
			bots: [
				{ id: "first", name: "First", instructions: "Rules one", folder: join(home, "missing-one") },
				{ id: "second", name: "Second", instructions: "Rules two", folder: join(home, "missing-two") },
			],
			sources: openSources(store.db),
		};
		const rows = listPromptInputs(deps);
		expect(rows.filter((input) => input.key === paths.soul())).toHaveLength(1);
		expect(rows.filter((input) => input.key.startsWith("bot:"))).toHaveLength(2);
		expect(rows.find((input) => input.key === "bot:first")?.text).toBe("This chat belongs to First.\nRules one");
		expect(rows.find((input) => input.key === "bot:second")?.text).toBe("This chat belongs to Second.\nRules two");
	} finally {
		store.close();
		delete process.env.GOBLIN_HOME;
	}
});

test("linked skills outside Goblin home are reviewable, but links into home stay hidden", () => {
	const home = useHome("goblin-prompt-review-");
	process.env.GOBLIN_HOME = home;
	const store = openStore(join(home, "state.sqlite"));
	const externalRoot = mkdtempSync(join(tmpdir(), "goblin-linked-skill-"));
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		mkdirSync(paths.skills(), { recursive: true });
		const externalSkill = join(externalRoot, "external");
		mkdirSync(externalSkill, { recursive: true });
		const externalBody = "---\nname: external\ndescription: Outside skill\n---\nOutside body";
		writeFileSync(join(externalSkill, "SKILL.md"), externalBody);
		symlinkSync(externalSkill, join(paths.skills(), "external"), "dir");

		const inHomeSkill = join(paths.agentTypes(), "hidden-skill");
		mkdirSync(inHomeSkill, { recursive: true });
		const hiddenBody = "---\nname: hidden\ndescription: Private skill\n---\nPrivate body";
		writeFileSync(join(inHomeSkill, "SKILL.md"), hiddenBody);
		symlinkSync(inHomeSkill, join(paths.skills(), "hidden"), "dir");

		const deps = { bots: [], sources: openSources(store.db) };
		const rows = listPromptInputs(deps);
		const external = rows.find((input) => input.key === join(paths.skills(), "external", "SKILL.md"))!;
		expect(external.text).toBe(externalBody);
		expect(trustPromptInput(deps, external.key, external.sha256!)).toBe("trusted");
		const hidden = rows.find((input) => input.key === join(paths.skills(), "hidden", "SKILL.md"))!;
		expect(hidden).toMatchObject({ text: null, sha256: null, trust: "untrusted" });
		expect(hidden.label).toContain("points outside the allowed folder; not shown");
		expect(trustPromptInput(deps, hidden.key, "0".repeat(64))).toBe("unreadable");
		expect(deps.sources.lookup("prompt", hidden.key, hiddenBody).trust).toBe("untrusted");
	} finally {
		store.close();
		rmSync(externalRoot, { recursive: true, force: true });
		delete process.env.GOBLIN_HOME;
	}
});
