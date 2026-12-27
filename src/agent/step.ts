// index.ts binds configRef/auth/observation and spreads this into
// RuntimeDeps — the shape is RuntimeDeps["buildStep"|"compaction"].

import type { RuntimeDeps } from "../runtime.ts";

import type { ConfigRef } from "../config.ts";
import { splitModelRef } from "../config-schema.ts";
import type { ThinkingLevel } from "../config-schema.ts";
import type { AuthStore } from "../auth.ts";
import type { CacheObservation } from "../cache-observation.ts";
import type { Conversation } from "../conversation-read.ts";
import type { ConversationStore } from "../conversation.ts";
import { conversationWorkdir } from "../conversation-workdir.ts";
import { agentChildSystemPrompt, agentTypeUncapped, publicChildSystemPrompt } from "../agent-types.ts";
import { paths } from "../home-layout.ts";
import type { NoteStore } from "../notes.ts";
import { codexContextWindow } from "./codex/models.ts";
import { contextLimit, contextLimitDetailed, inputModalities } from "./models-dev.ts";
import { modelCallMaxRetries } from "./onemin.ts";
import { systemPromptFor } from "./prompt.ts";
import type { SourceStore } from "../sources.ts";
import { fenceTools } from "../turn/tool-fence.ts";
import { cacheRouteFor, carriesMedia, observedModel, resolveModel } from "./providers.ts";
import { thinkingOptions } from "./thinking.ts";
import { noteTool } from "./tools/note.ts";
import { declaresNoteHistory, stampFrozenTools } from "./frozen-tools.ts";
import { toToolSet } from "../turn/ai-sdk-tools.ts";
import { commandToolNames, toolNames } from "./tools/mod.ts";
import { log } from "../log.ts";
import type { ClaudeEngine } from "./claude-code/mod.ts";
import type { MediaPosition } from "./attachments.ts";
import type { PrefixStep } from "../turn/prefix-summary.ts";
import { makePrefixFlush } from "../turn/prefix-summary.ts";
import { generate } from "./generate.ts";
import type { ModelCall } from "./generate.ts";

// A flush reads notes before it edits them: list, read, then a few writes.
const FLUSH_MAX_STEPS = 8;

const FLUSH_SYSTEM = [
	"You are goblin, about to lose the conversation span below from your context: it is being folded into a summary.",
	"Save to your notes, with the note tool, any durable fact from it that you would need later and that is not already in a note:",
	"operator preferences, decisions, standing rules, names, paths, and commitments.",
	"Do not save chatter, one-off task state, or anything secret. Read a note before you edit it; prefer append.",
	"If nothing is worth saving, call no tool. Your text reply is discarded; no one reads it.",
].join("\n");

export interface StepBuilderDeps {
	configRef: ConfigRef;
	auth: AuthStore;
	store: ConversationStore;
	notes: NoteStore;
	sources: SourceStore;
	observation: CacheObservation;
	// Present iff a claude-code provider is configured (index.ts binds
	// it unconditionally; tests may omit it). Builds ClaudeStep turns.
	claudeEngine?: ClaudeEngine | undefined;
}

function capturedModel(conv: Conversation): string {
	// oxlint-disable-next-line typescript/no-non-null-assertion -- captureConversationSettings fills the model before a turn or a compaction reaches the step builder
	return conv.model!;
}

function capturedThinking(conv: Conversation): ThinkingLevel {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- captureConversationSettings fills it from the parsed config or modelSettingsSchema
	return conv.thinking as ThinkingLevel;
}

export function makeStepBuilder(
	deps: StepBuilderDeps,
): Pick<RuntimeDeps, "buildStep" | "compaction"> {
	const { configRef, auth, store, notes, sources, observation } = deps;
	const fencedNoteTool = (
		conv: Conversation,
		editHistory: boolean,
		checkAuthority: () => void,
	) =>
		// oxlint-disable-next-line typescript/no-non-null-assertion -- fenceTools returns a tool for every name it is given
		fenceTools({
			tools: {
				note: noteTool({
					notes,
					conversation: conv.id,
					editHistory,
					sources,
				}),
			},
			convId: conv.id,
			epoch: conv.epoch,
			journal: undefined,
			checkAuthority,
			sources,
			enforceRuleOfTwo: () => configRef.current.ruleOfTwo?.enforce !== false,
		}).note!;
	// Both a turn and a cache-prefix summary use this one API-lane
	// construction, so model setup cannot drift between their requests.
	const apiLane = async (conv: Conversation, modelRef: string) => {
		const cfg = configRef.current;
		const { provider, modelId } = splitModelRef(modelRef);
		const p = cfg.providers[provider];
		const pipeBase = p !== undefined && "baseUrl" in p ? p.baseUrl : undefined;
		const [model, modalities] = await Promise.all([
			resolveModel(cfg, auth, modelRef, { conversationId: conv.id }),
			inputModalities(provider, modelId),
		]);
		const providerOptions = thinkingOptions(cfg, modelRef, capturedThinking(conv));
		const maxRetries = modelCallMaxRetries(cfg, modelRef);
		return {
			model,
			modalities,
			carries: (mediaType: string, position: MediaPosition) =>
				carriesMedia(p?.kind ?? "", mediaType, position, pipeBase),
			keepProviderExecuted: p?.kind === "codex",
			toolsInInput: p?.kind === "codex",
			...(providerOptions ? { providerOptions } : {}),
			...(maxRetries !== undefined ? { maxRetries } : {}),
		};
	};
	// The provider side of one compaction-lane call: model, thinking, and
	// the retry rule, shared by the summary and the flush.
	const compactCall = async (
		conv: Conversation,
		modelRef: string,
		purpose: "compaction" | "compaction-flush",
	): Promise<ModelCall> => {
		const cfg = configRef.current;
		const model = observedModel(
			await resolveModel(cfg, auth, modelRef, {
				conversationId: conv.id,
				compaction: true,
			}),
			{ conversation: conv.id, purpose, observation, route: cacheRouteFor(cfg, modelRef) },
		);
		const providerOptions = thinkingOptions(cfg, modelRef, capturedThinking(conv));
		// Same provider rule as the turn step — 1min sends no SDK retries.
		const maxRetries = modelCallMaxRetries(cfg, modelRef);
		return {
			model,
			...(providerOptions ? { providerOptions } : {}),
			...(maxRetries !== undefined ? { maxRetries } : {}),
		};
	};
	const summarizeOn = async (
		conv: Conversation,
		modelRef: string,
		system: string,
		prompt: string,
		signal: AbortSignal,
	): Promise<string> => {
		const cfg = configRef.current;
		const { provider, modelId } = splitModelRef(modelRef);
		const p = cfg.providers[provider];
		// Compaction rides the same engine as the turn — a claude-code
		// conversation summarizes on its subscription too (text-only,
		// tools off, one call).
		if (p?.kind === "claude-code") {
			if (deps.claudeEngine === undefined) {
				throw new Error(
					`compaction for ${conv.id} uses claude-code model ${modelRef} but no claude engine is bound`,
				);
			}
			return deps.claudeEngine.compact({
				modelId,
				auth: p.auth ?? "claude-code",
				system,
				prompt,
				signal,
			});
		}
		const { text } = await generate({
			call: await compactCall(conv, modelRef, "compaction"),
			instructions: system,
			prompt,
			signal,
		});
		return text;
	};
	return {
		async buildStep(conv, tools, persistedTools) {
			const liveToolsJson = persistedTools?.json ?? null;
			const promptStore = {
				bots: store.bots,
				promptSnapshot: (id: string) => store.promptSnapshot(id),
				savePromptSnapshot: (id: string, text: string, sources: string[]) =>
					store.savePromptSnapshot(
						id,
						text,
						[...sources, ...stampFrozenTools(toolNames(tools))],
						liveToolsJson,
					),
			};
			const cfg = configRef.current;
			const modelRef = capturedModel(conv);
			const { provider, modelId } = splitModelRef(modelRef);
			const p = cfg.providers[provider];
			const kind = p?.kind ?? "";
			// The codex catalog is the account's own truth for its slugs —
			// its context_window replaces the models.dev borrow (models.dev
			// has no codex key; the borrow guessed from another provider's
			// row). A cold catalog answers null and kicks the fetch for the
			// next turn, and the models.dev lookup is skipped entirely.
			const contextWindowFor = async (): Promise<number | null> => {
				const codexWindow = p?.kind === "codex" ? codexContextWindow(modelId, p.authFile) : null;
				if (codexWindow !== null) return codexWindow;
				const info = await contextLimitDetailed(provider, modelId);
				if (info?.source === "cross-provider") {
					log.warn("context window borrowed from another provider's catalog entry", {
						conversation: conv.id,
						model: modelRef,
						catalogProvider: info.catalogProvider,
						limit: info.limit,
					});
				}
				return info?.limit ?? null;
			};
			// Catalog truth alone once cost a thrown turn — openai-compatible
			// < v3 rejected file parts its converter now carries.
			// Pipe truth is host-aware: 1min's relay carries no media at all.
			const pipeBase = p !== undefined && "baseUrl" in p ? p.baseUrl : undefined;
			const carries = (mediaType: string, position: MediaPosition): boolean =>
				carriesMedia(kind, mediaType, position, pipeBase);
			const level = capturedThinking(conv);
			const membership = store.bots.membership(conv.id);
			const bot = membership === null ? null : store.bots.get(membership.botId);
			// A native-subagent child's prompt is its agent type's body,
			// frozen through the same snapshot seam as every conversation
			// (agent-types.ts); everything else builds the goblin prompt.
			const isPublic = sources.accessOf(conv.id).kind === "public";
			const prompt = isPublic
				? publicChildSystemPrompt(promptStore, conv)
				: conv.agentType !== null
					? agentChildSystemPrompt(promptStore, conv, paths.agentTypes(), undefined, sources)
					: systemPromptFor(
							promptStore,
							conv,
							toolNames(tools),
							{ bot, workdir: conversationWorkdir(store, conv) },
							commandToolNames(tools),
							sources,
						);
			const frozenToolsJson = store.promptSnapshot(conv.id)?.toolsJson ?? null;
			const uncapped = isPublic ? false : agentTypeUncapped(conv, paths.agentTypes());
			log.info("model step", {
				conversation: conv.id,
				model: modelRef,
				thinking: level,
				prompt: prompt.sources.join("+"),
			});
			// The subscription lane: no resolveModel (the child CLI owns the
			// API surface); the auth record rides the step and the engine
			// resolves it into the child env only.
			if (p?.kind === "claude-code") {
				if (deps.claudeEngine === undefined) {
					throw new Error(
						`conversation ${conv.id} uses claude-code model ${modelRef} but no claude engine is bound`,
					);
				}
				const [modalities, contextWindow] = await Promise.all([
					inputModalities(provider, modelId),
					contextWindowFor(),
				]);
				const thinking = thinkingOptions(cfg, modelRef, level)?.["claude-code"] ?? {};
				return {
					engine: "claude-code" as const,
					label: modelRef,
					modelId,
					auth: p.auth ?? "claude-code",
					system: prompt.text,
					thinking,
					inputModalities: modalities,
					carries,
					...(contextWindow !== null ? { contextWindow } : {}),
					...(uncapped ? { uncapped } : {}),
					// No maxTurns: a turn has no step budget (design/model.md).
				};
			}
			// Auth "!command" and the catalog fetch may both be slow — run in parallel.
			const [lane, contextWindow] = await Promise.all([
				apiLane(conv, modelRef),
				contextWindowFor(),
			]);
			return {
				engine: "ai-sdk",
				// Observed at the model boundary — tool-loop continuations included.
				model: observedModel(lane.model, {
					conversation: conv.id,
					observation,
					route: cacheRouteFor(cfg, modelRef),
				}),
				system: prompt.text,
				label: modelRef,
				inputModalities: lane.modalities,
				carries: lane.carries,
				keepProviderExecuted: lane.keepProviderExecuted,
				toolsInInput: lane.toolsInInput,
				...(lane.toolsInInput || frozenToolsJson === null ? {} : { frozenToolsJson }),
				...(contextWindow !== null ? { contextWindow } : {}),
				...(uncapped ? { uncapped } : {}),
				...("providerOptions" in lane ? { providerOptions: lane.providerOptions } : {}),
				...("maxRetries" in lane ? { maxRetries: lane.maxRetries } : {}),
			};
		},
		compaction: {
			modelRef: capturedModel,
			prefixStep: async (conv, modelRef) => {
				const cfg = configRef.current;
				const { provider } = splitModelRef(modelRef);
				const p = cfg.providers[provider];
				if (p?.kind === "claude-code") return null;
				const snapshot = store.promptSnapshot(conv.id);
				if (snapshot === null) return null;
				const lane = await apiLane(conv, modelRef);
				return {
					modelRef,
					model: observedModel(lane.model, {
						conversation: conv.id,
						observation,
						route: cacheRouteFor(cfg, modelRef),
						purpose: "compaction",
					}),
					system: snapshot.text,
					inputModalities: lane.modalities,
					carries: lane.carries,
					keepProviderExecuted: lane.keepProviderExecuted,
					toolsInInput: lane.toolsInInput,
					...(lane.toolsInInput || snapshot.toolsJson === null ? {} : { frozenToolsJson: snapshot.toolsJson }),
					...("providerOptions" in lane ? { providerOptions: lane.providerOptions } : {}),
					...("maxRetries" in lane ? { maxRetries: lane.maxRetries } : {}),
				};
			},
			claudePrefixStep: (conv, modelRef) => {
				const cfg = configRef.current;
				const { provider, modelId } = splitModelRef(modelRef);
				const p = cfg.providers[provider];
				if (p?.kind !== "claude-code") return null;
				const snapshot = store.promptSnapshot(conv.id);
				if (snapshot === null) return null;
				return {
					engine: "claude-code",
					label: modelRef,
					modelId,
					auth: p.auth ?? "claude-code",
					system: snapshot.text,
					thinking: thinkingOptions(cfg, modelRef, capturedThinking(conv))?.["claude-code"] ?? {},
				};
			},
			prefixFlush: (input) => {
				const note = toToolSet({
					note: fencedNoteTool(
						input.conv,
						declaresNoteHistory(input.tools.note?.description),
						input.assertAuthority,
					),
				}).note;
				if (note === undefined || !("execute" in note) || typeof note.execute !== "function") return null;
				return makePrefixFlush({
					...input,
					store,
					noteExecutor: note.execute,
				});
			},
			// Metadata only — a catalog read. Resolving auth or building the
			// prompt here would let a compaction pass mint a snapshot; the
			// frozen prompt belongs to buildStep alone. Codex reads its own
			// account catalog first, same precedence as buildStep.
			contextWindow: async (conv) => {
				const cfg = configRef.current;
				const { provider, modelId } = splitModelRef(capturedModel(conv));
				const p = cfg.providers[provider];
				if (p?.kind === "codex") {
					const codex = codexContextWindow(modelId, p.authFile);
					if (codex !== null) return codex;
				}
				return contextLimit(provider, modelId);
			},
			summarize: (conv, system, prompt, signal, modelRef) =>
				summarizeOn(conv, modelRef, system, prompt, signal),
			// #418: the recorded native session compacts itself alongside
			// the goblin fold — same (conversation, model ref) keying as
			// the turn records. No-op without a claude engine or record.
			nativeCompact: async (conv, modelRef, signal) => {
				const engine = deps.claudeEngine;
				if (engine === undefined) return;
				const cfg = configRef.current;
				const { provider } = splitModelRef(modelRef);
				if (cfg.providers[provider]?.kind !== "claude-code") return;
				await engine.nativeCompact({ conversationId: conv.id, modelRef, signal });
			},
			// design/compaction.md → Memory flush. With Hindsight on, the
			// outbox already carries every event; an excluded conversation
			// lets nothing durable leave. The claude-code engine's compact
			// call is text-only, so it has no note tool to flush with.
			flush: (conv, modelRef, assertAuthority) => {
				const cfg = configRef.current;
				const skip =
					cfg.memory !== undefined
						? "memory configured"
						: conv.memoryExcluded || store.bots.membership(conv.id) !== null
							? "memory excluded"
							: cfg.providers[splitModelRef(modelRef).provider]?.kind === "claude-code"
								? "claude-code engine has no tools on the compaction lane"
								: null;
				if (skip !== null) {
					log.debug("compaction flush skipped", { conversation: conv.id, why: skip });
					return null;
				}
				return async (spanText, signal) => {
					const result = await generate({
						call: await compactCall(conv, modelRef, "compaction-flush"),
						instructions: FLUSH_SYSTEM,
						prompt: spanText,
						tools: {
							note: fencedNoteTool(conv, true, assertAuthority),
						},
						maxSteps: FLUSH_MAX_STEPS,
						signal,
					});
					return {
						noteCalls: result.toolCalls,
					};
				};
			},
		},
	};
}
