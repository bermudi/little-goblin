import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { log } from "../../log.ts";
import { HindsightError } from "../../memory/hindsight.ts";
import type { HindsightClient, RecallMinScores } from "../../memory/hindsight.ts";
import { capGoblinFoundFacts, renderRecallEvidence } from "../../memory/mod.ts";
import { BUDGET_ORDER, MEMORY_DEFAULTS } from "../../memory/policy.ts";
import type { SourceStore } from "../../sources.ts";

export interface MemorySearchDeps {
	client: HindsightClient;
	maxTokens: number;
	budget: "low" | "mid" | "high";
	timeoutMs?: number;
	preferObservations?: boolean;
	limitGoblinFoundFacts?: boolean;
	maxGoblinFoundFacts?: number;
	minScores?: RecallMinScores;
	isExcluded: () => boolean;
	noteRecall: (ok: boolean) => void;
	sources?: SourceStore;
}

export const memorySearchTool = (deps: MemorySearchDeps) =>
	defineTool({
		policyContext: () => ({ destination: deps.client.onLoopback ? "local" : "remote" }),
		description:
			"Search long-term memory for past preferences, decisions, commitments, people, and ongoing work. " +
			"Returns dated evidence with source references — current operator statements outrank anything recalled. " +
			"Results may be stale; verify before acting on them.",
		input: z.object({
			query: z.string().min(1).max(8000).describe("What to search memory for"),
			maxTokens: z
				.number()
				.int()
				.min(1)
				.max(8192)
				.optional()
				.describe("Cap on recall output (defaults to the configured bound)"),
			budget: z
				.enum(["low", "mid", "high"])
				.optional()
				.describe("Search effort (defaults to the configured budget)"),
		}),
		execute: async ({ query, maxTokens, budget }, options) => {
			const excluded = () => {
				options?.noteRead?.({ trust: "trusted", origins: [] });
				return { error: "memory is excluded in this conversation" };
			};
			if (deps.isExcluded()) return excluded();
			try {
				const facts = await deps.client.recall(query, {
					timeoutMs: deps.timeoutMs ?? MEMORY_DEFAULTS.searchTimeoutMs,
					...(options?.abortSignal ? { signal: options.abortSignal } : {}),
					...(deps.minScores ? { minScores: deps.minScores } : {}),
					preferObservations: deps.preferObservations ?? true,
					...(maxTokens !== undefined
						? { maxTokens: Math.min(maxTokens, deps.maxTokens) }
						: { maxTokens: deps.maxTokens }),
					...(budget !== undefined
						? { budget: BUDGET_ORDER[budget] > BUDGET_ORDER[deps.budget] ? deps.budget : budget }
						: { budget: deps.budget }),
				});
				if (deps.isExcluded()) return excluded();
				const bound = Math.min(maxTokens ?? deps.maxTokens, deps.maxTokens);
				const visible = deps.limitGoblinFoundFacts
					? capGoblinFoundFacts(facts, deps.maxGoblinFoundFacts ?? MEMORY_DEFAULTS.maxGoblinFoundFacts)
					: facts;
				const rendered = renderRecallEvidence(
					visible,
					visible.length > 0 ? "results" : "empty",
					bound,
					true,
				);
				if (visible.length === 0) {
					options?.noteRead?.({ trust: "trusted", origins: [] });
				} else if (rendered.sources.length === 0) {
					options?.noteRead?.({ trust: "untrusted", origins: ["unknown"] });
				} else {
					for (const source of rendered.sources) {
						options?.noteRead?.(source.document === null || deps.sources === undefined
							? { trust: "untrusted", origins: ["unknown"] }
							: deps.sources.lookupKey("memory", source.document));
					}
				}
				deps.noteRecall(true);
				log.info("memory searched", { facts: facts.length });
				return {
					memory: rendered.memory,
					sources: rendered.sources,
					...(rendered.omitted > 0 ? { omitted: rendered.omitted } : {}),
				};
			} catch (err) {
				if (err instanceof HindsightError) {
					if (err.kind !== "cancelled") deps.noteRecall(false);
					options?.noteRead?.({ trust: "trusted", origins: [] });
					return {
						error: "memory unavailable",
						retryable: err.retryable,
					};
				}
				throw err;
			}
		},
	});
