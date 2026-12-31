import { beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api } from "grammy";
import { type Config, memoryConfigSchema } from "../config-schema.ts";
import { HindsightClient } from "../memory/hindsight.ts";
import { tmpDb, useHome, waitUntil } from "../testkit.ts";
import { localTime } from "../local-time.ts";
import { COMMANDS, type CommandMemoryDeps, DM_COMMANDS } from "./commands.ts";
import { guestRefusalText, openGuestStore } from "./guest.ts";
import { accessGate } from "./access-gate.ts";
import { applyCommands, applyMenuButton } from "./bot.ts";
import { conversationAddress, QUOTED_TEXT_LIMIT } from "./intake.ts";
import { SHARED_CHAT_NOTE } from "./turn-input.ts";
import { type Bump, runFence } from "../fence.ts";

const baseConfig: Config = {
	providers: {
		zai: { kind: "openai-compatible", baseUrl: "https://api.example.com", auth: "zai" },
	},
	model: "zai/m",
	tts: false,
	favorites: [],
	modelFallbacks: [],
	thinking: "medium",
	operators: [1],
	allowedUsers: [2],
	telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
};

function testGuestStore() {
	return openGuestStore(new Database(":memory:"));
}

describe("accessGate", () => {
	const api = {
		sendMessage: (async () => ({ message_id: 1 })) as unknown as Api["sendMessage"],
		answerCallbackQuery: (async () => true) as Api["answerCallbackQuery"],
	} as unknown as Api;
	// Without the guest block the sandbox class is off entirely — an
	// approved user's DM refuses like a stranger's.
	test("operators pass everywhere; friends pass in the DM; strangers get the refusal line", async () => {
		const configRef: { current: Config } = {
			current: { ...baseConfig, guest: { outputChars: 3500 } },
		};
		const gate = accessGate(configRef, testGuestStore());
		let reached = 0;
		const next = async (): Promise<void> => {
			reached++;
		};
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api });
		const group = (id: number) => ({ from: { id }, chat: { id: -50, type: "group" }, api });
		await gate(dm(1), next);
		expect(reached).toBe(1);
		await gate(dm(2), next);
		expect(reached).toBe(2);
		// A friend's plain group message drops — ambient chatter, not a summons.
		const warn = spyOn(console, "error").mockImplementation(() => {});
		try {
			await gate(group(2), next);
			expect(reached).toBe(2);
			const send = spyOn(api, "sendMessage");
			await gate(dm(9), next);
			await gate(dm(9), next);
			expect(reached).toBe(2);
			expect(send).toHaveBeenCalledWith(9, guestRefusalText(9), {}, expect.any(AbortSignal));
			expect(send).toHaveBeenCalledTimes(1);
			await gate({ api } as never, next);
			expect(reached).toBe(2);
			// Config is re-read per message.
			configRef.current = { ...baseConfig, operators: [1, 2], allowedUsers: [] };
			await gate(dm(2), next);
			expect(reached).toBe(3);
		} finally {
			warn.mockRestore();
		}
	});

	test("a non-operator callback tap in an operator group is acked 'operator only'", async () => {
		const configRef = { current: baseConfig };
		const gate = accessGate(configRef, testGuestStore());
		let reached = 0;
		const next = async (): Promise<void> => {
			reached++;
		};
		const tap = {
			from: { id: 9 },
			chat: { id: -50, type: "group" },
			update: { callback_query: { id: "cb-9" } },
			api,
		};
		const answer = spyOn(api, "answerCallbackQuery");
		await gate(tap, next);
		expect(reached).toBe(0);
		expect(answer).toHaveBeenCalledWith("cb-9", { text: "operator only" });
		await gate({ ...tap, chat: { id: 9, type: "private" } }, next);
		expect(answer).toHaveBeenCalledTimes(2);
		expect(reached).toBe(0);
		answer.mockRestore();
		await gate({ ...tap, from: { id: 1 } }, next);
		expect(reached).toBe(1);
	});

	test("the guest block is the sandbox switch — an approved DM refuses without it, toggles live", async () => {
		const configRef: { current: Config } = {
			current: { ...baseConfig, guest: { outputChars: 3500 } },
		};
		const gate = accessGate(configRef, testGuestStore());
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api });
		let reached = 0;
		const next = async (): Promise<void> => {
			reached++;
		};
		const send = spyOn(api, "sendMessage");
		try {
			await gate(dm(2), next);
			expect(reached).toBe(1);
			configRef.current = { ...baseConfig };
			await gate(dm(2), next);
			expect(reached).toBe(1);
			expect(send).toHaveBeenCalledWith(2, guestRefusalText(2), {}, expect.any(AbortSignal));
			await gate(dm(1), next);
			expect(reached).toBe(2);
			configRef.current = { ...baseConfig, guest: { outputChars: 3500 } };
			await gate(dm(2), next);
			expect(reached).toBe(3);
		} finally {
			send.mockRestore();
		}
	});

	// Refusal sends ride a detached promise — a wedged send must not
	// stall intake or the gate.
	test("a held refusal send never blocks the gate or an operator's next", async () => {
		const configRef: { current: Config } = { current: { ...baseConfig } };
		const gate = accessGate(configRef, testGuestStore(), { refusalTimeoutMs: 60_000 });
		const release = Promise.withResolvers<void>();
		const calls: number[] = [];
		const heldApi = {
			sendMessage: (async (id: number) => {
				calls.push(id);
				await release.promise;
				return { message_id: 1 };
			}) as unknown as Api["sendMessage"],
		} as unknown as Api;
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api: heldApi });
		let reached = 0;
		const next = async (): Promise<void> => {
			reached++;
		};
		await gate(dm(9), next);
		expect(reached).toBe(0);
		await Bun.sleep(0);
		expect(calls).toEqual([9]);
		await gate(dm(1), next);
		expect(reached).toBe(1);
		release.resolve();
		await Bun.sleep(0);
		await gate(dm(10), next);
		await Bun.sleep(0);
		expect(calls).toEqual([9, 10]);
	});

	test("refusal sends are bounded at 8 pending and deduped per user — overload drops, never queues", async () => {
		const configRef: { current: Config } = { current: { ...baseConfig } };
		const gate = accessGate(configRef, testGuestStore(), { refusalTimeoutMs: 60_000 });
		const release = Promise.withResolvers<void>();
		const calls: number[] = [];
		const heldApi = {
			sendMessage: (async (id: number) => {
				calls.push(id);
				await release.promise;
				return { message_id: 1 };
			}) as unknown as Api["sendMessage"],
		} as unknown as Api;
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api: heldApi });
		const next = async (): Promise<void> => {};
		for (let id = 100; id < 200; id++) await gate(dm(id), next);
		await Bun.sleep(0);
		expect(calls).toHaveLength(8);
		await gate(dm(100), next);
		await Bun.sleep(0);
		expect(calls).toHaveLength(8);
		expect(calls.filter((id) => id === 100)).toHaveLength(1);
		release.resolve();
		await Bun.sleep(0);
		await gate(dm(300), next);
		await Bun.sleep(0);
		expect(calls).toHaveLength(9);
	});

	test("the refusal timeout aborts a wedged send and the settled slot frees", async () => {
		const configRef: { current: Config } = { current: { ...baseConfig } };
		const gate = accessGate(configRef, testGuestStore(), { refusalTimeoutMs: 30 });
		const signals: AbortSignal[] = [];
		const wedgedApi = {
			sendMessage: (async (_id: number, _text: string, _other: unknown, signal: AbortSignal) => {
				signals.push(signal);
				return await new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("send aborted")));
				});
			}) as unknown as Api["sendMessage"],
		} as unknown as Api;
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api: wedgedApi });
		const next = async (): Promise<void> => {};
		await gate(dm(9), next);
		await Bun.sleep(0);
		expect(signals).toHaveLength(1);
		await Bun.sleep(60);
		expect(signals[0]!.aborted).toBe(true);
		await gate(dm(10), next);
		await Bun.sleep(0);
		expect(signals).toHaveLength(2);
		await Bun.sleep(60); // drain the second send's abort timer
	});

	test("a failed refusal send releases its slot without rejecting the gate", async () => {
		const configRef: { current: Config } = { current: { ...baseConfig } };
		const gate = accessGate(configRef, testGuestStore(), { refusalTimeoutMs: 60_000 });
		const calls: number[] = [];
		const failingApi = {
			sendMessage: (async (id: number) => {
				calls.push(id);
				throw new Error("Telegram 500");
			}) as unknown as Api["sendMessage"],
		} as unknown as Api;
		const dm = (id: number) => ({ from: { id }, chat: { id, type: "private" }, api: failingApi });
		let reached = 0;
		const next = async (): Promise<void> => {
			reached++;
		};
		await gate(dm(9), next);
		await Bun.sleep(0);
		expect(calls).toEqual([9]);
		await gate(dm(1), next);
		expect(reached).toBe(1);
		await gate(dm(10), next);
		await Bun.sleep(0);
		expect(calls).toEqual([9, 10]);
	});
});

describe("applyCommands", () => {
	test("registers exactly the handled command set", async () => {
		const calls: unknown[] = [];
		const api = {
			setMyCommands: (cmds: unknown, options?: unknown) => {
				calls.push({ cmds, options });
				return Promise.resolve(true);
			},
		} as unknown as Api;

		applyCommands(api);
		await Promise.resolve();

		expect(calls).toEqual([
			{ cmds: [...COMMANDS], options: undefined },
			{ cmds: [...DM_COMMANDS], options: { scope: { type: "all_private_chats" } } },
		]);
	});
});

describe("conversationAddress", () => {
	// DM topics are retired — a thread id on a private message is ignored.
	test("private chat with thread id is the rolling dm lane", () => {
		expect(
			conversationAddress({ chat: { id: 42, type: "private" }, message_thread_id: 7 }),
		).toEqual({ kind: "dm", chatId: 42 });
	});

	test("forum supergroup topic", () => {
		expect(
			conversationAddress({
				chat: { id: -100, type: "supergroup" },
				message_thread_id: 7,
				is_topic_message: true,
			}),
		).toEqual({ kind: "topic", chatId: -100, threadId: 7 });
	});

	test("comment thread in a plain group stays bare-chat", () => {
		expect(
			conversationAddress({
				chat: { id: -100, type: "supergroup" },
				message_thread_id: 7,
			}),
		).toEqual({ kind: "dm", chatId: -100 });
	});

	test("plain private message is the dm lane", () => {
		expect(conversationAddress({ chat: { id: 42, type: "private" } })).toEqual({
			kind: "dm",
			chatId: 42,
		});
	});
});

describe("applyMenuButton", () => {
	test("publicUrl maps to a web_app button; unset resets to default", async () => {
		const calls: unknown[] = [];
		const api = {
			setChatMenuButton: (opts: unknown) => {
				calls.push(opts);
				return Promise.resolve(true);
			},
		} as unknown as Api;

		applyMenuButton(api, "https://goblin.example.ts.net");
		applyMenuButton(api, undefined);
		await Promise.resolve();

		expect(calls).toEqual([
			{
				menu_button: {
					type: "web_app",
					text: "Settings",
					web_app: { url: "https://goblin.example.ts.net/t/settings" },
				},
			},
			{ menu_button: { type: "default" } },
		]);
	});
});

import type { Message as GoblinMessage } from "../message.ts";
import type { Message } from "grammy/types";
import type { AuthStore } from "../auth.ts";
import { type ConversationStore, openStore } from "../conversation.ts";
import { log } from "../log.ts";
import type { Runtime } from "../runtime.ts";
import type { TurnSink } from "../turn/sink.ts";
import { CoalescingBuffer } from "./buffer.ts";
import { TelegramTimeoutError } from "./deadline.ts";
import { type InboxPayload, openTelegramInbox } from "./inbox.ts";
import { flushConversation } from "./flush.ts";
import {
	type BufferedItem,
	handleEditedMessage,
	handleMessage,
	handleMessageDurably,
	InboxRecordError,
	type IntakeEnv,
	replayInbox,
} from "./intake.ts";
import { openPings, type PingStore } from "./pings.ts";

function tgMsg(p: Record<string, unknown>): Message {
	return { date: 0, ...p } as unknown as Message;
}

const nullSink: TurnSink = {
	delivery: "headless",
	onTextDelta: () => {},
	onReasoningDelta: () => {},
	onToolCall: () => {},
	onDone: () => {},
};

interface RouterHarness {
	env: IntakeEnv;
	pushed: Array<{
		conv: string;
		parts: GoblinMessage["parts"];
		replyTo: number | undefined;
		updateId: number;
	}>;
	apiCalls: Array<{ method: string; text?: string; chat?: unknown; opts?: SendOpts }>;
	stopped: string[];
	store: ConversationStore;
	pings: PingStore;
	bellConvs: string[];
}

type SendOpts = {
	disable_notification?: boolean;
	message_thread_id?: number;
	reply_parameters?: { message_id: number };
};

function routerHarness(config: Config = baseConfig): RouterHarness {
	const store = openStore(tmpDb("goblin-intake-"));
	const pushed: RouterHarness["pushed"] = [];
	const apiCalls: RouterHarness["apiCalls"] = [];
	const stopped: string[] = [];
	const pings = openPings(store.db);
	const guestStore = openGuestStore(store.db);
	const bellConvs: string[] = [];
	const api = {
		getFile: (_id: string) => Promise.reject(new Error("file api down")),
		sendMessage: (chat: unknown, text: string, opts?: SendOpts) => {
			apiCalls.push({
				method: "sendMessage",
				text,
				chat,
				...(opts !== undefined ? { opts } : {}),
			});
			return Promise.resolve({ message_id: apiCalls.length });
		},
		editMessageText: (_c: unknown, _m: unknown, text: string) => {
			apiCalls.push({ method: "editMessageText", text });
			return Promise.resolve(true);
		},
		editForumTopic: () => Promise.resolve(true),
		sendChatAction: () => Promise.resolve(true),
		sendRichMessage: (_c: unknown, rm: { markdown: string }) => {
			apiCalls.push({ method: "sendRichMessage", text: rm.markdown });
			return Promise.resolve({ message_id: apiCalls.length });
		},
		sendVoice: () => Promise.resolve({ message_id: 1 }),
	} as unknown as IntakeEnv["api"];
	const buffer = {
		hold: () => () => {},
		push: (
			conv: string,
			item: { parts: GoblinMessage["parts"]; replyTo: number | undefined; updateId: number },
		) => {
			pushed.push({ conv, parts: item.parts, replyTo: item.replyTo, updateId: item.updateId });
		},
	} as unknown as IntakeEnv["buffer"];
	const env: IntakeEnv = {
		deps: {
			configRef: { current: config, ttsDown: false },
			auth: {} as unknown as AuthStore,
			store,
			runtime: {
				hasActiveTurn: () => false,
				submitPersisted: () => {},
				busy: () => false,
				stop: (id: string) => {
					stopped.push(id);
					return { stopped: true, settled: Promise.resolve(), reviewsCancelled: 0 };
				},
				fence: <T>(work: (bump: Bump) => T) =>
					runFence(store, work, (id) => {
						stopped.push(id);
						return { stopped: true, settled: Promise.resolve(), reviewsCancelled: 0 };
					}),
			} as unknown as Runtime,
			titleFor: () => Promise.resolve(null),
			transcribe: () => Promise.resolve(null),
			synthesize: () => Promise.resolve([]),
		},
		api,
		apiRoot: undefined,
		token: "t",
		botUsername: "goblin",
		botUserId: 42,
		titleAttempts: new Set<string>(),
		buffer,
		intake: new Map<string, Promise<void>>(),
		inbox: openTelegramInbox(store.db),
		pings,
		guestStore,
		bell: (conv) => {
			bellConvs.push(conv.id);
			return nullSink;
		},
	};
	return { env, pushed, apiCalls, stopped, store, pings, bellConvs };
}

function handleTestMessage(env: IntakeEnv, msg: Message): void {
	handleMessage(env, msg, msg.message_id);
}

let nextFlushUpdate = 100;
function flushTest(
	env: IntakeEnv,
	convId: string,
	items: Array<{
		parts: GoblinMessage["parts"];
		replyTo?: number;
		chatId?: number;
		quoted?: { messageId: number; text: string };
	}>,
): void | Promise<void> {
	const buffered = items.map((item) => {
		const updateId = nextFlushUpdate++;
		env.inbox.record(updateId, {
			conversationId: convId,
			chatId: item.chatId ?? -100,
			messageId: updateId,
			text: "",
			media: null,
			mediaError: null,
		});
		// Mirrors enqueuePersisted's slot bookkeeping (inert — fixtures
		// never take the edited_message amend path).
		const textIndex = item.parts.findIndex(
			(p) => p.type === "text" && !p.text.startsWith("[replying to:"),
		);
		return {
			parts: item.parts,
			replyTo: item.replyTo,
			updateId,
			chatId: item.chatId ?? -100,
			...(item.quoted !== undefined ? { quoted: item.quoted } : {}),
			textIndex: Math.max(0, textIndex),
			hasText: textIndex >= 0,
		};
	});
	return flushConversation(env, convId, buffered);
}

describe("handleMessage", () => {
	test("an allowed user's /memory on cannot un-exclude the guest lane", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		h.env.deps.runtime.submitPersisted = () => true;
		await flushTest(h.env, "dm:2", [{ parts: [{ type: "text", text: "hi" }], chatId: 2 }]);
		const lane = h.store.currentDm(2)!;
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 1,
				chat: { id: 2, type: "private" },
				from: { id: 2, is_bot: false, first_name: "guest" },
				text: "/memory on",
			}),
		);
		await Promise.resolve();
		expect(h.store.get(lane.id)?.persona).toBe("guest");
		expect(h.store.get(lane.id)?.memoryExcluded).toBe(true);
		expect(h.apiCalls.some((c) => c.text === "This command is only available to operators.")).toBe(
			true,
		);
		h.store.close();
	});

	test("a batch buffered while the sender was demoted to stranger drops — no turn lands", async () => {
		const h = routerHarness();
		const submitted: string[] = [];
		h.env.deps.runtime.submitPersisted = (conv) => {
			submitted.push(conv.id);
			return true;
		};
		// The demotion lands while the burst coalesces — flush rechecks
		// class, never trusting intake-time truth.
		h.env.deps.configRef.current = { ...baseConfig, allowedUsers: [] };
		await flushTest(h.env, "dm:2", [{ parts: [{ type: "text", text: "hello" }], chatId: 2 }]);
		expect(submitted).toEqual([]);
		expect(h.store.currentDm(2)).toBeNull();
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			guestRefusalText(2),
		]);
		// Tombstoned, not pending — boot replay doesn't retry the drop.
		expect(h.env.inbox.pending().filter((e) => e.payload.conversationId === "dm:2")).toEqual([]);
	});

	test("a commit that skips the append errors the chat instead of submitting a seq-less turn", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		const submitted: string[] = [];
		h.env.deps.runtime.submitPersisted = (conv) => {
			submitted.push(conv.id);
			return true;
		};
		// Fault injection: the inbox contract runs the append inside
		// commitBatch's transaction or throws. Break that — commit the
		// batch without appending — and the flush must fail loud, never
		// submit a turn whose message has no event identity.
		const realCommit = h.env.inbox.commitBatch.bind(h.env.inbox);
		h.env.inbox.commitBatch = (updateIds, conversationId, _append) =>
			realCommit(updateIds, conversationId, () => {});
		await flushTest(h.env, "dm:2", [{ parts: [{ type: "text", text: "hi" }], chatId: 2 }]);
		// The error reply rides the async delivery chain — drain it.
		for (let i = 0; i < 10; i++) await Promise.resolve();
		await new Promise<void>((r) => process.nextTick(r));
		expect(submitted).toEqual([]);
		expect(
			h.apiCalls.some((c) => (c.text ?? "").includes("inbox commit did not append the turn input")),
		).toBe(true);
		h.store.close();
	});

	test("a promotion to operator clears the guest lane's class-forced exclusion", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		h.env.deps.runtime.submitPersisted = () => true;
		await flushTest(h.env, "dm:2", [{ parts: [{ type: "text", text: "hi" }], chatId: 2 }]);
		const lane = h.store.currentDm(2)!;
		expect(h.store.get(lane.id)?.persona).toBe("guest");
		expect(h.store.get(lane.id)?.memoryExcluded).toBe(true);
		h.env.deps.configRef.current = { ...baseConfig, operators: [1, 2] };
		await flushTest(h.env, "dm:2", [{ parts: [{ type: "text", text: "now" }], chatId: 2 }]);
		expect(h.store.get(lane.id)?.persona).toBe("personal");
		expect(h.store.get(lane.id)?.memoryExcluded).toBe(false);
		h.store.close();
	});

	test("a demotion landing mid-follow-up-check still drops the batch at commit", async () => {
		const h = routerHarness({
			...baseConfig,
			guest: { outputChars: 3500 },
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		// An answered exchange seeds — without one the burst never
		// reaches the check.
		const old = h.store.rollDm(2, "/w");
		h.store.append(old.id, [
			{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
			{ id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
		]);
		let entered: () => void = () => {};
		let release: () => void = () => {};
		const checking = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.deps.followUpGate = () => ({
			async decide() {
				entered();
				await held;
				return { answers: { follow_up: 0.01 }, inputTokens: 1, cost: 0 };
			},
		});
		let submits = 0;
		h.env.deps.runtime.submitPersisted = () => {
			submits++;
			return true;
		};
		const flushing = flushTest(h.env, "dm:2", [
			{ parts: [{ type: "text", text: "hello" }], chatId: 2 },
		]);
		await checking;
		// The save lands inside the check's await — the last class read
		// before admission must win over routing's earlier one.
		h.env.deps.configRef.current = {
			...baseConfig,
			allowedUsers: [],
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		};
		release();
		await flushing;
		expect(submits).toBe(0);
		expect(
			h.apiCalls.some((c) => c.method === "sendMessage" && c.text === guestRefusalText(2)),
		).toBe(true);
		expect(h.env.inbox.pending().filter((e) => e.payload.conversationId === "dm:2")).toEqual([]);
		h.store.close();
	});

	test("a stranger's command is refused without minting a conversation", async () => {
		const h = routerHarness();
		// handleMessage sits behind the access gate in production — the
		// class check must still precede routing when invoked directly.
		handleTestMessage(
			h.env,
			tgMsg({ message_id: 5, chat: { id: 9, type: "private" }, text: "/stop" }),
		);
		await Promise.resolve();
		expect(h.store.currentDm(9)).toBeNull();
		expect(h.stopped).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			guestRefusalText(9),
		]);
		h.store.close();
	});

	test("a settings command without media is consumed — nothing reaches the buffer", () => {
		// tts must be on or /voice toggles nothing visible.
		const h = routerHarness({
			...baseConfig,
			tts: { kind: "edge", voice: "en-US-AriaNeural" },
		});
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 1,
				chat: { id: 1, type: "private" },
				from: { id: 1, is_bot: false, first_name: "op" },
				text: "/voice",
			}),
		);
		expect(h.pushed).toEqual([]);
		expect(h.env.intake.size).toBe(0);
		const conv = h.store.get(h.store.currentDm(1)!.id)!;
		expect(conv.id).toBe("dm:1:1");
		expect(conv.voice).toBe(true);
		expect(conv.epoch).toBe(0);
	});

	test("a caption that looks like a command must not eat its media", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 2,
				chat: { id: 1, type: "private" },
				photo: [{ file_id: "f1", file_unique_id: "u1", width: 8, height: 8 }],
				caption: "/stop",
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.stopped).toEqual([]);
		expect(h.pushed).toHaveLength(1);
		expect(h.pushed[0]!.replyTo).toBe(2);
		expect(h.pushed[0]!.parts[0]).toEqual({ type: "text", text: "/stop" });
		expect(JSON.stringify(h.pushed[0]!.parts[1])).toContain("[attachment failed to download:");
	});

	test("malformed photo metadata becomes a failed attachment, not a dropped update", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 3,
				chat: { id: 1, type: "private" },
				photo: [null],
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.pushed).toHaveLength(1);
		expect(h.pushed[0]!.parts[0]?.type).toBe("text");
		expect((h.pushed[0]!.parts[0] as { text: string }).text).toContain(
			"[attachment failed to download:",
		);
		h.store.close();
	});

	test("a voice note whose intake transcription throws keeps the attachment and names the failure", async () => {
		const home = useHome("goblin-voice-");
		const src = join(home, "voice-src.ogg");
		writeFileSync(src, "oggdata");
		const h = routerHarness();
		h.env.api.getFile = async () => ({ file_path: src }) as never;
		h.env.deps.transcribe = () => Promise.reject(new Error(`auth.jsonl: no secret named "mimo"`));
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 7,
				chat: { id: 1, type: "private" },
				voice: { file_id: "f", file_unique_id: "u", duration: 3 },
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.pushed).toHaveLength(1);
		const part = h.pushed[0]!.parts[0]!;
		expect(part.type).toBe("data-attachment");
		const data = (part as { data: Record<string, unknown> }).data;
		// transcript stays absent — a key the model could mistake for
		// silence.
		expect(data.transcriptionError).toBe(`auth.jsonl: no secret named "mimo"`);
		expect(data.speech).toBe(true);
		expect(data.transcript).toBeUndefined();
		// The operator hears about it too — a one-line note names the
		// failure rather than leaving the voice note silently untranscribed.
		expect(
			h.apiCalls.some(
				(c) =>
					c.method === "sendMessage" &&
					c.text === `⚠️ Couldn't transcribe this voice note: auth.jsonl: no secret named "mimo"`,
			),
		).toBe(true);
		h.store.close();
	});

	test("malformed document metadata is journaled as a failed attachment, not a boot loop", async () => {
		const h = routerHarness();
		handleMessage(
			h.env,
			tgMsg({
				message_id: 33,
				chat: { id: 1, type: "private" },
				document: { file_id: "f", file_unique_id: null },
			}),
			330,
		);
		expect(h.env.inbox.pending()[0]!.payload.media).toBeNull();
		expect(h.env.inbox.pending()[0]!.payload.mediaError).not.toBeNull();
		await h.env.intake.get("dm:1");
		expect(h.pushed[0]!.parts).toEqual([
			{ type: "text", text: expect.stringContaining("[attachment failed to download:") },
		]);
		h.store.close();
	});

	test("a message with neither text nor media is dropped", () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({ message_id: 3, chat: { id: 1, type: "private" }, new_chat_title: "x" }),
		);
		expect(h.pushed).toEqual([]);
		expect(h.env.intake.size).toBe(0);
		expect(h.apiCalls.filter((c) => c.method === "sendMessage")).toEqual([]);
		h.store.close();
	});

	test("an unhandled media kind leaves a visible, silent note instead of a debug vanish", () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 4,
				chat: { id: 1, type: "private" },
				location: { latitude: 52.5, longitude: 13.4 },
			}),
		);
		expect(h.pushed).toEqual([]);
		expect(h.env.intake.size).toBe(0);
		const note = h.apiCalls.find((c) => c.method === "sendMessage");
		expect(note?.text).toContain("I can't read a location yet");
		expect(note?.opts?.disable_notification).toBe(true);
		h.store.close();
	});

	test("a command failure is answered, not promoted to InboxRecordError", async () => {
		const h = routerHarness();
		h.env.deps.runtime = {
			stop: () => {
				throw new Error("runtime wedged");
			},
		} as unknown as Runtime;
		// Commands are never inbox-recorded — a throw inside one is
		// operator-facing (logged and replied), not the fatal intake class.
		expect(() =>
			handleMessageDurably(
				h.env,
				tgMsg({ message_id: 9, chat: { id: 1, type: "private" }, text: "/stop" }),
				900,
			),
		).not.toThrow();
		await Promise.resolve();
		expect(h.pushed).toEqual([]);
		expect(h.env.inbox.pending()).toEqual([]);
		expect(
			h.apiCalls.some(
				(c) => c.method === "sendMessage" && c.text?.includes("command failed: runtime wedged"),
			),
		).toBe(true);
		h.store.close();
	});

	test("the command-failure reply is bounded by the send budget, not grammy's 500s", async () => {
		const h = routerHarness();
		h.env.deps.runtime = {
			stop: () => {
				throw new Error("runtime wedged");
			},
		} as unknown as Runtime;
		// The failure reply wedges mid-send — it must still fail at the
		// 30s send budget every sibling send uses.
		(
			h.env.api as unknown as { sendMessage: (chat: number, text: string) => Promise<never> }
		).sendMessage = (chat, text) => {
			h.apiCalls.push({ method: "sendMessage", text, chat });
			return new Promise(() => {});
		};
		const warn = spyOn(log, "warn");
		jest.useFakeTimers();
		try {
			expect(() =>
				handleMessageDurably(
					h.env,
					tgMsg({ message_id: 11, chat: { id: 1, type: "private" }, text: "/stop" }),
					901,
				),
			).not.toThrow();
			// Flush the async intake chain to the command-failure catch.
			for (let i = 0; i < 10; i++) await Promise.resolve();
			jest.advanceTimersByTime(30_000);
			await new Promise<void>((r) => process.nextTick(r));
			const call = warn.mock.calls.find(([msg]) => msg === "command failure reply failed");
			expect(call).toBeDefined();
			const err = call![1];
			expect(err).toBeInstanceOf(TelegramTimeoutError);
			expect((err as TelegramTimeoutError).label).toBe("sendMessage (command reply)");
		} finally {
			jest.useRealTimers();
			warn.mockRestore();
		}
		h.store.close();
	});

	test("an unmatched /word is refused, never a normal message", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({ message_id: 4, chat: { id: 1, type: "private" }, text: "/notacommand" }),
		);
		expect(h.apiCalls).toEqual([
			{
				method: "sendMessage",
				text: "Unknown command /notacommand. Type / to see the commands.",
				chat: 1,
				opts: { disable_notification: true },
			},
		]);
		expect(h.pushed).toEqual([]);
		expect(h.env.inbox.pending()).toEqual([]);
	});

	test("the first buffered update of a lane pings typing once per buffer", async () => {
		const h = routerHarness();
		let bucketIsNew = true;
		h.env.buffer = {
			hold: () => () => {},
			push: () => {
				const first = bucketIsNew;
				bucketIsNew = false;
				return first;
			},
		} as unknown as IntakeEnv["buffer"];
		const actions: { chat: unknown; thread?: number }[] = [];
		const orig = h.env.api.sendChatAction;
		h.env.api.sendChatAction = ((
			chat: unknown,
			_action: string,
			opts?: { message_thread_id?: number },
		) => {
			actions.push({
				chat,
				...(opts?.message_thread_id !== undefined
					? { thread: opts.message_thread_id }
					: {}),
			});
			return orig(chat as number, _action as never, opts as never);
		}) as never;
		const dmMsg = (id: number) =>
			tgMsg({
				message_id: id,
				chat: { id: 1, type: "private" },
				from: { id: 1, is_bot: false, first_name: "op" },
				text: "hi",
			});
		handleTestMessage(h.env, dmMsg(10));
		await h.env.intake.get("dm:1");
		expect(actions).toEqual([{ chat: 1 }]);
		// Same buffer — the burst keeps coalescing, no re-ping.
		handleTestMessage(h.env, dmMsg(11));
		await h.env.intake.get("dm:1");
		expect(actions).toHaveLength(1);
		// A flushed buffer starts a new bucket — the ack fires again,
		// scoped to the topic the message was typed in.
		bucketIsNew = true;
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 12,
				chat: { id: -100, type: "supergroup" },
				from: { id: 1, is_bot: false, first_name: "op" },
				message_thread_id: 5,
				is_topic_message: true,
				text: "topic hi",
			}),
		);
		await h.env.intake.get("topic:-100:5");
		expect(actions).toEqual([{ chat: 1 }, { chat: -100, thread: 5 }]);
		h.store.close();
	});
});

// /voice /memory /forget /compact are refused by sender at the
// parsed-command boundary — before navigation, routing, conversation
// creation, or journaling. Approval buys sandbox chat, not command
// authority.
describe("replies in a plain group", () => {
	test("a reply to the message that started a comment thread keeps its words", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 9,
				chat: { id: -100, type: "supergroup" },
				from: { id: 1 },
				message_thread_id: 5,
				reply_to_message: { message_id: 5, text: "ship it on Friday" },
				text: "not Friday",
			}),
		);
		await h.env.intake.get("dm:-100");
		expect(h.env.inbox.pending()[0]?.payload.quoted).toEqual({ messageId: 5, text: "ship it on Friday" });
		h.store.close();
	});
});

describe("rich messages", () => {
	const rich = {
		blocks: [
			{
				type: "details",
				summary: "Thinking",
				blocks: [{ type: "paragraph", text: "private reasoning" }],
			},
			{ type: "heading", size: 2, text: "Two trains" },
			{
				type: "list",
				items: [
					{ label: "1.", blocks: [{ type: "paragraph", text: { type: "bold", text: "07:10" } }] },
					{ label: "2.", blocks: [{ type: "paragraph", text: ["at ", "09:40"] }] },
				],
			},
		],
	};

	test("a reply to a rich Goblin reply quotes its words", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 5,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				text: "the second one",
				reply_to_message: { message_id: 4, rich_message: rich },
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.pushed[0]!.parts).toEqual([
			{ type: "text", text: '[replying to: "Two trains\n1. 07:10\n2. at 09:40"]' },
			{ type: "text", text: "the second one" },
		]);
		h.store.close();
	});

	test("a very long quoted message is cut between characters", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 5,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				text: "this one",
				reply_to_message: { message_id: 4, text: `${"a".repeat(QUOTED_TEXT_LIMIT - 1)}\u{1f600}tail` },
			}),
		);
		await h.env.intake.get("dm:1");
		const [quote] = h.pushed[0]!.parts;
		expect(quote?.type === "text" && quote.text.isWellFormed()).toBe(true);
		h.store.close();
	});

	test("a forwarded rich message keeps its words", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 6,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				forward_origin: { type: "hidden_user", sender_user_name: "Sam", date: 0 },
				rich_message: rich,
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.pushed[0]!.parts).toEqual([
			{
				type: "text",
				text: `[Forwarded from Sam at ${localTime("1970-01-01T00:00:00.000Z")}]\nTwo trains\n1. 07:10\n2. at 09:40`,
			},
		]);
		h.store.close();
	});
});

describe("operator-only command gate", () => {
	const REFUSAL = "This command is only available to operators.";
	const MEM_BLOCK = memoryConfigSchema.parse({
		baseUrl: "http://127.0.0.1:1",
		bankId: "g",
		recallTimeoutMs: 500,
		maxTokens: 256,
		budget: "low" as const,
	});
	const guestChat = { id: 2, type: "private" } as const;
	const guestMsg = (text: string, updateId: number): Message =>
		tgMsg({
			message_id: updateId,
			chat: guestChat,
			from: { id: 2, is_bot: false, first_name: "f" },
			text,
		});

	// Remote and queue boundaries as counters — the proof a refused
	// command never reached recall, delete, or the outbox. The client
	// is a real HindsightClient (its derived target must satisfy the
	// queue's validation) with the remote verbs wrapped; the queue
	// delegates to the real one so an admitted command still behaves.
	function countingMemory(store: ConversationStore): {
		memory: CommandMemoryDeps;
		calls: string[];
	} {
		const calls: string[] = [];
		const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
		client.recall = (() => {
			calls.push("client.recall");
			return Promise.resolve([]);
		}) as unknown as typeof client.recall;
		client.deleteDocument = (() => {
			calls.push("client.deleteDocument");
			return Promise.resolve();
		}) as unknown as typeof client.deleteDocument;
		client.operation = (() => {
			calls.push("client.operation");
			return Promise.resolve(null);
		}) as unknown as typeof client.operation;
		const queue = new Proxy(store.memoryQueue, {
			get(target, prop, recv) {
				const v = Reflect.get(target, prop, recv);
				if (typeof v !== "function") return v;
				return (...args: unknown[]) => {
					calls.push(`queue.${String(prop)}`);
					return (v as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		});
		return {
			calls,
			memory: {
				client,
				contexts: store.memoryContexts,
				queue,
				withWorkerPaused: <T>(fn: () => Promise<T>): Promise<T> => {
					calls.push("withWorkerPaused");
					return fn();
				},
				lastRecallOk: () => null,
				lastRecallAt: () => null,
			},
		};
	}

	test("an approved user's /memory, /forget, /voice, /compact refuse — fixed reply, nothing created", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 }, memory: MEM_BLOCK });
		const { memory, calls } = countingMemory(h.store);
		h.env.deps.memory = memory;
		for (const [i, text] of [
			"/memory",
			"/forget private",
			"/forget delete 1",
			"/voice on",
			"/compact",
		].entries()) {
			handleMessage(h.env, guestMsg(text, 20 + i), 20 + i);
		}
		await Promise.all([...h.env.intake.values()]);
		await Promise.resolve();
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			REFUSAL,
		]);
		expect(h.store.currentDm(2)).toBeNull();
		expect(h.env.inbox.pending()).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.stopped).toEqual([]);
		expect(calls).toEqual([]);
		h.store.close();
	});

	test("an approved user's /skill refuses — bare, by name, by URL, bot-addressed", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		const fetching = spyOn(globalThis, "fetch").mockImplementation((() =>
			Promise.reject(new Error("skill fetch must not run"))) as unknown as typeof fetch);
		const submitted: string[] = [];
		h.env.deps.runtime.submitPersisted = (conv) => {
			submitted.push(conv.id);
			return true;
		};
		try {
			for (const [i, text] of [
				"/skill",
				"/skill demo",
				"/skill https://github.com/o/r/tree/main/skills/x",
				"/skill@goblin demo",
			].entries()) {
				handleMessage(h.env, guestMsg(text, 70 + i), 70 + i);
				// The refusal latch coalesces while a send is pending — let
				// it settle so every refused variant is counted, not merged.
				await Bun.sleep(0);
			}
		} finally {
			fetching.mockRestore();
		}
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			REFUSAL,
			REFUSAL,
			REFUSAL,
			REFUSAL,
		]);
		expect(h.store.currentDm(2)).toBeNull();
		expect(h.env.inbox.pending()).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(submitted).toEqual([]);
		expect(fetching).not.toHaveBeenCalled();
		h.store.close();
	});

	test("privileged command refusals deduplicate one sender and cap actual unresolved sends", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		const gate = Promise.withResolvers<{ message_id: number }>();
		let sends = 0;
		h.env.api.sendMessage = (() => {
			sends++;
			return gate.promise;
		}) as unknown as typeof h.env.api.sendMessage;
		for (let i = 0; i < 100; i++) handleMessage(h.env, guestMsg("/voice", 1000 + i), 1000 + i);
		await Promise.resolve();
		expect(sends).toBe(1);
		for (let i = 0; i < 100; i++) {
			handleMessage(
				h.env,
				tgMsg({
					message_id: 2000 + i,
					chat: guestChat,
					from: { id: i + 10, is_bot: false, first_name: "guest" },
					text: "/voice",
				}),
				2000 + i,
			);
		}
		await Promise.resolve();
		expect(sends).toBe(8);
		gate.resolve({ message_id: 1 });
		await gate.promise;
		h.store.close();
	});

	test("the operator's own privileged command still routes and runs", async () => {
		const h = routerHarness({ ...baseConfig, memory: MEM_BLOCK });
		const { memory, calls } = countingMemory(h.store);
		h.env.deps.memory = memory;
		handleMessage(
			h.env,
			tgMsg({
				message_id: 30,
				chat: { id: 1, type: "private" },
				from: { id: 1, is_bot: false, first_name: "op" },
				text: "/memory",
			}),
			30,
		);
		await waitUntil(() => h.apiCalls.length === 2, "the marker and the reply are sent", 2_000);
		expect(h.store.currentDm(1)?.id).toBe("dm:1:1");
		const replies = h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text);
		expect(replies.at(-1)).toContain("memory:");
		expect(replies).not.toContain(REFUSAL);
		expect(calls).toContain("queue.counts");
		h.store.close();
	});

	test("a guest's /voice@goblin is refused; /memory@otherbot is not ours — dropped silently", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 }, memory: MEM_BLOCK });
		const { memory, calls } = countingMemory(h.store);
		h.env.deps.memory = memory;
		handleMessage(h.env, guestMsg("/voice@goblin", 40), 40);
		handleMessage(h.env, guestMsg("/memory@otherbot", 41), 41);
		await Promise.resolve();
		expect(h.apiCalls.map((c) => c.text)).toEqual([REFUSAL]);
		expect(h.store.currentDm(2)).toBeNull();
		expect(h.env.inbox.pending()).toEqual([]);
		expect(calls).toEqual([]);
		h.store.close();
	});

	test("a senderless update is not an operator — the privileged command refuses", async () => {
		const h = routerHarness();
		handleMessage(
			h.env,
			tgMsg({ message_id: 50, chat: { id: 1, type: "private" }, text: "/memory" }),
			50,
		);
		await Promise.resolve();
		expect(h.apiCalls.map((c) => c.text)).toEqual([REFUSAL]);
		expect(h.store.currentDm(1)).toBeNull();
		h.store.close();
	});

	test("an operator's /skill in a shared topic turns with the audience note and real delivery", async () => {
		const home = useHome("goblin-skillgate-");
		mkdirSync(join(home, "state"), { recursive: true });
		mkdirSync(join(home, "workspace/skills/demo"), { recursive: true });
		writeFileSync(
			join(home, "workspace/skills/demo/SKILL.md"),
			"---\nname: demo\ndescription: d\n---\nbody",
		);
		const h = routerHarness();
		const submitted: Array<{ conv: string; sink: TurnSink }> = [];
		h.env.deps.runtime.submitPersisted = (c: { id: string }, _m: unknown, s: TurnSink) => {
			submitted.push({ conv: c.id, sink: s });
			return true;
		};
		await handleMessage(
			h.env,
			tgMsg({
				message_id: 80,
				chat: { id: -100, type: "supergroup" },
				from: { id: 1, is_bot: false, first_name: "op" },
				text: "/skill demo",
				message_thread_id: 7,
				is_topic_message: true,
			}),
			80,
		);
		await Bun.sleep(10);
		const conv = h.store.get("topic:-100:7")!;
		const durable = h.store.history(conv.id).at(-1)!.parts;
		expect((durable[0] as { text: string }).text).toBe(SHARED_CHAT_NOTE);
		expect((durable[1] as { type: string }).type).toBe("data-skill");
		expect(submitted).toHaveLength(1);
		// The sink the skill door built is the real conversation sink —
		// it delivers into the topic, not a stub.
		submitted[0]!.sink.onTextDelta("answer text");
		await submitted[0]!.sink.onDone({ kind: "completed" });
		expect(
			h.apiCalls.some(
				(c) =>
					c.method === "sendMessage" &&
					c.chat === -100 &&
					c.opts?.message_thread_id === 7 &&
					c.text === "answer text",
			),
		).toBe(true);
		h.store.close();
	});

	test("an approved guest keeps the own-lane commands — /start /stop /new /back", async () => {
		const h = routerHarness({ ...baseConfig, guest: { outputChars: 3500 } });
		handleMessage(h.env, guestMsg("/start", 60), 60);
		handleMessage(h.env, guestMsg("/stop", 61), 61);
		handleMessage(h.env, guestMsg("/new", 62), 62);
		handleMessage(h.env, guestMsg("/back", 63), 63);
		await waitUntil(() => h.apiCalls.length === 5, "all five sends go out", 2_000);
		expect(h.apiCalls.map((c) => c.text)).toEqual([
			"— new conversation —",
			expect.stringContaining("goblin online"),
			"stopped",
			"— new conversation —",
			"— previous conversation —",
		]);
		expect(h.pushed).toEqual([]);
		h.store.close();
	});
});

describe("/learn", () => {
	test("an operator's /learn submits a turn instead of an unknown-command reply", async () => {
		const h = routerHarness();
		const submitted: string[] = [];
		h.env.deps.runtime.submitPersisted = (conv) => {
			submitted.push(conv.id);
			return true;
		};
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 90,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				text: "/learn how we file receipts",
			}),
		);
		await Bun.sleep(10);
		expect(h.apiCalls.map((c) => c.text)).toContain("Learning a skill from what you described…");
		expect(submitted).toHaveLength(1);
		h.store.close();
	});
});

describe("ping replies (Spin-off)", () => {
	// A ping-reply's lane IS the app conversation id — the quoted ping
	// text never becomes a part.
	test("a reply to a recorded ping routes into the app conversation", async () => {
		const h = routerHarness();
		const src = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const app = h.store.forkToApp(src.id, "spun-1", "/w", "the work");
		h.pings.record(1, 99, app.id);
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 7,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				text: "looks good",
				reply_to_message: { message_id: 99, text: "the work: deployed" },
			}),
		);
		await h.env.intake.get(app.id);
		expect(h.env.inbox.pending()[0]!.payload.conversationId).toBe(app.id);
		expect(h.pushed.map((p) => p.conv)).toEqual([app.id]);
		expect(h.pushed[0]!.parts).toEqual([{ type: "text", text: "looks good" }]);
		h.store.close();
	});

	// Ping routing is operator-class-gated at flush — a demoted
	// operator's reply takes the ordinary DM lane.
	test("a demoted operator's ping reply stays in their own DM lane", async () => {
		const h = routerHarness();
		const src = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const app = h.store.forkToApp(src.id, "spun-1", "/w", "the work");
		h.pings.record(2, 99, app.id); // delivered while 2 was an operator
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 7,
				chat: { id: 2, type: "private" },
				from: { id: 2 },
				text: "looks good",
				reply_to_message: { message_id: 99, text: "the work: deployed" },
			}),
		);
		await h.env.intake.get("dm:2");
		expect(h.env.inbox.pending()[0]!.payload.conversationId).toBe("dm:2");
		expect(h.pushed.map((p) => p.conv)).toEqual(["dm:2"]);
		// The ping text degrades to an ordinary quote — nothing reaches
		// the app conversation.
		expect((h.pushed[0]!.parts[0] as { text: string }).text).toBe(
			'[replying to: "the work: deployed"]',
		);
		expect(h.store.lastSeq(app.id)).toBeNull();
		h.store.close();
	});

	test("a reply to a private chat's ring is acknowledged without its title", async () => {
		const h = routerHarness();
		const app = h.store.forkToApp(h.store.resolve({ kind: "dm", chatId: 1 }, "/w").id, "spun-1", "/w", "the work");
		h.store.setMeta(app.id, { memoryExcluded: true });
		h.env.deps = {
			...h.env.deps,
			runtime: { submitPersisted: () => true, busy: () => false } as unknown as Runtime,
		};
		await flushTest(h.env, app.id, [{ parts: [{ type: "text", text: "looks good" }], replyTo: 7, chatId: 1 }]);
		await waitUntil(() => h.apiCalls.some((c) => c.text?.startsWith("sent to") === true), "ack sent");
		expect(h.apiCalls.find((c) => c.text?.startsWith("sent to") === true)?.text).toBe("sent to a private chat");
		h.store.close();
	});

	// App-lane flush: commit, delivery-only "sent to" ack on the DM,
	// headless submit — no titling exists on this lane.
	test("the app flush acks the DM and submits with the bell sink", async () => {
		const h = routerHarness({ ...baseConfig, titleModel: "zai/t" });
		const app = h.store.forkToApp(
			h.store.resolve({ kind: "dm", chatId: 1 }, "/w").id,
			"spun-1",
			"/w",
			"the work",
		);
		const submitted: Array<{ conv: string; sink: TurnSink }> = [];
		h.env.deps = {
			...h.env.deps,
			runtime: {
				submitPersisted: (c: { id: string }, _m: unknown, s: TurnSink) => {
					submitted.push({ conv: c.id, sink: s });
				},
				busy: () => false,
			} as unknown as Runtime,
		};
		await flushTest(h.env, app.id, [
			{ parts: [{ type: "text", text: "looks good" }], replyTo: 7, chatId: 1 },
		]);
		await Bun.sleep(10);
		expect(
			h.apiCalls.some(
				(c) => c.method === "sendMessage" && c.chat === 1 && c.text === "sent to the work",
			),
		).toBe(true);
		// The ack is delivery-only chatter — silent.
		expect(h.apiCalls.find((c) => c.text === "sent to the work")?.opts?.disable_notification).toBe(
			true,
		);
		expect(submitted).toHaveLength(1);
		expect(submitted[0]!.sink).toBe(nullSink); // the bell, never a delivery sink
		expect(h.bellConvs).toEqual([app.id]);
		expect(h.env.titleAttempts.size).toBe(0);
		expect(h.store.history(app.id).at(-1)!.parts.slice(0, -1)).toEqual([{ type: "text", text: "looks good" }]);
		h.store.close();
	});

	test("a deleted ping target falls back to ordinary reply routing", async () => {
		const h = routerHarness();
		h.pings.record(1, 99, "app/gone-forever");
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 8,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				text: "and?",
				reply_to_message: { message_id: 99, text: "old ping" },
			}),
		);
		await h.env.intake.get("dm:1");
		expect(h.pushed.map((p) => p.conv)).toEqual(["dm:1"]);
		expect((h.pushed[0]!.parts[0] as { text: string }).text).toBe('[replying to: "old ping"]');
		h.store.close();
	});

	// A redelivered update keeps its original admission — identity is
	// immutable, routing is not. The ping target aged out between
	// delivery and redelivery; recomputing must not turn the duplicate
	// into corruption.
	test("a redelivered ping reply after target deletion keeps its admission — pending row", async () => {
		const h = routerHarness();
		const src = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const app = h.store.forkToApp(src.id, "spun-1", "/w", "the work");
		h.pings.record(1, 99, app.id);
		const reply = tgMsg({
			message_id: 51,
			chat: { id: 1, type: "private" },
			from: { id: 1 },
			text: "looks good",
			reply_to_message: { message_id: 99, text: "the work: deployed" },
		});
		handleMessage(h.env, reply, 100);
		await h.env.intake.get(app.id);
		expect(h.env.inbox.pending()[0]!.payload.conversationId).toBe(app.id);
		h.store.deleteConversation(app.id);
		expect(() => handleMessageDurably(h.env, reply, 100)).not.toThrow();
		expect(h.pushed).toHaveLength(1);
		expect(h.env.inbox.pending().map((e) => e.updateId)).toEqual([100]);
		expect(h.env.inbox.pending()[0]!.payload.conversationId).toBe(app.id);
		await flushConversation(h.env, app.id, [
			{
				updateId: 100,
				chatId: 1,
				parts: [{ type: "text", text: "looks good" }],
				replyTo: 51,
				textIndex: 0,
				hasText: true,
			},
		]);
		expect(h.env.inbox.pending()).toHaveLength(0);
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			"not sent — that app conversation was deleted",
		]);
		h.store.close();
	});

	// Same defect against a committed tombstone — the first flush
	// consumed the row, Telegram redelivers anyway.
	test("a redelivered ping reply after its row was tombstoned is consumed, not corruption", async () => {
		const h = routerHarness();
		const src = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const app = h.store.forkToApp(src.id, "spun-1", "/w", "the work");
		h.pings.record(1, 99, app.id);
		const reply = tgMsg({
			message_id: 51,
			chat: { id: 1, type: "private" },
			from: { id: 1 },
			text: "looks good",
			reply_to_message: { message_id: 99, text: "the work: deployed" },
		});
		handleMessage(h.env, reply, 100);
		await h.env.intake.get(app.id);
		h.store.deleteConversation(app.id);
		void flushConversation(h.env, app.id, [
			{
				updateId: 100,
				chatId: 1,
				parts: [{ type: "text", text: "looks good" }],
				replyTo: 51,
				textIndex: 0,
				hasText: true,
			},
		]);
		expect(h.env.inbox.pending()).toHaveLength(0);
		h.apiCalls.length = 0;
		expect(() => handleMessageDurably(h.env, reply, 100)).not.toThrow();
		expect(h.apiCalls).toEqual([]);
		expect(h.pushed).toHaveLength(1);
		h.store.close();
	});
});

describe("flushConversation", () => {
	function topicHarness(config: Config) {
		const h = routerHarness(config);
		const conv = h.store.resolve({ kind: "topic", chatId: -100, threadId: 7 }, "/w");
		h.store.setMeta(conv.id, { title: "New Chat", titleImplicit: true });
		const titleCalls: string[] = [];
		const submitted: Array<{ conv: string; parts: GoblinMessage["parts"]; sink: TurnSink }> = [];
		h.env.deps = {
			...h.env.deps,
			titleFor: (text: string) => {
				titleCalls.push(text);
				return Promise.resolve(title === "" ? null : title);
			},
			runtime: {
				submitPersisted: (c: { id: string }, _m: unknown, s: TurnSink) => {
					submitted.push({ conv: c.id, parts: h.store.history(c.id).at(-1)!.parts, sink: s });
				},
			} as unknown as Runtime,
		};
		const setTitle = (t: string | null): void => {
			title = t ?? "";
		};
		return { h, conv, submitted, titleCalls, setTitle };
	}
	let title = "Titled";

	test("buffered text becomes one turn submit; the sentinel stays out of the title", async () => {
		const { h, conv, submitted, titleCalls } = topicHarness({
			...baseConfig,
			titleModel: "zai/t",
		});
		await flushTest(h.env, conv.id, [
			{
				parts: [{ type: "text", text: "[attachment failed to download: boom]" }],
				replyTo: 5,
			},
			{ parts: [{ type: "text", text: "what did the photo say?" }], replyTo: 5 },
		]);
		await Bun.sleep(10);
		expect(titleCalls).toEqual(["what did the photo say?"]);
		expect(submitted).toHaveLength(1);
		// The audience note rides every group-addressed burst ahead of
		// the batch's own parts.
		expect(submitted[0]!.parts.slice(0, -1)).toEqual([
			{ type: "text", text: SHARED_CHAT_NOTE },
			{ type: "text", text: "[attachment failed to download: boom]" },
			{ type: "text", text: "what did the photo say?" },
		]);
		// Sinks start a "typing" interval at construction — close them.
		await submitted[0]!.sink.onDone({ kind: "completed" });
	});

	test("one titling attempt per topic per process — a failed attempt is not retried", async () => {
		const { h, conv, titleCalls, setTitle } = topicHarness({
			...baseConfig,
			titleModel: "zai/t",
		});
		setTitle(null); // first attempt: provider unusable
		await flushTest(h.env, conv.id, [{ parts: [{ type: "text", text: "hello" }], replyTo: 1 }]);
		expect(titleCalls).toEqual(["hello"]);
		await Bun.sleep(10);
		setTitle("Titled");
		await flushTest(h.env, conv.id, [{ parts: [{ type: "text", text: "again" }], replyTo: 2 }]);
		await Bun.sleep(10);
		expect(titleCalls).toEqual(["hello"]);
		expect([...h.env.titleAttempts]).toContain(conv.id);
	});

	test("no titleModel configured — titling falls back to the conversation's model", async () => {
		const { h, conv, submitted, titleCalls } = topicHarness(baseConfig);
		await flushTest(h.env, conv.id, [{ parts: [{ type: "text", text: "hello" }], replyTo: 1 }]);
		expect(titleCalls).toEqual(["hello"]);
		expect(submitted).toHaveLength(1);
		await submitted[0]!.sink.onDone({ kind: "completed" });
	});

	test("a submit failure after commit releases the sink with the error — never rethrown", async () => {
		// chat 9 must be an operator — the flush recheck would drop a
		// stranger's batch.
		const h = routerHarness({ ...baseConfig, operators: [1, 9] });
		const conv = h.store.resolve({ kind: "dm", chatId: 9 }, "/w");
		let seen: TurnSink | null = null;
		h.env.deps = {
			...h.env.deps,
			runtime: {
				submitPersisted: (_c: unknown, _m: unknown, s: TurnSink) => {
					seen = s;
					throw new Error("queue closed");
				},
			} as unknown as Runtime,
		};
		// The batch committed before admission failed — a rethrow would
		// make the buffer retry forever against consumed rows. dm:9 is a
		// rolling lane, so the flush is async.
		await flushTest(h.env, conv.id, [{ parts: [{ type: "text", text: "hi" }], replyTo: 1 }]);
		expect(seen).not.toBeNull();
		// The sink's error path delivers the failure — either send door
		// (rich replies are on for DMs).
		await Bun.sleep(10);
		expect(
			h.apiCalls.some(
				(c) =>
					(c.method === "sendMessage" || c.method === "sendRichMessage") &&
					c.text?.includes("queue closed"),
			),
		).toBe(true);
		expect(h.env.inbox.pending()).toEqual([]); // commit precedes admission
	});

	test("a failed commit builds no sink — no typing ping, no error bubble", async () => {
		const h = routerHarness(baseConfig);
		const conv = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		let pings = 0;
		h.env.api = {
			...h.env.api,
			sendChatAction: () => {
				pings++;
				return Promise.resolve(true);
			},
		} as unknown as Api;
		h.env.inbox.record(710, {
			conversationId: conv.id,
			chatId: 1,
			messageId: 71,
			text: "hi",
			media: null,
			mediaError: null,
		});
		h.env.deps.store = {
			...h.store,
			append: () => {
				throw new Error("disk failed");
			},
		};
		// dm:1 is a rolling lane — the flush is async, so the failure is
		// a rejection.
		await expect(
			flushConversation(h.env, conv.id, [
				{
					updateId: 710,
					parts: [{ type: "text", text: "hi" }],
					replyTo: 71,
					chatId: 1,
					textIndex: 0,
					hasText: true,
				},
			]) as Promise<void>,
		).rejects.toThrow("disk failed");
		await Bun.sleep(10);
		expect(pings).toBe(0);
		// The roll still landed — only its marker sent.
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			"— new conversation —",
		]);
		expect(h.env.inbox.pending()).toHaveLength(1); // retained for retry
		h.store.close();
	});

	test("a flush for a missing conversation fails without consuming its row", () => {
		const h = routerHarness(baseConfig);
		expect(() =>
			flushTest(h.env, "dm:-404", [{ parts: [{ type: "text", text: "hi" }], replyTo: 1 }]),
		).toThrow("flush for missing conversation");
		expect(h.env.inbox.pending()).toHaveLength(1);
	});

	test("a ping reply to a deleted app conversation is tombstoned and acked, not retried", () => {
		const h = routerHarness(baseConfig);
		expect(() =>
			flushTest(h.env, "app/gone", [
				{ parts: [{ type: "text", text: "hi" }], replyTo: 1, chatId: 7 },
			]),
		).not.toThrow();
		// Rows consumed — no retry, no boot replay.
		expect(h.env.inbox.pending()).toHaveLength(0);
		expect(h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text)).toEqual([
			"not sent — that app conversation was deleted",
		]);
		// The ack is chatter on a screen the operator is holding.
		expect(h.apiCalls.find((c) => c.method === "sendMessage")?.opts?.disable_notification).toBe(
			true,
		);
	});
});

describe("durable intake", () => {
	test("duplicate update is not enqueued twice; commands and service messages are not journaled", async () => {
		const h = routerHarness();
		const msg = tgMsg({ message_id: 50, chat: { id: 1, type: "private" }, text: "hello" });
		handleMessage(h.env, msg, 500);
		handleMessage(h.env, msg, 500);
		handleMessage(h.env, tgMsg({ message_id: 51, chat: msg.chat, text: "/stop" }), 501);
		handleMessage(h.env, tgMsg({ message_id: 52, chat: msg.chat, new_chat_title: "hi" }), 502);
		await h.env.intake.get("dm:1");
		expect(h.pushed).toHaveLength(1);
		expect(h.env.inbox.pending().map((e) => e.updateId)).toEqual([500]);
		h.store.close();
	});

	test("replay resolves persisted media and commits once before admitting a turn", async () => {
		const h = routerHarness();
		const msg = tgMsg({
			message_id: 61,
			chat: { id: 1, type: "private" },
			caption: "look",
			photo: [{ file_id: "f", file_unique_id: "u", width: 8, height: 8 }],
		});
		handleMessage(h.env, msg, 601);
		expect(h.env.inbox.pending()).toEqual([
			{
				updateId: 601,
				payload: {
					conversationId: "dm:1",
					chatId: 1,
					messageId: 61,
					text: "look",
					media: {
						fileId: "f",
						fileUniqueId: "u",
						fileName: "photo-u.jpg",
						mimeType: "image/jpeg",
					},
					mediaError: null,
				},
			},
		]);
		handleMessage(
			h.env,
			tgMsg({ message_id: 62, chat: { id: 1, type: "private" }, text: "after" }),
			602,
		);
		await h.env.intake.get("dm:1");
		// Simulate a restart after journaling but before flush — buffered
		// parts are lost; replay uses only the normalized SQLite payload.
		const submitted: GoblinMessage[][] = [];
		h.env.deps.runtime = {
			submitPersisted: (conv: { id: string }, _m: unknown, sink: TurnSink) => {
				submitted.push(h.store.history(conv.id));
				void sink.onDone({ kind: "completed" });
			},
			busy: () => false,
		} as unknown as Runtime;
		h.env.intake = new Map();
		h.env.buffer = new CoalescingBuffer(
			60_000,
			(id, items) => flushConversation(h.env, id, items),
			120_000,
		);
		await replayInbox(h.env);
		// Recovery is non-blocking — polling can start while a media
		// download waits, but each conversation keeps its order.
		await Promise.all([...h.env.intake.values()]);
		await h.env.buffer.drain();
		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toHaveLength(1);
		expect(JSON.stringify(submitted[0])).toContain("[attachment failed to download:");
		expect(JSON.stringify(submitted[0])).toContain("after");
		expect(h.env.inbox.pending()).toEqual([]);
		await replayInbox(h.env);
		handleMessage(h.env, msg, 601); // Telegram redelivery after commit
		expect(submitted).toHaveLength(1);
		// dm:1 is a rolling lane — the replayed batch rolled into dm:1:1.
		expect(h.store.history("dm:1:1")).toHaveLength(1);
		h.store.close();
	});

	test("failed history append rolls back inbox acknowledgement; retry commits exactly once", async () => {
		const h = routerHarness();
		// dm:1 is a rolling lane — the flush routes to dm:1:1.
		h.env.inbox.record(700, {
			conversationId: "dm:1",
			chatId: 1,
			messageId: 70,
			text: "retry",
			media: null,
			mediaError: null,
		});
		const item = {
			updateId: 700,
			parts: [{ type: "text" as const, text: "retry" }],
			replyTo: 70,
			chatId: 1,
			textIndex: 0,
			hasText: true,
		};
		const originalStore = h.store;
		h.env.deps.store = {
			...originalStore,
			append: () => {
				throw new Error("disk failed");
			},
		};
		await expect(flushConversation(h.env, "dm:1", [item]) as Promise<void>).rejects.toThrow(
			"disk failed",
		);
		expect(originalStore.history("dm:1:1")).toHaveLength(0);
		expect(h.env.inbox.pending()).toHaveLength(1);
		h.env.deps.store = originalStore;
		await flushConversation(h.env, "dm:1", [item]);
		expect(originalStore.history("dm:1:1")).toHaveLength(1);
		expect(h.env.inbox.pending()).toEqual([]);
		originalStore.close();
	});

	test("journal insert failure is a fatal-class synchronous error", () => {
		const h = routerHarness();
		h.store.db.run("DROP TABLE tg_inbox");
		expect(() =>
			handleMessage(
				h.env,
				tgMsg({ message_id: 80, chat: { id: 1, type: "private" }, text: "hello" }),
				800,
			),
		).toThrow(InboxRecordError);
		expect(h.pushed).toHaveLength(0);
		h.store.close();
	});

	test("a conversation write failure before journaling also stops acknowledgement", () => {
		const h = routerHarness();
		h.env.deps.store = {
			...h.store,
			resolve: () => {
				throw new Error("database unavailable");
			},
		};
		// Topic lanes still resolve eagerly at intake; private chats do
		// not (the rolling lane defers routing to the flush).
		expect(() =>
			handleMessageDurably(
				h.env,
				tgMsg({
					message_id: 81,
					chat: { id: -100, type: "supergroup" },
					message_thread_id: 7,
					is_topic_message: true,
					text: "hello",
				}),
				801,
			),
		).toThrow(InboxRecordError);
		expect(h.env.inbox.pending()).toEqual([]);
		h.store.close();
	});

	test("recovery queues a stalled attachment without blocking a different chat", async () => {
		const h = routerHarness();
		const first = h.store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const other = h.store.resolve({ kind: "dm", chatId: 2 }, "/w");
		h.env.inbox.record(901, {
			conversationId: first.id,
			chatId: 1,
			messageId: 91,
			text: "",
			media: { fileId: "f", fileUniqueId: "u", fileName: "a.jpg", mimeType: "image/jpeg" },
			mediaError: null,
		});
		h.env.inbox.record(902, {
			conversationId: first.id,
			chatId: 1,
			messageId: 92,
			text: "second",
			media: null,
			mediaError: null,
		});
		h.env.inbox.record(903, {
			conversationId: other.id,
			chatId: 2,
			messageId: 93,
			text: "other",
			media: null,
			mediaError: null,
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.api.getFile = async () => {
			await gate;
			throw new Error("download unavailable");
		};
		await replayInbox(h.env); // only schedules; does not wait for getFile
		await Promise.resolve();
		await Promise.resolve();
		expect(h.pushed.map((item) => item.parts)).toEqual([[{ type: "text", text: "other" }]]);
		release();
		await Promise.all([...h.env.intake.values()]);
		expect(h.pushed.map((item) => item.conv)).toEqual(["dm:2", "dm:1", "dm:1"]);
		expect(h.pushed[2]!.parts).toEqual([{ type: "text", text: "second" }]);
		h.store.close();
	});
});

describe("message kinds Goblin cannot read", () => {
	test("a forwarded location or a checklist gets a note, never a bare header turn", async () => {
		const h = routerHarness();
		const base = { chat: { id: 1, type: "private" }, from: { id: 1 } };
		handleTestMessage(
			h.env,
			tgMsg({
				...base,
				message_id: 40,
				forward_origin: { type: "hidden_user", sender_user_name: "Sam", date: 0 },
				location: { latitude: 1, longitude: 2 },
			}),
		);
		handleTestMessage(h.env, tgMsg({ ...base, message_id: 41, checklist: { title: "t", tasks: [] } }));
		await Bun.sleep(10);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls.map((c) => c.text)).toEqual([
			"⚠ I can't read a location yet — describe it in text if it matters.",
			"⚠ I can't read a checklist yet — describe it in text if it matters.",
		]);
		h.store.close();
	});
});

describe("live location", () => {
	test("position updates of a shared live location stay silent", () => {
		const h = routerHarness();
		handleEditedMessage(
			h.env,
			tgMsg({
				message_id: 30,
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				location: { latitude: 1, longitude: 2, live_period: 900 },
				edit_date: 10,
			}),
		);
		expect(h.apiCalls).toEqual([]);
		h.store.close();
	});
});

describe("slow downloads and coalescing", () => {
	test("an album whose second file downloads slowly still lands as one batch", async () => {
		const h = routerHarness();
		const batches: BufferedItem[][] = [];
		h.env.buffer = new CoalescingBuffer<BufferedItem>(
			20,
			(_key, items) => {
				batches.push(items);
			},
			2_000,
		);
		let downloads = 0;
		h.env.api.getFile = (async () => {
			downloads++;
			if (downloads > 1) await Bun.sleep(120);
			throw new Error("file api down");
		}) as IntakeEnv["api"]["getFile"];
		const photo = (messageId: number) =>
			tgMsg({
				message_id: messageId,
				media_group_id: "album",
				chat: { id: 1, type: "private" },
				from: { id: 1 },
				photo: [{ file_id: `f${messageId}`, file_unique_id: `u${messageId}`, width: 1, height: 1 }],
			});
		handleTestMessage(h.env, photo(61));
		handleTestMessage(h.env, photo(62));
		await waitUntil(() => batches.length > 0, "the first batch flushed");
		await h.env.intake.get("dm:1");
		await Bun.sleep(80);
		expect(batches.map((items) => items.length)).toEqual([2]);
		h.store.close();
	});
});

describe("handleEditedMessage", () => {
	function realBuffer(h: RouterHarness): {
		buffer: CoalescingBuffer<BufferedItem>;
		batches: BufferedItem[][];
	} {
		const batches: BufferedItem[][] = [];
		const buffer = new CoalescingBuffer<BufferedItem>(60_000, (_key, items) => {
			batches.push(items);
		});
		h.env.buffer = buffer;
		return { buffer, batches };
	}

	function pendingItem(
		h: RouterHarness,
		buffer: CoalescingBuffer<BufferedItem>,
		over: {
			updateId: number;
			lane: string;
			messageId: number;
			chatId?: number;
			text: string;
			media?: InboxPayload["media"];
		},
	): void {
		const chatId = over.chatId ?? 2;
		h.env.inbox.record(over.updateId, {
			conversationId: over.lane,
			chatId,
			messageId: over.messageId,
			text: over.text,
			media: over.media ?? null,
			mediaError: null,
		});
		const parts: GoblinMessage["parts"] = over.text === "" ? [] : [{ type: "text", text: over.text }];
		buffer.push(over.lane, {
			updateId: over.updateId,
			parts,
			chatId,
			replyTo: over.messageId,
			textIndex: 0,
			hasText: over.text !== "",
		});
	}

	test("an edit inside the window rewrites the buffered text and the durable row", async () => {
		const h = routerHarness();
		const { buffer, batches } = realBuffer(h);
		pendingItem(h, buffer, {
			updateId: 700,
			lane: "dm:2",
			messageId: 42,
			text: "helo",
		});
		handleEditedMessage(
			h.env,
			tgMsg({ message_id: 42, chat: { id: 2, type: "private" }, text: "hello" }),
		);
		await h.env.intake.get("dm:2");
		await buffer.drain();
		expect(batches).toEqual([
			[expect.objectContaining({ parts: [{ type: "text", text: "hello" }] })],
		]);
		// The amend must hit the durable row too — a crash-replay sees
		// the same burst the live buffer carried.
		expect(h.env.inbox.pending().map((e) => e.payload.text)).toEqual(["hello"]);
		h.store.close();
	});

	test("an edit landing mid-intake still finds the item behind the pending media step", async () => {
		const h = routerHarness();
		const { buffer, batches } = realBuffer(h);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.api.getFile = async () => {
			await gate;
			// Absolute path takes the local-copy branch — ENOENT, no
			// network in the test.
			return { file_path: "/nonexistent/f.jpg" } as never;
		};
		handleMessage(
			h.env,
			tgMsg({
				message_id: 43,
				chat: { id: 2, type: "private" },
				caption: "helo",
				photo: [{ file_id: "f", file_unique_id: "u-1", width: 8, height: 8 }],
			}),
			701,
		);
		// The original's getFile is still pending — the edit must chain
		// behind it on the lane, amending after the push, not before.
		handleEditedMessage(
			h.env,
			tgMsg({
				message_id: 43,
				chat: { id: 2, type: "private" },
				caption: "hello",
				photo: [{ file_id: "f", file_unique_id: "u-1", width: 8, height: 8 }],
			}),
		);
		release();
		await Promise.all([...h.env.intake.values()]);
		await buffer.drain();
		expect(batches[0]![0]!.parts[0]).toEqual({ type: "text", text: "hello" });
		expect(h.env.inbox.pending()[0]!.payload.text).toBe("hello");
		h.store.close();
	});

	test("an edit after the batch committed changes nothing", async () => {
		const h = routerHarness();
		realBuffer(h);
		h.env.inbox.record(702, {
			conversationId: "dm:2",
			chatId: 2,
			messageId: 44,
			text: "helo",
			media: null,
			mediaError: null,
		});
		h.env.inbox.commitBatch([702], "dm:2", () => {});
		handleEditedMessage(
			h.env,
			tgMsg({ message_id: 44, chat: { id: 2, type: "private" }, text: "hello" }),
		);
		// A tombstone replay never reads — the landed turn keeps its
		// history — but the edit is acked in-channel, not silently dropped.
		expect(h.env.inbox.pending()).toEqual([]);
		expect(h.apiCalls).toEqual([
			{
				method: "sendMessage",
				text: "Edit not applied — I already read the original. Send it again to change it.",
				chat: 2,
				opts: { reply_parameters: { message_id: 44 } },
			},
		]);
		h.store.close();
	});

	test("an edit that swaps the media leaves the original standing", async () => {
		const h = routerHarness();
		const { buffer, batches } = realBuffer(h);
		pendingItem(h, buffer, {
			updateId: 703,
			lane: "dm:2",
			messageId: 45,
			text: "helo",
			media: {
				fileId: "f1",
				fileUniqueId: "u-1",
				fileName: "photo-u-1.jpg",
				mimeType: "image/jpeg",
			},
		});
		handleEditedMessage(
			h.env,
			tgMsg({
				message_id: 45,
				chat: { id: 2, type: "private" },
				caption: "hello",
				photo: [{ file_id: "f2", file_unique_id: "u-2", width: 8, height: 8 }],
			}),
		);
		await h.env.intake.get("dm:2");
		await buffer.drain();
		// fileUniqueId is the media identity — moved means a different
		// message, not a fix.
		expect(batches[0]![0]!.parts).toEqual([{ type: "text", text: "helo" }]);
		expect(h.env.inbox.pending()[0]!.payload.text).toBe("helo");
		h.store.close();
	});
});

describe("rolling dm", () => {
	test("a private message carrying a thread id still lands in the rolling lane", async () => {
		// chat 7 as operator so the flush's class pin no-ops — this test
		// predates the recheck.
		const h = routerHarness({ ...baseConfig, operators: [1, 7] });
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 40,
				chat: { id: 7, type: "private" },
				message_thread_id: 5,
				text: "hello",
			}),
		);
		await h.env.intake.get("dm:7");
		// The lane key is the rolling address — the dm:<chat>:<n> row is
		// minted at flush.
		expect(h.pushed.map((p) => p.conv)).toEqual(["dm:7"]);
		await flushTest(h.env, "dm:7", [{ parts: [{ type: "text", text: "hello" }], replyTo: 40 }]);
		const current = h.store.currentDm(7)!;
		expect(current.id).toBe("dm:7:1");
		expect(h.store.history(current.id).at(-1)?.parts.slice(0, -1)).toEqual([{ type: "text", text: "hello" }]);
		h.store.close();
	});

	test("a rolled flush sends the boundary marker before the turn's delivery", async () => {
		const h = routerHarness({ ...baseConfig, operators: [1, 7] });
		// submitPersisted stands in for the turn's first Telegram write
		// — the marker must already be on the wire.
		h.env.deps.runtime = {
			submitPersisted: (_c: unknown, _m: unknown, _s: TurnSink) => {
				void h.env.api.sendMessage(7, "turn output");
			},
			busy: () => false,
		} as unknown as Runtime;
		await flushTest(h.env, "dm:7", [{ parts: [{ type: "text", text: "hello" }], replyTo: 1 }]);
		const sends = h.apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.text);
		expect(sends[0]).toBe("— new conversation —");
		expect(sends[1]).toBe("turn output");
		// The marker is silent chatter; the turn's own delivery is not.
		expect(
			h.apiCalls.find((c) => c.text === "— new conversation —")?.opts?.disable_notification,
		).toBe(true);
		expect(h.apiCalls.find((c) => c.text === "turn output")?.opts?.disable_notification).toBe(
			undefined,
		);
		h.store.close();
	});

	test("a quoted reply's context leads the parts", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 40,
				chat: { id: 7, type: "private" },
				text: "yep",
				reply_to_message: { message_id: 39, text: "come back?" },
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({ type: "text", text: '[replying to: "come back?"]' });
		expect(h.pushed[0]!.parts[1]).toEqual({ type: "text", text: "yep" });
		h.store.close();
	});

	test("a reply to a message in another chat is quoted context, never dropped", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 42,
				chat: { id: 7, type: "private" },
				text: "and this?",
				external_reply: {
					origin: {
						type: "channel",
						date: 1_700_000_000,
						chat: { id: -100, type: "channel", title: "Announce" },
						message_id: 900,
					},
					message_id: 900,
					photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }],
				},
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: '[replying to: "[external reply to a photo from channel "Announce"]"]',
		});
		expect(h.pushed[0]!.parts[1]).toEqual({ type: "text", text: "and this?" });
		h.store.close();
	});

	test("a sender-selected quote on an external reply carries the excerpt", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 43,
				chat: { id: 7, type: "private" },
				text: "on that bit",
				external_reply: {
					origin: {
						type: "user",
						date: 1_700_000_000,
						sender_user: { id: 3, is_bot: false, first_name: "Ann", username: "ann" },
					},
				},
				quote: { text: "selected words", position: 4, is_manual: true },
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: '[replying to selected excerpt: "selected words"]',
		});
		h.store.close();
	});

	test("a sender-selected quote injects the excerpt, marked as one — not the whole parent", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 41,
				chat: { id: 7, type: "private" },
				text: "this part",
				reply_to_message: { message_id: 39, text: "first para\n\nsecond para\n\nthird para" },
				quote: { text: "second para", position: 12, is_manual: true },
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: '[replying to selected excerpt: "second para"]',
		});
		expect(h.pushed[0]!.parts[1]).toEqual({ type: "text", text: "this part" });
		expect(h.env.inbox.pending()[0]?.payload.quoted).toEqual({
			messageId: 39,
			text: "second para",
			excerpt: true,
		});
		h.store.close();
	});

	test("an unknown slash command is answered, never admitted", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({ message_id: 50, chat: { id: 7, type: "private" }, text: "/frobnicate now" }),
		);
		expect(h.apiCalls).toEqual([
			{
				method: "sendMessage",
				text: "Unknown command /frobnicate. Type / to see the commands.",
				chat: 7,
				opts: { disable_notification: true },
			},
		]);
		expect(h.env.inbox.pending()).toEqual([]);
		expect(h.pushed).toEqual([]);
		h.store.close();
	});

	test("/model points at the app settings picker", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({ message_id: 51, chat: { id: 7, type: "private" }, text: "/model" }),
		);
		expect(h.apiCalls).toEqual([
			{
				method: "sendMessage",
				text: "The model picker lives in the app — Settings → model.",
				chat: 7,
				opts: { disable_notification: true },
			},
		]);
		expect(h.env.inbox.pending()).toEqual([]);
		h.store.close();
	});

	test("in a topic, only commands addressed to this bot get the correction", async () => {
		const h = routerHarness();
		const group = { id: -5, type: "supergroup" };
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 52,
				chat: group,
				message_thread_id: 9,
				is_topic_message: true,
				text: "/wat@goblin",
			}),
		);
		expect(h.apiCalls).toEqual([
			{
				method: "sendMessage",
				text: "Unknown command /wat. Type / to see the commands.",
				chat: -5,
				opts: { disable_notification: true, message_thread_id: 9 },
			},
		]);
		// Another bot's command, and a bare /cmd that may be another
		// bot's, stay silent and never reach the inbox.
		for (const [id, text] of [
			[53, "/wat@otherbot"],
			[54, "/wat"],
		] as const) {
			handleTestMessage(
				h.env,
				tgMsg({
					message_id: id,
					chat: group,
					message_thread_id: 9,
					is_topic_message: true,
					text,
				}),
			);
		}
		expect(h.apiCalls).toHaveLength(1);
		expect(h.env.inbox.pending()).toEqual([]);
		expect(h.pushed).toEqual([]);
		h.store.close();
	});

	test("a reply to a media-only message marks the reply by media kind", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 41,
				chat: { id: 7, type: "private" },
				text: "what is this?",
				reply_to_message: {
					message_id: 39,
					photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }],
				},
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: "[replying to a photo message]",
		});
		expect(h.pushed[0]!.parts[1]).toEqual({ type: "text", text: "what is this?" });
		h.store.close();
	});

	test("a reply to a plain textless message still marks the reply", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 42,
				chat: { id: 7, type: "private" },
				text: "hm",
				reply_to_message: { message_id: 39 },
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({ type: "text", text: "[replying to a message]" });
		h.store.close();
	});

	test("quoted context keeps 8000 chars and marks what it cut", async () => {
		const h = routerHarness();
		const long = "x".repeat(8_100);
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 43,
				chat: { id: 7, type: "private" },
				text: "yep",
				reply_to_message: { message_id: 39, text: long },
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: `[replying to: "${"x".repeat(8_000)}…[truncated 100 chars]"]`,
		});
		// The durable row keeps the full text — only the model view is bound.
		expect(h.env.inbox.pending()[0]?.payload.quoted?.text).toBe(long);
		h.store.close();
	});

	test("a forwarded message leads with its origin", async () => {
		const h = routerHarness();
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 44,
				chat: { id: 7, type: "private" },
				text: "look at this",
				forward_origin: {
					type: "channel",
					date: 1_700_000_000,
					chat: { id: -100, type: "channel", title: "Announce" },
					message_id: 900,
				},
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.pushed[0]!.parts[0]).toEqual({
			type: "text",
			text: `[Forwarded from Announce at ${localTime("2023-11-14T22:13:20.000Z")}]\nlook at this`,
		});
		h.store.close();
	});

	test("a reply target that is the topic root is thread plumbing, not a reply", async () => {
		// dmGapMinutes 0 puts every flush past the gap; chat 7 is
		// allowed but not an operator → the guest lane.
		const h = routerHarness({
			...baseConfig,
			allowedUsers: [2, 7],
			guest: { outputChars: 3500 },
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		const calls: unknown[] = [];
		h.env.deps.followUpGate = () => ({
			decide: (state: string) => {
				calls.push(state);
				return Promise.resolve({ answers: { follow_up: 0.9 }, inputTokens: null, cost: null });
			},
		});
		h.store.append(h.store.rollDm(7, "/w").id, [
			{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
			{ id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
		]); // dm:7:1 — current, answered once, past the gap
		handleTestMessage(
			h.env,
			tgMsg({
				message_id: 40,
				chat: { id: 7, type: "private" },
				message_thread_id: 5,
				// Telegram reports the thread root's service message as
				// reply_to_message in threaded chats.
				reply_to_message: { message_id: 5, text: "" },
				text: "a fresh thought",
			}),
		);
		await h.env.intake.get("dm:7");
		expect(h.env.inbox.pending()[0]?.payload.quoted).toBeUndefined();
		expect(h.pushed[0]!.parts).toEqual([{ type: "text", text: "a fresh thought" }]);
		await flushTest(h.env, "dm:7", [
			{ parts: [{ type: "text", text: "a fresh thought" }], replyTo: 40 },
		]);
		// Past the gap and NOT a reply — the follow-up check ran.
		expect(calls).toHaveLength(1);
		// Admission demotes the personal dm:7:1 — the reset deletes the
		// row and the roll mints the NEXT ordinal off the tombstone,
		// never reusing :1.
		expect(h.store.currentDm(7)?.id).toBe("dm:7:2");
		h.store.close();
	});

	test("a mixed batch (one quoted, one not) still gets the follow-up check", async () => {
		const h = routerHarness({
			...baseConfig,
			operators: [1, 7],
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		const calls: unknown[] = [];
		h.env.deps.followUpGate = () => ({
			decide: (state: string) => {
				calls.push(state);
				return Promise.resolve({ answers: { follow_up: 0.9 }, inputTokens: null, cost: null });
			},
		});
		h.store.append(h.store.rollDm(7, "/w").id, [
			{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
			{ id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
		]);
		await flushTest(h.env, "dm:7", [
			{
				parts: [{ type: "text", text: "and this too" }],
				replyTo: 9,
				quoted: { messageId: 8, text: "earlier" },
			},
			{ parts: [{ type: "text", text: "unrelated new thing" }], replyTo: 10 },
		]);
		// Not all items are quoted, so the batch is not reply-pinned:
		// the gate runs and (follow-up) joins the current conversation.
		expect(calls).toHaveLength(1);
		expect(h.store.currentDm(7)?.id).toBe("dm:7:1");
		h.store.close();
	});

	test("a reply past the gap joins without asking the gate", async () => {
		// dmGapMinutes 0 makes every flush past the gap.
		const h = routerHarness({
			...baseConfig,
			operators: [1, 7],
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		const calls: unknown[] = [];
		h.env.deps.followUpGate = () => ({
			decide: (state: string) => {
				calls.push(state);
				return Promise.resolve({ answers: { follow_up: 0.1 }, inputTokens: null, cost: null });
			},
		});
		h.store.rollDm(7, "/w"); // dm:7:1 is current, now past the gap
		await flushTest(h.env, "dm:7", [
			{
				parts: [{ type: "text", text: "and this too" }],
				replyTo: 9,
				quoted: { messageId: 8, text: "earlier" },
			},
		]);
		expect(calls).toHaveLength(0);
		expect(h.store.currentDm(7)?.id).toBe("dm:7:1"); // joined, not rolled
		expect(h.store.history("dm:7:1").at(-1)?.parts.slice(0, -1)).toEqual([
			{ type: "text", text: "and this too" },
		]);
		h.store.close();
	});
});

describe("manual DM navigation", () => {
	const chat = { id: 7, type: "private" } as const;
	function batch(h: RouterHarness) {
		return h.pushed.map((item) => ({
			...item,
			chatId: chat.id,
			textIndex: 0,
			hasText: item.parts.some((p) => p.type === "text"),
		}));
	}

	test("/new is immediate while busy, stops the outgoing turn, and preserves its history", () => {
		const h = routerHarness();
		const old = h.store.rollDm(chat.id, "/w");
		h.store.append(old.id, [
			{ id: "old", role: "user", parts: [{ type: "text", text: "politics" }] },
		]);
		h.env.deps.runtime.busy = () => true;
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		expect(h.stopped).toEqual([old.id]);
		expect(h.store.currentDm(chat.id)?.id).toBe("dm:7:2");
		expect(h.store.history(old.id)).toHaveLength(1);
		expect(h.store.history("dm:7:2")).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls.at(-1)?.text).toBe("— new conversation —");
		// The receipt is silent — the operator just typed the command.
		expect(h.apiCalls.at(-1)?.opts?.disable_notification).toBe(true);
		// A redelivered /new is deduped, not another roll.
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		expect(h.store.currentDm(chat.id)?.id).toBe("dm:7:2");
		expect(h.stopped).toEqual([old.id]);
		h.store.close();
	});

	test("/back steps back without replay, and /new keeps ids unique after returning", () => {
		const h = routerHarness();
		const first = h.store.rollDm(chat.id, "/w");
		h.store.rollDm(chat.id, "/w");
		h.store.rollDm(chat.id, "/w");
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/back" }), 10);
		handleMessage(h.env, tgMsg({ message_id: 11, chat, text: "/back@goblin" }), 11);
		expect(h.store.currentDm(chat.id)?.id).toBe(first.id);
		expect(h.stopped).toEqual(["dm:7:3", "dm:7:2"]);
		expect(h.pushed).toEqual([]);
		handleMessage(h.env, tgMsg({ message_id: 12, chat, text: "/new" }), 12);
		expect(h.store.currentDm(chat.id)?.id).toBe("dm:7:4");
		handleMessage(h.env, tgMsg({ message_id: 13, chat, text: "/back" }), 13);
		expect(h.store.currentDm(chat.id)?.id).toBe(first.id);
		expect(h.store.get("dm:7:2")).not.toBeNull();
		expect(h.store.get("dm:7:3")).not.toBeNull();
		h.store.close();
	});

	test("/back before any conversation changes nothing", () => {
		const h = routerHarness();
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/back" }), 10);
		expect(h.store.currentDm(chat.id)).toBeNull();
		expect(h.stopped).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls.at(-1)?.text).toBe("no earlier conversation");
		h.store.close();
	});

	test("group/topic navigation is rejected before creating or stopping a conversation", () => {
		const h = routerHarness();
		for (const text of ["/new", "/back"]) {
			handleMessage(
				h.env,
				tgMsg({
					message_id: text === "/new" ? 10 : 11,
					chat: { id: -100, type: "supergroup" },
					message_thread_id: 5,
					is_topic_message: true,
					text,
				}),
				text === "/new" ? 10 : 11,
			);
		}
		expect(h.store.get("topic:-100:5")).toBeNull();
		expect(h.stopped).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls.map((call) => call.text)).toEqual([
			"/new and /back work only in our private chat — group topics keep their own conversations.",
			"/new and /back work only in our private chat — group topics keep their own conversations.",
		]);
		h.store.close();
	});

	test("other-bot commands make no routing changes, including unknown commands", async () => {
		const h = routerHarness({
			...baseConfig,
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		for (const [i, text] of [
			"/new@otherbot",
			"/back@otherbot",
			"/voice@otherbot",
			"/unknown@otherbot",
		].entries()) {
			handleMessage(h.env, tgMsg({ message_id: 10 + i, chat, text }), 10 + i);
		}
		await Promise.all([...h.env.intake.values()]);
		expect(h.store.currentDm(chat.id)).toBeNull();
		expect(h.stopped).toEqual([]);
		expect(h.pushed).toEqual([]);
		expect(h.apiCalls).toEqual([]);
		h.store.close();
	});

	test("buffered pre-command input stays in old history, never the fresh prompt", async () => {
		const h = routerHarness();
		const old = h.store.rollDm(chat.id, "/w");
		let submits = 0;
		h.env.deps.runtime.submitPersisted = () => {
			submits++;
			return true;
		};
		handleMessage(h.env, tgMsg({ message_id: 9, chat, text: "old question" }), 9);
		await h.env.intake.get("dm:7");
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		await flushConversation(h.env, "dm:7", batch(h));
		expect(h.store.history(old.id)[0]?.parts.slice(0, -1)).toEqual([{ type: "text", text: "old question" }]);
		expect(h.store.history("dm:7:2")).toEqual([]);
		expect(h.env.inbox.pending()).toEqual([]);
		expect(submits).toBe(0);
		h.store.close();
	});

	test("navigation during a follow-up check cannot reroll the pin or execute archived input", async () => {
		const h = routerHarness({
			...baseConfig,
			operators: [1, chat.id],
			telegram: { enabled: true, dmGapMinutes: 0, richReplies: true, showReasoning: false },
		});
		const old = h.store.rollDm(chat.id, "/w");
		// An answered exchange — without one the burst never reaches the check.
		h.store.append(old.id, [
			{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
			{ id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
		]);
		let entered: () => void = () => {};
		let release: () => void = () => {};
		const checking = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.deps.followUpGate = () => ({
			async decide() {
				entered();
				await held;
				return { answers: { follow_up: 0.01 }, inputTokens: 1, cost: 0 };
			},
		});
		let submits = 0;
		h.env.deps.runtime.submitPersisted = () => {
			submits++;
			return true;
		};
		handleMessage(h.env, tgMsg({ message_id: 9, chat, text: "old question" }), 9);
		await h.env.intake.get("dm:7");
		const flushing = flushConversation(h.env, "dm:7", batch(h));
		await checking;
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		// Away and back makes id comparison alone insufficient.
		handleMessage(h.env, tgMsg({ message_id: 11, chat, text: "/back" }), 11);
		release();
		await flushing;
		expect(h.store.currentDm(chat.id)?.id).toBe(old.id);
		expect(h.store.get("dm:7:3")).toBeNull();
		expect(h.store.history(old.id)).toHaveLength(3);
		expect(submits).toBe(0);
		h.store.close();
	});

	test("navigation while the automatic boundary marker is pending prevents late admission", async () => {
		const h = routerHarness({ ...baseConfig, operators: [1, chat.id] });
		let entered: () => void = () => {};
		let release: () => void = () => {};
		const sending = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.api.sendMessage = (async (_chat: unknown, text: string) => {
			if (text === "— new conversation —") {
				entered();
				await held;
			}
			return { message_id: 1 };
		}) as unknown as IntakeEnv["api"]["sendMessage"];
		let submits = 0;
		h.env.deps.runtime.submitPersisted = () => {
			submits++;
			return true;
		};
		handleMessage(h.env, tgMsg({ message_id: 9, chat, text: "old question" }), 9);
		await h.env.intake.get("dm:7");
		const flushing = flushConversation(h.env, "dm:7", batch(h));
		await sending;
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		release();
		await flushing;
		expect(h.store.currentDm(chat.id)?.id).toBe("dm:7:2");
		expect(h.store.history("dm:7:1")).toHaveLength(1);
		expect(h.store.history("dm:7:2")).toEqual([]);
		expect(submits).toBe(0);
		h.store.close();
	});

	test("held pre-command media is archived while post-command text enters only the new conversation", async () => {
		const h = routerHarness({ ...baseConfig, operators: [1, chat.id] });
		const old = h.store.rollDm(chat.id, "/w");
		let entered: () => void = () => {};
		let release: () => void = () => {};
		const downloading = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.env.api.getFile = async () => {
			entered();
			await held;
			throw new Error("synthetic download failure");
		};
		const targets: string[] = [];
		h.env.deps.runtime.submitPersisted = (conv, _message, sink) => {
			targets.push(conv.id);
			void sink.onDone({ kind: "completed" });
			return true;
		};
		handleMessage(
			h.env,
			tgMsg({
				message_id: 9,
				chat,
				caption: "old photo",
				photo: [{ file_id: "f", file_unique_id: "u", width: 8, height: 8 }],
			}),
			9,
		);
		await downloading;
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		handleMessage(h.env, tgMsg({ message_id: 11, chat, text: "new question" }), 11);
		release();
		await h.env.intake.get("dm:7");
		await flushConversation(h.env, "dm:7", batch(h));
		expect(JSON.stringify(h.store.history(old.id))).toContain("old photo");
		expect(h.store.history("dm:7:2")[0]?.parts.slice(0, -1)).toEqual([{ type: "text", text: "new question" }]);
		expect(targets).toEqual(["dm:7:2"]);
		expect(h.env.inbox.pending()).toEqual([]);
		h.store.close();
	});

	test("boot replay honours the durable history-only assignment without starting a turn", async () => {
		const h = routerHarness();
		const old = h.store.rollDm(chat.id, "/w");
		handleMessage(h.env, tgMsg({ message_id: 9, chat, text: "old question" }), 9);
		await h.env.intake.get("dm:7");
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		const filename = h.store.db.filename;
		h.store.close();
		const reopened = openStore(filename);
		h.env.deps.store = reopened;
		h.env.inbox = openTelegramInbox(reopened.db);
		h.env.pings = openPings(reopened.db);
		h.env.intake = new Map();
		h.env.buffer = new CoalescingBuffer(
			60_000,
			(id, items) => flushConversation(h.env, id, items),
			120_000,
		);
		let submits = 0;
		h.env.deps.runtime.submitPersisted = () => {
			submits++;
			return true;
		};
		await replayInbox(h.env);
		await Promise.all([...h.env.intake.values()]);
		await h.env.buffer.drain();
		expect(reopened.history(old.id)[0]?.parts.slice(0, -1)).toEqual([{ type: "text", text: "old question" }]);
		expect(reopened.history("dm:7:2")).toEqual([]);
		expect(submits).toBe(0);
		expect(h.env.inbox.pending()).toEqual([]);
		reopened.close();
	});

	test("navigation persistence failure rolls back the selection and prevents update acknowledgement", async () => {
		const h = routerHarness();
		handleMessage(h.env, tgMsg({ message_id: 10, chat, text: "/new" }), 10);
		const old = h.store.currentDm(chat.id)!;
		handleMessage(h.env, tgMsg({ message_id: 11, chat, text: "pending" }), 11);
		await h.env.intake.get("dm:7");
		h.store.db.run(`CREATE TRIGGER reject_navigation BEFORE INSERT ON tg_dm_navigation
			BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
		expect(() =>
			handleMessageDurably(h.env, tgMsg({ message_id: 12, chat, text: "/new" }), 12),
		).toThrow(InboxRecordError);
		expect(h.store.currentDm(chat.id)?.id).toBe(old.id);
		expect(h.store.get("dm:7:2")).toBeNull();
		expect(h.env.inbox.archivedTarget(11, "dm:7")).toBeNull();
		expect(h.env.inbox.pending().map((row) => row.updateId)).toEqual([11]);
		expect(h.stopped).toEqual([]);
		h.store.close();
	});

	for (const multipleArchives of [false, true]) {
		test(`partial flush failure retries only pending rows${multipleArchives ? " across multiple archive targets" : ""}`, async () => {
			const h = routerHarness({ ...baseConfig, operators: [1, chat.id] });
			h.store.rollDm(chat.id, "/w");
			const targets: string[] = [];
			h.env.deps.runtime.submitPersisted = (conv, _message, sink) => {
				targets.push(conv.id);
				void sink.onDone({ kind: "completed" });
				return true;
			};
			h.env.buffer = new CoalescingBuffer(
				60_000,
				(id, items) => flushConversation(h.env, id, items),
				120_000,
			);
			handleMessage(h.env, tgMsg({ message_id: 1, chat, text: "first archived" }), 1);
			await h.env.intake.get("dm:7");
			handleMessage(h.env, tgMsg({ message_id: 2, chat, text: "/new" }), 2);
			handleMessage(h.env, tgMsg({ message_id: 3, chat, text: "second input" }), 3);
			await h.env.intake.get("dm:7");
			if (multipleArchives) {
				handleMessage(h.env, tgMsg({ message_id: 4, chat, text: "/new" }), 4);
				handleMessage(h.env, tgMsg({ message_id: 5, chat, text: "normal input" }), 5);
				await h.env.intake.get("dm:7");
			}
			h.store.db.run(`CREATE TRIGGER reject_later_append BEFORE INSERT ON events
				WHEN NEW.conversation_id = 'dm:7:2'
				BEGIN SELECT RAISE(ABORT, 'synthetic later append failure'); END`);
			await expect(h.env.buffer.drain()).rejects.toThrow("buffer drain failed");
			expect(h.store.history("dm:7:1")).toHaveLength(1);
			expect(targets).toEqual([]);
			h.store.db.run("DROP TRIGGER reject_later_append");
			await h.env.buffer.drain();
			expect(h.store.history("dm:7:1")).toHaveLength(1);
			expect(h.store.history("dm:7:2")).toHaveLength(1);
			if (multipleArchives) expect(h.store.history("dm:7:3")).toHaveLength(1);
			expect(targets).toEqual([multipleArchives ? "dm:7:3" : "dm:7:2"]);
			expect(h.env.inbox.pending()).toEqual([]);
			h.store.close();
		});
	}
});
