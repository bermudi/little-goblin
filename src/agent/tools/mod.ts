import { join } from "node:path";
import { isDeclared, type Tools } from "../../tool.ts";
import { MEMORY_DEFAULTS } from "../../memory/policy.ts";
import { log } from "../../log.ts";
import { skillUnderPath } from "../../turn/skill-attribution.ts";
import type { SpeechFile } from "../transcribe.ts";
import { type ArtifactToolDeps, artifactTool } from "./artifact.ts";
import { type AskToolDeps, askTool } from "./ask.ts";
import { type AskOperatorToolDeps, askOperatorTool } from "./ask-operator.ts";
import { type BotToolDeps, botTool } from "./bot.ts";
import { bashTool, type SkillWrites } from "./bash.ts";
import { type ComputerToolDeps, computerTools } from "./computer.ts";
import { type DelegateToolDeps, delegateTool } from "./delegate.ts";
import { type DesktopToolDeps, desktopTool } from "./desktop.ts";
import { editFileTool } from "./edit.ts";
import { fetchTool } from "./fetch.ts";
import { type HistorySearchDeps, historySearchTool } from "./history.ts";
import { type ImageToolDeps, imageTool } from "./image.ts";
import type { MailToolDeps } from "./mail.ts";
import { mailTool } from "./mail.ts";
import { mailboxTool, type MailboxToolDeps } from "./mailbox.ts";
import type { MemorySearchDeps } from "./memory.ts";
import { memorySearchTool } from "./memory.ts";
import { memoryReflectTool } from "./memory-reflect.ts";
import { type NoteToolDeps, noteTool } from "./note.ts";
import { type ProgramToolDeps, programTool } from "./program.ts";
import { type WatchToolDeps, watchTool } from "./watch.ts";
import { type PostToolDeps, postTool } from "./post.ts";
import { type ContextFill, readFileTool } from "./read.ts";
import { type SandboxToolDeps, sandboxTool } from "./sandbox.ts";
import { searchTool } from "./search.ts";
import { type OutgoingFile, sendFileTool } from "./send.ts";
import { speakTool } from "./speak.ts";
import { transcribeTool } from "./transcribe.ts";
import { uiTool } from "./ui.ts";
import { type VisionToolDeps, visionTool } from "./vision.ts";
import type { WebToolDeps } from "./web.ts";
import { writeFileTool } from "./write.ts";
import type { SourceStore } from "../../sources.ts";
import { realpathSync } from "node:fs";

export interface VoiceToolDeps {
	synthesize(text: string, voice?: string): Promise<Uint8Array[]>;
	deliver(audio: Uint8Array, toolCallId: string, title: string): Promise<string | undefined>;
	recording?(): () => void;
	voices?: readonly string[];
}

export type { ProgramToolDeps };

export interface FileToolDeps {
	deliver(file: OutgoingFile, toolCallId: string): Promise<void>;
}

export interface MemoryToolDeps extends MemorySearchDeps {
	reflection?: {
		maxTokens: number;
		budget: "low" | "mid" | "high";
		timeoutMs: number;
	};
}

export interface TranscribeToolDeps {
	transcribe(file: SpeechFile): Promise<string | null>;
	isLocal?: () => boolean;
	canPage?: () => boolean;
	canPageWithReadFile?: () => boolean;
}

export type {
	ArtifactToolDeps,
	AskToolDeps,
	AskOperatorToolDeps,
	ComputerToolDeps,
	DelegateToolDeps,
	DesktopToolDeps,
	HistorySearchDeps,
	ImageToolDeps,
	MailToolDeps,
	NoteToolDeps,
	SandboxToolDeps,
	VisionToolDeps,
};

export function toolNames(tools: Tools): string[] {
	return Object.keys(tools).filter((name) => isDeclared(tools[name]!));
}

export function commandToolNames(tools: Tools): string[] {
	return Object.keys(tools).filter((name) => !isDeclared(tools[name]!));
}

export interface MakeToolsOptions {
	cwd: string;
	bashDescriptionCwd?: string;
	legacyFileTools?: boolean;
	voice?: VoiceToolDeps | undefined;
	program?: ProgramToolDeps | undefined;
	bot?: BotToolDeps | undefined;
	watch?: WatchToolDeps | undefined;
	post?: PostToolDeps | undefined;
	ask?: AskToolDeps | undefined;
	file?: FileToolDeps | undefined;
	artifact?: ArtifactToolDeps | undefined;
	memory?: MemoryToolDeps | undefined;
	web?: WebToolDeps | undefined;
	transcribe?: TranscribeToolDeps | undefined;
	delegate?: DelegateToolDeps | undefined;
	mail?: MailToolDeps | undefined;
	mailbox?: MailboxToolDeps | undefined;
	history?: HistorySearchDeps | undefined;
	note?: NoteToolDeps | undefined;
	vision?: VisionToolDeps | undefined;
	image?: ImageToolDeps | undefined;
	sandbox?: SandboxToolDeps | undefined;
	desktop?: DesktopToolDeps | undefined;
	// Agent-type children only (design/agents.md → Computer use): the
	// desktop tools and ask_operator mount for a child conversation and
	// reach the model only through its spawn-time allowlist — a parent
	// turn never carries them.
	computer?: ComputerToolDeps | undefined;
	askOperator?: AskOperatorToolDeps | undefined;
	ui?: boolean | undefined;
	// Codex conversations mount the backend's hosted web_search instead of
	// the local search tool — the mode only decides external_web_access.
	hostedSearch?: { externalWebAccess: boolean } | undefined;
	onRead?: (abs: string) => void;
	skillWrites?: SkillWrites;
	canSpawn?: () => boolean;
	contextFill?: ContextFill;
	sources?: SourceStore;
	conversationId?: string;
	commands?: boolean | undefined;
}

// The codex provider tool — args travel as the wire tool's
// configuration (external_web_access), never a model-chosen input.
// Exported for tests/live checks — the adapter's own provider tool id.
export function makeTools(options: MakeToolsOptions): Tools {
	const {
		cwd,
		bashDescriptionCwd = cwd,
		legacyFileTools = false,
		voice,
		program,
		bot,
		watch,
		post,
		ask,
		file,
		artifact,
		memory,
		web,
		hostedSearch,
		onRead,
		skillWrites,
		contextFill,
		commands,
		transcribe,
		delegate,
		mail,
		mailbox,
		history,
		note,
		vision,
		image,
		sandbox,
		desktop,
		computer,
		askOperator,
		ui,
	} = options;
	const onWrite = skillWrites === undefined ? undefined : (abs: string) => {
		const skill = skillUnderPath(skillWrites.dirs, abs);
		if (skill === null) return;
		const root = skillWrites.dirs.find((dir) => skillUnderPath([dir], abs) === skill);
		if (root !== undefined) skillWrites.wroteByCall?.(skill, join(root, skill));
		try {
			skillWrites.record(skill);
		} catch (err) {
			log.error("skill provenance record failed", err, { path: abs, skill });
		}
	};
	const sourcesForWrites = options.sources;
	const conversationForWrites = options.conversationId;
	const recordFileWrite = sourcesForWrites === undefined || conversationForWrites === undefined
		? undefined
		: (abs: string, content: string, priorContent?: string) => {
				if (priorContent === undefined) {
					sourcesForWrites.recordWrite("file", realpathSync(abs), content, conversationForWrites);
				} else {
					sourcesForWrites.recordPartialWrite(
						"file",
						realpathSync(abs),
						content,
						priorContent,
						conversationForWrites,
					);
				}
			};
	return {
		...(legacyFileTools
			? {
		read_file: readFileTool(cwd, vision !== undefined, onRead, contextFill, options.sources, options.canSpawn),
					write_file: writeFileTool(cwd, onWrite, recordFileWrite),
					edit_file: editFileTool(cwd, onWrite, recordFileWrite),
				}
			: {}),
		bash: bashTool(cwd, bashDescriptionCwd, {
			legacyFileTools,
			...(onRead !== undefined ? { onRead } : {}),
			...(skillWrites !== undefined ? { skillWrites } : {}),
			...(commands === true ? { commands: true } : {}),
		}),
		...(voice
			? { speak: speakTool(cwd, voice.synthesize, voice.deliver, voice.recording, voice.voices) }
			: {}),
		...(transcribe
			? {
					transcribe: transcribeTool(
						cwd,
						transcribe.transcribe,
						transcribe.isLocal ?? (() => false),
						transcribe.canPage,
						transcribe.canPageWithReadFile,
					),
				}
			: {}),
		...(vision ? { vision: visionTool(cwd, vision, legacyFileTools) } : {}),
		...(image ? { generate_image: imageTool(image) } : {}),
		...(program ? { program: programTool(program) } : {}),
		...(bot ? { bot: botTool(bot) } : {}),
		...(watch ? { watch: watchTool(watch) } : {}),
		...(post ? { post: postTool(post) } : {}),
		...(ask ? { ask: askTool(ask) } : {}),
		...(delegate ? { delegate: delegateTool(delegate) } : {}),
		...(mail ? { mail: mailTool(mail) } : {}),
		...(mailbox ? { mailbox: mailboxTool(mailbox) } : {}),
		...(file ? { send_file: sendFileTool(cwd, file.deliver) } : {}),
		...(artifact ? { artifact: artifactTool(artifact) } : {}),
		...(memory
			? {
					memory_search: memorySearchTool(memory),
					memory_reflect: memoryReflectTool({
						client: memory.client,
						isExcluded: memory.isExcluded,
						...(memory.sources === undefined ? {} : { sources: memory.sources }),
						...(memory.reflection ?? {
							maxTokens: MEMORY_DEFAULTS.reflectMaxTokens,
							budget: MEMORY_DEFAULTS.reflectBudget,
							timeoutMs: MEMORY_DEFAULTS.reflectTimeoutMs,
						}),
					}),
				}
			: {}),
		...(web ? { fetch: fetchTool(web, legacyFileTools) } : {}),
		...(hostedSearch !== undefined
			? {
					web_search: {
						hosted: "codex.web_search",
						args: { externalWebAccess: hostedSearch.externalWebAccess },
					},
				}
			: web?.configRef.current.search
				? { search: searchTool(web) }
				: {}),
		...(history ? { history_search: historySearchTool(history) } : {}),
		...(note ? { note: noteTool(note) } : {}),
		...(sandbox ? { sandbox: sandboxTool(sandbox) } : {}),
		...(desktop ? { desktop: desktopTool(desktop) } : {}),
		...(computer ? computerTools(computer) : {}),
		...(askOperator ? { ask_operator: askOperatorTool(askOperator) } : {}),
		...(ui === true ? { ui: uiTool() } : {}),
	};
}
