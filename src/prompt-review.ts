import { loadAgentTypesForReview } from "./agent-types.ts";
import type { Bot } from "./bots.ts";
import { paths } from "./home-layout.ts";
import { log } from "./log.ts";
import { botPromptInputSources, promptInputSources } from "./agent/prompt.ts";
import type { PromptInputSource } from "./agent/prompt.ts";
import { sha256 } from "./sources.ts";
import type { SourceStore } from "./sources.ts";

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

export function listPromptInputs(deps: PromptReviewDeps): PromptReviewInput[] {
	const rows: PromptReviewInput[] = [];
	const seen = new Set<string>();
	const add = (source: PromptInputSource, group: string) => {
		if (seen.has(source.key)) return;
		seen.add(source.key);
		rows.push(entry(source, group, deps.sources));
	};
	for (const source of promptInputSources({ bot: null, workdir: paths.workspace() })) add(source, "Goblin");
	for (const bot of deps.bots) {
		for (const source of botPromptInputSources(bot)) add(source, `Bot: ${bot.name} (${bot.id})`);
	}
	const agentTypes = loadAgentTypesForReview(paths.agentTypes());
	for (const type of agentTypes.types) {
		if (type.sourcePath === undefined || type.sourceBytes === undefined) continue;
		add({ key: type.sourcePath, label: `${type.name} agent type`, bytes: type.sourceBytes }, "Agent types");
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
