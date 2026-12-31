// goblin.json5's zod schema — the config file's grammar, defaults and
// derived types. No secrets (those live in auth.jsonl).

import { z } from "zod";
import { taskVaultShareId } from "./task-pass.ts";
import { cachePruningSchema } from "./cache-pruning-policy.ts";
import { hindsightConnectionSchema, minScoresSchema } from "./memory/hindsight.ts";
import { MEMORY_DEFAULTS } from "./memory/policy.ts";
import { curatorBlockSchema } from "./skill-curator.ts";

// The auth.jsonl record a keyed kind uses when the config omits auth —
// the kind's own record name, materialized into the file on the next
// save (writeConfig re-parses through the schema). Blank therefore means
// "the kind's record", never "no key": jina is deliberately absent
// because it works keyless, so its blank must stay keyless. Served to
// both settings clients so placeholders and saves derive from one source.
// "onemin" serves the /api speech kinds AND the openai-compatible chat
// provider's auth name by convention — one 1min key, two doors.
export const authDefaults = {
	brave: "brave",
	exa: "exa",
	tavily: "tavily",
	firecrawl: "firecrawl",
	parallel: "parallel",
	openrouter: "openrouter",
	claudeCode: "claude-code",
	logfare: "logfare",
	mimo: "mimo",
	onemin: "onemin",
} as const;

// Single source: config.test.ts pins this array against the schema
// literals below in both directions — schema-only kind → the settings UI
// can't offer it; array-only kind → the UI offers what the config rejects.
export const providerKinds = [
	"openai-compatible",
	"responses",
	"openrouter",
	"codex",
	"claude-code",
	"acp",
] as const;
export const providerSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("openai-compatible"),
			baseUrl: z.url(),
			auth: z.string().min(1),
		})
		.strict(),
	// OpenAI Responses protocol — the one chat-family protocol whose tool
	// outputs carry documents (function_call_output content arrays).
	z
		.object({
			kind: z.literal("responses"),
			baseUrl: z.url(),
			auth: z.string().min(1),
		})
		.strict(),
	z
		.object({
			kind: z.literal("openrouter"),
			auth: z.string().min(1).default(authDefaults.openrouter),
		})
		.strict(),
	z
		.object({
			kind: z.literal("codex"),
			// Codex CLI OAuth file (~/.codex/auth.json when unset) — read and
			// refreshed in-process; it is not an auth.jsonl record.
			authFile: z.string().min(1).optional(),
			webSearch: z.enum(["off", "cached", "live"]).default("live"),
		})
		.strict(),
	// The Claude Code subscription as a billing path — a parallel turn
	// engine (agent/claude-code/), not a LanguageModel provider. auth names
	// the auth.jsonl record holding the OAuth token ref; the engine injects
	// it into the SDK child env only, never goblin's own.
	z
		.object({
			kind: z.literal("claude-code"),
			auth: z.string().min(1).default(authDefaults.claudeCode),
		})
		.strict(),
	z
		.object({
			kind: z.literal("acp"),
			agent: z.literal("devin"),
			command: z.string().min(1).default("devin"),
			credentials: z.string().min(1).optional(),
		})
		.strict(),
]);

// The operator's thinking vocabulary, weakest first. "off" is a state
// (reasoning off), not a rung; the rungs are the efforts a provider
// can express. Every model's ladder is a subset of this — the profile
// in agent/thinking.ts decides which.
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof thinkingLevels)[number];

// Optional long-term memory. auth names an auth.jsonl record (loopback
// needs none). The recall deadline bounds automatic turn-start recall only;
// other Hindsight requests use their own bounds.
export const memoryConfigSchema = z
	.object({
		baseUrl: hindsightConnectionSchema.shape.baseUrl,
		bankId: hindsightConnectionSchema.shape.bankId,
		auth: z.string().min(1).optional(),
		// Turns must not wait on automatic recall; this is not a client-wide timeout.
		recallTimeoutMs: z.number().int().min(100).max(10_000).default(MEMORY_DEFAULTS.recallTimeoutMs),
		maxTokens: z.number().int().min(1).max(8192).default(MEMORY_DEFAULTS.maxTokens),
		budget: z.enum(["low", "mid", "high"]).default(MEMORY_DEFAULTS.budget),
		preferObservations: z.boolean().default(MEMORY_DEFAULTS.preferObservations),
		limitGoblinFoundFacts: z.boolean().default(MEMORY_DEFAULTS.limitGoblinFoundFacts),
		maxGoblinFoundFacts: z
			.number()
			.int()
			.min(0)
			.max(100)
			.default(MEMORY_DEFAULTS.maxGoblinFoundFacts),
		recallRelevance: z.enum(["off", "observe", "filter"]).optional(),
		minScores: minScoresSchema.default(() => ({ ...MEMORY_DEFAULTS.minScores })),
		searchMaxTokens: z.number().int().min(1).max(8192).default(MEMORY_DEFAULTS.searchMaxTokens),
		searchBudget: z.enum(["low", "mid", "high"]).default(MEMORY_DEFAULTS.searchBudget),
		searchTimeoutMs: z
			.number()
			.int()
			.min(100)
			.max(120_000)
			.default(MEMORY_DEFAULTS.searchTimeoutMs),
		searchMinScores: minScoresSchema.default(() => ({ ...MEMORY_DEFAULTS.searchMinScores })),
		reflectMaxTokens: z.number().int().min(1).max(8192).default(MEMORY_DEFAULTS.reflectMaxTokens),
		reflectBudget: z.enum(["low", "mid", "high"]).default(MEMORY_DEFAULTS.reflectBudget),
		reflectTimeoutMs: z
			.number()
			.int()
			.min(100)
			.max(300_000)
			.default(MEMORY_DEFAULTS.reflectTimeoutMs),
	})
	.strict();
export type MemoryConfig = z.infer<typeof memoryConfigSchema>;

// Image Q&A behind the vision tool — absent = off. mode "auto" adds the
// tool only while the chat model can't consume images; a file on disk is
// invisible either way (tool results carry no image bytes).
export const visionConfigSchema = z
	.object({
		model: z.string().min(1),
		maxTokens: z.number().int().min(1).max(32_768).default(2000),
		mode: z.enum(["auto", "always"]).default("auto"),
	})
	.strict();
export type VisionConfig = z.infer<typeof visionConfigSchema>;

// "WxH" like "1024x1024" — one validator for the image config block
// and the generate_image tool's input, so the grammar can't fork.
export const imageSizeSchema = z
	.string()
	.regex(/^\d{2,5}x\d{2,5}$/, 'size must be "WxH" like "1024x1024"');

// Image generation behind the generate_image tool — absent = off.
// model is a "<provider>/<model-id>" ref whose provider must carry a
// baseUrl (openai-compatible/responses): the call is the OpenAI images
// shape, POST {baseUrl}/images/generations. size is a default for the
// tool's calls ("WxH" — logfare maps it to width/height upstream).
export const imageConfigSchema = z
	.object({
		model: z.string().min(1),
		size: imageSizeSchema.optional(),
	})
	.strict();
export type ImageConfig = z.infer<typeof imageConfigSchema>;

// In-process tool composition behind the script tool — absent = off.
// maxCalls bounds nested tool calls per script; absent falls back to
// the default at the wiring site.
export const scriptingConfigSchema = z
	.object({
		maxCalls: z.number().int().min(1).max(500).optional(),
	})
	.strict();
export type ScriptingConfig = z.infer<typeof scriptingConfigSchema>;

export const commandsConfigSchema = z.object({}).strict();
export type CommandsConfig = z.infer<typeof commandsConfigSchema>;

// Edge read-aloud: no auth, unofficial, can break — ffmpeg is the only dependency.
export const DEFAULT_TTS_VOICE = "en-US-AriaNeural";

// Cloud TTS kinds share one request shape (OpenAI's speech POST) and
// differ by endpoint and defaults — served to the settings UI so its
// placeholders track the server instead of hardcoding per kind.
export const ttsCloudDefaults = {
	openrouter: { model: "fish-audio/s2.1-pro-free:free", auth: authDefaults.openrouter },
	logfare: { model: "aura-2-en", auth: authDefaults.logfare },
	mimo: { model: "mimo-v2.5-tts", auth: authDefaults.mimo },
	// 1min's /api door (tts-1/tts-1-hd; voices alloy/echo/fable/onyx/
	// nova/shimmer — see onemin-speech.ts).
	onemin: { model: "tts-1", auth: authDefaults.onemin },
} as const;

// Delegation to external harnesses via Goblin's private hc core — absent
// = no delegate tool. Harness names also become terminal-name prefixes.
const harnessNameRe = /^[a-z][a-z0-9_-]{0,15}$/;
const harnessNameSchema = z.string().regex(harnessNameRe);
export const harnessMapSchema = z
	.record(
		harnessNameSchema,
		z
			.object({
				kind: z.string().min(1),
				args: z.array(z.string()).optional(),
				// askFirst rides the delegate tool's description — a prompt
				// rule (the model asks the operator), not a launch gate.
				askFirst: z.boolean().optional(),
			})
			.strict(),
	)
	.refine((h) => Object.keys(h).length > 0, {
		message: "delegation.harnesses must name at least one harness",
	});

export const delegationConfigSchema = z
	.object({
		harnesses: harnessMapSchema,
	})
	.strict();
export type DelegationConfig = z.infer<typeof delegationConfigSchema>;

// A container image ref: no leading '-' and a conservative charset —
// the tool's podman argv boundary means a ref can never become a flag.
export const imageRefSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/, "invalid image ref");

// Sandboxed execution — absent or "" = no sandbox tool. Goblin never
// pulls: `image` must already be in the local store.
export const sandboxConfigSchema = z
	.object({
		image: imageRefSchema.default("docker.io/library/alpine:latest"),
		// Hours of idleness before a sandbox is reaped on the next sandbox
		// call; 0 = never reap.
		idleHours: z.number().int().min(0).default(24),
		memory: z.string().min(1).default("2g"),
		cpus: z.number().positive().default(2),
		pids: z.number().int().min(16).default(512),
	})
	.strict();
export type SandboxConfig = z.infer<typeof sandboxConfigSchema>;

// The managed desktop pool (design/agents.md → Computer use) —
// hand-edited only. Serves the parent's `desktop` tool and the
// `computer` agent type's children. Absent block = no pool.
// idleHours 0 = never reap (like sandboxes).
export const desktopsConfigSchema = z
	.object({
		image: imageRefSchema.default("localhost/goblin-desktop:2"),
		max: z.number().int().min(1).default(3),
		idleHours: z.number().int().min(0).default(24),
		memory: z.string().min(1).default("3g"),
		cpus: z.number().positive().default(2),
		pids: z.number().int().min(16).default(1024),
	})
	.strict();
export type DesktopsConfig = z.infer<typeof desktopsConfigSchema>;

export const handsConfigSchema = z
	.object({
		port: z.number().int().min(1).max(65535),
		publicUrl: z.url().refine(
			(value) => {
				const url = URL.parse(value);
				if (!url || url.username || url.password || /[?#]/.test(value)) return false;
				return (
					url.protocol === "https:" ||
					(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
				);
			},
			"Expected an HTTPS URL (HTTP only on loopback) without credentials, query, or fragment",
		),
	})
	.strict();
export type HandsConfig = z.infer<typeof handsConfigSchema>;

// Native subagents (design/agents.md → `agent`): the cap is the only
// knob — a child rides goblin's own providers through the parent's
// turn, so there is nothing else to configure. Absent block = defaults.
export const agentsConfigSchema = z
	.object({
		// Running children across ALL conversations; above it spawn queues.
		maxRunning: z.number().int().min(1).default(3),
	})
	.strict();
export type AgentsConfig = z.infer<typeof agentsConfigSchema>;

// Gmail — absent = no mail tool or watcher. clientId is a public
// identifier, not a secret; the client secret and SEND token live in
// auth.jsonl; reads ride gws's auth — the send credential never reaches the model.
export const mailConfigSchema = z
	.object({
		clientId: z.string().min(1),
		clientSecretAuth: z.string().min(1),
		sendAuth: z.string().min(1),
	})
	.strict();
export type MailConfig = z.infer<typeof mailConfigSchema>;

const mailboxServerSchema = z.strictObject({
	host: z.hostname(),
	port: z.number().int().min(1).max(65535),
	encryption: z.enum(["tls", "starttls"]),
});

export const mailboxConfigSchema = z.strictObject({
	address: z.email().max(320),
	login: z.string().min(1).max(320).regex(/^[^\r\n\0]+$/),
	passwordAuth: z.string().min(1),
	imap: mailboxServerSchema,
	smtp: mailboxServerSchema,
});
export type MailboxConfig = z.infer<typeof mailboxConfigSchema>;

// Guest answering in third-party chats — absent = intake off entirely; hand-edited only.
export const guestConfigSchema = z
	.object({
		// One message per reply: the final edit truncates past this, pointing at the bot DM.
		outputChars: z.number().int().min(500).max(4000).default(3500),
	})
	.strict();
export type GuestConfig = z.infer<typeof guestConfigSchema>;

// Automatic skill saving — absent = off. auth names the auth.jsonl
// record holding the OpenRouter key behind the System One gate.
export const reviewerEvidenceSchema = z
	.object({
		calls: z.number().int().min(1).max(32).default(8),
		argChars: z.number().int().min(50).max(4000).default(300),
		outChars: z.number().int().min(50).max(4000).default(300),
	})
	.strict();
export const reviewerConfigSchema = z
	.object({
		threshold: z.number().min(0).max(1).default(0.8),
		thresholds: z
			.object({
				correction: z.number().min(0).max(1).optional(),
				procedure: z.number().min(0).max(1).optional(),
				reuse: z.number().min(0).max(1).optional(),
			})
			.strict()
			.optional(),
		queueCap: z.number().int().min(1).max(10).default(3),
		evidence: reviewerEvidenceSchema.prefault({}),
		model: z.string().min(1).optional(),
		auth: z.string().min(1),
	})
	.strict();
export type ReviewerConfig = z.infer<typeof reviewerConfigSchema>;

// System One decisions — the switch and tuning for the shared client
// feeding the mail injection checker, the loop watchdog, and the DM
// follow-up check (the skill-review gate rides it too, but only
// `reviewer` enables that consumer). Set on its own it enables the
// client; absent, reviewer still implies it. Fields fall back to
// reviewer.auth/DEFAULT_MODEL; model is a bare decision-model id, NOT a
// "<provider>/<model-id>" chat ref — outside superRefine's provider
// validation.
export const system1ConfigSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("openrouter").optional(),
		auth: z.string().min(1),
		model: z.string().min(1).optional(),
		baseUrl: z.url().optional(),
	}),
	z.strictObject({
		kind: z.literal("openai-decisions"),
		auth: z.string().trim().min(1),
		model: z.string().trim().min(1),
		baseUrl: z.url({ normalize: true }).refine(
			(value) => {
				const url = URL.parse(value);
				if (!url || url.username || url.password || /[?#]/.test(value)) return false;
				return (
					url.protocol === "https:" ||
					(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
				);
			},
			"Expected an HTTPS base URL (HTTP only on loopback) without credentials, query, or fragment",
		),
	}),
]);
export type System1Config = z.infer<typeof system1ConfigSchema>;

// The OpenAI /audio/speech shape (voice optional). 1min is not on
// this list by design: its /api envelope REQUIRES a voice, so its
// ttsConfigSchema entry materializes one instead — see the union.
const cloudTtsSchema = (kind: "openrouter" | "logfare" | "mimo") =>
	z
		.object({
			kind: z.literal(kind),
			model: z.string().min(1).default(ttsCloudDefaults[kind].model),
			auth: z.string().min(1).default(ttsCloudDefaults[kind].auth),
			voice: z.string().trim().min(1).optional(),
		})
		.strict();

export const ttsConfigSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("edge"),
			voice: z.string().min(1),
			rate: z
				.string()
				.regex(/^[+-]\d+%$/)
				.optional(),
			// Language-cast voices: /voice and the 🔊 button pick by each
			// reply's language, falling back to `voice`.
			voices: z.array(z.string().min(1)).optional(),
		})
		.strict(),
	// Cloud speech endpoints — one POST shape (OpenAI's /audio/speech:
	// model, input, voice?, response_format); the model field picks the
	// upstream. voice is the upstream's voice id (Fish: a voice-library
	// hex id; Aura: aura-2-<name>-en); absent = the model's default voice.
	// No language cast: upstream ids carry no language prefix to match on.
	cloudTtsSchema("openrouter"),
	// Logfare's TTS catalog is Deepgram Aura — aura-2-en today. Its
	// documented speech table drops response_format (see tts-cloud.ts).
	cloudTtsSchema("logfare"),
	// Xiaomi MiMo first-party — chat-completions speech (see
	// tts-cloud.ts), not the /audio/speech shape. voice is a built-in
	// id (mimo_default, Mia, Chloe, Milo, Dean, 冰糖, 茉莉, 苏打, 白桦).
	cloudTtsSchema("mimo"),
	// 1min.AI's /api door — the aiRecord envelope, audio fetched from
	// the signed temporaryUrl (onemin-speech.ts). voice is REQUIRED on
	// the wire, so the schema materializes one — alloy is tts-1's own
	// default (docs → OpenAI Text-to-Speech → Voice Options).
	z
		.object({
			kind: z.literal("onemin"),
			model: z.string().min(1).default(ttsCloudDefaults.onemin.model),
			auth: z.string().min(1).default(ttsCloudDefaults.onemin.auth),
			voice: z.string().trim().min(1).default("alloy"),
		})
		.strict(),
]);
export type TtsConfig = z.infer<typeof ttsConfigSchema>;

// Speech kinds — whistle (local) first, then the cloud menu.
// config.test.ts pins this array against the union below in both
// directions, like providerKinds.
export const transcriptionKinds = [
	"whistle",
	"groq",
	"openai",
	"openrouter",
	"mistral",
	"elevenlabs",
	"gemini",
	"mimo",
	"logfare",
	"onemin",
] as const;

// Cloud-kind defaults — model is the UI's placeholder, auth defaults to
// the kind's own auth.jsonl record name.
export const transcriptionDefaults = {
	groq: { model: "whisper-large-v3-turbo", auth: "groq" },
	openai: { model: "gpt-4o-mini-transcribe", auth: "openai" },
	openrouter: { model: "openai/whisper-large-v3", auth: "openrouter" },
	mistral: { model: "mistralai/voxtral-mini-3b-2507", auth: "mistral" },
	elevenlabs: { model: "scribe_v2", auth: "elevenlabs" },
	gemini: { model: "gemini-flash-latest", auth: "gemini" },
	mimo: { model: "mimo-v2.5-asr", auth: "mimo" },
	// Logfare's transcription catalog is Whisper and Deepgram Nova.
	logfare: { model: "whisper-large-v3-turbo", auth: "logfare" },
	// 1min's /api door — SPEECH_TO_TEXT feature; whisper-1 is the
	// auto-detect generalist (onemin-speech.ts).
	onemin: { model: "whisper-1", auth: authDefaults.onemin },
} as const;

const transcriptionLanguage = z
	.string()
	.regex(/^[a-z]{2}$/, 'language must be an ISO-639-1 code like "es"');

const cloudTranscriptionSchema = (
	kind: "groq" | "openai" | "openrouter" | "mistral" | "elevenlabs" | "gemini" | "logfare",
) =>
	z
		.object({
			kind: z.literal(kind),
			model: z.string().min(1).default(transcriptionDefaults[kind].model),
			auth: z.string().min(1).default(transcriptionDefaults[kind].auth),
			language: transcriptionLanguage.optional(),
		})
		.strict();

// One chain link — a fallback entry carries no fallbacks of its own,
// so the chain is depth-one by construction.
const whistleEntry = z
	.object({
		kind: z.literal("whistle"),
		engine: z.string().min(1).optional(),
		weights: z.string().min(1).optional(),
		keywords: z.array(z.string().min(1)).max(100).optional(),
		language: z.enum(["en", "de", "fr", "es", "it", "nl", "pl"]).optional(),
	})
	.strict();
const groqEntry = cloudTranscriptionSchema("groq");
const openaiEntry = cloudTranscriptionSchema("openai");
const openrouterEntry = cloudTranscriptionSchema("openrouter");
const mistralEntry = cloudTranscriptionSchema("mistral");
const elevenlabsEntry = cloudTranscriptionSchema("elevenlabs");
const geminiEntry = cloudTranscriptionSchema("gemini");
// MiMo first-party (api.xiaomimimo.com) — its asr_options.language
// vocabulary is closed, so it gets the enum, not the ISO free string.
const mimoEntry = z
	.object({
		kind: z.literal("mimo"),
		model: z.string().min(1).default(transcriptionDefaults.mimo.model),
		auth: z.string().min(1).default(transcriptionDefaults.mimo.auth),
		language: z.enum(["auto", "zh", "en"]).optional(),
	})
	.strict();
const logfareEntry = cloudTranscriptionSchema("logfare");
// 1min's /api door — the SPEECH_TO_TEXT feature (onemin-speech.ts).
// language takes what the model family wants: whisper-1's ISO code
// ("en") or the latest_short/latest_long BCP-47 tag ("en-US") those
// models REQUIRE — a missing one fails loud upstream, never faked
// here. qwen3-asr-flash and elevenlabs auto-detect without it.
const oneminEntry = z
	.object({
		kind: z.literal("onemin"),
		model: z.string().min(1).default(transcriptionDefaults.onemin.model),
		auth: z.string().min(1).default(transcriptionDefaults.onemin.auth),
		language: z
			.string()
			.regex(
				/^(?:[a-z]{2}|fil|yue)(?:-[A-Z]{2})?$/,
				'language must be an ISO code like "es" (qwen3-asr-flash adds fil/yue), optionally regioned like "en-US"',
			)
			.optional(),
	})
	.strict();

const transcriptionEntrySchema = z.union([
	whistleEntry,
	groqEntry,
	openaiEntry,
	openrouterEntry,
	mistralEntry,
	elevenlabsEntry,
	geminiEntry,
	mimoEntry,
	logfareEntry,
	oneminEntry,
]);
export type TranscriptionEntry = z.infer<typeof transcriptionEntrySchema>;

// The retry chain: the block's own kind first, then `fallbacks` in
// order — an engine failure tries the next entry; a produced transcript
// (or a genuine "no speech" null) ends it. Cap bounds the failure path.
const fallbackField = {
	fallbacks: z.array(transcriptionEntrySchema).max(4).optional(),
};

export const transcriptionSchema = z.union([
	// Local engine — no model, no auth. engine/weights bypass the
	// digest-pinned auto-fetch for managed installs; keywords bias the
	// decoder toward names (the personal-assistant failure mode).
	whistleEntry.extend(fallbackField),
	groqEntry.extend(fallbackField),
	openaiEntry.extend(fallbackField),
	openrouterEntry.extend(fallbackField),
	mistralEntry.extend(fallbackField),
	elevenlabsEntry.extend(fallbackField),
	geminiEntry.extend(fallbackField),
	mimoEntry.extend(fallbackField),
	logfareEntry.extend(fallbackField),
	oneminEntry.extend(fallbackField),
]);

// Chain-entry kinds for search/fetch builders — config.test.ts pins
// both arrays against the unions below, like providerKinds.
export const searchKinds = [
	"brave",
	"exa",
	"jina",
	"tavily",
	"firecrawl",
	"parallel",
	"ddg",
] as const;

export const searchEntrySchema = z.discriminatedUnion("kind", [
	z
		.object({ kind: z.literal("brave"), auth: z.string().min(1).default(authDefaults.brave) })
		.strict(),
	z.object({ kind: z.literal("exa"), auth: z.string().min(1).default(authDefaults.exa) }).strict(),
	z.object({ kind: z.literal("jina"), auth: z.string().min(1).optional() }).strict(),
	z
		.object({ kind: z.literal("tavily"), auth: z.string().min(1).default(authDefaults.tavily) })
		.strict(),
	z
		.object({
			kind: z.literal("firecrawl"),
			auth: z.string().min(1).default(authDefaults.firecrawl),
		})
		.strict(),
	z
		.object({
			kind: z.literal("parallel"),
			auth: z.string().min(1).default(authDefaults.parallel),
		})
		.strict(),
	z.object({ kind: z.literal("ddg") }).strict(),
]);
export const fetchKinds = ["local", "jina", "tavily", "firecrawl", "parallel"] as const;

export const fetchEntrySchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("local") }).strict(),
	z.object({ kind: z.literal("jina"), auth: z.string().min(1).optional() }).strict(),
	z
		.object({ kind: z.literal("tavily"), auth: z.string().min(1).default(authDefaults.tavily) })
		.strict(),
	z
		.object({
			kind: z.literal("firecrawl"),
			auth: z.string().min(1).default(authDefaults.firecrawl),
		})
		.strict(),
	z
		.object({
			kind: z.literal("parallel"),
			auth: z.string().min(1).default(authDefaults.parallel),
		})
		.strict(),
]);

// Split "<provider>/<model-id>" — model IDs themselves contain slashes
// (openrouter's "anthropic/claude-sonnet-4.5"), so split on the first only.
export function splitModelRef(ref: string): { provider: string; modelId: string } {
	const idx = ref.indexOf("/");
	if (idx <= 0 || idx === ref.length - 1) {
		throw new Error('model ref must be "<provider>/<model-id>"');
	}
	return { provider: ref.slice(0, idx), modelId: ref.slice(idx + 1) };
}

export const configSchema = z
	.object({
		providers: z.record(z.string(), providerSchema),
		// Default for new app conversations only — Telegram owns its own selection.
		model: z.string().min(1),
		// Ordered model fallback list, global: every turn (and compaction
		// summary) tries the conversation's own model first, then these in
		// order, advancing only on a zero-effect failure. Operator-written,
		// never inferred; [] = no fallback (design/model.md → Model
		// fallback list).
		modelFallbacks: z.array(z.string().min(1)).default([]),
		// Auto-titling model for implicitly-named topics; "" = unset
		// (mini-app clearing convention).
		titleModel: z
			.union([z.string().min(1), z.literal("")])
			.transform((v) => v || undefined)
			.optional(),
		favorites: z.array(z.string()).default([]),
		// The chat picker's curated membership (settings → Models): present
		// = exactly these refs are offered, in order, custom refs included;
		// absent = every catalog model is offered. Stars (favorites) pin
		// within what is shown, so a hidden favorite leaves the pickers.
		pickerModels: z.array(z.string().min(1)).optional(),
		// The inventory of catalog-unknown refs behind that picker — the
		// way back when one is toggled off (membership is pickerModels;
		// without this a hidden custom ref would be unrecoverable without
		// retyping it). Purely remembered, never interpreted.
		customModels: z.array(z.string().min(1)).optional(),
		thinking: z.enum(thinkingLevels).default("medium"),
		// Absent → edge with the default voice. "" is explicit off and
		// parses to `false`, not undefined — an undefined key would be
		// dropped by the mini app's whole-file rewrite and reload as on.
		tts: z
			.union([ttsConfigSchema, z.literal(""), z.literal(false)])
			.optional()
			.transform((v) =>
				v === undefined
					? { kind: "edge" as const, voice: DEFAULT_TTS_VOICE }
					: v === "" || v === false
						? false
						: v,
			),
		// Speech → text: voice/video notes at intake, other audio via the
		// transcribe tool.
		transcription: z
			.union([transcriptionSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		// Live-read per turn — changes apply without a restart.
		vision: z
			.union([visionConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		// Same live-read gate as vision (hand-edited only — the mini app
		// round-trips it through the merge untouched).
		image: z
			.union([imageConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		search: z
			.union([searchEntrySchema, z.array(searchEntrySchema).min(1), z.literal("")])
			.transform((v) => (v === "" ? undefined : Array.isArray(v) ? v : [v]))
			.optional(),
		// Same one-or-chain shape as search; absent or "" → local fetch.
		fetch: z
			.union([fetchEntrySchema, z.array(fetchEntrySchema).min(1), z.literal("")])
			.transform((v) => (v === "" ? undefined : Array.isArray(v) ? v : [v]))
			.optional(),
		// Two-list trust: operators get the personal agent on every
		// surface; allowedUsers get the sandbox class. Anyone on neither
		// list is a stranger — one refusal line per summons, nothing else.
		// Telegram owns both lists, so operators may be empty only when
		// that channel is disabled; superRefine owns the conditional floor.
		operators: z.array(z.number().int().positive()),
		allowedUsers: z.array(z.number().int().positive()).default([]),
		// apiRoot: self-hosted telegram-bot-api in --local mode. dmGapMinutes:
		// the Rolling DM quiet gap — read live, applies immediately.
		telegram: z
			.object({
				// Boot-pinned channel switch. Absent keeps legacy configs enabled.
				enabled: z.boolean().default(true),
				// Absent here → pinned to the top-level model/thinking below.
				model: z.string().min(1).optional(),
				thinking: z.enum(thinkingLevels).optional(),
				// "" = the form's explicit clear (publicUrl's convention). A body
				// key that is absent keeps the saved root, so only "" can clear.
				apiRoot: z
					.union([z.url(), z.literal("")])
					.transform((v) => v || undefined)
					.optional(),
				dmGapMinutes: z.number().int().min(1).default(45),
				// Rich replies (Bot API 10.3): draft streaming and one markdown
				// render per DM turn. A kill switch, not a feature flag — a
				// phone-only operator needs config off, not a redeploy.
				richReplies: z.boolean().default(true),
				// Reasoning as a collapsed block above the reply. DMs only;
				// guests never see it regardless.
				showReasoning: z.boolean().default(false),
			})
			.strict()
			.default({ enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false }),
		// External HTTPS door for mini apps — nothing in-process assumes
		// a public IP. "" = unset (the form can't express undefined).
		publicUrl: z
			.union([
				z
					.url()
					.refine(
						(url) => URL.canParse(url) && new URL(url).protocol === "https:",
						"Public URL must use HTTPS for Telegram Web Apps",
					),
				z.literal(""),
			])
			.transform((v) => v || undefined)
			.optional(),
		http: z
			.object({ port: z.number().int().min(0).max(65535).default(8787) })
			.strict()
			.default({ port: 8787 }),
		taskSecretVaultShareId: taskVaultShareId.optional(),
		logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
		memory: z
			.union([memoryConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		// Hand-edited only; a mini-app save round-trips it through the merge untouched.
		delegation: z
			.union([delegationConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		// Hand-edited only, like delegation.
		mail: mailConfigSchema.optional(),
		mailbox: mailboxConfigSchema.optional(),
		// Sandboxed execution — hand-edited only; live-read per turn so a
		// save mounts/unmounts the tool on the next turn.
		sandbox: z
			.union([sandboxConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		// The managed desktop pool — hand-edited only, like delegation.
		desktops: desktopsConfigSchema.optional(),
		hands: handsConfigSchema.optional(),
		// Native subagents — live-read per turn; the agent tool itself
		// mounts regardless (it needs no provider of its own).
		agents: agentsConfigSchema.optional(),
		// Persisted tool-result pruning — hand-edited only, like
		// delegation. Profiles pin route/settings hashes; docs/operations.md
		// covers the review loop.
		cachePruning: cachePruningSchema.optional(),
		guest: guestConfigSchema.optional(),
		reviewer: reviewerConfigSchema.optional(),
		system1: system1ConfigSchema.optional(),
		// The deterministic skill curator — hand-edited only, live-read
		// at pass time so day counts apply without a restart (design/
		// skills.md → Self-authoring, /learn, curator). Absent = off.
		curator: curatorBlockSchema.optional(),
		// Live-read per turn like vision; "" clears (hand-edited only — the
		// mini app round-trips it through the merge untouched).
		scripting: z
			.union([scriptingConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		commands: z
			.union([commandsConfigSchema, z.literal("")])
			.transform((v) => (v === "" ? undefined : v))
			.optional(),
		ruleOfTwo: z.object({ enforce: z.boolean() }).strict().optional(),
		// auth.jsonl record NAME — the token value never sits in this
		// file. Absent = trust mode: /api/app/* unauthenticated, the
		// tailnet is the only lock. Boot-pinned; a flip needs a restart.
		appToken: z.string().min(1).optional(),
		// Blocks switched off in Settings keep their contents here so
		// re-enable restores them whole — including fields no form edits.
		// Runtime consumers never read `parked`; authReferences ignores it.
		parked: z
			.object({
				memory: memoryConfigSchema.optional(),
				transcription: transcriptionSchema.optional(),
				vision: visionConfigSchema.optional(),
				image: imageConfigSchema.optional(),
				sandbox: sandboxConfigSchema.optional(),
				scripting: scriptingConfigSchema.optional(),
				commands: commandsConfigSchema.optional(),
				delegation: delegationConfigSchema.optional(),
				guest: guestConfigSchema.optional(),
				reviewer: reviewerConfigSchema.optional(),
			})
			.strict()
			.optional(),
	})
	.strict()
	.transform((cfg) => {
		// Normalize before merging/writing: changing app defaults must not
		// silently change Telegram on a legacy config's first save.
		cfg.telegram.model ??= cfg.model;
		cfg.telegram.thinking ??= cfg.thinking;
		// A save with nothing parked drops the key entirely.
		if (cfg.parked !== undefined && Object.keys(cfg.parked).length === 0) delete cfg.parked;
		return cfg;
	})
	.superRefine((cfg, ctx) => {
		if (cfg.telegram.enabled && cfg.operators.length === 0) {
			ctx.addIssue({
				code: "custom",
				path: ["operators"],
				message: "at least one Telegram operator id is required while telegram is enabled",
				params: { public: true },
			});
		}
		if (cfg.hands !== undefined && cfg.hands.port === cfg.http.port) {
			ctx.addIssue({
				code: "custom",
				path: ["hands", "port"],
				message: "hands.port must differ from http.port",
				params: { public: true },
			});
		}
		const rejectAcp = (path: string, ref: string | undefined): void => {
			if (ref === undefined) return;
			let provider: string;
			try {
				provider = splitModelRef(ref).provider;
			} catch {
				return;
			}
			if (cfg.providers[provider]?.kind === "acp") {
				ctx.addIssue({
					code: "custom",
					path: path.split("."),
					message: `provider "${provider}" is a subagent-only provider`,
					params: { public: true },
				});
			}
		};
		for (const [path, ref] of [
			["model", cfg.model],
			["telegram.model", cfg.telegram.model],
			["titleModel", cfg.titleModel],
			["reviewer.model", cfg.reviewer?.model],
			["vision.model", cfg.vision?.model],
			["image.model", cfg.image?.model],
			...cfg.modelFallbacks.map((ref, i) => [`modelFallbacks.${i}`, ref] as const),
		] as const) {
			if (ref === undefined) continue;
			let provider: string;
			try {
				provider = splitModelRef(ref).provider;
			} catch {
				ctx.addIssue({
					code: "custom",
					path: path.split("."),
					message: 'model ref must be "<provider>/<model-id>"',
					params: { public: true },
				});
				continue;
			}
			if (cfg.providers[provider]?.kind === "acp") {
				rejectAcp(path, ref);
				continue;
			}
			// A disabled channel keeps its saved pin for re-enable — the
			// ref's syntax still validates, but the provider may be gone.
			if (path === "telegram.model" && !cfg.telegram.enabled) continue;
			if (!(provider in cfg.providers)) {
				ctx.addIssue({
					code: "custom",
					path: path.split("."),
					message: "model names a provider which is not in providers",
					params: { public: true },
				});
			}
		}
		cfg.favorites.forEach((ref, i) => rejectAcp(`favorites.${i}`, ref));
		cfg.pickerModels?.forEach((ref, i) => rejectAcp(`pickerModels.${i}`, ref));
		cfg.customModels?.forEach((ref, i) => rejectAcp(`customModels.${i}`, ref));
		rejectAcp("parked.reviewer.model", cfg.parked?.reviewer?.model);
		rejectAcp("parked.vision.model", cfg.parked?.vision?.model);
		rejectAcp("parked.image.model", cfg.parked?.image?.model);
		// The image call POSTs to {baseUrl}/images/generations — only
		// openai-compatible/responses carry one. A malformed ref was
		// already reported above; don't re-throw here.
		if (cfg.image) {
			let provider: string;
			try {
				provider = splitModelRef(cfg.image.model).provider;
			} catch {
				return;
			}
			const p = cfg.providers[provider];
			if (p !== undefined && !("baseUrl" in p)) {
				ctx.addIssue({
					code: "custom",
					path: ["image", "model"],
					message: `provider "${provider}" has no baseUrl — image calls need openai-compatible or responses`,
					params: { public: true },
				});
			}
		}
	});

export type ProviderConfig = z.infer<typeof providerSchema>;
export type Config = z.infer<typeof configSchema>;

// The blocks Settings can switch off without losing their contents —
// each parks under `parked` when off. Order is display order.
export const capabilityNames = [
	"memory",
	"transcription",
	"vision",
	"image",
	"sandbox",
	"scripting",
	"commands",
	"delegation",
	"guest",
	"reviewer",
] as const;
export type CapabilityName = (typeof capabilityNames)[number];
export type TranscriptionConfig = NonNullable<Config["transcription"]>;
export type SearchConfig = NonNullable<Config["search"]>;
export type FetchConfig = NonNullable<Config["fetch"]>;
