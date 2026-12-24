// Knows nothing about Telegram beyond the 128-char topic-name cap —
// the caller owns the editForumTopic boundary.

import type { AuthStore } from "../auth.ts";
import type { CacheObservation } from "../cache-observation.ts";
import type { ConfigRef } from "../config.ts";
import { log } from "../log.ts";
import { cacheRouteFor, observedModel, resolveModel } from "./providers.ts";
import { modelCallMaxRetries } from "./onemin.ts";
import { outputTokensFor, thinkingOptions } from "./thinking.ts";
import { generate } from './generate.ts';
import type { ModelCall } from './generate.ts';

// Bot API topic-name cap.
const MAX_TITLE_CHARS = 128;
// Long first messages title no better than their opening — cap the input
// so a pasted log doesn't inflate a throwaway call.
const MAX_INPUT_CHARS = 2_000;

export async function generateTopicTitle(
	call: ModelCall,
	firstText: string,
	avoid?: string,
): Promise<string | null> {
	const input = cut(firstText, MAX_INPUT_CHARS);
	// A re-title (avoid set) names the whole chat, not its opening, and
	// must not hand back the title the operator already has.
	const result = await generate({
		call,
		instructions:
			(avoid === undefined
				? "Write a short title — a few words — for a chat that begins with the " +
					"message below. "
				: "Write a short title — a few words — for the chat summarized by the " +
					`messages below. The current title is "${avoid}"; write a different one. `) +
			"Output only the title: no quotes, no preamble, no trailing period.",
		prompt: input,
	});
	const title = sanitizeTitle(result.text);
	// A throwaway call is still a cost line — log usage with the cache
	// split or a titling anomaly can't be reconstructed from the log.
	log.info("title model call", {
		model:
			typeof call.model === "string"
				? call.model
				: `${call.model.provider}/${call.model.modelId}`,
		usage: {
			input: result.usage.inputTokens ?? null,
			cacheRead: result.usage.inputTokenDetails.cacheReadTokens ?? null,
			cacheWrite: result.usage.inputTokenDetails.cacheWriteTokens ?? null,
			output: result.usage.outputTokens ?? null,
		},
		title,
	});
	return title;
}

function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	const high = text.charCodeAt(max - 1);
	return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

function undecorated(line: string): string {
	const text = line
		.trim()
		.replace(/^(?:[#>]+(?:\s+|$))+/, "")
		.replace(/\s+#+$/, "")
		.replace(/[\s.…]+$/, "");
	const wrapped = /^(["'`]|\*{1,3}|_{1,3})(.*)\1$/.exec(text);
	if (wrapped !== null && !(wrapped[2] ?? "").includes(wrapped[1]?.[0] ?? "")) return undecorated(wrapped[2] ?? "");
	const stray = /^(["`*])\1*|(["`*])\2*$/.exec(text)?.[0];
	if (stray !== undefined && text.split(stray[0] ?? "").length - 1 === stray.length) {
		return undecorated(text.startsWith(stray) ? text.slice(stray.length) : text.slice(0, -stray.length));
	}
	return text;
}

// Strip the quote/markdown decoration the model was told not to add;
// enforce the Telegram cap.
export function sanitizeTitle(raw: string): string | null {
	const first = raw.trim().split("\n", 1)[0] ?? "";
	const title = undecorated(first.replace(/\s+/g, " "));
	if (title === "") return null;
	return cut(title, MAX_TITLE_CHARS);
}

// The dedicated titleModel wins; unset, the conversation's own model
// writes the title under a tight output cap — a title is a few words,
// not a turn-sized budget.
const TITLE_ANSWER_TOKENS = 256;

// No titleModel and no fallback ref answers null. boot() builds it once
// for the spin-off pin deps.
export function makeTitleFor(deps: {
	configRef: ConfigRef;
	auth: AuthStore;
	observation: CacheObservation;
}): (
	text: string,
	opts?: { avoid?: string; model?: string },
) => Promise<string | null> {
	return async (text, opts) => {
		const cfg = deps.configRef.current;
		const ref = cfg.titleModel ?? opts?.model;
		if (ref === undefined) return null;
		const model = await resolveModel(cfg, deps.auth, ref);
		const providerOptions = thinkingOptions(cfg, ref, "off");
		const maxRetries = modelCallMaxRetries(cfg, ref);
		return generateTopicTitle(
			{
				model: observedModel(model, {
					purpose: "topic-title",
					observation: deps.observation,
					route: cacheRouteFor(cfg, ref),
				}),
				...(providerOptions ? { providerOptions } : {}),
				...(maxRetries !== undefined ? { maxRetries } : {}),
				// The configured titleModel is the operator's small-model pick
				// — cap only the conversation-model fallback, which wasn't.
				...(cfg.titleModel === undefined
					? { maxOutputTokens: outputTokensFor(cfg, ref, "off", TITLE_ANSWER_TOKENS) }
					: {}),
			},
			text,
			opts?.avoid,
		);
	};
}
