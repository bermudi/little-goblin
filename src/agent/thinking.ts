// The operator's thinking vocabulary against each model's real knob.
//
// One profile per (kind, model) says three things: which levels the
// model supports, what "off" means on it, and which wire knob carries
// a level. The ladder the app offers IS the profile — never a generic
// list with a guess inside it.
//
// Sources, in order of honesty:
// - openrouter: the per-model `reasoning` object in GET /api/v1/models
//   (supported_efforts, mandatory) — openrouter.ai/docs/use-cases/
//   reasoning-tokens, "Discovering per-model reasoning options".
// - z.ai GLM and the OpenAI/codex families: the vendor's own tables
//   (docs.z.ai/guides, the OpenAI effort vocabulary).
// - anything else: unknown. An unknown route keeps the whole vocabulary
//   and the endpoint rejects what it doesn't take — fail loud, never
//   fake knowledge.
//
// Two rules hold everywhere:
// - A level the model can't express is never offered. glm-5.3 offers
//   low|high|max and nothing else; minimax-m3.1-flash offers
//   low|medium|high|xhigh|max with no "off" (its reasoning is
//   mandatory).
// - "off" is only offered when it genuinely turns reasoning off. A
//   model whose thinking is forced has no "off" rung, and a stored
//   "off" clamps to the model's weakest rung instead of asking the
//   provider to disable something it cannot disable.

import type { ProviderOptions } from "@ai-sdk/provider-utils";
import { beforeFirst } from "../before-first.ts";
import { splitModelRef, thinkingLevels } from '../config-schema.ts';
import type { Config, ThinkingLevel } from '../config-schema.ts';
import { isOneMinHost } from "./onemin.ts";
import { openrouterRoute } from './models-dev.ts';
import type { OpenRouterRoute } from './models-dev.ts';

// The effort rungs, weakest first. "off" is not a rung — it is a state
// the model may or may not support.
const RUNGS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

// The set every OpenAI-compatible endpoint has taken since reasoning
// effort existed. "minimal" is newer and provider-published — an
// endpoint we know nothing about does not get it.
const CLASSIC_RUNGS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * What "off" means on a model.
 * - disable: reasoning can be switched off; "off" is offered and says so.
 * - floor: the model has no disable; a stored "off" clamps to the
 *   weakest rung (the vocabulary's "off isn't a rung" rule).
 * - always: the model has no reasoning at all; "off" describes it and
 *   the wire carries nothing.
 * - default: the route's shape is unknown; "off" means the route's own
 *   default, so the wire carries nothing — never a disable we cannot
 *   back.
 */
export type OffMeaning = "disable" | "floor" | "always" | "default";

export interface ReasoningProfile {
	/** The rungs the model supports, weakest first. */
	levels: readonly ThinkingLevel[];
	/** What "off" means on this model. */
	off: OffMeaning;
	/** The wire knob that carries a rung. */
	knob: "effort" | "toggle" | "none";
}

/** The nearest rung at or above the requested one — the collapse direction. */
function clampToLevels(levels: readonly ThinkingLevel[], level: ThinkingLevel): ThinkingLevel {
	const idx = thinkingLevels.indexOf(level);
	const atOrAbove = levels.find((l) => thinkingLevels.indexOf(l) >= idx);
	return atOrAbove ?? levels[levels.length - 1] ?? level;
}

// ---------- openrouter ----------

// The route's own truth. `supported_parameters` says which knobs the
// route takes; the `reasoning` object says which efforts it has and
// whether reasoning can be switched off.
function openrouterProfile(route: OpenRouterRoute | null): ReasoningProfile {
	if (route === null) {
		// Unknown route: the whole vocabulary, and "off" means the
		// route's default. Nothing is claimed that the endpoint cannot
		// back — a stored "off" must never ask a mandatory model to
		// stop thinking.
		return { levels: [...RUNGS], off: "default", knob: "effort" };
	}
	const r = route.reasoning;
	if (r === null) {
		// No per-model reasoning object: a non-reasoning model, or a
		// dynamic router that picks the model per request.
		if (!route.params.has("reasoning") && !route.params.has("reasoning_effort")) {
			return { levels: [], off: "always", knob: "none" };
		}
		// The route takes reasoning knobs but publishes no per-model
		// truth — "off" stays the route's default rather than a guess.
		return { levels: [...RUNGS], off: "default", knob: "effort" };
	}
	const efforts = r.supported_efforts;
	if (efforts === undefined || efforts === null) {
		// Reasoning without effort selection: one state (on, at the
		// model's own default) and the toggle that turns it off.
		return {
			levels: ["low"],
			off: r.mandatory === true ? "floor" : "disable",
			knob: "toggle",
		};
	}
	const levels = RUNGS.filter((rung) => efforts.includes(rung));
	if (levels.length === 0) {
		// A published effort set goblin cannot express — keep the model
		// usable and let the endpoint judge the value.
		return { levels: [...RUNGS], off: "default", knob: "effort" };
	}
	return {
		levels,
		// A mandatory model rejects a disable ("Reasoning is mandatory
		// for this endpoint and cannot be disabled") — so "off" is not
		// offered, and a stored "off" clamps to the weakest rung.
		off: r.mandatory === true ? "floor" : "disable",
		knob: "effort",
	};
}

function openrouterOptions(modelId: string, level: ThinkingLevel): ProviderOptions | undefined {
	const profile = openrouterProfile(openrouterRoute(modelId));
	if (profile.knob === "none") return undefined;
	if (level === "off") {
		if (profile.off === "disable") {
			// The documented disable for an effort route is the "none"
			// effort — every non-mandatory model in the catalog lists it
			// among its efforts. A toggle route takes the switch itself.
			return profile.knob === "effort"
				? { openrouter: { reasoning: { effort: "none" } } }
				: { openrouter: { reasoning: { enabled: false, exclude: true } } };
		}
		if (profile.off === "floor") {
			// Forced thinking: the weakest rung stands in for the disable.
			return openrouterRung(profile, clampToLevels(profile.levels, "off"));
		}
		// "default"/"always": the route reasons or not on its own — send
		// nothing rather than a disable we cannot back.
		return undefined;
	}
	return openrouterRung(profile, clampToLevels(profile.levels, level));
}

function openrouterRung(
	profile: ReasoningProfile,
	rung: ThinkingLevel,
): ProviderOptions | undefined {
	if (profile.knob === "toggle") return { openrouter: { reasoning: { enabled: true } } };
	return { openrouter: { reasoning: { effort: rung } } };
}

// ---------- 1min.AI relay ----------

// Through 1min, reasoning_effort is OpenAI reasoning-models-only —
// GPT-5, GPT-6 and o3 (docs → Reasoning models); the older
// non-reasoning GPT-3.5/4/4.1/4o ids reject the knob like every other
// family it serves (GLM, DeepSeek, Qwen, Mistral, Kimi, Muse Spark —
// all provider-default reasoning). The published value set is
// none|minimal|low|medium|high|xhigh — no "max" — and GPT-5.6* plus
// GPT-6 Sol/Luna demand "none" whenever a request carries tools or
// tool-result history; goblin's loop always defines tools, so their
// ladder is the disable alone.
const ONE_MIN_RUNGS = ["minimal", "low", "medium", "high", "xhigh"] as const;

function oneMinToolsNoneRequired(modelId: string): boolean {
	// "GPT-5.6" is the 5.6 family — the relay lists luna/terra/sol
	// variants, and the tools rule covers them (docs → Tool and output
	// capabilities).
	return /^gpt-5\.6/.test(modelId) || modelId === "gpt-6-sol" || modelId === "gpt-6-luna";
}

function oneMinProfile(modelId: string): ReasoningProfile {
	if (oneMinToolsNoneRequired(modelId)) {
		return { levels: [], off: "disable", knob: "effort" };
	}
	// The OpenAI reasoning families: gpt-5*, gpt-6*, o3* — nothing
	// older (gpt-4.1/gpt-4o/… have no reasoning for the knob to set).
	if (/^gpt-[56]/.test(modelId) || modelId.startsWith("o3")) {
		return { levels: [...ONE_MIN_RUNGS], off: "floor", knob: "effort" };
	}
	// Provider-default reasoning with no knob the relay accepts —
	// "off" means the route's own default, so the wire carries nothing.
	// The older OpenAI non-reasoning ids land here too: no reasoning at
	// all is the honest "always".
	return {
		levels: [],
		off: /^(gpt-|o\d)/.test(modelId) ? "always" : "default",
		knob: "none",
	};
}

function oneMinOptions(
	key: string,
	modelId: string,
	level: ThinkingLevel,
): ProviderOptions | undefined {
	const profile = oneMinProfile(modelId);
	// No accepted knob: sending nothing is the only wire form that
	// works — the relay rejects reasoning_effort on these families.
	if (profile.knob === "none") return undefined;
	// Tools demand the disable explicitly, and every goblin chat call
	// defines tools — the level (always clamped to "off") is not sent.
	// Tool-free callers (titles, vision, summaries) ride the same
	// mapping: "none" is a valid effort on these ids regardless.
	if (profile.levels.length === 0) return { [key]: { reasoningEffort: "none" } };
	return { [key]: { reasoningEffort: clampToLevels(profile.levels, level) } };
}

// ---------- z.ai GLM ----------

// GLM 5.3+ is forced thinking on the effort ladder low|high|max; 5.2
// toggles plus high|max; ≤4.6 toggles only. The coding-plan endpoint
// aliases every glm id to the 5.3 generation (docs.z.ai/devpack).
function glmProfile(modelId: string, baseUrl?: string): ReasoningProfile {
	const { major, minor } = glmVersion(modelId);
	if (zaiCodingEndpoint(baseUrl))
		return { levels: ["low", "high", "max"], off: "floor", knob: "effort" };
	if (major > 5 || (major === 5 && minor >= 3)) {
		return { levels: ["low", "high", "max"], off: "floor", knob: "effort" };
	}
	if (major === 5 && minor === 2)
		return { levels: ["high", "max"], off: "disable", knob: "effort" };
	return { levels: ["low"], off: "disable", knob: "toggle" };
}

// GLM's own collapse: 5.3+ takes low|high|max and silently upgrades an
// unlisted effort to max (docs.z.ai/guides); 5.2 collapses everything
// below high onto high.
function glmEffort(levels: readonly ThinkingLevel[], level: ThinkingLevel): ThinkingLevel {
	if (levels.length === 0) return "low";
	const idx = thinkingLevels.indexOf(level);
	const atOrAbove = levels.find((l) => thinkingLevels.indexOf(l) >= idx);
	// oxlint-disable-next-line typescript/no-non-null-assertion -- levels.length === 0 returned above
	return atOrAbove ?? levels[levels.length - 1]!;
}

function openaiCompatibleThinking(
	provider: string,
	modelId: string,
	level: ThinkingLevel,
	baseUrl?: string,
): ProviderOptions | undefined {
	// Options use the first dot-separated provider segment ("z.ai" → "z").
	const providerHead = beforeFirst(provider, ".");
	const key = providerHead.trim();
	if (isOneMinHost(baseUrl)) return oneMinOptions(key, modelId, level);
	if (modelId.startsWith("glm-")) {
		const profile = glmProfile(modelId, baseUrl);
		if (level === "off") {
			if (profile.off === "disable") return { [key]: { thinking: { type: "disabled" } } };
			// Forced thinking: the weakest rung stands in for the disable.
			return {
				[key]: { thinking: { type: "enabled" }, reasoningEffort: profile.levels[0] ?? "low" },
			};
		}
		if (profile.knob === "toggle") return { [key]: { thinking: { type: "enabled" } } };
		return {
			[key]: {
				thinking: { type: "enabled" },
				reasoningEffort: glmEffort(profile.levels, level),
			},
		};
	}
	if (modelId.startsWith("gpt-")) {
		return {
			[key]: { reasoningEffort: clampToLevels(gptLevels(modelId), level) },
		};
	}
	// Generic providers expose effort only; "off" falls to the lowest effort.
	return { [key]: { reasoningEffort: level === "off" ? "low" : level } };
}

// ---------- openai / codex ----------

// GPT-6 adds `max`; older GPT ladders stop at `xhigh`. "off" isn't a
// rung and clamps to the floor.
function gptLevels(modelId: string): readonly ThinkingLevel[] {
	const major = Number(/^gpt-(\d+)/.exec(modelId)?.[1] ?? 0);
	if (major >= 6) return ["low", "medium", "high", "xhigh", "max"];
	return ["low", "medium", "high", "xhigh"];
}

// ---------- claude-code (subscription engine) ----------

// The SDK's own effort vocabulary (Options.effort — 'low'|'medium'|
// 'high'|'xhigh'|'max') is the honest carrier for goblin's rungs; the
// vendor publishes no per-rung budgetTokens, so inventing numbers would
// fake knowledge. "off" is a real disable (thinking: {type:'disabled'}).
// "minimal" is not an SDK effort and clamps to low.
const CLAUDE_CODE_RUNGS = ["low", "medium", "high", "xhigh", "max"] as const;

// The wire form of one level on the claude engine — carried in
// providerOptions under "claude-code" and translated to the SDK's own
// thinking/effort options by the engine (effort rungs, disabled for off).
// A type alias (not an interface) so it satisfies ProviderOptions'
// record shape without a cast.
export type ClaudeCodeThinking = {
	effort?: "low" | "medium" | "high" | "xhigh" | "max";
	disabled?: boolean;
};

function claudeCodeOptions(level: ThinkingLevel): ClaudeCodeThinking {
	if (level === "off") return { disabled: true };
	return {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- clampToLevels returns a rung of CLAUDE_CODE_RUNGS, whose members are exactly the effort union
		effort: clampToLevels(CLAUDE_CODE_RUNGS, level) as NonNullable<ClaudeCodeThinking["effort"]>,
	};
}

// ---------- the profile ----------

export function reasoningProfileFor(
	kind: string,
	modelId: string,
	baseUrl?: string,
): ReasoningProfile {
	// Bare id, including relayed names; z.ai coding aliases all GLM ids
	// to its forced-thinking ladder.
	const bare = modelId.split("/").pop() ?? modelId;
	if (kind === "openrouter") {
		// The catalog is the only authority for this kind — a listed
		// route's own reasoning object, or a missing one (catalog cold or
		// route unlisted) meaning unknown. Unknown keeps the whole
		// vocabulary; a name-shaped guess here would narrow a valid
		// selection the warm catalog supports — and persist wrongly.
		return openrouterProfile(openrouterRoute(modelId));
	}
	// 1min first: its GLM/GPT rows differ from the families' own
	// ladders (the relay rejects the knob off the OpenAI reasoning
	// models, and takes z.ai-shaped `thinking` objects for nothing).
	if (kind === "openai-compatible" && isOneMinHost(baseUrl)) return oneMinProfile(bare);
	if (bare.startsWith("glm-")) return glmProfile(bare, baseUrl);
	if (kind === "codex" || bare.startsWith("gpt-")) {
		return { levels: gptLevels(bare), off: "floor", knob: "effort" };
	}
	if (kind === "claude-code") {
		return { levels: [...CLAUDE_CODE_RUNGS], off: "disable", knob: "effort" };
	}
	// A generic OpenAI-compatible endpoint: the classic effort set, and
	// "off" as the floor (the endpoint may reject "none"). "minimal" is
	// offered only where a provider publishes it.
	return { levels: [...CLASSIC_RUNGS], off: "floor", knob: "effort" };
}

/**
 * The levels to offer for a model — exactly what it supports.
 */
export function thinkingLevelsFor(
	kind: string,
	modelId: string,
	baseUrl?: string,
): readonly ThinkingLevel[] {
	const profile = reasoningProfileFor(kind, modelId, baseUrl);
	if (profile.off === "always") return ["off"];
	if (profile.off === "disable" || profile.off === "default") {
		return ["off", ...profile.levels];
	}
	return [...profile.levels];
}

/**
 * The level to store for a model — always one it offers. An
 * unexpressible level collapses at-or-above, the same direction the
 * wire clamp takes; a provider the config doesn't know keeps the
 * level verbatim — unknown routes own their vocabulary.
 */
export function clampThinkingFor(
	providers: Config["providers"],
	modelRef: string,
	level: ThinkingLevel,
): ThinkingLevel {
	const { provider, modelId } = splitModelRef(modelRef);
	const p = providers[provider];
	if (p === undefined) return level;
	const levels = thinkingLevelsFor(p.kind, modelId, "baseUrl" in p ? p.baseUrl : undefined);
	return clampToLevels(levels, level);
}

/**
 * The wire form of one level. A level the model can't express is
 * clamped to the nearest rung at-or-above; "off" never asks a model to
 * disable reasoning it cannot disable.
 */
export function thinkingOptions(
	config: Config,
	modelRef: string,
	level: ThinkingLevel,
): ProviderOptions | undefined {
	const { provider, modelId } = splitModelRef(modelRef);
	const p = config.providers[provider];
	if (!p) return undefined;
	const bare = modelId.split("/").pop() ?? modelId;
	switch (p.kind) {
		case "openrouter":
			return openrouterOptions(modelId, level);
		case "openai-compatible":
			return openaiCompatibleThinking(provider, bare, level, p.baseUrl);
		case "responses": {
			// Responses GLM uses a forced-thinking effort ladder; "off" is the floor.
			const providerHead = beforeFirst(provider, ".");
			const key = providerHead.trim();
			if (bare.startsWith("glm-")) {
				const profile = glmProfile(bare, p.baseUrl);
				if (level === "off") {
					if (profile.off === "disable") return { [key]: { reasoningEffort: "low" } };
					return { [key]: { reasoningEffort: profile.levels[0] ?? "low" } };
				}
				return { [key]: { reasoningEffort: glmEffort(profile.levels, level) } };
			}
			// The same clamp the codex arm applies: a level above the
			// model's ladder — a stored global "max" meeting a gpt-5 rung
			// table (note-rewrite rides cfg.thinking unclamped) — collapses
			// at-or-above instead of riding the wire verbatim, so
			// outputTokensFor's headroom always buys the rung the wire
			// actually carries. clampToLevels maps "off" to the floor rung,
			// the old arm's "off" → "low".
			const profile = reasoningProfileFor("responses", bare, p.baseUrl);
			return { [key]: { reasoningEffort: clampToLevels(profile.levels, level) } };
		}
		case "codex":
			// Codex has no "off" rung, so clamp to its available effort ladder.
			return {
				codex: { reasoningEffort: clampToLevels(gptLevels(bare), level) },
			};
		case "claude-code":
			return { "claude-code": claudeCodeOptions(level) };
	}
}

// ---------- output headroom ----------

// Reasoning tokens count toward the provider's output cap on every
// wire we drive — no endpoint offers a "don't count thinking" knob
// (probed on z.ai's Responses door, 2026-10-29: output_tokens covers
// reasoning_tokens; OpenRouter's reasoning.max_tokens bounds the same
// envelope, it doesn't exempt it). A bounded call therefore sends the
// answer budget plus headroom for the rung the wire actually carries —
// the operator's "raise limits for higher reasoning settings".
// Calibrated guesses, not provider truth: glm-5.3-flash spent 5
// reasoning tokens at "low" and ~300 at its own default on a
// transcription question.
const RUNG_HEADROOM: Record<Exclude<ThinkingLevel, "off">, number> = {
	minimal: 1_024,
	low: 2_048,
	medium: 4_096,
	high: 8_192,
	xhigh: 16_384,
	max: 32_768,
};

// Every endpoint we drive accepts a 64k output cap (models.dev lists
// glm-5.3 at 131k) — "max" headroom stays inside it.
export const OUTPUT_TOKEN_CEILING = 65_536;

/** Reasoning headroom for the rung the wire actually carries: a real
 *  disable spends nothing, a floor needs its weakest rung's room, an
 *  unknown route's own default hedges at low. */
export function reasoningHeadroom(
	kind: string,
	modelId: string,
	level: ThinkingLevel,
	baseUrl?: string,
): number {
	const profile = reasoningProfileFor(kind, modelId, baseUrl);
	if (profile.knob === "none" || profile.levels.length === 0) {
		// The wire carries nothing for these, whatever was asked — a
		// route that still reasons on its own default hedges low, a
		// real disable or a non-reasoning model spends nothing.
		return profile.off === "default" ? RUNG_HEADROOM.low : 0;
	}
	if (level === "off") {
		// Profile rungs never include "off"; the guard narrows the type.
		if (profile.off === "floor") {
			const floor = profile.levels[0];
			return RUNG_HEADROOM[floor === "off" || floor === undefined ? "low" : floor];
		}
		if (profile.off === "default") return RUNG_HEADROOM.low;
		// A Responses wire has no GLM disable toggle — the options arm
		// still sends effort "low" there, so the envelope buys its room.
		const bare = modelId.split("/").pop() ?? modelId;
		if (kind === "responses" && bare.startsWith("glm-")) return RUNG_HEADROOM.low;
		return 0;
	}
	const rung = clampToLevels(profile.levels, level);
	return RUNG_HEADROOM[rung === "off" ? "low" : rung];
}

/** The output cap a bounded call sends: answer budget plus the
 *  reasoning headroom its level needs — a level the model can't
 *  express clamps the same way the options do. An unknown provider
 *  keeps the budget verbatim (the "unknown owns its vocabulary" rule). */
export function outputTokensFor(
	config: Config,
	modelRef: string,
	level: ThinkingLevel,
	answerTokens: number,
): number {
	const { provider, modelId } = splitModelRef(modelRef);
	const p = config.providers[provider];
	if (p === undefined) return answerTokens;
	return Math.min(
		answerTokens +
			reasoningHeadroom(p.kind, modelId, level, "baseUrl" in p ? p.baseUrl : undefined),
		OUTPUT_TOKEN_CEILING,
	);
}

// Match z.ai's coding chat and Responses doors, but not the general paas path.
function zaiCodingEndpoint(baseUrl?: string): boolean {
	if (!baseUrl) return false;
	try {
		const u = new URL(baseUrl);
		if (u.hostname !== "api.z.ai") return false;
		// Non-empty segments — a trailing slash must not matter.
		const segments = u.pathname.split("/").filter(Boolean);
		return segments.includes("coding") || segments.join("/") === "api/v1";
	} catch {
		return false;
	}
}

function glmVersion(modelId: string): { major: number; minor: number } {
	const m = /^glm-(\d+)\.(\d+)/.exec(modelId);
	return { major: m ? Number(m[1]) : 0, minor: m ? Number(m[2]) : 0 };
}
