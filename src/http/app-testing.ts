import { z } from "zod";
import { isObject } from "../narrow.ts";
import { join } from "node:path";
import type { AuthStore } from "../auth.ts";
import { newestTurnCall, openCacheObservation } from "../cache-observation.ts";
import type { ConfigRef } from "../config.ts";
import { openStore } from "../conversation.ts";
import type { ConversationStore } from "../conversation.ts";
import { channelOf } from "../conversation-address.ts";
import { openNotes } from "../notes.ts";
import { makePosts } from "../posts.ts";
import { makeShapes } from "../shapes.ts";
import { makeAsks } from "../asks.ts";
import { askTool } from "../agent/tools/ask.ts";
import { handoverTool } from "../agent/tools/handover.ts";
import { makeHandovers } from "../handovers.ts";
import { makeTaskSecrets } from "../task-secrets.ts";
import type { TaskPass } from "../task-pass.ts";
import { requestSecretTool } from "../agent/tools/request-secret.ts";
import { openWakeStore } from "../wake-store.ts";
import { makeWakeDispatcher } from "../wake-dispatcher.ts";
import { observedModel } from "../agent/providers.ts";
import { conversationWorkdir } from "../conversation-workdir.ts";
import { Runtime } from "../runtime.ts";
import type { TurnToolMaker } from "../turn/tool-authority.ts";

import { aiSdkEngine } from "../turn/ai-sdk-engine.ts";
import { textModel } from "../testkit/fake-model.ts";
import { HeadlessSink, useHome } from "../testkit.ts";
import { openTurnJournal } from "../turn-journal.ts";
import { openWindowCapture } from "../window-capture.ts";
import { sleep } from "../timing.ts";
import type { ScriptedModel } from "../testkit/turn-script.ts";
import type { LanguageModel } from "ai";
import { handleAppApi, resolveAppAuth } from "./app-channel.ts";
import type { AppChannelDeps } from "./app-channel.ts";
import { openAppLive } from "./app-live.ts";
import { startHttp } from "./mod.ts";
import { makeReminders } from "../reminders.ts";
import { makeWatches } from "../watches.ts";

export const APP_TOKEN_NAME = "app-token";
export const APP_TOKEN_VALUE = "sekret-app-token";

export function setup(
	opts: {
		token?: string | undefined;
		wireApp?: boolean;
		deltas?: string[];
		delayMs?: number;
		transcribe?: AppChannelDeps["transcribe"];
		speak?: AppChannelDeps["speak"];
		workdirs?: string[];
		titleFor?: AppChannelDeps["titleFor"];
		gate?: AppChannelDeps["gate"];
		operator?: AppChannelDeps["operator"];
		rewriteNote?: AppChannelDeps["rewriteNote"];
		approvals?: AppChannelDeps["approvals"];
		programOps?: AppChannelDeps["programOps"];
		push?: AppChannelDeps["push"];
		agents?: AppChannelDeps["agents"];
		hands?: AppChannelDeps["hands"];
		liveTickMs?: number;
		liveSweepMs?: number;
		model?: LanguageModel;
		scriptedModel?: ScriptedModel;
		makeTools?: TurnToolMaker;
		policyOf?: ConstructorParameters<typeof Runtime>[0]["policyOf"];
		compaction?: ConstructorParameters<typeof Runtime>[0]["compaction"];
		ask?: { now: () => Date };
		reminders?: { now: () => Date } | false;
		handovers?: true;
		taskSecrets?: { pass(home: string): TaskPass; shareId: string };
	} = {},
) {
	const home = useHome("goblin-app-");
	const store = openStore(join(home, "goblin.sqlite"));
	const notes = openNotes(store);
	const posts = makePosts(store.db, () => new Date("2026-11-22T08:00:00.000Z"));
	const shapes = makeShapes(store.db, () => new Date("2026-11-22T08:00:00.000Z"));
	const asks = makeAsks(
		store.db,
		opts.ask?.now ?? (() => new Date("2026-11-22T08:00:00.000Z")),
	);
	const turnJournal = openTurnJournal(store.db, {
		modelCallId: (conversationId) => newestTurnCall(store.db, conversationId),
	});
	// The context-window rows ride the same db — prod wires them
	// unconditionally (src/index.ts), so the rig does too.
	const windowCapture = openWindowCapture(store.db);
	// Cache-call telemetry on the same seam prod's step builder uses, so
	// lineage-reading surfaces see rows in tests.
	const cacheObservations = openCacheObservation(store.db);
	const runtime = new Runtime({
		engines: opts.scriptedModel?.engines ?? [aiSdkEngine],
		store,
		turnJournal,
		...(opts.policyOf === undefined ? {} : { policyOf: opts.policyOf }),
		recordWindow: (conversationId, input) => {
			windowCapture.record(conversationId, input);
		},
		windowVersion: windowCapture.version,
		buildStep: (conv) => {
			if (opts.scriptedModel !== undefined) {
				const step = opts.scriptedModel.step();
				return "model" in step
					? { ...step, model: observedModel(step.model, { conversation: conv.id, observation: cacheObservations }) }
					: step;
			}
			// The default stays an observed AI SDK model: cache-lineage
			// surfaces read what observedModel records at the SDK seam.
			return {
				engine: "ai-sdk",
				model: observedModel(
					opts.model ??
						textModel(opts.deltas ?? ["hello", " app"], {
							...(opts.delayMs !== undefined ? { delayMs: opts.delayMs } : {}),
						}).model,
					{ conversation: conv.id, observation: cacheObservations },
				),
				system: "test",
			};
		},
		...(opts.compaction !== undefined ? { compaction: opts.compaction } : {}),
	});

	const auth: Pick<AuthStore, "resolve"> = {
		resolve: (name) =>
			name === APP_TOKEN_NAME
				? Promise.resolve(APP_TOKEN_VALUE)
				: Promise.reject(new Error("no such auth record")),
	};
	const configRef: ConfigRef = {
		current: {
			providers: {
				zai: { kind: "openai-compatible", baseUrl: "https://api.example.com", auth: "zai" },
			},
			model: "zai/m",
			tts: false,
			favorites: [],
			modelFallbacks: [],
			thinking: "medium",
			operators: [42],
			allowedUsers: [42],
			telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
			http: { port: 0 },
			logLevel: "info",
			...(opts.token !== undefined ? { appToken: opts.token } : {}),
		},
		ttsDown: false,
	};
	const watches = makeWatches(store.db, (opts.reminders === false ? undefined : opts.reminders)?.now ?? (() => new Date("2026-11-22T08:00:00.000Z")));
	const reminders = makeReminders(store.db, watches, (opts.reminders === false ? undefined : opts.reminders)?.now ?? (() => new Date("2026-11-22T08:00:00.000Z")));
	const wakes = opts.handovers === true || opts.taskSecrets !== undefined ? openWakeStore(store.db) : null;
	const dispatcher = wakes === null ? null : makeWakeDispatcher({
		store, journal: turnJournal, wakes, runtime, sinkFor: () => new HeadlessSink(),
	});
	const handovers = opts.handovers !== true || wakes === null || dispatcher === null ? null : makeHandovers({
		store, wakes, asks, config: () => configRef.current,
		pump: () => dispatcher.pump(),
		changed: (id) => runtime.emitConversationHistory(id),
	});
	const taskSecrets = opts.taskSecrets === undefined || wakes === null || dispatcher === null ? undefined : makeTaskSecrets({
		store, wakes, pass: opts.taskSecrets.pass(home), shareId: () => opts.taskSecrets?.shareId,
		now: () => new Date("2026-12-01T22:00:00.000Z"),
		pump: () => dispatcher.pump(),
	});
	runtime.mount({
		makeTools: (conv, deliverVoice, recording, deliverFile, context) => {
			opts.workdirs?.push(conversationWorkdir(store, conv));
			const tools = opts.makeTools?.(conv, deliverVoice, recording, deliverFile, context) ?? {};
			if (channelOf(conv.id) === "app" && conv.agentType === null) {
				if (opts.ask !== undefined) tools.ask = askTool({ asks, conversationId: conv.id });
				if (handovers !== null && context !== undefined) tools.handover = handoverTool(handovers, conv, context);
				if (taskSecrets !== undefined && context !== undefined) tools.request_secret = requestSecretTool(taskSecrets, conv, context);
			}
			return tools;
		},
		...(dispatcher === null ? {} : { runOwnership: dispatcher.hooks }),
	});
	const stopWakes = dispatcher?.start();
	const configWrites = { count: 0 };
	const appTokenName = resolveAppAuth(opts.token);
	const appDepsBase: Omit<AppChannelDeps, "live"> = {
		store,
		runtime,
		notes,
		posts,
		shapes,
		asks,
		...(taskSecrets === undefined ? {} : { taskSecrets }),
		auth,
		configRef,
		...(opts.gate !== undefined ? { gate: opts.gate } : {}),
		windowCapture,
		onConfigWritten: () => {
			configWrites.count += 1;
		},
		...(opts.transcribe !== undefined ? { transcribe: opts.transcribe } : {}),
		...(opts.speak !== undefined ? { speak: opts.speak } : {}),
		...(opts.titleFor !== undefined ? { titleFor: opts.titleFor } : {}),
		...(opts.operator !== undefined ? { operator: opts.operator } : {}),
		...(opts.rewriteNote !== undefined ? { rewriteNote: opts.rewriteNote } : {}),
		...(opts.approvals !== undefined ? { approvals: opts.approvals } : {}),
		...(opts.programOps !== undefined ? { programOps: opts.programOps } : {}),
		...(opts.push !== undefined ? { push: opts.push } : {}),
		...(opts.agents !== undefined ? { agents: opts.agents } : {}),
		...(opts.hands !== undefined ? { hands: opts.hands } : {}),
		...(opts.reminders === false ? {} : { reminders: { watches, repeating: reminders } }),
	};
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- live, the one missing member, is set on the next line
	const appDeps = appDepsBase as AppChannelDeps;
	appDeps.live = openAppLive(appDepsBase, {
		tickMs: opts.liveTickMs ?? 20,
		sweepMs: opts.liveSweepMs ?? 200,
	});
	const http = startHttp({
		configRef,
		botToken: "test-bot-token",
		onConfigWritten: () => {},
		...(opts.wireApp === false
			? {}
			: { appApi: (req: Request, url: URL) => handleAppApi(req, url, appTokenName, appDeps) }),
	});
	const call = (path: string, init: RequestInit = {}, bearer: string | null = APP_TOKEN_VALUE) =>
		fetch(`http://127.0.0.1:${http.port}${path}`, {
			...init,
			headers: {
				...(init.headers ?? {}),
				...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}),
			},
		});
	return {
		http,
		store,
		runtime,
		notes,
		posts,
		shapes,
		asks,
		watches,
		reminders,
		dispatcher,
		handovers,
		stopWakes,
		configRef,
		configWrites,
		call,
		home,
		appDeps,
		turnJournal,
		windowCapture,
		cacheObservations,
	};
}

const historySchema = z.object({ messages: z.array(z.object({ role: z.string() })).optional() });

export async function createAndChat(
	call: (path: string, init?: RequestInit) => Promise<Response>,
	text = "hi",
	id = "chat-01",
) {
	await call("/api/app/conversations", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id }),
	});
	const res = await call("/api/app/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			conversationId: `app/${id}`,
			message: { id: "m1", role: "user", parts: [{ type: "text", text }] },
		}),
	});
	const accepted: unknown = await res.json();
	if (res.status !== 202 || !isObject(accepted) || accepted.submitted !== true) {
		throw new Error(`chat submit refused: ${res.status}`);
	}
	let history: z.infer<typeof historySchema> = {};
	for (let attempt = 0; attempt < 200; attempt++) {
		const response = await call(`/api/app/conversations/${id}/messages`);
		history = historySchema.parse(await response.json());
		if (history.messages?.some((message) => message.role === "assistant" || message.role === "system")) break;
		await sleep(10);
	}
	if (!history.messages?.some((message) => message.role === "assistant" || message.role === "system")) {
		throw new Error(`chat turn did not settle for app/${id}`);
	}
	return { res, sse: "" };
}
