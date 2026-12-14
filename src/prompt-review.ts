import { loadAgentTypesForReview } from "./agent-types.ts";
import type { Bot } from "./bots.ts";
import { paths } from "./home-layout.ts";
import { log } from "./log.ts";
import { botPromptInputSources, promptInputSources } from "./agent/prompt.ts";
import type { PromptInputSource } from "./agent/prompt.ts";
import { sha256 } from "./sources.ts";
import type { SourceStore } from "./sources.ts";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

export interface PromptReviewInput {
	key: string;
	label: string;
	group: string;
	text: string | null;
	sha256: string | null;
	trust: "trusted" | "untrusted";
	origins: string[];
}

export interface PromptReviewDeps {
	bots: readonly Pick<Bot, "id" | "name" | "instructions" | "folder">[];
	sources: Pick<SourceStore, "lookup" | "recordReviewed">;
	promptSources?: () => PromptInputSource[];
}

function entry(source: PromptInputSource, group: string, sources: PromptReviewDeps["sources"]): PromptReviewInput {
	const digest = source.bytes === null ? null : sha256(source.bytes);
	const lookup = source.bytes === null
		? { trust: "untrusted" as const, origins: ["unknown"] }
		: sources.lookup("prompt", source.key, source.bytes);
	return {
		key: source.key,
		label: source.label,
		group,
		text: source.bytes,
		sha256: digest,
		trust: lookup.trust,
		origins: lookup.origins,
	};
}

function within(base: string, target: string): boolean {
	return target === base || target.startsWith(`${base}${sep}`);
}

function realPath(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

function isSecretPath(target: string): boolean {
	return [paths.auth(), paths.codexAuth()].some((path) => realPath(path) === target);
}

function filePathAllowed(
	key: string,
	sourceRealPath: string | undefined,
	bots: PromptReviewDeps["bots"],
): boolean | null {
	let base: string;
	let allowExternal = false;
	if (key === paths.soul() || key === paths.agents() || key === paths.user()) {
		base = paths.workspace();
	} else if (key.startsWith("bot:") && key.endsWith(":MEMORY.md")) {
		const botId = key.slice("bot:".length, -":MEMORY.md".length);
		const bot = bots.find((candidate) => candidate.id === botId);
		if (bot?.folder === null || bot?.folder === undefined) return false;
		base = bot.folder;
	} else if (isAbsolute(key)) {
		if (within(resolve(paths.agentTypes()), resolve(key))) {
			base = paths.agentTypes();
		} else if (within(resolve(paths.skills()), resolve(key))) {
			base = paths.skills();
			allowExternal = true;
		} else if (within(resolve(paths.skillsProposed()), resolve(key))) {
			base = paths.skillsProposed();
			allowExternal = true;
		} else {
			return false;
		}
	} else {
		return null;
	}
	const target = sourceRealPath;
	const realBase = realPath(base);
	if (target === undefined || !isAbsolute(target) || realBase === null || isSecretPath(target)) return false;
	if (!allowExternal) return within(realBase, target);
	if (basename(target) !== "SKILL.md") return false;
	const home = realPath(dirname(paths.workspace()));
	if (home === null) return false;
	if (!within(home, target)) return true;
	const workspace = realPath(paths.workspace());
	return workspace !== null && within(workspace, realBase) && within(realBase, target);
}

function refusedLabel(key: string): string {
	if (key === paths.soul()) return "SOUL.md (points outside the allowed folder; not shown)";
	if (key === paths.agents()) return "AGENTS.md (points outside the allowed folder; not shown)";
	if (key === paths.user()) return "USER.md (points outside the allowed folder; not shown)";
	if (key.startsWith("bot:") && key.endsWith(":MEMORY.md")) {
		return "MEMORY.md (points outside the allowed folder; not shown)";
	}
	if (within(resolve(paths.agentTypes()), resolve(key))) {
		return "Agent type file (points outside the allowed folder; not shown)";
	}
	return "Skill file (points outside the allowed folder; not shown)";
}

export function listPromptInputs(deps: PromptReviewDeps): PromptReviewInput[] {
	const rows: PromptReviewInput[] = [];
	const seen = new Set<string>();
	const add = (source: PromptInputSource, group: string) => {
		if (seen.has(source.key)) return;
		seen.add(source.key);
		const allowed = filePathAllowed(source.key, source.realPath, deps.bots);
		const refused = source.rendered === true
			? source.realPath !== undefined && allowed === false
			: allowed === false;
		if (refused) {
			log.warn("prompt input review refused", { key: source.key, reason: "outside allowed folder" });
			rows.push({
				key: source.key,
				label: refusedLabel(source.key),
				group,
				text: null,
				sha256: null,
				trust: "untrusted",
				origins: ["unknown"],
			});
			return;
		}
		rows.push(entry(source, group, deps.sources));
	};
	for (const source of deps.promptSources?.() ?? promptInputSources({ bot: null, workdir: paths.workspace() })) {
		add(source, "Goblin");
	}
	for (const bot of deps.bots) {
		for (const source of botPromptInputSources(bot)) add(source, `Bot: ${bot.name} (${bot.id})`);
	}
	const agentTypes = loadAgentTypesForReview(paths.agentTypes());
	for (const type of agentTypes.types) {
		if (type.sourcePath === undefined || type.sourceBytes === undefined) continue;
		add({
			key: type.sourcePath,
			label: `${type.name} agent type`,
			bytes: type.sourceBytes,
			...(type.sourceRealPath === undefined ? {} : { realPath: type.sourceRealPath }),
		}, "Agent types");
	}
	for (const unreadable of agentTypes.unreadable) {
		add({ key: unreadable.path, label: `${unreadable.name} agent type`, bytes: null }, "Agent types");
	}
	return rows;
}

export type TrustPromptInputResult = "trusted" | "gone" | "unreadable" | "changed";

export function trustPromptInput(
	deps: PromptReviewDeps,
	key: string,
	expectedSha256: string,
): TrustPromptInputResult {
	const input = listPromptInputs(deps).find((item) => item.key === key);
	if (input === undefined) {
		log.warn("prompt input trust refused", { key, reason: "gone", sha256: expectedSha256 });
		return "gone";
	}
	if (input.text === null || input.sha256 === null) {
		log.warn("prompt input trust refused", { key, reason: "unreadable", sha256: expectedSha256 });
		return "unreadable";
	}
	if (input.sha256 !== expectedSha256) {
		log.warn("prompt input trust refused", {
			key,
			reason: "changed",
			expectedSha256,
			currentSha256: input.sha256,
		});
		return "changed";
	}
	deps.sources.recordReviewed("prompt", key, input.text);
	log.info("prompt input trusted", { key, sha256: input.sha256 });
	return "trusted";
}
