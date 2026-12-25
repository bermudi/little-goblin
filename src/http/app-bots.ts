import { z } from "zod";
import { isAbsolute } from "node:path";
import { closeSync, fstatSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { clampThinkingFor } from "../agent/thinking.ts";
import { botMemoryPath, openBotMemory } from "../bot-memory.ts";
import { log } from "../log.ts";
import { BOT_NAME_TAKEN, BotNameTakenError } from "../bots.ts";
import { thinkingLevels } from "../config-schema.ts";
import { configView, resolveModelSettings } from "./app-shared.ts";
import { conversationFromSegment, NO_STORE, parsedJson } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppBot, AppBotMemory, AppBotMoveBack, AppBotName } from "./app-wire.ts";
import { matchGroup } from "../match-group.ts";
import { forPerson } from "./refusal-words.ts";

const name = z.string().trim()
	.min(1, forPerson("A bot needs a name."))
	.max(200, forPerson("A bot name can be at most 200 characters."));
const nameBody: z.ZodType<AppBotName> = z.strictObject({ name });
const settingsBody = z.strictObject({
	name: name.optional(),
	instructions: z.string().max(20_000, forPerson("Instructions can be at most 20,000 characters.")).optional(),
	folder: z.string().max(4096).refine((path) => isAbsolute(path) && !path.includes("\0"), {
		message: "Use an absolute folder path.",
	}).nullable().optional(),
	model: z.string().min(1).nullable().optional(),
	thinking: z.enum(thinkingLevels).nullable().optional(),
}).refine((patch) => Object.values(patch).some((value) => value !== undefined));
const botId = z.uuidv4();
const emptyBody = z.strictObject({});

const conversionErrors = {
	missing: { status: 404, error: "No such conversation." },
	notSideChat: { status: 409, error: "Only Little Goblin side chats can become bots." },
	archived: { status: 409, error: "Unarchive this chat before converting it." },
	busy: { status: 409, error: "Wait for the current reply to finish before converting this chat." },
};

export async function handleBotsRoute(
	req: Request,
	url: URL,
	deps: Pick<AppChannelDeps, "store" | "runtime" | "configRef">,
	now = Date.now,
): Promise<Response | null> {
	const settings = url.pathname.match(/^\/api\/app\/bots\/([^/]+)(\/move-back)?$/);
	if (settings !== null) return handleBotSettings(req, matchGroup(settings, 1), settings[2] !== undefined, deps);
	const config = url.pathname.match(/^\/api\/app\/bots\/([^/]+)\/config$/);
	if (config !== null) {
		if (req.method !== "GET") return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		const bot = deps.store.bots.get(matchGroup(config, 1));
		if (bot === null) return Response.json({ error: "No such bot." }, { status: 404, headers: NO_STORE });
		const cfg = deps.configRef.current;
		return Response.json(configView(cfg, { model: bot.model ?? cfg.model, thinking: bot.thinking ?? cfg.thinking }), {
			headers: NO_STORE,
		});
	}
	const memory = url.pathname.match(/^\/api\/app\/bots\/([^/]+)\/memory$/);
	if (memory !== null) {
		if (req.method !== "GET") return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		const bot = deps.store.bots.get(matchGroup(memory, 1));
		if (bot === null) return Response.json({ error: "No such bot." }, { status: 404, headers: NO_STORE });
		const path = botMemoryPath(bot.folder);
		let text: string | null = null;
		let truncated = false;
		if (path !== null) {
			try {
				const fd = openBotMemory(path);
				if (fd === "refused") {
					log.warn("app bot memory read refused", { bot: bot.id, path });
					return Response.json({ error: "Bot memory must be an ordinary MEMORY.md file." }, { status: 403, headers: NO_STORE });
				}
				if (fd !== null) {
					try {
						const size = fstatSync(fd).size;
						const contents = Buffer.alloc(Math.min(size, 64 * 1024));
						let n = 0;
						while (n < contents.length) {
							const read = readSync(fd, contents, n, contents.length - n, n);
							if (read === 0) break;
							n += read;
						}
						const decoder = new StringDecoder("utf8");
						text = decoder.write(contents.subarray(0, n));
						if (n === size) text += decoder.end();
						truncated = size > contents.length;
					} finally {
						closeSync(fd);
					}
				}
			} catch (error) {
				log.error("app bot memory read failed", error, { bot: bot.id, path });
				throw new Error(`read bot memory ${path}: ${String(error)}`, { cause: error });
			}
		}
		return Response.json({ path, text, ...(truncated ? { truncated: true } : {}) } satisfies AppBotMemory, { headers: NO_STORE });
	}

	const match = url.pathname.match(/^\/api\/app\/conversations\/([^/]+)\/convert-to-bot$/);
	if (match === null) return null;
	if (req.method !== "POST") {
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}
	const conversation = conversationFromSegment(matchGroup(match, 1));
	if (conversation instanceof Response) return conversation;
	const body = await parsedJson(req, nameBody);
	if (body instanceof Response) return body;

	let outcome: ReturnType<typeof deps.store.bots.convertSideChat>;
	try {
		outcome = deps.store.bots.convertSideChat(
			conversation.id, body.name, now(), (id) => deps.runtime.busy(id),
		);
	} catch (err) {
		if (!(err instanceof BotNameTakenError)) throw err;
		log.info("app bot conversion refused", { conversation: conversation.id, reason: "name-taken" });
		return Response.json({ error: BOT_NAME_TAKEN }, { status: 409, headers: NO_STORE });
	}
	if ("bot" in outcome) {
		log.info("app bot conversion", {
			conversation: conversation.id,
			bot: outcome.bot.id,
			outcome: outcome.kind,
		});
		return Response.json(outcome.bot satisfies AppBot, {
			status: outcome.kind === "converted" ? 201 : 200,
			headers: NO_STORE,
		});
	}
	const { status, error } = conversionErrors[outcome.kind];
	log.info("app bot conversion refused", { conversation: conversation.id, reason: outcome.kind });
	return Response.json({ error }, { status, headers: NO_STORE });
}

async function handleBotSettings(
	req: Request,
	id: string,
	moveBack: boolean,
	{ store, runtime, configRef }: Pick<AppChannelDeps, "store" | "runtime" | "configRef">,
): Promise<Response> {
	const missing = () => Response.json({ error: "No such bot." }, { status: 404, headers: NO_STORE });
	if (!botId.safeParse(id).success) return missing();
	if (req.method !== (moveBack ? "POST" : "PATCH")) {
		return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
	}
	if (!moveBack) {
		const body = await parsedJson(req, settingsBody);
		if (body instanceof Response) return body;
		let model = body.model;
		if (model !== undefined && model !== null) {
			const resolved = resolveModelSettings(configRef.current, {
				model,
				thinking: configRef.current.thinking,
			});
			if (resolved instanceof Response) return resolved;
			model = resolved.settings.model;
		}
		let bot: ReturnType<typeof store.bots.patch>;
		try {
			bot = store.bots.patch(id, { ...body, model });
		} catch (err) {
			if (!(err instanceof BotNameTakenError)) throw err;
			log.info("app bot settings refused", { bot: id, reason: "name-taken" });
			return Response.json({ error: BOT_NAME_TAKEN }, { status: 409, headers: NO_STORE });
		}
		if (bot === null) return missing();
		log.info("app bot settings changed", { bot: bot.id, fields: Object.keys(body) });
		if (body.model !== undefined || body.thinking !== undefined) {
			const latestId = store.bots.mainId(bot.id);
			if (latestId !== null) {
				const cfg = configRef.current;
				const stored = store.readAppSettings(latestId, cfg);
				const targetModel = body.model === undefined ? stored.model : model ?? cfg.model;
				const askedThinking = body.thinking === undefined
					? stored.thinking
					: body.thinking ?? cfg.thinking;
				const thinking = clampThinkingFor(cfg.providers, targetModel, askedThinking);
				store.setMeta(latestId, {
					...(body.model !== undefined ? { model: targetModel } : {}),
					thinking,
				});
				log.info("app bot latest conversation settings changed", {
					bot: bot.id,
					conversation: latestId,
					...(body.model !== undefined ? { model: targetModel } : {}),
					thinking,
					...(askedThinking !== thinking ? { thinkingApplied: thinking } : {}),
					applies: "next turn",
				});
			}
		}
		return Response.json(bot satisfies AppBot, { headers: NO_STORE });
	}
	const body = await parsedJson(req, emptyBody);
	if (body instanceof Response) return body;
	const outcome = store.bots.moveBack(id, (conversationId) => runtime.busy(conversationId));
	if (outcome.kind === "moved") {
		log.info("app bot moved back", { bot: id, conversation: outcome.conversationId });
		return Response.json(
			{ conversationId: outcome.conversationId } satisfies AppBotMoveBack,
			{ headers: NO_STORE },
		);
	}
	if (outcome.kind === "missing") return missing();
	log.info("app bot move back refused", { bot: id, reason: outcome.kind });
	const error = outcome.kind === "busy"
		? "Wait for the current reply to finish before moving this chat."
		: "Move back is available only when the bot has its original chat and no bot notes.";
	return Response.json({ error }, { status: 409, headers: NO_STORE });
}
