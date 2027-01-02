// Per-turn mount policy: an absent dep field mounts nothing, so this
// factory owns which fields exist per conversation — channel gates
// (Telegram-bound tools don't register on app turns), live-config reads
// (search, transcription, sandbox, image hide or show next turn), and
// boot-frozen blocks (the desktop pool mounts only while the boot
// snapshot said so). The resume contract check rebuilds the surface
// through this same function so the drift comparison reads the set the
// resumed attempt would actually get.

import { statSync } from "node:fs";
import { join } from "node:path";
import type { TurnToolMaker } from "../turn/tool-authority.ts";
import type { ConfigRef } from "../config.ts";
import { splitModelRef } from "../config-schema.ts";
import type { Config } from "../config-schema.ts";
import { scopedAgentChildren } from "../agent-children.ts";
import type { AgentChildren } from "../agent-children.ts";
import { loadAgentTypes } from "../agent-types.ts";
import type { Conversation } from "../conversation-read.ts";
import type { ConversationStore } from "../conversation.ts";
import { channelOf } from "../conversation-address.ts";
import { paths } from "../home-layout.ts";
import { programRunChat } from "../reminder-chat.ts";
import { log } from "../log.ts";
import { isErrno } from "../errno.ts";
import type { AuthStore } from "../auth.ts";
import type { NoteStore } from "../notes.ts";
import type { BotProposals } from "../bot-proposals.ts";
import { bashDeclarationWorkdir, conversationWorkdir } from "../conversation-workdir.ts";
import type { ProgramsStore } from "../programs.ts";
import type { Sandboxes } from "../sandboxes.ts";
import type { Desktops } from "../desktops.ts";
import type { Hands, HandScreens } from "../hands.ts";
import type { MailApproval } from "../mail-approval.ts";
import type { MailboxToolDeps } from "./tools/mailbox.ts";
import type { ProgramApproval } from "../program-approval.ts";
import { targetOf } from "../targets.ts";
import { joinSpeech, synthesizeSpeech } from "./tts.ts";
import type { HindsightClient } from "../memory/hindsight.ts";
import { frameNames } from "./tools/hand-screen.ts";
import { makeTools } from "./tools/mod.ts";
import type { DelegateToolDeps, TranscribeToolDeps, VisionToolDeps } from "./tools/mod.ts";
import { withAgent } from "./tools/agent.ts";
import { agentChildToolNames } from "./tools/computer.ts";
import { inputModalitiesCached } from "./models-dev.ts";
import { carriesMedia } from "./providers.ts";
import { withScript } from "./tools/script.ts";
import { withGoblinCommands } from "./tools/goblin-channel.ts";
import { publicLookupTool } from "./tools/public-lookup.ts";
import type { PublicLookupDeps } from "./tools/public-lookup.ts";
import { requestSecretTool } from "./tools/request-secret.ts";
import { frozenToolsFor } from "./frozen-tools.ts";
import type { T3 } from "../t3.ts";
import type { Reminders } from "../reminders.ts";
import type { Watches } from "../watches.ts";
import type { Posts } from "../posts.ts";
import type { Shapes } from "../shapes.ts";
import type { Asks } from "../asks.ts";
import type { TaskSecrets } from "../task-secrets.ts";
import type { BrowserSignins } from "../browser-signins.ts";
import type { Handovers } from "../handovers.ts";
import { handoverTool } from "./tools/handover.ts";
import { shapeTool } from "./tools/shape.ts";
import { LITTLE_GOBLIN_BOT_ID } from "../bots.ts";
import { programBotId } from "../program-owner.ts";
import type { GitHub } from "../github.ts";
import type { SourceStore } from "../sources.ts";
import { isHosted } from "../tool.ts";
import type { Tools } from "../tool.ts";
import { PUBLIC_TOOL_NAMES } from "./tool-policy.ts";
import { transcriptionChainIsLocal } from "./transcribe.ts";

// Anything deciding "does this tool slot exist" is a dep here; the
// decision itself lives in makeTurnTools, not boot().
export interface TurnToolsDeps {
	now: () => Date;
	configRef: ConfigRef;
	auth: AuthStore;
	store: ConversationStore;
	sources: SourceStore;
	notes: NoteStore;
	programs: ProgramsStore;
	botProposals?: BotProposals;
	// DM-per-operator send for program hooks; conv-independent by
	// construction. Absent when Telegram is disabled.
	sendPrivate?: (text: string) => Promise<void>;
	// Boot snapshot pair — a live config read can only hide the memory
	// tools, never swap the endpoint mid-run (same freeze as delegation).
	memory: {
		client: HindsightClient;
		config: NonNullable<Config["memory"]>;
		noteRecall: (ok: boolean) => void;
	} | null;
	transcribe: TranscribeToolDeps["transcribe"];
	delegateDeps: (
		conv: Conversation,
		workdir: string,
	) => Omit<DelegateToolDeps, "owns"> | undefined;
	// Only the approval gate's request closure — the send credential
	// lives behind the taps.
	mail: Pick<MailApproval, "requestDraft" | "withdrawDraft" | "waitingDrafts">;
	mailbox?: Omit<MailboxToolDeps, "conversationId" | "requestDraft" | "withdrawDraft" | "waitingDrafts" | "handoverRoots">;
	programApproval: Pick<ProgramApproval, "requestApproval">;
	visionDepsFor: (conv: Conversation) => VisionToolDeps | undefined;
	sandboxes: Sandboxes;
	desktops: Desktops | null;
	hands?: (Hands & Partial<HandScreens>) | null;
	t3: T3;
	watches: Watches;
	reminders: Reminders;
	posts: Pick<Posts, "add">;
	shapes?: Shapes;
	asks: Pick<Asks, "open" | "listOpen" | "close">;
	taskSecrets?: Pick<TaskSecrets, "open">;
	publicLookup?: PublicLookupDeps;
	browserSignins?: Pick<BrowserSignins, "request" | "captureGate">;
	handovers?: Handovers;
	github: GitHub;
	agents: AgentChildren | null;
	// tg/guest.ts owns the exclusion policy — injected so tools never
	// imports back into tg/.
	filterGuests: <V>(conv: Conversation, tools: Record<string, V>) => Record<string, V>;
	noteSkillRead?: (abs: string) => void;
	noteSkillWrite?: (conversationId: string, skill: string) => void;
	publicWebTools?: () => Tools;
}

// The screenshot tool mounts only when BOTH gates pass (issue #606):
// the child's model lists image input (models.dev catalog — a cold
// catalog answers null and the tool stays absent until the next turn
// warms it) and the provider pipe carries image tool results
// (carriesMedia's tool-result position — openai-compatible stringifies
// them away; codex carries images and PDFs in tool results). Either failing
// means the tool simply does not exist for this child. Exported for tests.
export function screenshotCapable(conv: Conversation, cfg: Config): boolean {
	if (conv.model === null) return false;
	const { provider, modelId } = splitModelRef(conv.model);
	const p = cfg.providers[provider];
	if (p === undefined) return false;
	const baseUrl = "baseUrl" in p ? p.baseUrl : undefined;
	if (!carriesMedia(p.kind, "image/png", "tool-result", baseUrl)) return false;
	const modalities = inputModalitiesCached(provider, modelId);
	return modalities !== null && modalities.has("image");
}

export function makeTurnTools(deps: TurnToolsDeps): TurnToolMaker {
	const {
		configRef,
		auth,
		store,
		sources,
		notes,
		programs,
		botProposals,
		sendPrivate,
		memory,
		transcribe,
		delegateDeps,
		visionDepsFor,
		sandboxes,
		filterGuests,
	} = deps;
	const hands = deps.hands ?? null;
	return (conv, deliverVoice, recording, deliverFile, context) => {
		const access = sources.accessOf(conv.id);
		if (access.kind === "public") {
			if (!access.active) return {};
			const injected = deps.publicWebTools?.() ?? {};
			const picked: Tools = {};
			for (const name of PUBLIC_TOOL_NAMES) {
				const tool = injected[name];
				if (tool !== undefined && !isHosted(tool)) picked[name] = tool;
			}
			return picked;
		}
		const frozen = frozenToolsFor(store, conv, configRef.current);
		const snapshot = store.promptSnapshot(conv.id);
		const provider = conv.model === null
			? undefined
			: configRef.current.providers?.[splitModelRef(conv.model).provider];
		const { mail, desktops, agents } = deps;
		const tts = configRef.current.tts;
		// Guests get a reduced set below; app and Telegram turns share the
		// approval-capable operator tools through canonical targets.
		const channel = channelOf(conv.id);
		const handovers = channel === "app" && conv.persona === "personal" &&
			conv.agentType === null && conv.parentId === null ? deps.handovers : undefined;
		const watchHandover = handovers !== undefined && context !== undefined
			? { handoverRoots: () => handovers.rootsOf({ source: conv, ...context }) }
			: {};
		const workdir = conversationWorkdir(store, conv, snapshot);
		const bashDescriptionCwd = bashDeclarationWorkdir(workdir, snapshot);
		const delegate = delegateDeps(conv, workdir);
		// A child conversation's bound desktop (computer type) — the
		// engine's row is the source; null for parents and other types.
		const childDesktop =
			conv.agentType !== null ? (agents?.desktopFor(conv.id) ?? null) : null;
		const mounted = new Set<string>();
		const canPage = () => mounted.has("bash");
		const canPageWithReadFile = () => mounted.has("read_file");
		const canSendFile = () => mounted.has("send_file");
		const canSpawn = () => mounted.has("agent");
		const reminderOwner = (): string => conv.programRunId == null
			? conv.id
			: programRunChat({ store, config: () => configRef.current }, conv.programRunId);
		const startedAs = store.bots.membership(conv.id)?.botId ?? LITTLE_GOBLIN_BOT_ID;
		const botOf = (id: string): string | null => {
			const direct = store.bots.membership(id);
			const parent = direct === null ? store.get(id)?.parentId ?? null : null;
			const owner = direct?.botId ?? (parent === null ? null : store.bots.membership(parent)?.botId ?? null);
			return owner === LITTLE_GOBLIN_BOT_ID ? null : owner;
		};
		const reaches = (target: string | null): boolean => {
			const caller = store.bots.membership(conv.id)?.botId ?? startedAs;
			return caller === LITTLE_GOBLIN_BOT_ID || (target !== null && programBotId(store, target) === caller);
		};
		const mailbox = deps.mailbox;
		const madeWatches = new Set<number>();
		const namedFrames = (ids: readonly string[]) =>
			frameNames([
				...ids.flatMap((id) => store.modelEntries(id).map(({ message }) => JSON.stringify(message.parts))),
				...(context?.unfinishedReply ? [JSON.stringify(context.unfinishedReply.parts)] : []),
			]);
		let heldFrames: Set<string> | undefined;
		const tools = makeTools({
			watch: {
				made: madeWatches,
				watches: deps.watches,
				reminders: deps.reminders,
				get conversationId() {
					return reminderOwner();
				},
				writtenIn: conv.id,
				showThread: (thread, messages) => deps.t3.showThread(thread, messages),
				readPr: (repository, number) => deps.github.readPr(repository, number),
				now: deps.now,
				onlyOwnMade: () => {
					if (conv.programRunId == null) return false;
					const bot = botOf(conv.id);
					return bot !== null && botOf(reminderOwner()) !== bot;
				},
				...watchHandover,
			},
			post: { posts: deps.posts, conversationId: conv.id },
			ask: channel === "app" && conv.agentType === null
				? { asks: deps.asks, conversationId: conv.id, legacyDeclaration: frozen.askLegacy }
				: undefined,
			cwd: workdir,
			bashDescriptionCwd,
			...(context !== undefined ? { contextFill: context.contextFill } : {}),
			canSpawn,
			sources,
			conversationId: conv.id,
			legacyFileTools: frozen.fileToolsLegacy,
			commands: configRef.current.commands !== undefined,
			...(deps.noteSkillRead !== undefined || deps.noteSkillWrite !== undefined
				? {
						onRead: deps.noteSkillRead,
						skillWrites: {
							dirs: [paths.skills(), paths.skillsProposed()],
							conversation: conv.id,
							record: (skill: string) => deps.noteSkillWrite?.(conv.id, skill),
							wroteByCall: (skill: string, dir: string) => {
								try {
									if (statSync(join(dir, "SKILL.md")).isFile()) context?.noteSkillWrite?.(skill);
								} catch (err) {
									if (isErrno(err) && err.code === "ENOENT") return;
									log.error("skill write descriptor check failed", err, { skill, dir });
								}
							},
						},
					}
				: {}),
			voice:
				tts && !configRef.ttsDown && deliverVoice
					? {
							// A per-call voice replaces the config voice outright — Edge
							// derives the language from the voice name; the allowlist
							// always carries the default. Edge-only: openrouter voice
							// ids carry no language to match on.
							synthesize: async (text, voice) =>
								joinSpeech(
									await synthesizeSpeech(
										text,
										voice !== undefined && tts.kind === "edge" ? { ...tts, voice, voices: [] } : tts,
										{ auth },
									),
								),
							deliver: deliverVoice,
							...(recording ? { recording } : {}),
							...(tts.kind === "edge" && tts.voices?.length
								? { voices: [...new Set([tts.voice, ...tts.voices])] }
								: {}),
						}
					: undefined,
			program:
				channel === "app" || channel === "telegram"
					? {
							programs,
							owns: reaches,
							target: targetOf(conv),
							programRunId: conv.programRunId,
							...(context?.ownsScheduledRun ? { ownsScheduledRun: context.ownsScheduledRun } : {}),
							publicUrl: () => configRef.current.publicUrl,
							...(sendPrivate === undefined ? {} : { sendPrivate }),
							requestApproval: async (proposal, signal) => {
								await deps.programApproval.requestApproval(proposal, signal);
							},
						}
					: undefined,
			bot:
				botProposals !== undefined && store.bots.membership(conv.id) === null &&
				(frozen.bot === "kept" || (frozen.bot === "open" && channel === "app" && conv.persona !== "guest" && conv.agentType === null))
					? {
							proposals: botProposals,
							conversationId: conv.id,
							configRef,
						}
					: undefined,
			file: deliverFile ? { deliver: deliverFile } : undefined,
			memory: memory
				? {
						client: memory.client,
						maxTokens: memory.config.searchMaxTokens,
						budget: memory.config.searchBudget,
						timeoutMs: memory.config.searchTimeoutMs,
						minScores: memory.config.searchMinScores,
						preferObservations: memory.config.preferObservations,
						limitGoblinFoundFacts: memory.config.limitGoblinFoundFacts,
						maxGoblinFoundFacts: memory.config.maxGoblinFoundFacts,
						reflection: {
							maxTokens: memory.config.reflectMaxTokens,
							budget: memory.config.reflectBudget,
							timeoutMs: memory.config.reflectTimeoutMs,
						},
						sources,
						// Live flag: a mid-turn exclusion stops the next
						// memory call without fencing the running turn.
						isExcluded: () =>
							store.bots.membership(conv.id) !== null ||
							(store.get(conv.id)?.memoryExcluded ?? conv.memoryExcluded),
						noteRecall: memory.noteRecall,
					}
				: undefined,
			// fetch is local (always on), search behind its config block.
			web: { configRef, auth, canPage, canPageWithReadFile, canSendFile },
			transcribe: configRef.current.transcription !== undefined
				? {
						transcribe,
						canPage,
						canPageWithReadFile,
						isLocal: () => transcriptionChainIsLocal(configRef.current.transcription),
					}
				: undefined,
			// Boot fixtures under a live gate.
			delegate: delegate === undefined
				? undefined
				: { ...delegate, owns: (d) => reaches(d.appConversation) },
			// Only the approval gate's request closure — the send credential lives behind the taps.
			mail:
				(channel === "app" || channel === "telegram") && configRef.current.mail !== undefined
					? {
							requestDraft: (input) => {
								return mail.requestDraft(input, { target: targetOf(conv) });
							},
							withdrawDraft: (id) => mail.withdrawDraft(id, "gmail", { target: targetOf(conv) }),
							waitingDrafts: () => mail.waitingDrafts("gmail", { target: targetOf(conv) }),
						}
					: undefined,
			mailbox: channel === "app" && conv.persona === "personal" && conv.agentType === null &&
				mailbox !== undefined &&
				(frozen.mailbox === "kept" || (frozen.mailbox === "open" && mailbox.reader() !== null))
				? {
						...mailbox,
						addWatch: async (reader, input) => {
							const added = await mailbox.addWatch(reader, { ...input, conversationId: reminderOwner() });
							if (added.id !== undefined) madeWatches.add(added.id);
							return added;
						},
						conversationId: conv.id,
						requestDraft: mail.requestDraft,
						withdrawDraft: mail.withdrawDraft,
						waitingDrafts: mail.waitingDrafts,
						...watchHandover,
					}
				: undefined,
			history: {
				store,
				conversationId: conv.id,
				historyTrusted: (conversationId, seq) =>
					sources.historyTrusted(conversationId, seq),
				isExcluded: () => store.get(conv.id)?.memoryExcluded ?? conv.memoryExcluded,
				botIdFor: botOf,
			},
			// Guests are excluded by the filter below, never by dep absence.
			note: {
				notes, conversation: conv.id,
				editHistory: frozen.noteHistory,
				legacyDeclaration: frozen.noteLegacy,
				sources,
			},
			// Threads are process-global; a model change drops them on the next call.
			vision: visionDepsFor(conv),
			// Live-read like vision — mounts generate_image; Telegram
			// delivers each image inline, other channels save + report paths.
			image:
				configRef.current.image !== undefined
					? {
							configRef,
							auth,
							conversation: conv.id,
							...(deliverFile ? { deliver: deliverFile } : {}),
						}
					: undefined,
			// Live-read like vision/search; guest personas are filtered
			// out below.
			sandbox:
				configRef.current.sandbox !== undefined
					? {
							conversation: conv.id,
							workspace: workdir,
							sandboxes,
						}
					: undefined,
			// The desktop pool is boot-frozen — the pool exists or the
			// tool doesn't, whatever a mid-run save says.
			desktop:
				desktops !== null
					? { conversation: conv.id, workspace: workdir, desktops, browserSignins: deps.browserSignins }
					: undefined,
			hand:
				hands !== null &&
				(frozen.hand === "kept" || frozen.hand === "open") &&
				conv.persona !== "guest" &&
				channel !== "guest" &&
				conv.agentType === null &&
				conv.parentId == null
					? { workspace: workdir, hands }
					: undefined,
			handScreen:
				hands !== null &&
				typeof hands.screenStart === "function" &&
				typeof hands.screenLook === "function" &&
				typeof hands.screenAct === "function" &&
				typeof hands.screenEnd === "function" &&
				screenshotCapable(conv, configRef.current) &&
				(frozen.handScreen === "kept" || frozen.handScreen === "open") &&
				conv.persona !== "guest" &&
				channel !== "guest" &&
				conv.agentType === null &&
				conv.parentId == null
					? {
							workspace: workdir,
							conversation: conv.id,
							sentFrames: () => {
								heldFrames ??= namedFrames([conv.id, ...store.copiesMentioning(conv.id, ".png")]);
								return new Set([...heldFrames, ...namedFrames([conv.id])]);
							},
							hands: {
								screenStart: hands.screenStart,
								screenLook: hands.screenLook,
								screenAct: hands.screenAct,
								screenEnd: hands.screenEnd,
							},
						}
					: undefined,
			// Agent-type children only (design/agents.md → Computer use):
			// the desktop tools and ask_operator mount into the pool a
			// child's allowlist picks from. A parent turn never carries
			// them — withAgent would capture them into every child's
			// inherited set.
			computer:
				conv.agentType !== null && desktops !== null && childDesktop !== null
					? {
							conversation: conv.id,
							desktop: childDesktop,
							desktops,
							...(deps.browserSignins === undefined ? {} : { browserSignins: deps.browserSignins }),
							screenshots: screenshotCapable(conv, configRef.current),
						}
					: undefined,
			askOperator:
				conv.agentType !== null
					? {
							recordAsk: (question: string) => {
								const engine = deps.agents;
								if (engine === null) {
									return { error: "no agent-children engine is wired" };
								}
								return engine.askOperator(conv.id, question);
							},
						}
					: undefined,
			// App turns only, like ui — the artifact card is an app surface.
			// The sandbox source follows the sandbox feature's live gate.
			artifact:
				channel === "app"
					? {
							conversation: conv.id,
							workspace: workdir,
							...(configRef.current.sandbox !== undefined ? { sandboxes } : {}),
						}
					: undefined,
			// App turns only — Telegram and guests render plain text.
			ui: channel === "app",
		});
		if (
			handovers !== undefined && context !== undefined && frozen.handover
		) {
			tools.handover = handoverTool(handovers, conv, context);
		}
		if (
			deps.shapes !== undefined && frozen.shape &&
			channel === "app" && conv.persona === "personal" && conv.agentType === null && conv.parentId === null
		) {
			const caller = () => store.bots.membership(conv.id)?.botId ?? startedAs;
			tools.shape = shapeTool({
				shapes: deps.shapes,
				sources,
				conversationId: conv.id,
				workspace: workdir,
				owner: startedAs,
				reaches: (owner) => caller() === LITTLE_GOBLIN_BOT_ID || caller() === owner,
			});
		}
		if (
			deps.publicLookup !== undefined &&
			channel === "app" && conv.persona === "personal" && conv.agentType === null && conv.parentId === null &&
			frozen.publicLookup !== "withheld"
		) {
			tools.public_lookup = publicLookupTool(deps.publicLookup, conv);
		}
		if (
			deps.taskSecrets !== undefined && context !== undefined &&
			channel === "app" && conv.persona === "personal" && conv.agentType === null && conv.parentId === null &&
			(frozen.requestSecret === "kept" ||
				(frozen.requestSecret === "open" && configRef.current.taskSecretVaultShareId !== undefined))
		) {
			tools.request_secret = requestSecretTool(deps.taskSecrets, conv, context);
		}
		// Native subagents (design/agents.md → agent). A child
		// conversation gets its spawn-time allowlist instead of the agent
		// tool — depth is 1. A parent gets the tool with the types read
		// at this turn's start: a malformed type file fails the turn
		// here, loud, naming the file.
		let surfaced = tools;
		const scripting = configRef.current.scripting;
		let childAllows: readonly string[] | null = null;
		if (conv.agentType !== null) {
			if (agents === null) {
				throw new Error(
					`agent child ${conv.id} cannot mount tools — no agent-children engine is wired`,
				);
			}
			const allow = agents.allowlistFor(conv.id);
			if (allow === null) {
				throw new Error(
					`conversation ${conv.id} is marked agent type "${conv.agentType}" but has no registry row — spawn it through the agent tool`,
				);
			}
			const picked: Record<string, (typeof tools)[string]> = {};
			for (const name of allow) {
				const tool = tools[name];
				if (tool !== undefined) picked[name] = tool;
			}
			childAllows = allow;
			surfaced = picked;
		} else if (agents !== null) {
			surfaced = withAgent(tools, {
				engine: scopedAgentChildren(agents, store.bots, conv.id),
				types: loadAgentTypes(paths.agentTypes()),
				conversation: conv,
				// The names the child mount provides that no parent turn
				// carries — the computer type's desktop tools plus
				// ask_operator (agent.ts childToolAllowlist).
				intrinsicTools: agentChildToolNames(desktops !== null),
				providerKind: (provider) => configRef.current.providers[provider]?.kind,
			}, scripting ? ["script"] : []);
		}
		// Guest mode: hard toolset exclusion after assembly.
		const guestFiltered = filterGuests(conv, surfaced);
		const filtered = configRef.current.commands !== undefined
			? withGoblinCommands(guestFiltered, conv.id)
			: guestFiltered;
		// script composes the filtered set; refiltering keeps it out of the guest persona's allowlist.
		const mountedTools = scripting && (childAllows === null || childAllows.includes("script"))
			? filterGuests(
					conv,
					withScript(filtered, {
						conversation: conv.id,
						maxCalls: scripting.maxCalls ?? 50,
					}),
				)
			: filtered;
		for (const name of Object.keys(mountedTools)) mounted.add(name);
		return mountedTools;
	};
}
