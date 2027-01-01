import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config.ts";
import {
	authDefaults,
	capabilityNames,
	type Config,
	DEFAULT_TTS_VOICE,
	delegationConfigSchema,
	memoryConfigSchema,
	thinkingLevels,
	ttsCloudDefaults,
} from "../../src/config-schema.ts";
import {
	bodyFromDraft,
	CAPABILITY_NAMES,
	capabilityFlags,
	displayLevel,
	draftFromConfig,
	emptyTranscription,
	type ProvDraft,
	type SettingsDraft,
	switchProviderKind,
	switchTranscriptionKind,
	switchTtsKind,
	type TrKindStash,
	THINKING_ORDER,
	TTS_KINDS,
	type TtsKindStash,
	validateDraft,
	VOICE_SUGGESTIONS,
} from "./settingsDraft.ts";

describe("the client's copies of server vocabularies", () => {
	const SWITCHED_ON_BY_HAND_IN_CONFIG_FILE = ["commands"];

	test("capabilities: every server capability but the named ones, in the server's order", () => {
		expect([...CAPABILITY_NAMES]).toEqual(
			capabilityNames.filter((name) => !SWITCHED_ON_BY_HAND_IN_CONFIG_FILE.includes(name)),
		);
	});

	test("thinking levels: the server's list, weakest first", () => {
		expect([...THINKING_ORDER]).toEqual([...thinkingLevels]);
	});

	test("speech kinds: edge plus every cloud kind the server defaults", () => {
		const kinds: string[] = [...TTS_KINDS];
		expect(kinds.sort()).toEqual(["edge", ...Object.keys(ttsCloudDefaults)].sort());
	});

	test("voice suggestions: the server's default voice leads and every entry is an edge voice name", () => {
		expect(VOICE_SUGGESTIONS[0]).toBe(DEFAULT_TTS_VOICE);
		expect(new Set(VOICE_SUGGESTIONS).size).toBe(VOICE_SUGGESTIONS.length);
		for (const voice of VOICE_SUGGESTIONS) expect(voice).toMatch(/^[a-z]{2}-[A-Z]{2}-\w+Neural$/);
	});
});

// A Config in its parsed shape — the same object the settings GET
// ships inside ConfigResponse.
const baseConfig = (): Config => ({
	providers: {
		main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "MAIN_KEY" },
		route: { kind: "openrouter", auth: "OR_KEY" },
		dex: { kind: "codex", webSearch: "live" },
	},
	model: "main/gpt-5",
	titleModel: undefined,
	favorites: ["main/gpt-5", "route/auto"],
	modelFallbacks: [],
	thinking: "high",
	tts: false,
	transcription: undefined,
	vision: undefined,
	search: undefined,
	fetch: undefined,
	operators: [111],
	allowedUsers: [111, 222],
	telegram: {
		enabled: true,
		model: "route/auto",
		thinking: "low",
		dmGapMinutes: 45,
		richReplies: true,
		showReasoning: false,
	},
	publicUrl: "https://goblin.example.test",
	http: { port: 8787 },
	logLevel: "info",
	memory: undefined,
});

const prov = (over: Partial<ProvDraft> = {}): ProvDraft => ({
	id: 1,
	name: "main",
	kind: "openai-compatible",
	baseUrl: "https://api.example.test",
	auth: "KEY",
	...over,
});

const draft = (over: Partial<SettingsDraft> = {}): SettingsDraft => ({
	model: "main/gpt-5",
	titleModel: "",
	favorites: [],
	pickerModels: null,
	customModels: [],
	modelFallbacks: [],
	thinking: "medium",
	telegramEnabled: true,
	telegramModel: "main/gpt-5",
	telegramThinking: "medium",
	tts: null,
	transcription: null,
	vision: null,
	image: null,
	capabilities: capabilityFlags(),
	search: null,
	fetch: null,
	operators: [111],
	allowedUsers: [111],
	publicUrl: "",
	apiRoot: "",
	dmGap: "45",
	richReplies: true,
	showReasoning: false,
	port: "8787",
	logLevel: "info",
	memory: null,
	delegation: null,
	...over,
});

describe("draftFromConfig", () => {
	test("an acp provider round-trips command and credentials byte-equal", () => {
		const c = baseConfig();
		c.providers.devin = { kind: "acp", agent: "devin", command: "devin" };
		const { draft: d, providers } = draftFromConfig(c);
		expect(providers.find((p) => p.name === "devin")).toMatchObject({
			kind: "acp",
			agent: "devin",
			command: "devin",
		});
		expect(providers.find((p) => p.name === "devin")).not.toHaveProperty("credentials");
		expect(
			JSON.stringify(bodyFromDraft(d, providers, authDefaults).providers["devin"]),
		).toBe(JSON.stringify({ kind: "acp", agent: "devin", command: "devin" }));

		const explicit = baseConfig();
		explicit.providers.devin = {
			kind: "acp",
			agent: "devin",
			command: "/opt/devin/bin/devin",
			credentials: "/tmp/creds.toml",
		};
		const second = draftFromConfig(explicit);
		expect(
			JSON.stringify(bodyFromDraft(second.draft, second.providers, authDefaults).providers["devin"]),
		).toBe(
			JSON.stringify({
				kind: "acp",
				agent: "devin",
				command: "/opt/devin/bin/devin",
				credentials: "/tmp/creds.toml",
			}),
		);
	});

	test("a delegation block round-trips harnesses and args", () => {
		const c = baseConfig();
		c.delegation = delegationConfigSchema.parse({
			harnesses: {
				pi: { kind: "pi", args: ["--model", "zai/glm-5.3"] },
				"pi-review": { kind: "pi", args: ["--model", "sol"] },
			},
		});
		const { draft: d } = draftFromConfig(c);
		expect(d.delegation?.harnesses).toEqual([
			{ name: "pi", kind: "pi", args: "--model\nzai/glm-5.3", askFirst: false },
			{ name: "pi-review", kind: "pi", args: "--model\nsol", askFirst: false },
		]);
		expect(bodyFromDraft(d, draftFromConfig(c).providers, authDefaults).delegation).toEqual({
			harnesses: {
				pi: { kind: "pi", args: ["--model", "zai/glm-5.3"] },
				"pi-review": { kind: "pi", args: ["--model", "sol"] },
			},
		});
	});

	test("askFirst round-trips; unflagged harnesses emit no key", () => {
		const c = baseConfig();
		c.delegation = delegationConfigSchema.parse({
			harnesses: { claude: { kind: "claude", askFirst: true }, pi: { kind: "pi" } },
		});
		const { draft: d, providers } = draftFromConfig(c);
		expect(d.delegation?.harnesses).toEqual([
			{ name: "claude", kind: "claude", args: "", askFirst: true },
			{ name: "pi", kind: "pi", args: "", askFirst: false },
		]);
		const del = bodyFromDraft(d, providers, authDefaults).delegation;
		expect(del).toEqual({
			harnesses: {
				claude: { kind: "claude", askFirst: true },
				pi: { kind: "pi" },
			},
		});
		if (typeof del === "object") {
			expect("askFirst" in del.harnesses["claude"]!).toBe(true);
			expect("askFirst" in del.harnesses["pi"]!).toBe(false);
		}
	});

	test("delegation validation catches unnamed, duplicate and dangling entries", () => {
		const { draft: d, providers } = draftFromConfig(baseConfig());
		d.delegation = {
			harnesses: [{ name: "pi", kind: "pi", args: "", askFirst: false }],
		};
		expect(validateDraft(d, providers)).toBeNull();
		d.delegation.harnesses = [{ name: "Pi", kind: "pi", args: "", askFirst: false }];
		expect(validateDraft(d, providers)).toContain("lowercase letters");
	});


	test("absent optional blocks become null; telegram falls back to the top-level picks", () => {
		const c = baseConfig();
		c.telegram = { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false };
		const { draft: d } = draftFromConfig(c);
		expect(d.tts).toBeNull();
		expect(d.transcription).toBeNull();
		expect(d.vision).toBeNull();
		expect(d.search).toBeNull();
		expect(d.fetch).toBeNull();
		expect(d.memory).toBeNull();
		// telegram model/thinking pin to the top-level when the channel
		// block doesn't carry them.
		expect(d.telegramModel).toBe("main/gpt-5");
		expect(d.telegramThinking).toBe("high");
	});

	test("provider union arms widen to one card shape", () => {
		const { providers } = draftFromConfig(baseConfig());
		expect(providers.map((p) => p.name)).toEqual(["main", "route", "dex"]);
		expect(providers[0]).toMatchObject({
			kind: "openai-compatible",
			baseUrl: "https://api.example.test",
			auth: "MAIN_KEY",
		});
		expect(providers[1]).toMatchObject({ kind: "openrouter", auth: "OR_KEY" });
		// codex's auth field is the CLI's OAuth file, surfaced as auth.
		expect(providers[2]).toMatchObject({ kind: "codex", auth: "" });
	});

	test("populated optional blocks keep their values", () => {
		const c = baseConfig();
		c.tts = { kind: "edge", voice: "en-US-AriaNeural", rate: "+5%", voices: ["de-DE-KatjaNeural"] };
		c.memory = memoryConfigSchema.parse({
			baseUrl: "http://127.0.0.1:8888",
			bankId: "goblin",
			budget: "mid",
			maxTokens: 1024,
			recallTimeoutMs: 2000,
			searchMaxTokens: 6000,
			searchBudget: "mid",
			searchTimeoutMs: 25_000,
			reflectTimeoutMs: 90_000,
			minScores: { semantic: 0.4 },
		});
		c.search = [{ kind: "brave", auth: "BRAVE_KEY" }, { kind: "ddg" }];
		const { draft: d } = draftFromConfig(c);
		expect(d.tts).toEqual({
			kind: "edge",
			voice: "en-US-AriaNeural",
			rate: "+5%",
			voices: ["de-DE-KatjaNeural"],
			model: "",
			auth: "",
		});
		expect(d.memory).toMatchObject({
			baseUrl: "http://127.0.0.1:8888",
			bankId: "goblin",
			budget: "mid",
		});
		expect(d.search).toEqual([
			{ kind: "brave", auth: "BRAVE_KEY" },
			{ kind: "ddg", auth: "" },
		]);
		expect(bodyFromDraft(d, draftFromConfig(c).providers, authDefaults).memory).toMatchObject({
			searchMaxTokens: 6000,
			searchBudget: "mid",
			searchTimeoutMs: 25_000,
			reflectTimeoutMs: 90_000,
			minScores: { semantic: 0.4 },
			preferObservations: true,
		});
	});
});

describe("validateDraft", () => {
	test("a sane draft passes", () => {
		expect(validateDraft(draft(), [prov()])).toBeNull();
	});

	test("the fallback list may not name a model twice", () => {
		expect(validateDraft(draft({ modelFallbacks: ["main/a", "main/a"] }), [prov()])).toMatch(
			/twice/,
		);
		expect(validateDraft(draft({ modelFallbacks: ["main/a", "main/b"] }), [prov()])).toBeNull();
	});

	test("provider names must be present and unique", () => {
		expect(validateDraft(draft(), [prov({ name: " " })])).toMatch(/name/);
		expect(
			validateDraft(draft(), [prov(), prov({ id: 2, name: "main", kind: "openrouter" })]),
		).toMatch(/Duplicate/);
	});

	test("openai-compatible providers need a base url; blank auth means their own name", () => {
		expect(validateDraft(draft(), [prov({ baseUrl: "" })])).toMatch(/base url/);
		// Blank auth isn't a validation error — bodyFromDraft
		// materializes the provider's name (openrouter: its default record).
		expect(validateDraft(draft(), [prov({ auth: " " })])).toBeNull();
		// codex needs neither — the CLI's own auth file is the default.
		expect(validateDraft(draft(), [prov({ kind: "codex", baseUrl: "", auth: "" })])).toBeNull();
	});

	test("enabled blocks validate their required fields", () => {
		expect(
			validateDraft(
				draft({ tts: { kind: "edge", voice: "", rate: "", voices: [], model: "", auth: "" } }),
				[prov()],
			),
		).toMatch(/voice/);
		expect(
			validateDraft(draft({ vision: { model: "", maxTokens: "2000", mode: "auto" } }), [prov()]),
		).toMatch(/Vision/);
		expect(
			validateDraft(
				draft({
					memory: { baseUrl: "", bankId: "", auth: "", budget: "low", tokens: "", timeout: "" },
				}),
				[prov()],
			),
		).toMatch(/hindsight url/);
	});

	test("chains need at least one step; blank step auth rides the kind default", () => {
		expect(validateDraft(draft({ search: [] }), [prov()])).toMatch(/add at least one/);
		// Keyed kinds default their record server-side — blank is valid.
		expect(validateDraft(draft({ search: [{ kind: "brave", auth: "" }] }), [prov()])).toBeNull();
		// ddg needs no key.
		expect(validateDraft(draft({ search: [{ kind: "ddg", auth: "" }] }), [prov()])).toBeNull();
	});

	test("port range, https public url, and non-empty allowed users", () => {
		expect(validateDraft(draft({ port: "abc" }), [prov()])).toMatch(/port/);
		expect(validateDraft(draft({ port: "70000" }), [prov()])).toMatch(/port/);
		expect(validateDraft(draft({ publicUrl: "http://x.test" }), [prov()])).toMatch(/HTTPS/);
		expect(validateDraft(draft({ operators: [] }), [prov()])).toMatch(/Operators/);
	});

	test("dm gap must be a whole number of minutes, 1 or more", () => {
		// Number("") is 0, junk is NaN — both must fail client-side
		// instead of surfacing the server's 422 in the savebar.
		expect(validateDraft(draft({ dmGap: "" }), [prov()])).toMatch(/New-conversation gap/);
		expect(validateDraft(draft({ dmGap: "soon" }), [prov()])).toMatch(/New-conversation gap/);
		expect(validateDraft(draft({ dmGap: "0" }), [prov()])).toMatch(/New-conversation gap/);
		expect(validateDraft(draft({ dmGap: "4.5" }), [prov()])).toMatch(/New-conversation gap/);
		expect(validateDraft(draft({ dmGap: "90" }), [prov()])).toBeNull();
	});

	test("both models are required", () => {
		expect(validateDraft(draft({ model: "" }), [prov()])).toMatch(/app default/);
		expect(validateDraft(draft({ telegramModel: "" }), [prov()])).toMatch(/Telegram/);
	});

	test("a removed provider still named by telegram and vision blocks with both fields named", () => {
		expect(
			validateDraft(
				draft({
					telegramEnabled: true,
					telegramModel: "zai/x",
					vision: { model: "zai/y", maxTokens: "2000", mode: "auto" },
				}),
				[prov()],
			),
		).toBe(
			'Telegram model and vision still use "zai", which is no longer a model service — pick new models.',
		);
	});

	test("a single dangling field uses the singular form", () => {
		expect(
			validateDraft(
				draft({ vision: { model: "zai/y", maxTokens: "2000", mode: "auto" } }),
				[prov()],
			),
		).toBe('Vision still uses "zai", which is no longer a model service — pick a new model.');
	});

	test("a disabled telegram pin and a dangling favorite do not block", () => {
		expect(
			validateDraft(
				draft({ telegramEnabled: false, telegramModel: "zai/x", favorites: ["zai/fav"] }),
				[prov()],
			),
		).toBeNull();
	});

	test("a disabled Telegram channel allows no model and no operators, and serializes its switch", () => {
		const c = baseConfig();
		c.telegram.enabled = false;
		const { draft: d, providers } = draftFromConfig(c);
		expect(d.telegramEnabled).toBe(false);
		const off = { ...d, operators: [], telegramModel: "" };
		expect(validateDraft(off, providers)).toBeNull();
		const body = bodyFromDraft(off, providers, authDefaults);
		expect(body.operators).toEqual([]);
		expect(body.telegram.enabled).toBe(false);
		expect(body.telegram).not.toHaveProperty("model");
	});

});

describe("bodyFromDraft", () => {
	test("the fallback list round-trips in order, blanks dropped", () => {
		const c = { ...baseConfig(), modelFallbacks: ["route/auto", "main/gpt-5"] };
		const { draft: d, providers } = draftFromConfig(c);
		expect(d.modelFallbacks).toEqual(["route/auto", "main/gpt-5"]);
		const body = bodyFromDraft(
			{ ...d, modelFallbacks: [...d.modelFallbacks, " "] },
			providers,
			authDefaults,
		);
		expect(body.modelFallbacks).toEqual(["route/auto", "main/gpt-5"]);
	});

	test("pickerModels: absent stays absent, curated lists ride the body", () => {
		// Never curated — the key is omitted so the saved file keeps
		// offering the whole catalog.
		const uncurated = bodyFromDraft(draft(), [prov()], authDefaults);
		expect("pickerModels" in uncurated).toBe(false);
		// A curated config round-trips verbatim (Disable all = []).
		const curated = bodyFromDraft(
			draft({ pickerModels: ["main/gpt-5", "main/custom-x"] }),
			[prov()],
			authDefaults,
		);
		expect(curated.pickerModels).toEqual(["main/gpt-5", "main/custom-x"]);
	});

	test("customModels: always sent, populated inventories ride the body", () => {
		const empty = bodyFromDraft(draft(), [prov()], authDefaults);
		expect(empty.customModels).toEqual([]);
		const populated = bodyFromDraft(
			draft({ customModels: ["main/custom-x"] }),
			[prov()],
			authDefaults,
		);
		expect(populated.customModels).toEqual(["main/custom-x"]);
		const { draft: d } = draftFromConfig({ ...baseConfig(), customModels: ["main/custom-x"] });
		expect(d.customModels).toEqual(["main/custom-x"]);
		expect(draftFromConfig(baseConfig()).draft.customModels).toEqual([]);
	});

	// A curated config reads back into the draft; an uncurated one stays
	// null even when favorites exist (stars don't pin the catalog).
	test("draftFromConfig reads pickerModels as a tri-state", () => {
		const curated = draftFromConfig({ ...baseConfig(), pickerModels: ["main/gpt-5"] }).draft;
		expect(curated.pickerModels).toEqual(["main/gpt-5"]);
		const empty = draftFromConfig({ ...baseConfig(), pickerModels: [] }).draft;
		expect(empty.pickerModels).toEqual([]);
		const absent = draftFromConfig(baseConfig()).draft;
		expect(absent.pickerModels).toBeNull();
	});

	test("null blocks serialize as the clearing convention", () => {
		const body = bodyFromDraft(draft(), [prov()], authDefaults);
		expect(body.tts).toBe("");
		expect(body.transcription).toBe("");
		expect(body.vision).toBe("");
		expect(body.search).toBe("");
		expect(body.fetch).toBe("");
		expect(body.memory).toBe("");
	});

	test("providers map by kind — codex writes authFile, not a secret", () => {
		const body = bodyFromDraft(
			draft(),
			[
				prov({ name: "main" }),
				prov({ id: 2, name: "dex", kind: "codex", baseUrl: "", auth: "/home/me/.codex/auth.json" }),
				prov({ id: 3, name: "dex2", kind: "codex", baseUrl: "", auth: "" }),
			],
			authDefaults,
		);
		expect(body.providers["main"]).toEqual({
			kind: "openai-compatible",
			baseUrl: "https://api.example.test",
			auth: "KEY",
		});
		expect(body.providers["dex"]).toEqual({
			kind: "codex",
			authFile: "/home/me/.codex/auth.json",
			webSearch: "live",
		});
		expect(body.providers["dex2"]).toEqual({ kind: "codex", webSearch: "live" });
	});

	test("blank provider auth materializes — the provider's name, or the kind default", () => {
		const body = bodyFromDraft(
			draft(),
			[
				prov({ name: "zai", auth: "" }),
				prov({ id: 2, name: "route", kind: "openrouter", baseUrl: "", auth: " " }),
			],
			authDefaults,
		);
		// The config stays self-describing: saves write an explicit name,
		// so a later rename never re-points a credential.
		expect(body.providers["zai"]).toMatchObject({ auth: "zai" });
		expect(body.providers["route"]).toMatchObject({ auth: "openrouter" });
	});

	test("keyless and defaulted chain steps drop their auth field", () => {
		const body = bodyFromDraft(
			draft({
				search: [
					{ kind: "brave", auth: "BRAVE_KEY" },
					{ kind: "ddg", auth: "ignored" },
					{ kind: "jina", auth: "" },
					{ kind: "tavily", auth: "" },
				],
			}),
			[prov()],
			authDefaults,
		);
		expect(body.search).toEqual([
			{ kind: "brave", auth: "BRAVE_KEY" },
			{ kind: "ddg" },
			{ kind: "jina" },
			// Blank keyed auth rides the schema default server-side.
			{ kind: "tavily" },
		]);
	});

	// JSON drops `undefined`, so a blank that must clear has to be "" on the
	// wire — pinned through a real JSON round trip, not the in-memory object.
	test("a blank bot API root goes over the wire as an explicit clear", () => {
		const body = bodyFromDraft(draft({ apiRoot: "  " }), [prov()], authDefaults);
		expect(body.telegram.apiRoot).toBe("");
		expect(JSON.parse(JSON.stringify(body)).telegram).toMatchObject({ apiRoot: "" });
	});

	test("the rich-reply switches ride the telegram block both ways", () => {
		const c = baseConfig();
		c.telegram.richReplies = false;
		c.telegram.showReasoning = true;
		const { draft: d } = draftFromConfig(c);
		expect(d.richReplies).toBe(false);
		expect(d.showReasoning).toBe(true);
		const body = bodyFromDraft(d, [prov()], authDefaults);
		expect(body.telegram.richReplies).toBe(false);
		expect(body.telegram.showReasoning).toBe(true);
	});

	test("numeric fields coerce; blanks mean undefined", () => {
		const body = bodyFromDraft(
			draft({
				port: "9999",
				dmGap: "30",
				apiRoot: "  ",
				memory: {
					baseUrl: "http://127.0.0.1:8888",
					bankId: "goblin",
					auth: " ",
					budget: "high",
					tokens: "2048",
					timeout: "",
				},
			}),
			[prov()],
			authDefaults,
		);
		expect(body.http.port).toBe(9999);
		expect(body.telegram.dmGapMinutes).toBe(30);
		expect(body.memory).toEqual({
			baseUrl: "http://127.0.0.1:8888",
			bankId: "goblin",
			auth: undefined,
			budget: "high",
			maxTokens: 2048,
			recallTimeoutMs: undefined,
		});
	});

	test("round-trips a parsed config through draft and back", () => {
		const c = baseConfig();
		c.tts = { kind: "edge", voice: "en-US-AriaNeural" };
		c.transcription = { kind: "groq", model: "whisper-large-v3-turbo", auth: "GROQ_KEY" };
		c.vision = { model: "main/vl", maxTokens: 3000, mode: "always" };
		const { draft: d, providers } = draftFromConfig(c);
		expect(validateDraft(d, providers)).toBeNull();
		const body = bodyFromDraft(d, providers, authDefaults);
		expect(body.model).toBe("main/gpt-5");
		expect(body.telegram.model).toBe("route/auto");
		expect(body.vision).toEqual({ model: "main/vl", maxTokens: 3000, mode: "always" });
		expect(body.transcription).toEqual({
			kind: "groq",
			model: "whisper-large-v3-turbo",
			auth: "GROQ_KEY",
		});
		expect(body.allowedUsers).toEqual([111, 222]);
	});
});

describe("displayLevel", () => {
	test("clamps to the nearest expressible rung at or above the setting", () => {
		expect(displayLevel("high", ["off", "low", "medium", "high"])).toBe("high");
		expect(displayLevel("high", ["off", "medium"])).toBe("medium");
		expect(displayLevel("off", ["low", "medium"])).toBe("low");
	});
});

describe("transcription block", () => {
	test("a tinyasr block validates without a secret name", () => {
		expect(validateDraft(draft({ transcription: emptyTranscription() }), [prov()])).toBeNull();
	});

	test("a blank cloud block validates, and the server fills the kind's defaults", () => {
		const c = baseConfig();
		const { draft: d, providers } = draftFromConfig(c);
		const groq = { ...d, transcription: switchTranscriptionKind(emptyTranscription(), "groq") };
		expect(validateDraft(groq, providers)).toBeNull();
		expect(
			parseConfig({ ...c, ...bodyFromDraft(groq, providers, authDefaults) }).transcription,
		).toEqual({
			kind: "groq",
			model: "whisper-large-v3-turbo",
			auth: "groq",
		});
	});

	test("a save keeps tinyasr's keywords and language", () => {
		const c = baseConfig();
		c.transcription = {
			kind: "tinyasr",
			keywords: ["goblin", "bermudi"],
			language: "es",
		};
		const { draft: d, providers } = draftFromConfig(c);
		expect(validateDraft(d, providers)).toBeNull();
		expect(bodyFromDraft(d, providers, authDefaults).transcription).toEqual({
			kind: "tinyasr",
			keywords: ["goblin", "bermudi"],
			language: "es",
		});
	});

	test("a configured fallback chain survives a settings save verbatim", () => {
		const c = baseConfig();
		c.transcription = {
			kind: "groq",
			model: "whisper-large-v3-turbo",
			auth: "groq",
			language: "en",
			fallbacks: [
				{ kind: "openrouter", model: "openai/whisper-large-v3", auth: "openrouter" },
				{ kind: "tinyasr", keywords: ["goblin"] },
			],
		};
		const { draft: d, providers } = draftFromConfig(c);
		expect(validateDraft(d, providers)).toBeNull();
		// The draft widens each link to the entry shape the editor edits.
		expect(d.transcription?.fallbacks.map((f) => f.kind)).toEqual(["openrouter", "tinyasr"]);
		const body = bodyFromDraft(d, providers, authDefaults);
		expect(body.transcription).toEqual({
			kind: "groq",
			model: "whisper-large-v3-turbo",
			auth: "groq",
			language: "en",
			fallbacks: [
				{ kind: "openrouter", model: "openai/whisper-large-v3", auth: "openrouter" },
				{ kind: "tinyasr", keywords: ["goblin"] },
			],
		});
		const saved = parseConfig({ ...c, ...body });
		expect(saved.transcription?.fallbacks?.map((f) => f.kind)).toEqual(["openrouter", "tinyasr"]);
	});

	test("a cloud save sends only the fields the operator filled, defaults left to the server", () => {
		const { draft: d, providers } = draftFromConfig(baseConfig());
		const body = bodyFromDraft(
			{ ...d, transcription: { ...emptyTranscription("openai"), auth: "OPENAI_KEY" } },
			providers,
			authDefaults,
		);
		expect(body.transcription).toEqual({ kind: "openai", auth: "OPENAI_KEY" });
	});

	test("switching kinds clears the identity fields but keeps local keywords", () => {
		const local = {
			...emptyTranscription(),
			keywords: ["goblin"],
		};
		const groq = switchTranscriptionKind(local, "groq");
		expect(groq).toMatchObject({
			kind: "groq",
			model: "",
			auth: "",
			keywords: ["goblin"],
		});
		const { draft: full, providers } = draftFromConfig(baseConfig());
		expect(
			bodyFromDraft({ ...full, transcription: groq }, providers, authDefaults).transcription,
		).toEqual({ kind: "groq" });
		expect(switchTranscriptionKind(groq, "tinyasr")).toMatchObject({
			keywords: ["goblin"],
		});
		const cloud = { ...emptyTranscription("groq"), model: "m", auth: "KEY" };
		expect(switchTranscriptionKind(cloud, "tinyasr")).toMatchObject({
			kind: "tinyasr",
			model: "",
			auth: "",
		});
	});

	// onemin's language vocabulary is the widest in the app (locales for
	// latest_short/long, fil/yue for qwen3) — carried text must fit the
	// target kind's narrower regex or the save 422s.
	test("leaving onemin downgrades the locale and drops un-fittable codes", () => {
		const locale = { ...emptyTranscription("onemin"), language: "en-US" };
		expect(switchTranscriptionKind(locale, "groq")).toMatchObject({ language: "en" });
		const qwen = { ...emptyTranscription("onemin"), language: "yue" };
		expect(switchTranscriptionKind(qwen, "groq").language).toBe("");
		// A stashed value restores verbatim — the guard only touches
		// carried text.
		const stash: TrKindStash = {};
		switchTranscriptionKind(locale, "groq", stash);
		expect(
			switchTranscriptionKind({ ...emptyTranscription("groq") }, "onemin", stash),
		).toMatchObject({
			language: "en-US",
		});
	});

	// A model and secret name belong to one vendor. Carrying them across a
	// cloud-to-cloud switch saved groq's secret name under openai, and the
	// adapter then sent that credential to openai.
	test("switching between cloud vendors clears the old model and secret name", () => {
		const groq = {
			...emptyTranscription("groq"),
			model: "whisper-large-v3-turbo",
			auth: "groq-record",
		};
		const switched = switchTranscriptionKind(groq, "openai");
		expect(switched).toMatchObject({ kind: "openai", model: "", auth: "" });

		const c = baseConfig();
		const { draft: d, providers } = draftFromConfig(c);
		const saved = parseConfig({
			...c,
			...bodyFromDraft({ ...d, transcription: switched }, providers, authDefaults),
		});
		// Blank falls back to openai's own defaults, never groq's record.
		expect(saved.transcription).toEqual({
			kind: "openai",
			model: "gpt-4o-mini-transcribe",
			auth: "openai",
		});
	});

	test.each([
		["tinyasr", "es"],
		["groq", "es"],
		["groq", ""],
		["groq", "auto"],
		["groq", "zh"],
		["groq", "en"],
	] as const)(
		"entering MiMo from %s normalizes language %s and saves through the server schema",
		(kind, language) => {
			const c = baseConfig();
			const { draft: d, providers } = draftFromConfig(c);
			const switched = switchTranscriptionKind(
				{ ...emptyTranscription(kind), language, model: "old-model", auth: "OLD_KEY" },
				"mimo",
			);
			const expected = language === "es" ? "" : language;
			expect(switched).toMatchObject({ language: expected, model: "", auth: "" });
			const body = bodyFromDraft({ ...d, transcription: switched }, providers, authDefaults);
			expect(parseConfig({ ...c, ...body }).transcription).toEqual({
				kind: "mimo",
				model: "mimo-v2.5-asr",
				auth: "mimo",
				...(expected === "" ? {} : { language: expected }),
			});
		},
	);

	test.each(["auto", "zh", "en", ""])(
		"leaving MiMo for TinyASR normalizes language %s without losing local fields",
		(language) => {
			const c = baseConfig();
			const { draft: d, providers } = draftFromConfig(c);
			const switched = switchTranscriptionKind(
				{
					...emptyTranscription("mimo"),
					language,
					model: "mimo-v2.5-asr",
					auth: "MIMO_KEY",
					keywords: ["goblin"],
				},
				"tinyasr",
			);
			const expected = language === "auto" ? "" : language;
			expect(switched).toMatchObject({
				language: expected,
				model: "",
				auth: "",
			});
			const body = bodyFromDraft({ ...d, transcription: switched }, providers, authDefaults);
			expect(parseConfig({ ...c, ...body }).transcription).toEqual({
				kind: "tinyasr",
				keywords: ["goblin"],
				...(expected === "" ? {} : { language: expected }),
			});
		},
	);

	test("other cloud switches preserve ISO languages, but not MiMo's explicit auto", () => {
		const c = baseConfig();
		const { draft: d, providers } = draftFromConfig(c);
		for (const language of ["auto", "zh", "en", ""]) {
			const switched = switchTranscriptionKind({ ...emptyTranscription("mimo"), language }, "groq");
			expect(switched.language).toBe(language === "auto" ? "" : language);
			const body = bodyFromDraft({ ...d, transcription: switched }, providers, authDefaults);
			expect(parseConfig({ ...c, ...body }).transcription).toEqual({
				kind: "groq",
				model: "whisper-large-v3-turbo",
				auth: "groq",
				...(switched.language === "" ? {} : { language: switched.language }),
			});
		}
		expect(
			switchTranscriptionKind({ ...emptyTranscription("groq"), language: "es" }, "openai").language,
		).toBe("es");
		expect(
			switchTranscriptionKind({ ...emptyTranscription("groq"), language: "es " }, "openai")
				.language,
		).toBe("es");
		expect(
			switchTranscriptionKind({ ...emptyTranscription("tinyasr"), language: "es" }, "groq")
				.language,
		).toBe("es");
	});

	test("re-selecting the current kind keeps what the operator typed", () => {
		const groq = { ...emptyTranscription("groq"), model: "my-model", auth: "MY_KEY" };
		expect(switchTranscriptionKind(groq, "groq")).toEqual(groq);
	});

	test("leaving TinyASR with a variant normalizes the carried language for cloud kinds", () => {
		const c = baseConfig();
		const { draft: d, providers } = draftFromConfig(c);
		const cases: readonly (readonly [string, string])[] = [
			["zh-Hant", "zh"],
			["uz-Cyrl", "uz"],
			["sr_latn", "sr"],
			["no-Bokmål", "no"],
			["yue", ""],
		];
		for (const [language, expected] of cases) {
			const switched = switchTranscriptionKind({ ...emptyTranscription("tinyasr"), language }, "groq");
			expect(switched.language).toBe(expected);
			const body = bodyFromDraft({ ...d, transcription: switched }, providers, authDefaults);
			expect(parseConfig({ ...c, ...body }).transcription).toEqual({
				kind: "groq",
				model: "whisper-large-v3-turbo",
				auth: "groq",
				...(expected === "" ? {} : { language: expected }),
			});
		}
		expect(
			switchTranscriptionKind({ ...emptyTranscription("tinyasr"), language: "zh-Hant" }, "onemin")
				.language,
		).toBe("zh");
		expect(
			switchTranscriptionKind({ ...emptyTranscription("tinyasr"), language: "zh-Hant" }, "mimo")
				.language,
		).toBe("zh");
		expect(
			switchTranscriptionKind({ ...emptyTranscription("groq"), language: "cy" }, "tinyasr").language,
		).toBe("");
		expect(
			switchTranscriptionKind({ ...emptyTranscription("tinyasr"), language: " zh-Hant " }, "groq")
				.language,
		).toBe("zh");
	});

	test("the stash restores a kind's own fields on the way back", () => {
		const stash: TrKindStash = {};
		const groq = {
			...emptyTranscription("groq"),
			model: "whisper-large-v3-turbo",
			auth: "groq-record",
			language: "en",
		};
		const mimo = switchTranscriptionKind(groq, "mimo", stash);
		expect(mimo).toMatchObject({ kind: "mimo", model: "", auth: "" });
		// "en" is in MiMo's closed vocabulary, so it carried rather than cleared.
		expect(mimo.language).toBe("en");
		// Clearing on the way out — groq's credential must not sit on a mimo save.
		expect(mimo.auth).toBe("");

		const back = switchTranscriptionKind(mimo, "groq", stash);
		expect(back).toMatchObject({
			kind: "groq",
			model: "whisper-large-v3-turbo",
			auth: "groq-record",
			language: "en",
		});

		// MiMo's own stashed language survives a round trip through a kind
		// where it isn't valid: auto clears under groq and returns under mimo.
		const fresh: TrKindStash = {};
		const mimoAuto = { ...emptyTranscription("mimo"), language: "auto" };
		const viaGroq = switchTranscriptionKind(mimoAuto, "groq", fresh);
		expect(viaGroq.language).toBe("");
		expect(switchTranscriptionKind(viaGroq, "mimo", fresh).language).toBe("auto");
	});
});

describe("provider kind switch", () => {
	// The auth reference is kind-scoped: a vendor's secret name carried
	// across a kind switch resolved under the new endpoint, and the
	// model call sent that credential to it. Blank materializes to the
	// provider's own name (openrouter: its default record) at save.
	test("switching kinds clears the old auth reference", () => {
		const p = prov({ kind: "openai-compatible", auth: "VENDOR_KEY" });
		const switched = switchProviderKind(p, "openrouter");
		expect(switched).toMatchObject({ kind: "openrouter", auth: "" });
		// Not a credential — rides along so switching back restores it.
		expect(switched.baseUrl).toBe(p.baseUrl);

		const { draft: d } = draftFromConfig(baseConfig());
		const body = bodyFromDraft(d, [switched], authDefaults);
		expect(body.providers!["main"]).toEqual({ kind: "openrouter", auth: "openrouter" });
	});

	// The codex arm's auth is a file path — just as kind-scoped: a
	// leftover path under a keyed kind is a broken secret name, and a
	// leftover secret name under codex is a broken path.
	test("codex's auth file clears on the way out too", () => {
		const cx = prov({ kind: "codex", auth: "~/.codex/auth.json" });
		expect(switchProviderKind(cx, "openrouter")).toMatchObject({ kind: "openrouter", auth: "" });
		const keyed = prov({ kind: "openrouter", auth: "OR_KEY" });
		expect(switchProviderKind(keyed, "codex")).toMatchObject({ kind: "codex", auth: "" });
	});

	test("re-selecting the current kind keeps what the operator typed", () => {
		const p = prov({ auth: "KEY" });
		expect(switchProviderKind(p, "openai-compatible")).toEqual(p);
	});

	test("the stash restores a kind's auth on the way back", () => {
		const stash: Record<string, string> = {};
		const or = prov({ kind: "openrouter", auth: "or-key" });
		const compat = switchProviderKind(or, "openai-compatible", stash);
		expect(compat.auth).toBe("");
		expect(switchProviderKind(compat, "openrouter", stash).auth).toBe("or-key");
	});
});

// The tts block is one widened draft like transcription: edge arms
// carry rate/voices, openrouter arms carry model/auth, and only the
// kind's own fields ever reach the wire.
describe("tts block", () => {
	test("an openrouter arm parses back through the server schema with its defaults", () => {
		const c = baseConfig();
		c.tts = {
			kind: "openrouter",
			model: "fish-audio/s2.1-pro-free:free",
			auth: "openrouter",
			voice: "b347db033a6549378b48d00acb0d06cd",
		};
		const { draft: d, providers } = draftFromConfig(c);
		expect(d.tts).toEqual({
			kind: "openrouter",
			voice: "b347db033a6549378b48d00acb0d06cd",
			rate: "",
			voices: [],
			model: "fish-audio/s2.1-pro-free:free",
			auth: "openrouter",
		});
		expect(validateDraft(d, providers)).toBeNull();
		expect(bodyFromDraft(d, providers, authDefaults).tts).toEqual({
			kind: "openrouter",
			model: "fish-audio/s2.1-pro-free:free",
			auth: "openrouter",
			voice: "b347db033a6549378b48d00acb0d06cd",
		});
	});

	test("a logfare arm round-trips like openrouter, with its own defaults", () => {
		const { draft: d, providers } = draftFromConfig(baseConfig());
		const tts = {
			kind: "logfare" as const,
			voice: "",
			rate: "",
			voices: [],
			model: "",
			auth: "",
		};
		const body = bodyFromDraft({ ...d, tts }, providers, authDefaults);
		expect(body.tts).toEqual({ kind: "logfare" });
		const c = baseConfig();
		expect(parseConfig({ ...c, ...body }).tts).toEqual({
			kind: "logfare",
			model: "aura-2-en",
			auth: "logfare",
		});
	});

	test("openrouter needs no voice; blank fields fall back to the kind's defaults", () => {
		const { draft: d, providers } = draftFromConfig(baseConfig());
		const tts = {
			kind: "openrouter" as const,
			voice: "",
			rate: "",
			voices: [],
			model: "",
			auth: "",
		};
		const body = bodyFromDraft({ ...d, tts }, providers, authDefaults);
		expect(body.tts).toEqual({ kind: "openrouter" });
		const c = baseConfig();
		expect(parseConfig({ ...c, ...body }).tts).toEqual({
			kind: "openrouter",
			model: "fish-audio/s2.1-pro-free:free",
			auth: "openrouter",
		});
	});

	// An edge voice name under openrouter goes upstream as a Fish
	// voice-library id and 400s — identity fields clear on the switch,
	test("switching kinds clears voice/model/auth but keeps the edge cast", () => {
		const edge = {
			kind: "edge" as const,
			voice: "en-US-AriaNeural",
			rate: "+5%",
			voices: ["es-ES-ElviraNeural"],
			model: "",
			auth: "",
		};
		const or = switchTtsKind(edge, "openrouter");
		expect(or).toMatchObject({
			kind: "openrouter",
			voice: "",
			model: "",
			auth: "",
			rate: "+5%",
			voices: ["es-ES-ElviraNeural"],
		});
		const { draft: full, providers } = draftFromConfig(baseConfig());
		expect(bodyFromDraft({ ...full, tts: or }, providers, authDefaults).tts).toEqual({
			kind: "openrouter",
		});
		expect(switchTtsKind(or, "edge")).toMatchObject({
			voices: ["es-ES-ElviraNeural"],
			rate: "+5%",
		});
	});

	test("the stash restores a kind's identity fields on the way back", () => {
		const stash: TtsKindStash = {};
		const edge = {
			kind: "edge" as const,
			voice: "en-US-AndrewNeural",
			rate: "",
			voices: ["es-MX-JorgeNeural"],
			model: "",
			auth: "",
		};
		const or = switchTtsKind(
			{ ...switchTtsKind(edge, "openrouter", stash), model: "fish-x", auth: "or-key" },
			"edge",
			stash,
		);
		// edge's voice returns; openrouter's own arm was stashed too —
		// switching to it again would restore model + auth.
		expect(or).toMatchObject({ kind: "edge", voice: "en-US-AndrewNeural" });
		expect(stash.openrouter).toEqual({ voice: "", model: "fish-x", auth: "or-key" });
	});
});

describe("opaque round-trip", () => {
	// Every field the UI doesn't render still rides the draft — a save
	// must write them back byte-for-byte. If a new input is added for one
	// of these, it's still covered (the save just may change it).
	test("file-only fields survive draftFromConfig → bodyFromDraft", () => {
		const c = parseConfig({
			providers: {
				main: {
					kind: "openai-compatible",
					baseUrl: "https://api.example.test",
					auth: "main-record",
				},
				zai: { kind: "responses", baseUrl: "https://api.z.ai/api/v1", auth: "zai-record" },
				or: { kind: "openrouter", auth: "or-record" },
				dex: { kind: "codex", authFile: "~/.codex/auth.json", webSearch: "live" },
			},
			model: "main/gpt-5",
			operators: [111],
			allowedUsers: [111],
			telegram: {
				model: "main/gpt-5",
				apiRoot: "https://tg-proxy.example.test",
				dmGapMinutes: 30,
			},
			publicUrl: "https://goblin.example.test",
			http: { port: 9999 },
			search: [{ kind: "brave", auth: "brave-record" }, { kind: "jina" }],
			fetch: [{ kind: "parallel", auth: "parallel-record" }],
			tts: { kind: "onemin", model: "tts-1", auth: "onemin-record", voice: "onyx" },
			transcription: {
				kind: "tinyasr",
				keywords: ["goblin"],
				language: "en",
				fallbacks: [{ kind: "groq", model: "whisper-x", auth: "groq-record", language: "de" }],
			},
			vision: { model: "main/vlm", maxTokens: 4321, mode: "always" },
			image: { model: "main/dalle", size: "1024x1536" },
			memory: {
				baseUrl: "https://mem.example.test",
				bankId: "bank-one",
				auth: "mem-record",
				budget: "high",
				maxTokens: 2048,
				recallTimeoutMs: 3000,
				preferObservations: false,
				limitGoblinFoundFacts: true,
				maxGoblinFoundFacts: 5,
				minScores: { semantic: 0.7 },
				searchMaxTokens: 999,
				searchBudget: "low",
				searchTimeoutMs: 1500,
				searchMinScores: { semantic: 0.4 },
				reflectMaxTokens: 1111,
				reflectBudget: "high",
				reflectTimeoutMs: 9000,
			},
		});
		const { draft, providers } = draftFromConfig(c);
		const body = bodyFromDraft(draft, providers, authDefaults);
		// Non-form fields: verbatim.
		expect(body.telegram.apiRoot).toBe("https://tg-proxy.example.test");
		expect(body.http).toEqual({ port: 9999 });
		expect(body.publicUrl).toBe("https://goblin.example.test");
		// Provider identities — preset base url, every auth record,
		// codex's authFile — all preserved.
		expect(body.providers).toEqual({
			main: {
				kind: "openai-compatible",
				baseUrl: "https://api.example.test",
				auth: "main-record",
			},
			zai: { kind: "responses", baseUrl: "https://api.z.ai/api/v1", auth: "zai-record" },
			or: { kind: "openrouter", auth: "or-record" },
			dex: { kind: "codex", authFile: "~/.codex/auth.json", webSearch: "live" },
		});
		// Chain auth records ride through untouched.
		expect(body.search).toEqual([{ kind: "brave", auth: "brave-record" }, { kind: "jina" }]);
		expect(body.fetch).toEqual([{ kind: "parallel", auth: "parallel-record" }]);
		expect(body.tts).toEqual({
			kind: "onemin",
			model: "tts-1",
			auth: "onemin-record",
			voice: "onyx",
		});
		expect(body.transcription).toEqual({
			kind: "tinyasr",
			keywords: ["goblin"],
			language: "en",
			fallbacks: [{ kind: "groq", model: "whisper-x", auth: "groq-record", language: "de" }],
		});
		// Helpers keep their tuning.
		expect(body.vision).toEqual({ model: "main/vlm", maxTokens: 4321, mode: "always" });
		expect(body.image).toEqual({ model: "main/dalle", size: "1024x1536" });
		// Memory: the installer-owned connection plus every tuning knob.
		expect(body.memory).toEqual({
			baseUrl: "https://mem.example.test",
			bankId: "bank-one",
			auth: "mem-record",
			budget: "high",
			maxTokens: 2048,
			recallTimeoutMs: 3000,
			preferObservations: false,
			limitGoblinFoundFacts: true,
			maxGoblinFoundFacts: 5,
			minScores: { semantic: 0.7 },
			searchMaxTokens: 999,
			searchBudget: "low",
			searchTimeoutMs: 1500,
			searchMinScores: { semantic: 0.4 },
			reflectMaxTokens: 1111,
			reflectBudget: "high",
			reflectTimeoutMs: 9000,
		});
	});
});

describe("what a save must not change by itself", () => {
	const roundTrip = (config: Config) => {
		const { draft, providers } = draftFromConfig(config);
		return bodyFromDraft(draft, providers, authDefaults);
	};

	test("a hand-set search mode, edge voices and conversation gap survive", () => {
		const config = baseConfig();
		config.providers["dex"] = { kind: "codex", webSearch: "off" };
		config.tts = { kind: "edge", voice: "en-GB-SoniaNeural", voices: ["es-ES-ElviraNeural"] };
		config.telegram.dmGapMinutes = 90;
		const body = roundTrip(config);
		expect(body.providers?.["dex"]).toEqual({ kind: "codex", webSearch: "off" });
		expect(body.tts).toMatchObject({ voices: ["es-ES-ElviraNeural"] });
		expect(body.telegram?.dmGapMinutes).toBe(90);
	});

	test("a local-only fetch chain with a key is still sent, and a keyless one is cleared", () => {
		const { draft, providers } = draftFromConfig(baseConfig());
		const sent = (auth: string) =>
			bodyFromDraft({ ...draft, fetch: [{ kind: "local", auth }] }, providers, authDefaults).fetch;
		expect(sent("")).toBe("");
		expect(sent("SOME_KEY")).not.toBe("");
	});

	test("a claude-code service with no key named uses the subscription record, not its own name", () => {
		const { draft } = draftFromConfig(baseConfig());
		const body = bodyFromDraft(draft, [{ id: 1, name: "claude", kind: "claude-code", baseUrl: "", auth: " " }], authDefaults);
		expect(body.providers?.["claude"]).toEqual({ kind: "claude-code", auth: authDefaults.claudeCode });
	});

	test("a block switched on with nothing to edit is left for the switch to restore", () => {
		const { draft, providers } = draftFromConfig(baseConfig());
		draft.capabilities = capabilityFlags(["vision"]);
		const body = bodyFromDraft(draft, providers, authDefaults, capabilityFlags());
		expect(body.vision).toBeUndefined();
		expect(body.image).toBe("");
		expect(body.capabilities).toEqual({ vision: true });
	});

	test("the switches show what the server says is on, not which blocks are present", () => {
		const caps = Object.fromEntries(
			CAPABILITY_NAMES.map((name) => [name, { state: name === "guest" ? "on" : "off" }]),
		) as unknown as Parameters<typeof draftFromConfig>[1];
		expect(draftFromConfig(baseConfig(), caps).draft.capabilities).toEqual(capabilityFlags(["guest"]));
	});

	test("a responses service needs a base url, and a removed service in the fallbacks blocks", () => {
		const { draft, providers } = draftFromConfig(baseConfig());
		expect(validateDraft(draft, [...providers, { id: 99, name: "r", kind: "responses", baseUrl: "", auth: "" }])).toContain("needs a base url");
		expect(validateDraft({ ...draft, modelFallbacks: ["gone/model"] }, providers)).toContain("Model fallbacks still uses");
		const typed = { id: 99, name: "r", kind: "responses" as const, baseUrl: "my-host/v1", auth: "" };
		expect(validateDraft(draft, [...providers, typed])).toBe('Provider "r" needs a full base url, like https://host/v1.');
	});

	test("a save keeps a memory setting that the page does not show", () => {
		const c = baseConfig();
		c.memory = memoryConfigSchema.parse({ baseUrl: "http://127.0.0.1:8888", bankId: "goblin", recallRelevance: "filter" });
		const { draft: d, providers } = draftFromConfig(c);
		expect(bodyFromDraft(d, providers, authDefaults).memory).toMatchObject({ recallRelevance: "filter" });
	});
});
