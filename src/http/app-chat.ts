import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildLearnPrompt } from "../learn.ts";
import { toMessage } from '../message.ts';
import { messagePartSchema } from "../message-schema.ts";
import type { Message } from '../message.ts';
import { z } from "zod";
import { CHAT_NOTE_NOTICE_PART, NotePinsRefused } from "../chat-note-pins.ts";
import { ASK_DISMISSALS_PART } from "../ask-dismissals.ts";
import {
	ATTACHMENT_PART,
	attachmentRefSchema,
	isStoredAttachmentPath,
} from "../agent/attachments.ts";
import { appIdOf } from "../conversation-address.ts";
import type { Conversation } from "../conversation-read.ts";
import type { ModelSettings } from "../conversation-settings.ts";
import { hasUsableSkill } from "../agent/skills.ts";
import { authoredSpeech, speechContent } from "../agent/tts.ts";
import { log } from "../log.ts";
import { openSources } from "../sources.ts";
import { hasInlineParts, proseOf } from "../inline-parts.ts";
import { NOTE_PART } from '../notes.ts';
import type { Note } from '../notes.ts';
import type { TurnDone } from "../turn/sink.ts";
import { SKILL_PART, skillPartDataSchema } from "../skill-part.ts";
import { noteSkillUse } from "../skill-usage.ts";
import { paths } from "../home-layout.ts";
import { projectRollText, rollLaneNow, routeLane, routeLaneMessage } from '../rolling.ts';
import type { RollLane, RollDeps } from '../rolling.ts';
import { frozenToolsFor } from "../agent/frozen-tools.ts";
import { jsonBodyRefusal, modelSettingsBody, NO_STORE, resolveModelSettings } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import { appConversationSink } from "./app-sse.ts";
import type { AppRollResponse, AppTtsResponse } from "./app-wire.ts";
import { TOOLS_PART } from "../agent/tool-declarations.ts";
import { INSERTS_PART } from "../agent/turn-inserts.ts";
import { HANDOVER_OPERATOR_PART, HANDOVER_PART, HANDOVER_STOP_PART, HANDOVER_WORK_PART, isHandoverCard } from "../handover-message.ts";
import { isObject } from "../narrow.ts";
import { matchGroup } from "../match-group.ts";
import { forPerson, refusalText } from "./refusal-words.ts";

const conversationIdSchema = z
	.string()
	.refine((id): boolean => appIdOf(id) !== null, "expected an app/<id> conversation id");

const FILE_PART_REFUSAL =
	"file parts are not accepted: upload the file with POST /api/app/attachments and send its data-attachment part";

const chatBody = z
	.object({
		conversationId: conversationIdSchema.optional(),
		rolling: z.literal(true).optional(),
		requireBotTool: z.literal(true).optional(),
		initialModelSettings: modelSettingsBody.optional(),
		pinnedNoteIds: z
			.array(z.string().min(1).max(200))
			.max(50, forPerson("A chat can pin at most 50 notes."))
			.refine((ids) => new Set(ids).size === ids.length, "pinnedNoteIds must be unique")
			.optional(),
		whenBusy: z.enum(["steer", "followUp"]).optional(),
		retry: z.literal(true).optional(),
		// Edit-in-place: the durable user event this message replaces. The
		// store cuts the transcript there; the edited message becomes the
		// next turn's anchor. Only the app channel can name an event, so
		// this is not a Telegram affordance.
		editMessageId: z.string().min(1).max(200).optional(),
		message: z
			.looseObject({
				id: z.string().min(1),
				role: z.literal("user"),
				parts: z
					.array(z.looseObject({ type: z.string() }))
					.min(1)
					.superRefine((parts, ctx) => {
						for (const [i, p] of parts.entries()) {
							// The model pipeline consumes text/file payloads
							// verbatim: a wrong-typed field converts cleanly,
							// is persisted, then fails every later turn at
							// standardizePrompt — the poison-pill shape the
							// boundary must refuse before persistence.
							if (
								p.type === TOOLS_PART || p.type === INSERTS_PART || p.type === CHAT_NOTE_NOTICE_PART ||
								p.type === ASK_DISMISSALS_PART ||
								p.type === HANDOVER_PART || p.type === HANDOVER_STOP_PART ||
								p.type === HANDOVER_OPERATOR_PART || p.type === HANDOVER_WORK_PART
							) {
								ctx.addIssue({
									code: "custom",
									path: [i, "type"],
									message: "this data part is written by goblin, not the client",
								});
								continue;
							}
							if (p.type === "steering-message") {
								ctx.addIssue({
									code: "custom",
									path: [i, "type"],
									message: "steering-message parts are not accepted: they come from the model stream, not the client",
								});
								continue;
							}
							if (p.type === "text") {
								if (typeof p.text !== "string") {
									ctx.addIssue({
										code: "custom",
										path: [i, "text"],
										message: "a text part carries a string text",
									});
								}
								continue;
							}
							if (p.type === "file") {
								if (typeof p.mediaType !== "string" || typeof p.url !== "string") {
									ctx.addIssue({
										code: "custom",
										path: [i],
										message: "a file part carries string mediaType and url",
									});
								}
								continue;
							}
							const fields = messagePartSchema.safeParse(p);
							if (!fields.success) {
								for (const issue of fields.error.issues) {
									ctx.addIssue({ code: "custom", path: [i, ...issue.path], message: issue.message });
								}
								continue;
							}
							if (p.type === NOTE_PART) {
								const data =
									typeof p.data === "object" && p.data !== null
										? (p.data as { id?: unknown; inline?: unknown })
										: null;
								const id = data?.id;
								if (typeof id !== "string" || id === "") {
									ctx.addIssue({
										code: "custom",
										path: [i, "data", "id"],
										message: "a note attachment carries only the note id",
									});
									continue;
								}
								if (data !== null && data.inline !== undefined && data.inline !== true) {
									ctx.addIssue({
										code: "custom",
										path: [i, "data", "inline"],
										message: "inline, when set, is true",
									});
								}
								continue;
							}
							if (p.type === SKILL_PART) {
								const ref = skillPartDataSchema.safeParse(p.data);
								if (!ref.success) {
									ctx.addIssue({
										code: "custom",
										path: [i, "data"],
										message: `invalid skill invocation: ${z.prettifyError(ref.error)}`,
									});
								}
								continue;
							}
							if (p.type !== ATTACHMENT_PART) continue;
							const ref = attachmentRefSchema.safeParse(p.data);
							if (!ref.success || !isStoredAttachmentPath(ref.data.path)) {
								ctx.addIssue({
									code: "custom",
									path: [i, "data", "path"],
									message: "attachment path must name a file the attachments pipeline wrote",
								});
							}
						}
					}),
			})
			.optional(),
	})
	.superRefine((d, ctx) => {
		const metadata: unknown = d.message?.metadata;
		if (typeof metadata === "object" && metadata !== null && "goblinOrigin" in metadata) {
			ctx.addIssue({
				code: "custom",
				path: ["message", "metadata", "goblinOrigin"],
				message: "goblinOrigin is written by goblin, not the client",
			});
		}
		if (d.editMessageId === undefined) {
			for (const [i, p] of (d.message?.parts ?? []).entries()) {
				if (p.type === "file") {
					ctx.addIssue({ code: "custom", path: ["message", "parts", i, "type"], message: FILE_PART_REFUSAL });
				}
			}
		}
		if (d.rolling === true) {
			if (d.conversationId !== undefined) {
				ctx.addIssue({ code: "custom", path: ["conversationId"], message: "rolling takes no conversationId" });
			}
			if (d.retry === true) {
				ctx.addIssue({ code: "custom", path: ["retry"], message: "rolling takes no retry" });
			}
			if (d.editMessageId !== undefined) {
				ctx.addIssue({ code: "custom", path: ["editMessageId"], message: "rolling takes no edit" });
			}
			if (d.message === undefined) {
				ctx.addIssue({ code: "custom", path: ["message"], message: "rolling requires a message" });
			}
			return;
		}
		if (d.pinnedNoteIds !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["pinnedNoteIds"],
				message: "pinnedNoteIds is only valid for a rolling send",
			});
		}
		if (d.requireBotTool === true) {
			ctx.addIssue({ code: "custom", path: ["requireBotTool"], message: "requireBotTool is only valid for a rolling send" });
		}
		if (d.initialModelSettings !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["initialModelSettings"],
				message: "initialModelSettings is only valid for a new rolling chat",
			});
		}
		if (d.conversationId === undefined) {
			ctx.addIssue({ code: "custom", path: ["conversationId"], message: "conversationId is required" });
		}
		if (d.retry === true && d.message !== undefined) {
			ctx.addIssue({ code: "custom", message: "retry takes no message" });
		}
		if (d.retry === true && d.editMessageId !== undefined) {
			ctx.addIssue({ code: "custom", message: "retry takes no edit" });
		}
		if (d.retry !== true && d.message === undefined) {
			ctx.addIssue({ code: "custom", path: ["message"], message: "message is required" });
		}
	});

const ttsBody = z.object({
	text: z.string().min(1).max(40_000, forPerson("This text is too long to read aloud.")),
	source: z.enum(["reply", "markdown", "text"]).default("reply"),
});

function spokenText({ text, source }: z.infer<typeof ttsBody>): string {
	if (source === "text") return text.trim();
	return (source === "markdown" ? authoredSpeech(text) : speechContent(text)).spoken;
}

function restarting(): Response {
	return Response.json(
		{ error: "Goblin is restarting — send it again in a moment" },
		{ status: 503, headers: { ...NO_STORE, "retry-after": "30" } },
	);
}

/** Bump the usage sidecar for every catalog skill part an admitted
 *  submit carries (the curator's clock — design/skills.md →
 *  Self-authoring, /learn, curator). Retry and edit resubmit the same
 *  durable part and are real re-invocations. A bump failure never
 *  fails the turn: the invocation stands, the clock misses one tick. */
function bumpSkillUsage(convId: string, parts: readonly { type: string; data?: unknown }[]): void {
	for (const part of parts) {
		if (part.type !== SKILL_PART) continue;
		const ref = skillPartDataSchema.safeParse(part.data);
		if (!ref.success || !("name" in ref.data)) continue;
		try {
			noteSkillUse(paths.skillUsage(), ref.data.name, new Date());
		} catch (err) {
			log.warn("skill use bump failed — invocation stands", err, {
				skill: ref.data.name,
				conversation: convId,
			});
		}
	}
}

export async function handleChatRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	const path = url.pathname;
	const { store, runtime } = deps;
	const appLane = (initialSettings?: ModelSettings, pinnedNoteIds: string[] = []): RollLane => ({
		current: () => store.currentAppRoll(),
		mint: () =>
			store.db.transaction(() => {
				const conv = store.rollApp(
					initialSettings === undefined
						? deps.configRef.current
						: { ...deps.configRef.current, ...initialSettings },
				);
				store.chatNotePins.pinAll(conv.id, pinnedNoteIds);
				return conv;
			})(),
		logs: {
			rolled: "app lane rolled",
			continued: "app lane continued past gap",
			fields: {},
			rolledFields: {},
		},
	});
	const botLane = (botId: string): RollLane => ({
		current: () => {
			const id = store.bots.mainId(botId);
			return id === null ? null : store.get(id);
		},
		mint: () => store.rollBotMain(botId, deps.configRef.current),
		logs: {
			rolled: "bot main chat rolled",
			continued: "bot main chat continued past gap",
			fields: { bot: botId },
			rolledFields: { bot: botId },
		},
	});
	const noBot = () => Response.json({ error: "No such bot." }, { status: 404, headers: NO_STORE });

	if (path === "/api/app/tts") {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		if (deps.speak === undefined) {
			return Response.json(
				{ error: "speech is not configured" },
				{ status: 503, headers: NO_STORE },
			);
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = ttsBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: refusalText(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		try {
			// The client sends raw reply markdown; the voice speaks the
			// spoken content only — same strip the tg doors run before
			// their speaker (2026-10-19: "the voice keeps reading
			// asterisk asterisk"). A reply that strips to nothing (pure
			// code block) is a refusal, not silence with a 500.
			const spoken = spokenText(parsed.data);
			if (spoken === "") {
				return Response.json(
					{ error: parsed.data.source === "reply" ? "nothing speakable in this reply" : "There is nothing to read aloud in this file." },
					{ status: 422, headers: NO_STORE },
				);
			}
			const chunks = await deps.speak(spoken);
			if (chunks === null) {
				return Response.json(
					{ error: "speech is unavailable" },
					{ status: 503, headers: NO_STORE },
				);
			}
			log.info("app tts served", { chars: spoken.length, chunks: chunks.length });
			const body: AppTtsResponse = {
				chunks: chunks.map((c) => Buffer.from(c).toString("base64")),
				mediaType: "audio/ogg",
			};
			return Response.json(body, { headers: NO_STORE });
		} catch (err) {
			log.error("app tts failed", err);
			return Response.json(
				{ error: "speech synthesis failed" },
				{ status: 500, headers: NO_STORE },
			);
		}
	}

	const botRoll = path.match(/^\/api\/app\/bots\/([^/]+)\/roll$/);
	if (path === "/api/app/rolling/roll" || botRoll !== null) {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const lane = botRoll === null ? appLane() : botLane(matchGroup(botRoll, 1));
		if (botRoll !== null && lane.current() === null) return noBot();
		const outcome = rollLaneNow(deps, lane);
		if (outcome.kind === "busy") {
			log.info("app rolling roll refused", { conversation: outcome.conv.id, reason: "busy" });
			return Response.json(
				{ error: "a turn is still running in the latest conversation" },
				{ status: 409, headers: NO_STORE },
			);
		}
		if (outcome.kind === "empty") {
			log.info("app rolling roll refused", { conversation: outcome.conv.id, reason: "empty" });
		}
		const body: AppRollResponse = {
			conversationId: outcome.conv.id,
			rolled: outcome.kind === "rolled",
		};
		return Response.json(body, { headers: NO_STORE });
	}

	if (path === "/api/app/chat") {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const refusedJson = jsonBodyRefusal(req);
		if (refusedJson !== null) return refusedJson;
		let json: unknown;
		try {
			json = await req.json();
		} catch {
			return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
		}
		const parsed = chatBody.safeParse(json);
		if (!parsed.success) {
			return Response.json(
				{ error: refusalText(parsed.error) },
				{ status: 422, headers: NO_STORE },
			);
		}
		for (const part of parsed.data.message?.parts ?? []) {
			if (part.type !== SKILL_PART) continue;
			const ref = skillPartDataSchema.parse(part.data);
			if (!("name" in ref) || hasUsableSkill(paths.skills(), ref.name)) continue;
			const error = `no skill named "${ref.name}"`;
			log.warn("app skill invocation refused", {
				skill: ref.name,
				reason: "not in the usable catalog",
			});
			return Response.json({ error }, { status: 400, headers: NO_STORE });
		}
		const rolling = parsed.data.rolling === true;
		let convId = parsed.data.conversationId ?? "";
		let conv = convId === "" ? null : store.get(convId);
		const membership = conv === null ? null : store.bots.membership(conv.id);
		const mainBotId = membership?.mainOrdinal != null ? membership.botId : null;
		const routesMain = rolling || mainBotId !== null;
		const logTarget = rolling ? { rolling: true } : { conversation: convId, ...(mainBotId === null ? {} : { bot: mainBotId }) };
		if (!rolling && conv === null) {
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}
		if (conv !== null && openSources(store.db).accessOf(conv.id).kind === "public") {
			log.info("app chat refused for a public conversation", { conversation: conv.id });
			return Response.json(
				{ error: "a public lookup takes no chat input" },
				{ status: 409, headers: NO_STORE },
			);
		}
		if (!runtime.accepting()) return restarting();
		const push = deps.push;
		const notifyUnwatched =
			push === undefined
				? undefined
				: async (done: TurnDone) => {
						if (!runtime.turnHadWatchersAtEnd(convId)) {
							if (conv === null) throw new Error(`conversation ${convId} disappeared`);
							await push.notifyDone(conv, done, "foreground");
						}
					};
		const media = {
			append: (messages: Message[], opts?: Parameters<typeof store.append>[2]) =>
				store.append(convId, messages, opts),
		};
		if (parsed.data.retry === true) {
			if (conv === null) {
				return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
			}
			if (runtime.busy(convId)) {
				return Response.json(
					{ error: "a turn is already running" },
					{ status: 409, headers: NO_STORE },
				);
			}
			const lastUser = store.lastEntry(convId, "user") ?? undefined;
			if (lastUser !== undefined && isHandoverCard(lastUser.message.parts)) {
				return Response.json({ error: "A bot's handover cannot be retried as an operator message." }, { status: 409, headers: NO_STORE });
			}
			if (lastUser === undefined) {
				return Response.json({ error: "nothing to retry" }, { status: 409, headers: NO_STORE });
			}
			const rewound = store.editUserMessage(convId, lastUser.message.id, lastUser.message);
			if (rewound === null) {
				return Response.json({ error: "nothing to retry" }, { status: 409, headers: NO_STORE });
			}
			runtime.emitConversationRewound(convId, lastUser.message.id, lastUser.message.id);
			log.info("app retry rewound", {
				conversation: convId,
				messageId: lastUser.message.id,
				replacedBy: lastUser.message.id,
				cutSeq: rewound.cutSeq,
				seq: rewound.seq,
				events: rewound.events,
				compactions: rewound.compactions,
				contexts: rewound.contexts,
				projections: rewound.projections,
				ratings: rewound.ratings,
				asks: rewound.asks,
				mailDrafts: rewound.mailDrafts,
			});
			const sink = appConversationSink(convId, media, notifyUnwatched);
			try {
				runtime.submitPersisted(conv, lastUser.message, sink, rewound.seq);
			} catch (err) {
				log.error("app retry submit failed", err, { conversation: convId });
				return Response.json(
					{ error: "turn could not be started" },
					{ status: 500, headers: NO_STORE },
				);
			}
			bumpSkillUsage(convId, lastUser.message.parts);
			log.info("app retry submitted", { conversation: convId });
			return Response.json({ submitted: true }, { status: 202, headers: NO_STORE });
		}

		// oxlint-disable-next-line typescript/no-non-null-assertion -- the body schema refine rejects a missing message at parse time above
		const message = toMessage(parsed.data.message!);
		message.parts.push({ type: HANDOVER_OPERATOR_PART, data: randomUUID() });

		// /learn, the app door: a leading "/learn" text part rewrites to
		// the builder output — the same prompt the Telegram command
		// submits (design/skills.md → Self-authoring, /learn, curator).
		// One boundary rewrite, logged; everything downstream is an
		// ordinary text turn.
		for (const part of message.parts) {
			if (part.type !== "text" || typeof part.text !== "string") continue;
			const m = /^\/learn(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(part.text.trim());
			if (m === null) continue;
			const rest = m[1] ?? "";
			part.text = buildLearnPrompt(rest);
			log.info("app /learn intercept", {
				...logTarget,
				fromConversation: rest.trim() === "",
			});
			break;
		}

		const acceptedResponse = (target: Conversation | null): Response | null => {
			if (target === null) return null;
			const pendingId = runtime.listPending(target.id).find((input) => input.message.id === message.id)?.id;
			if (pendingId === undefined && store.messageEvent(target.id, message.id) === null) return null;
			log.info("app send repeated — already accepted", { conversation: target.id, message: message.id });
			return Response.json(
				{
					submitted: true,
					...(pendingId === undefined ? {} : { pendingId }),
					...(routesMain ? { conversationId: target.id, rolled: false } : {}),
				},
				{ status: 202, headers: NO_STORE },
			);
		};
		if (parsed.data.editMessageId === undefined) {
			const laneNow = mainBotId === null ? appLane() : botLane(mainBotId);
			const accepted = acceptedResponse(routesMain ? laneNow.current() : conv);
			if (accepted !== null) return accepted;
		}

		// Validate the edit target before any transcript/attachment prep —
		// a refused edit must not pay for transcription it will discard.
		const editId = parsed.data.editMessageId;
		let editTarget: { seq: number; role: string } | null = null;
		if (editId !== undefined) {
			if (conv === null) {
				return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
			}
			if (runtime.busy(convId)) {
				return Response.json(
					{ error: "a turn is already running — wait for it to finish, then edit" },
					{ status: 409, headers: NO_STORE },
				);
			}
			editTarget = store.messageEvent(convId, editId);
			if (editTarget === null) {
				return Response.json({ error: "no such message" }, { status: 404, headers: NO_STORE });
			}
			if (editTarget.role !== "user") {
				return Response.json(
					{ error: "only a user message can be edited" },
					{ status: 422, headers: NO_STORE },
				);
			}
			if (message.parts.some((part) => part.type === "file")) {
				const storedParts = store.historyData(convId, [editTarget.seq])[0]?.message.parts ?? [];
				const used = new Set<number>();
				for (const [i, part] of message.parts.entries()) {
					if (part.type !== "file") continue;
					const at = storedParts.findIndex(
						(stored, j) =>
							!used.has(j) && stored.type === "file" && stored.url === part.url && stored.mediaType === part.mediaType,
					);
					if (at === -1) {
						log.warn("app edit refused a new file part", { conversation: convId, message: editId });
						return Response.json({ error: FILE_PART_REFUSAL }, { status: 422, headers: NO_STORE });
					}
					used.add(at);
					// oxlint-disable-next-line typescript/no-non-null-assertion -- at === -1 returned just above, so at is a found index in storedParts
					message.parts[i] = { ...storedParts[at]! };
				}
			}
		}

		if (deps.transcribe !== undefined) {
			for (const part of message.parts) {
				if (part.type !== ATTACHMENT_PART) continue;
				const ref = attachmentRefSchema.safeParse(part.data);
				if (!ref.success || ref.data.speech !== true || ref.data.transcript !== undefined) {
					continue;
				}
				try {
					const transcript = await deps.transcribe({
						path: ref.data.path,
						mediaType: ref.data.mediaType,
						filename: ref.data.filename,
					});
					if (transcript !== null) {
						part.data = { ...ref.data, transcript };
						log.info("app speech transcribed", {
							...logTarget,
							filename: ref.data.filename,
							chars: transcript.length,
						});
					}
				} catch (err) {
					log.warn("app speech transcription failed — attachment kept", err, {
						...logTarget,
						filename: ref.data.filename,
					});
					part.data = {
						...ref.data,
						transcriptionError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
					};
				}
			}
		}

		for (const part of message.parts) {
			if (part.type !== NOTE_PART) continue;
			const incomingId =
				isObject(part.data) && typeof part.data.id === "string" ? part.data.id : "";
			const note = incomingId === "" ? null : deps.notes.get(incomingId);
			if (note === null) {
				return Response.json(
					{ error: "An attached note was deleted. Remove it and send again." },
					{ status: 422, headers: NO_STORE },
				);
			}
			if (note.archivedAt !== null) {
				return Response.json(
					{ error: `note is archived: ${note.title}` },
					{ status: 422, headers: NO_STORE },
				);
			}
			part.data = {
				id: note.id,
				title: note.title,
				rev: note.rev,
				body: note.body,
				projectId: note.projectId,
				...(isObject(part.data) && part.data.inline === true ? { inline: true } : {}),
			};
			log.info("note attached", {
				...logTarget,
				note: note.id,
				rev: note.rev,
				bytes: Buffer.byteLength(note.body),
			});
		}

		if (editId !== undefined && editTarget !== null) {
			if (conv === null) throw new Error(`conversation ${convId} disappeared`);
			// Prep above awaited (transcription). A turn admitted in that
			// window would be cut by the rewind — re-check the lane with no
			// await before the store write.
			if (!runtime.accepting()) return restarting();
			if (runtime.busy(convId)) {
				return Response.json(
					{ error: "a turn is already running — wait for it to finish, then edit" },
					{ status: 409, headers: NO_STORE },
				);
			}
			const edited = store.editUserMessage(convId, editId, message);
			if (edited === null) {
				return Response.json({ error: "no such user message" }, { status: 404, headers: NO_STORE });
			}
			runtime.emitConversationRewound(convId, editId, (message).id);
			log.info("app message edited", {
				conversation: convId,
				messageId: editId,
				replacedBy: (message).id,
				cutSeq: edited.cutSeq,
				seq: edited.seq,
				events: edited.events,
				compactions: edited.compactions,
				contexts: edited.contexts,
				projections: edited.projections,
				ratings: edited.ratings,
				asks: edited.asks,
				mailDrafts: edited.mailDrafts,
			});
			const sink = appConversationSink(convId, media, notifyUnwatched);
			try {
				runtime.submitPersisted(conv, message, sink, edited.seq);
			} catch (err) {
				log.error("app edit submit failed", err, { conversation: convId, message: editId });
				return Response.json(
					{ error: "turn could not be started" },
					{ status: 500, headers: NO_STORE },
				);
			}
			bumpSkillUsage(convId, message.parts);
			log.info("app edit submitted", { conversation: convId, message: editId });
			return Response.json({ submitted: true }, { status: 202, headers: NO_STORE });
		}

		let rolled = false;
		if (routesMain) {
			let initialSettings: ModelSettings | undefined;
			if (parsed.data.initialModelSettings !== undefined) {
				const resolved = resolveModelSettings(deps.configRef.current, parsed.data.initialModelSettings);
				if (resolved instanceof Response) return resolved;
				initialSettings = resolved.settings;
				if (store.currentAppRoll() !== null) {
					return Response.json(
						{ error: "rolling chat already exists — its model settings cannot be changed at creation" },
						{ status: 409, headers: NO_STORE },
					);
				}
			}
			const pinnedNoteIds = parsed.data.pinnedNoteIds ?? [];
			if (pinnedNoteIds.length > 0 && store.currentAppRoll() !== null) {
				return Response.json(
					{ error: "Little Goblin's chat already exists — pin notes from its composer" },
					{ status: 409, headers: NO_STORE },
				);
			}
			const lane = mainBotId === null ? appLane(initialSettings, pinnedNoteIds) : botLane(mainBotId);
			if (mainBotId !== null && lane.current() === null) return noBot();
			const rollDeps: RollDeps = {
				store,
				runtime,
				gapMinutes: () => deps.configRef.current.telegram.dmGapMinutes,
				...(deps.gate !== undefined ? { gate: deps.gate } : {}),
			};
			let result: Awaited<ReturnType<typeof routeLaneMessage>>;
			try {
				if (parsed.data.requireBotTool === true) {
					const current = lane.current();
					if (current !== null && frozenToolsFor(store, current, deps.configRef.current).bot === "withheld") {
						log.info("app bot request needs a fresh chat", { conversation: current?.id });
						return Response.json({ error: "In Little Goblin’s main chat, choose New conversation, then send this request again." }, {
							status: 409, headers: NO_STORE,
						});
					}
					result = routeLane(rollDeps, lane, "current");
				} else {
					result = await routeLaneMessage(
						rollDeps, lane, projectRollText(message.parts),
						mainBotId === null ? undefined : () => store.bots.mainId(mainBotId) !== null,
					);
				}
			} catch (err) {
				if (!(err instanceof NotePinsRefused)) throw err;
				log.warn("app rolling send refused: notes not pinnable", { refused: err.noteIds });
				return Response.json(
					{ error: "Some notes can't be pinned in this chat", noteIds: err.noteIds },
					{ status: 409, headers: NO_STORE },
				);
			}
			conv = mainBotId === null ? result.conv : lane.current();
			if (conv === null) return noBot();
			convId = conv.id;
			rolled = result.rolled && result.conv.id === convId;
			log.info("app rolling send", {
				...(mainBotId === null ? {} : { bot: mainBotId }),
				conversation: convId,
				rolled,
				decidedBy: result.decidedBy,
				pinnedNotes: pinnedNoteIds.length,
			});
		}
		if (conv === null) throw new Error(`rolling route did not resolve a conversation`);
		if (!runtime.accepting()) return restarting();

		if (store.get(conv.id) === null) {
			log.info("app send dropped: conversation deleted during intake", { conversation: conv.id });
			return Response.json({ error: "no such conversation" }, { status: 404, headers: NO_STORE });
		}

		const acceptedMeanwhile = acceptedResponse(conv);
		if (acceptedMeanwhile !== null) return acceptedMeanwhile;

		if (deps.titleFor !== undefined && conv.title === null) {
			const parts = message.parts;
			const firstText = hasInlineParts(parts)
				? proseOf(parts)
				: (parts
						.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""))
						.join("\n")
						.trim());
			if (firstText !== "") {
				const cfg = deps.configRef.current;
				const model = store.readAppSettings(convId, {
					model: cfg.model,
					thinking: cfg.thinking,
				}).model;
				void deps
					.titleFor(firstText, { model })
					.then((title) => {
						if (title === null || title === "") return;
						const fresh = store.get(convId);
						if (fresh !== null && fresh.title === null) {
							store.setMeta(convId, { title, titleImplicit: false });
							log.info("app conversation titled", { conversation: convId, title });
						}
					})
					.catch((err: unknown) => {
						log.warn("app conversation titling failed", err, {
							conversation: convId,
						});
					});
			}
		}

		log.info("app intake", { conversation: convId, message: message.id });
		const sink = appConversationSink(convId, media, notifyUnwatched);
		try {
			if (runtime.busy(convId)) {
				const pendingId = runtime.submitPending(
					conv,
					message,
					parsed.data.whenBusy ?? "steer",
					sink,
				);
				bumpSkillUsage(convId, message.parts);
				return Response.json(
					{
						submitted: true,
						pendingId,
						...(routesMain ? { conversationId: convId, rolled } : {}),
					},
					{ status: 202, headers: NO_STORE },
				);
			}
			runtime.submit(conv, message, sink);
		} catch (err) {
			log.error("app submit failed", err, { conversation: convId, message: message.id });
			return Response.json(
				{ error: "turn could not be started" },
				{ status: 500, headers: NO_STORE },
			);
		}
		bumpSkillUsage(convId, message.parts);
		log.info("app submitted", { conversation: convId, message: message.id });
		return Response.json(
			{ submitted: true, ...(routesMain ? { conversationId: convId, rolled } : {}) },
			{ status: 202, headers: NO_STORE },
		);
	}

	return null;
}
