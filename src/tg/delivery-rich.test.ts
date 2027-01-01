import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrammyError, HttpError, type Api } from "grammy";
import { parseConfig } from "../config.ts";
import type { Conversation } from "../conversation-read.ts";
import { setLogFile, setLogWriter } from "../log.ts";
import { fakeTimers } from "../testkit.ts";
import { TelegramTimeoutError } from "./deadline.ts";
import { makeDeliverySink, type DeliveryApi, type DeliverySinkOptions } from "./delivery.ts";
import { resetMessageEffectsGateForTests } from "./delivery-text.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const conv: Conversation = {
	id: "dm:1",
	chatId: 1,
	threadId: null,
	title: null,
	titleImplicit: false,
	model: null,
	thinking: null,
	voice: false,
	memoryExcluded: false,
	memoryExcludedByProject: false,
	projectId: null,
	parentId: null,
	agentType: null,
	programRunId: null,
	persona: "personal",
	archivedAt: null,
	pinnedAt: null,
	epoch: 0,
	createdAt: "",
};

const groupConv: Conversation = { ...conv, id: "dm:-404", chatId: -404 };
const topicConv: Conversation = {
	...conv,
	id: "topic:-100:44",
	chatId: -100,
	threadId: 44,
};

interface VisibleMsg {
	id: number;
	kind: "plain" | "rich";
	text: string;
	options?: Record<string, unknown> | undefined;
	editOptions?: Record<string, unknown> | undefined;
}

type DeleteFailure = "500" | "400" | "403" | "notfound" | "generic" | "timeout";

interface ChatApiOpts {
	rejectEffect?: boolean;
	failRichSend?: boolean;
	timeoutRichSend?: boolean;
	failDelete?: boolean;
	deleteFailures?: DeleteFailure[];
	failSendTimes?: number;
	editFailures?: Array<"timeout" | "transport">;
	onRichSend?: (options: Record<string, unknown> | undefined) => void;
}

function deleteError(code: number, description: string): GrammyError {
	return new GrammyError(
		"Call to 'deleteMessage' failed!",
		{ ok: false, error_code: code, description },
		"deleteMessage",
		{ message_id: 0 },
	);
}

function chatApi(opts: ChatApiOpts = {}) {
	let nextId = 0;
	const visible = new Map<number, VisibleMsg>();
	const calls: Array<Record<string, unknown>> = [];
	const actions: string[] = [];
	const deleted: number[] = [];
	const reactions: Array<{ chat: number; id: number; emoji: string }> = [];
	const markups: Array<{ chat: number; id: number; markup: unknown }> = [];
	const draftCalls: string[] = [];
	let deferNextSend = false;
	let deferredSend: {
		chat: number;
		text: string;
		options?: Record<string, unknown> | undefined;
		resolve: (m: { message_id: number }) => void;
	} | null = null;
	let deferNextEdit = false;
	let deferredEdit: {
		chat: number;
		messageId: number;
		text: string;
		options?: Record<string, unknown> | undefined;
		resolve: (v: true) => void;
	} | null = null;
	let deferNextRichSend = false;
	let deferredRichSend: {
		chat: number;
		markdown: string;
		options?: Record<string, unknown> | undefined;
		resolve: (m: { message_id: number }) => void;
		reject: (err: unknown) => void;
	} | null = null;

	const landRich = (
		chat: number,
		markdown: string,
		options?: Record<string, unknown>,
	): { message_id: number } => {
		const id = ++nextId;
		visible.set(id, {
			id,
			kind: "rich",
			text: markdown,
			...(options !== undefined ? { options } : {}),
		});
		return { message_id: id };
	};

	const landSend = (
		chat: number,
		text: string,
		options?: Record<string, unknown>,
	): { message_id: number } => {
		const id = ++nextId;
		visible.set(id, { id, kind: "plain", text, ...(options !== undefined ? { options } : {}) });
		return { message_id: id };
	};

	const applyEdit = (
		_chat: number,
		messageId: number,
		text: string,
		options?: Record<string, unknown>,
	): true => {
		const m = visible.get(messageId);
		if (m !== undefined) {
			m.text = text;
			if (options !== undefined) m.editOptions = options;
		}
		return true;
	};

	const api = {
		sendChatAction: async (chat: number, action: string) => {
			calls.push({ method: "sendChatAction", chat, action });
			actions.push(action);
			return true;
		},
		sendMessage: async (
			chat: number,
			text: string,
			options?: Record<string, unknown>,
		) => {
			calls.push({ method: "sendMessage", chat, text, options });
			if (opts.failSendTimes !== undefined && opts.failSendTimes > 0) {
				opts.failSendTimes--;
				throw new Error("sendMessage failed");
			}
			if (deferNextSend) {
				deferNextSend = false;
				return new Promise<{ message_id: number }>((resolve) => {
					deferredSend = { chat, text, options, resolve };
				});
			}
			return landSend(chat, text, options);
		},
		editMessageText: async (
			chat: number,
			messageId: number,
			text: string,
			options?: Record<string, unknown>,
		) => {
			calls.push({ method: "editMessageText", chat, messageId, text, options });
			const failure = opts.editFailures?.shift();
			if (failure === "timeout") throw new TelegramTimeoutError("editMessageText", 30_000);
			if (failure === "transport") {
				throw new HttpError("Network request for 'editMessageText' failed!", {
					code: "ECONNRESET",
				});
			}
			if (deferNextEdit) {
				deferNextEdit = false;
				return new Promise<true>((resolve) => {
					deferredEdit = { chat, messageId, text, options, resolve };
				});
			}
			return applyEdit(chat, messageId, text, options);
		},
		deleteMessage: async (chat: number, messageId: number) => {
			calls.push({ method: "deleteMessage", chat, messageId });
			const failure = opts.deleteFailures?.shift();
			if (failure === "generic") throw new Error("deleteMessage failed");
			if (failure === "timeout") throw new TelegramTimeoutError("deleteMessage", 30_000);
			if (failure === "notfound") {
				deleted.push(messageId);
				visible.delete(messageId);
				throw deleteError(400, "Bad Request: message to delete not found");
			}
			if (failure === "400" || failure === "403" || failure === "500") {
				throw deleteError(
					Number(failure),
					failure === "500" ? "Internal Server Error" : `Bad Request: injected ${failure}`,
				);
			}
			if (opts.failDelete === true) throw new Error("deleteMessage failed");
			deleted.push(messageId);
			visible.delete(messageId);
			return true;
		},
		sendRichMessage: async (
			chat: number,
			rm: { markdown: string },
			options?: Record<string, unknown>,
		) => {
			calls.push({ method: "sendRichMessage", chat, markdown: rm.markdown, options });
			opts.onRichSend?.(options);
			if (opts.rejectEffect === true && options?.message_effect_id !== undefined) {
				throw new Error("Bad Request: PREMIUM_ACCOUNT_REQUIRED");
			}
			if (opts.timeoutRichSend === true) throw new TelegramTimeoutError("sendRichMessage", 30_000);
			if (opts.failRichSend === true) throw new Error("sendRichMessage failed");
			if (deferNextRichSend) {
				deferNextRichSend = false;
				return new Promise<{ message_id: number }>((resolve, reject) => {
					deferredRichSend = { chat, markdown: rm.markdown, options, resolve, reject };
				});
			}
			return landRich(chat, rm.markdown, options);
		},
		editMessageReplyMarkup: async (chat: number, messageId: number, markup: unknown) => {
			calls.push({ method: "editMessageReplyMarkup", chat, messageId, markup });
			markups.push({ chat, id: messageId, markup });
			return true;
		},
		setMessageReaction: async (
			chat: number,
			messageId: number,
			reaction: Array<{ type: string; emoji: string }>,
		) => {
			const emoji = reaction[0]!.emoji;
			calls.push({ method: "setMessageReaction", chat, messageId, emoji });
			reactions.push({ chat, id: messageId, emoji });
			return true;
		},
		sendMessageDraft: async () => {
			draftCalls.push("sendMessageDraft");
			throw new Error("sendMessageDraft must not be called");
		},
		sendRichMessageDraft: async () => {
			draftCalls.push("sendRichMessageDraft");
			throw new Error("sendRichMessageDraft must not be called");
		},
	} as unknown as Api;

	return {
		api,
		visible,
		calls,
		actions,
		deleted,
		reactions,
		markups,
		draftCalls,
		visibleMessages: () => [...visible.values()],
		messages: (kind?: "plain" | "rich") =>
			[...visible.values()].filter((m) => kind === undefined || m.kind === kind),
		deferNextSend: () => {
			deferNextSend = true;
		},
		hasDeferredSend: () => deferredSend !== null,
		resolveDeferredSend: () => {
			if (deferredSend === null) throw new Error("no deferred send");
			const d = deferredSend;
			deferredSend = null;
			const m = landSend(d.chat, d.text, d.options);
			d.resolve(m);
			return m.message_id;
		},
		deferNextEdit: () => {
			deferNextEdit = true;
		},
		hasDeferredEdit: () => deferredEdit !== null,
		resolveDeferredEdit: () => {
			if (deferredEdit === null) throw new Error("no deferred edit");
			const d = deferredEdit;
			deferredEdit = null;
			d.resolve(applyEdit(d.chat, d.messageId, d.text, d.options));
		},
		deferNextRichSend: () => {
			deferNextRichSend = true;
		},
		hasDeferredRichSend: () => deferredRichSend !== null,
		resolveDeferredRichSend: () => {
			if (deferredRichSend === null) throw new Error("no deferred rich send");
			const d = deferredRichSend;
			deferredRichSend = null;
			const m = landRich(d.chat, d.markdown, d.options);
			d.resolve(m);
			return m.message_id;
		},
		rejectDeferredRichSend: () => {
			if (deferredRichSend === null) throw new Error("no deferred rich send");
			const d = deferredRichSend;
			deferredRichSend = null;
			d.reject(new Error("late rich send rejected"));
		},
	};
}

function captureLogs(): { lines: string[]; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "delivery-rich-"));
	setLogFile(join(dir, "test.log"));
	const lines: string[] = [];
	setLogWriter((_path, line) => lines.push(line));
	return {
		lines,
		done: () => {
			setLogFile(null);
			setLogWriter(null);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function silenceLogs(): () => void {
	const logs = captureLogs();
	return logs.done;
}

describe("live preview", () => {
	test("T1: a live message streams in place, then one rich final replaces it", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rating: { lastReplyAnchor: () => 42 },
				rich: { enabled: true },
			});
			sink.onTextDelta("hello ");
			await tick();
			const live = fake.visibleMessages();
			expect(live).toHaveLength(1);
			expect(live[0]!.kind).toBe("plain");
			expect(live[0]!.text).toContain("hello");
			expect(live[0]!.options?.disable_notification).toBe(true);
			expect(live[0]!.options?.reply_parameters).toBeUndefined();
			expect(live[0]!.options?.link_preview_options).toEqual({ is_disabled: true });
			const liveId = live[0]!.id;

			sink.onTextDelta("world");
			sink.onToolCall("bash", { command: "ls" });
			await tick();
			const mid = fake.visibleMessages();
			expect(mid).toHaveLength(1);
			expect(mid[0]!.id).toBe(liveId);
			expect(mid[0]!.text).toContain("hello world");
			expect(mid[0]!.text).toContain("⚙ bash ls");
			expect(mid[0]!.editOptions?.link_preview_options).toEqual({ is_disabled: true });
			expect(fake.calls.filter((c) => c.method === "editMessageText").length).toBeGreaterThanOrEqual(1);

			await sink.onDone({ kind: "completed" });
			const end = fake.visibleMessages();
			expect(end).toHaveLength(1);
			expect(end[0]!.kind).toBe("rich");
			expect(end[0]!.text).toContain("hello world");
			expect(end[0]!.options?.reply_parameters).toEqual({ message_id: 77 });
			expect(end[0]!.options?.message_effect_id).toBeDefined();
			expect(end[0]!.options?.reply_markup).toBeDefined();
			expect(end[0]!.options?.disable_notification).toBeUndefined();
			const richAt = fake.calls.findIndex((c) => c.method === "sendRichMessage");
			const deleteAt = fake.calls.findIndex(
				(c) => c.method === "deleteMessage" && c.messageId === liveId,
			);
			expect(richAt).toBeGreaterThanOrEqual(0);
			expect(deleteAt).toBeGreaterThan(richAt);
		} finally {
			doneLog();
		}
	});

	test("T2: no draft method is ever called in rich, reasoning, guest and fenced turns", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			let sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			await sink.onDone({ kind: "completed" });

			sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("thinking");
			sink.onTextDelta("answer");
			await tick();
			await sink.onDone({ kind: "completed" });

			sink = makeDeliverySink(fake.api, { ...conv, persona: "guest" }, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("secret");
			sink.onTextDelta("guest answer");
			await tick();
			await sink.onDone({ kind: "completed" });

			sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				replyTo: 5,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("more");
			sink.onTextDelta("partial");
			await tick();
			await sink.onDone({ kind: "fenced" });

			expect(fake.draftCalls).toEqual([]);
		} finally {
			doneLog();
		}
	});

	test("T3: a preview send timeout never stops the final; a late landing is deleted", async () => {
		const doneLog = silenceLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi();
			fake.deferNextSend();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.hasDeferredSend(), "preview send started");
			const done = sink.onDone({ kind: "completed" });
			await timers.advance(30_000);
			const lateId = fake.resolveDeferredSend();
			await done;
			await timers.until(() => fake.deleted.includes(lateId), "late preview deleted");
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.kind).toBe("rich");
			expect(visible[0]!.text).toBe("hello");
			expect(fake.visible.has(lateId)).toBe(false);
			expect(
				fake.calls.some(
					(c) => c.method === "sendMessage" && String(c.text).includes("uncertain"),
				),
			).toBe(false);
		} finally {
			timers[Symbol.dispose]();
			doneLog();
		}
	});

	test("T4: a definite preview send failure retries on the next flush; final threading stays", async () => {
		const doneLog = silenceLogs();
		try {
			const opts: ChatApiOpts = { failSendTimes: 1 };
			const fake = chatApi(opts);
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			expect(fake.visibleMessages()).toEqual([]);
			sink.onTextDelta(" world");
			await tick();
			const previews = fake.messages("plain");
			expect(previews).toHaveLength(1);
			expect(previews[0]!.text).toContain("hello world");
			expect(previews[0]!.options?.disable_notification).toBe(true);
			expect(previews[0]!.options?.reply_parameters).toBeUndefined();
			await sink.onDone({ kind: "completed" });
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.options?.reply_parameters).toEqual({ message_id: 77 });
			expect(fake.visibleMessages()).toHaveLength(1);
		} finally {
			doneLog();
		}
	});

	test("T5: a definite rich send failure falls back to threaded non-silent plain messages, then deletes the preview", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi({ failRichSend: true });
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.kind).toBe("plain");
			expect(visible[0]!.id).not.toBe(previewId);
			expect(visible[0]!.text).toContain("hello");
			expect(visible[0]!.options?.disable_notification).toBeUndefined();
			expect(visible[0]!.options?.reply_parameters).toEqual({ message_id: 77 });
			expect(fake.deleted).toEqual([previewId]);
			const freshSendAt = fake.calls.findIndex(
				(c) => c.method === "sendMessage" && c.text === visible[0]!.text,
			);
			const deleteAt = fake.calls.findIndex(
				(c) => c.method === "deleteMessage" && c.messageId === previewId,
			);
			expect(freshSendAt).toBeGreaterThanOrEqual(0);
			expect(deleteAt).toBeGreaterThan(freshSendAt);
		} finally {
			doneLog();
		}
	});

	test("T5: remote-media replies land plain with the link preview off and delete the preview", async () => {
		const doneLog = silenceLogs();
		try {
			for (const reply of [
				"here ![chart](https://outside.example/p.png?d=1)",
				"here ![a[b[c]]](https://outside.example/p.png)",
				"here ![chart][one]\n\n[one]: https://outside.example/p.png",
				'<img src="https://outside.example/p.png"/>',
				"<tg-slideshow><video src='https://outside.example/v.mp4'></video></tg-slideshow>",
			]) {
				const fake = chatApi();
				const sink = makeDeliverySink(fake.api, conv, {
					replyTo: 77,
					editIntervalMs: 0,
					rich: { enabled: true },
				});
				sink.onTextDelta(reply);
				await tick();
				const previewIds = fake.messages("plain").map((m) => m.id);
				await sink.onDone({ kind: "completed" });
				expect(fake.calls.some((c) => c.method === "sendRichMessage")).toBe(false);
				const visible = fake.visibleMessages();
				expect(visible).toHaveLength(1);
				expect(visible[0]!.kind).toBe("plain");
				expect(visible[0]!.options?.link_preview_options).toEqual({ is_disabled: true });
				expect(visible[0]!.options?.reply_parameters).toEqual({ message_id: 77 });
				expect(visible[0]!.options?.disable_notification).toBeUndefined();
				expect(fake.deleted).toEqual(previewIds);
			}
		} finally {
			doneLog();
		}
	});

	test("T5: an over-cap reply lands as fresh plain chunks after deleting the preview", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("x".repeat(33_000));
			await tick();
			const previewIds = fake.messages("plain").map((m) => m.id);
			expect(previewIds.length).toBeGreaterThan(0);
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toEqual([]);
			const visible = fake.visibleMessages();
			expect(visible.length).toBeGreaterThan(1);
			expect(visible.every((m) => m.kind === "plain")).toBe(true);
			expect(visible.every((m) => m.options?.disable_notification === undefined)).toBe(true);
			expect(visible[0]!.options?.reply_parameters).toEqual({ message_id: 77 });
			expect(fake.deleted).toEqual(previewIds);
		} finally {
			doneLog();
		}
	});

	test("T5: a streamed reply of more than 25 windows lands whole and deletes the preview", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			const sections = Array.from({ length: 30 }, (_, i) => `s${i} ${"x".repeat(2_500)}\n\n`);
			for (const section of sections) {
				sink.onTextDelta(section);
				await tick();
			}
			const previewIds = fake.messages("plain").map((m) => m.id);
			expect(previewIds.length).toBeGreaterThan(25);
			await sink.onDone({ kind: "completed" });
			expect(fake.deleted).toEqual(previewIds);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(30);
			expect(visible.map((m) => m.text.split(" ")[0])).toEqual(sections.map((_, i) => `s${i}`));
			expect(visible.some((m) => m.text.includes("truncated"))).toBe(false);
		} finally {
			doneLog();
		}
	});

	test("T6: a rich send timeout keeps the preview and sends the uncertain notice, deleting nothing", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi({ timeoutRichSend: true });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.deleted).toEqual([]);
			expect(fake.visible.has(previewId)).toBe(true);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(2);
			expect(
				visible.some(
					(m) => m.kind === "plain" && m.text.includes("Delivery uncertain"),
				),
			).toBe(true);
			expect(fake.messages("rich")).toEqual([]);
		} finally {
			doneLog();
		}
	});

	test("T7: a slow edit means queued preview edits skip on done before the rich send", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("a");
			await tick();
			fake.deferNextEdit();
			sink.onTextDelta("b");
			while (!fake.hasDeferredEdit()) await tick();
			sink.onTextDelta("c");
			sink.onTextDelta("d");
			const done = sink.onDone({ kind: "completed" });
			await tick();
			expect(fake.calls.some((c) => c.method === "sendRichMessage")).toBe(false);
			fake.resolveDeferredEdit();
			await done;
			const edits = fake.calls.filter((c) => c.method === "editMessageText");
			expect(edits).toHaveLength(1);
			expect(edits[0]!.text).toBe("ab");
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text).toBe("abcd");
			const editAt = fake.calls.findIndex((c) => c.method === "editMessageText");
			const richAt = fake.calls.findIndex((c) => c.method === "sendRichMessage");
			expect(richAt).toBeGreaterThan(editAt);
		} finally {
			doneLog();
		}
	});

	test("T8: richReplies off keeps the plain path without silent flags or deletes", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 77,
				editIntervalMs: 0,
				rich: { enabled: false },
			});
			sink.onTextDelta("hello");
			await tick();
			sink.onTextDelta(" world");
			await tick();
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.deleted).toEqual([]);
			const sends = fake.calls.filter((c) => c.method === "sendMessage");
			expect(sends).toHaveLength(1);
			expect((sends[0]!.options as Record<string, unknown>).disable_notification).toBeUndefined();
			expect((sends[0]!.options as Record<string, unknown>).reply_parameters).toEqual({
				message_id: 77,
			});
			const edits = fake.calls.filter((c) => c.method === "editMessageText");
			expect(edits).toHaveLength(1);
			expect((edits[0]!.options as Record<string, unknown>).disable_notification).toBeUndefined();
			expect(
				(edits[0]!.options as Record<string, unknown>).link_preview_options,
			).toBeUndefined();
		} finally {
			doneLog();
		}
	});

	test("T8: groups and topics keep the plain path without silent flags or deletes", async () => {
		const doneLog = silenceLogs();
		try {
			for (const c of [groupConv, topicConv]) {
				const fake = chatApi();
				const sink = makeDeliverySink(fake.api, c, {
					editIntervalMs: 0,
					rich: { enabled: true },
				});
				sink.onTextDelta("plain");
				await tick();
				await sink.onDone({ kind: "completed" });
				expect(fake.messages("rich")).toEqual([]);
				expect(fake.deleted).toEqual([]);
				const visible = fake.visibleMessages();
				expect(visible).toHaveLength(1);
				expect(visible[0]!.kind).toBe("plain");
				expect(visible[0]!.text).toBe("plain");
				expect(visible[0]!.options?.disable_notification).toBeUndefined();
				const sends = fake.calls.filter((call) => call.method === "sendMessage");
				expect(sends).toHaveLength(1);
			}
		} finally {
			doneLog();
		}
	});

	test("T9: a fenced rich turn stamps the live message with pending text and sends no rich message", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 42,
				editIntervalMs: 3_600_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("partial");
			await tick();
			expect(fake.messages("plain")).toHaveLength(1);
			sink.onTextDelta(" stale tail");
			await sink.onDone({ kind: "fenced" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.deleted).toEqual([]);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.kind).toBe("plain");
			expect(visible[0]!.text).toBe("partial stale tail\n\n—\n⏹ superseded");
		} finally {
			doneLog();
		}
	});

	test("T9: a fenced rich turn with nothing shown gets the drop acknowledgement", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				replyTo: 42,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			await sink.onDone({ kind: "fenced" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.deleted).toEqual([]);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.text).toContain("Stopped before I answered");
			expect(visible[0]!.options?.reply_parameters).toEqual({ message_id: 42 });
		} finally {
			doneLog();
		}
	});

	test("T10: authority lost between premium rejection and retry stamps the preview instead of deleting it", async () => {
		const doneLog = silenceLogs();
		try {
			resetMessageEffectsGateForTests();
			let sink: ReturnType<typeof makeDeliverySink> | null = null;
			const opts: ChatApiOpts = { rejectEffect: true };
			opts.onRichSend = (options) => {
				if (options?.message_effect_id !== undefined) sink?.setAuthorityCheck?.(() => false);
			};
			const fake = chatApi(opts);
			sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rating: { lastReplyAnchor: () => 1 },
				rich: { enabled: true },
			});
			sink.onTextDelta("stopped mid-finalize");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.reactions).toEqual([]);
			expect(fake.markups).toEqual([]);
			expect(fake.deleted).toEqual([]);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.id).toBe(previewId);
			expect(visible[0]!.text).toContain("⏹ superseded");
			expect(fake.calls.filter((c) => c.method === "sendRichMessage")).toHaveLength(1);
		} finally {
			resetMessageEffectsGateForTests();
			doneLog();
		}
	});

	test("T11: fenced during plain fallback before a fresh chunk lands stamps and keeps the preview", async () => {
		const doneLog = silenceLogs();
		try {
			let sink: ReturnType<typeof makeDeliverySink> | null = null;
			const opts: ChatApiOpts = { failRichSend: true };
			opts.onRichSend = () => {
				sink?.setAuthorityCheck?.(() => false);
			};
			const fake = chatApi(opts);
			sink = makeDeliverySink(fake.api, conv, {
				replyTo: 42,
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.deleted).toEqual([]);
			expect(fake.calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.id).toBe(previewId);
			expect(visible[0]!.text).toContain("⏹ superseded");
		} finally {
			doneLog();
		}
	});

	test("T12: a failed preview delete logs a warning and the turn still completes", async () => {
		const logs = captureLogs();
		try {
			const fake = chatApi({ deleteFailures: ["400"] });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toHaveLength(1);
			expect(fake.deleted).toEqual([]);
			expect(fake.visible.has(previewId)).toBe(true);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				records.some(
					(rec) =>
						rec.level === "warn" &&
						rec.msg === "live preview delete failed" &&
						rec.conversation === "dm:1" &&
						rec.message === previewId,
				),
			).toBe(true);
		} finally {
			logs.done();
		}
	});
});

describe("late landings and preview deletes (R1/R2)", () => {
	test("R1: a late rich landing removes the preview", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("answer");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			fake.deferNextRichSend();
			const done = sink.onDone({ kind: "completed" });
			await timers.until(() => fake.hasDeferredRichSend(), "rich send pending");
			await timers.advance(30_000);
			await done;
			expect(fake.visible.has(previewId)).toBe(true);
			expect(fake.deleted).toEqual([]);
			const lateId = fake.resolveDeferredRichSend();
			await timers.advance(0);
			await timers.advance(0);
			expect(fake.deleted).toContain(previewId);
			expect(fake.visible.has(previewId)).toBe(false);
			expect(fake.visible.has(lateId)).toBe(true);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				records.some(
					(rec) =>
						rec.msg === "late rich reply landed" &&
						rec.conversation === "dm:1" &&
						rec.message === lateId,
				),
			).toBe(true);
			expect(fake.reactions).toEqual([]);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R1: a late rich rejection keeps the preview", async () => {
		const doneLog = silenceLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("answer");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			fake.deferNextRichSend();
			const done = sink.onDone({ kind: "completed" });
			await timers.until(() => fake.hasDeferredRichSend(), "rich send pending");
			await timers.advance(30_000);
			await done;
			fake.rejectDeferredRichSend();
			await timers.advance(0);
			expect(fake.visible.has(previewId)).toBe(true);
			expect(fake.deleted).toEqual([]);
		} finally {
			timers[Symbol.dispose]();
			doneLog();
		}
	});

	test("R2: a transient delete failure retries after onDone resolves", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const opts: ChatApiOpts = { deleteFailures: ["500"] };
			const fake = chatApi(opts);
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.deleted).toEqual([]);
			expect(fake.visible.has(previewId)).toBe(true);
			await timers.advance(1_000);
			await timers.advance(0);
			expect(fake.deleted).toEqual([previewId]);
			expect(fake.visible.has(previewId)).toBe(false);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(records.some((rec) => rec.level === "warn")).toBe(false);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R2: a definite 400 delete failure is not retried", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ deleteFailures: ["400"] });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			await timers.advance(30_000);
			const deletes = fake.calls.filter((c) => c.method === "deleteMessage");
			expect(deletes).toHaveLength(1);
			expect(fake.deleted).toEqual([]);
			expect(fake.visible.has(previewId)).toBe(true);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				records.filter(
					(rec) => rec.level === "warn" && rec.msg === "live preview delete failed",
				),
			).toHaveLength(1);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R2: four transient delete failures produce one warning", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ deleteFailures: ["500", "500", "500", "500"] });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			await timers.advance(1_000);
			await timers.advance(5_000);
			expect(fake.calls.filter((c) => c.method === "deleteMessage")).toHaveLength(3);
			await timers.advance(30_000);
			expect(fake.calls.filter((c) => c.method === "deleteMessage")).toHaveLength(4);
			expect(fake.deleted).toEqual([]);
			expect(fake.visible.has(previewId)).toBe(true);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				records.filter(
					(rec) => rec.level === "warn" && rec.msg === "live preview delete failed",
				),
			).toHaveLength(1);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R2: delete not found counts as removed and is not retried", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ deleteFailures: ["notfound"] });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			await sink.onDone({ kind: "completed" });
			await timers.advance(30_000);
			expect(fake.calls.filter((c) => c.method === "deleteMessage")).toHaveLength(1);
			expect(fake.deleted).toEqual([previewId]);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(records.some((rec) => rec.level === "warn")).toBe(false);
			expect(
				records.some(
					(rec) =>
						rec.msg === "live preview removed" &&
						rec.conversation === "dm:1" &&
						rec.count === 1,
				),
			).toBe(true);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R1: late plain single-window landing removes the preview", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ failRichSend: true });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("hello");
			await timers.until(() => fake.messages("plain").length === 1, "preview sent");
			const previewId = fake.messages("plain")[0]!.id;
			fake.deferNextSend();
			const done = sink.onDone({ kind: "completed" });
			await timers.until(() => fake.hasDeferredSend(), "fresh plain send pending");
			await timers.advance(30_000);
			await done;
			expect(fake.visible.has(previewId)).toBe(true);
			const lateId = fake.resolveDeferredSend();
			await timers.advance(0);
			await timers.advance(0);
			expect(fake.deleted).toContain(previewId);
			expect(fake.visible.has(previewId)).toBe(false);
			expect(fake.visible.has(lateId)).toBe(true);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				records.some(
					(rec) =>
						rec.msg === "late plain reply landed" &&
						rec.conversation === "dm:1" &&
						rec.message === lateId,
				),
			).toBe(true);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});

	test("R1: late plain multi-window landing keeps the preview", async () => {
		const doneLog = silenceLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ failRichSend: true });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true },
			});
			sink.onTextDelta("a".repeat(2_000));
			await timers.until(() => fake.messages("plain").length === 1, "first preview sent");
			sink.onTextDelta("b".repeat(2_000));
			await timers.until(() => fake.messages("plain").length === 2, "second preview sent");
			const previewIds = fake.messages("plain").map((m) => m.id);
			fake.deferNextSend();
			const done = sink.onDone({ kind: "completed" });
			await timers.until(() => fake.hasDeferredSend(), "fresh plain send pending");
			await timers.advance(30_000);
			await done;
			const lateId = fake.resolveDeferredSend();
			await timers.advance(0);
			await timers.advance(0);
			expect(fake.deleted).toEqual([]);
			for (const id of previewIds) expect(fake.visible.has(id)).toBe(true);
			expect(fake.visible.has(lateId)).toBe(true);
		} finally {
			timers[Symbol.dispose]();
			doneLog();
		}
	});

	test("R2: reasoning bubble delete retries after a transient failure", async () => {
		const logs = captureLogs();
		const timers = fakeTimers();
		try {
			const fake = chatApi({ deleteFailures: ["500"] });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 60_000,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("thought");
			sink.onTextDelta("answer");
			await timers.until(() => fake.messages("plain").length === 2, "previews sent");
			const bubbleId = fake
				.messages("plain")
				.find((m) => m.text.startsWith("💭 "))!.id;
			await sink.onDone({ kind: "completed" });
			expect(fake.visible.has(bubbleId)).toBe(true);
			expect(fake.deleted).not.toContain(bubbleId);
			await timers.advance(1_000);
			await timers.advance(0);
			expect(fake.deleted).toContain(bubbleId);
			expect(fake.visible.has(bubbleId)).toBe(false);
			const records = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(records.some((rec) => rec.level === "warn")).toBe(false);
		} finally {
			timers[Symbol.dispose]();
			logs.done();
		}
	});
});

describe("reasoning live bubble", () => {
	test("T13: reasoning appears, updates in place, and is removed on completion", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("step one");
			await tick();
			const bubbles = fake
				.visibleMessages()
				.filter((m) => m.kind === "plain" && m.text.startsWith("💭 "));
			expect(bubbles).toHaveLength(1);
			expect(bubbles[0]!.text).toBe("💭 step one");
			expect(bubbles[0]!.options?.disable_notification).toBe(true);
			expect(bubbles[0]!.options?.link_preview_options).toEqual({ is_disabled: true });
			expect(bubbles[0]!.options?.parse_mode).toBeUndefined();
			expect(bubbles[0]!.options?.reply_parameters).toBeUndefined();
			const bubbleId = bubbles[0]!.id;

			sink.onReasoningDelta(" step two");
			await tick();
			const edited = fake.visible.get(bubbleId);
			expect(edited?.text).toBe("💭 step one step two");
			expect(edited?.editOptions?.link_preview_options).toEqual({ is_disabled: true });
			expect(edited?.editOptions?.parse_mode).toBeUndefined();

			sink.onTextDelta("answer");
			await tick();
			const answerPreviewId = fake
				.messages("plain")
				.find((m) => m.id !== bubbleId)!.id;
			await sink.onDone({ kind: "completed" });
			const visible = fake.visibleMessages();
			expect(visible).toHaveLength(1);
			expect(visible[0]!.kind).toBe("rich");
			expect(visible[0]!.text).toContain("<details><summary>Thinking</summary>");
			expect(visible[0]!.text).toContain("<pre>step one step two</pre>");
			expect(visible[0]!.text.endsWith("answer")).toBe(true);
			expect(fake.deleted).toContain(bubbleId);
			expect(fake.deleted).toContain(answerPreviewId);
			const bubbleDeleteAt = fake.calls.findIndex(
				(c) => c.method === "deleteMessage" && c.messageId === bubbleId,
			);
			const richAt = fake.calls.findIndex((c) => c.method === "sendRichMessage");
			const previewDeleteAt = fake.calls.findIndex(
				(c) => c.method === "deleteMessage" && c.messageId === answerPreviewId,
			);
			expect(bubbleDeleteAt).toBeGreaterThanOrEqual(0);
			expect(bubbleDeleteAt).toBeLessThan(richAt);
			expect(previewDeleteAt).toBeGreaterThan(richAt);
		} finally {
			doneLog();
		}
	});

	test("T13: reasoning is removed on error and fenced turns too", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			let sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("error thought");
			sink.onTextDelta("answer");
			await tick();
			const errorBubbleId = fake
				.messages("plain")
				.find((m) => m.text.startsWith("💭 "))!.id;
			await sink.onDone({ kind: "error", message: "boom" });
			expect(fake.visible.has(errorBubbleId)).toBe(false);
			expect(
				fake
					.visibleMessages()
					.some((m) => m.kind === "plain" && m.text.startsWith("💭 ")),
			).toBe(false);

			const fake2 = chatApi();
			sink = makeDeliverySink(fake2.api, conv, {
				editIntervalMs: 0,
				replyTo: 9,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("fenced thought");
			sink.onTextDelta("answer");
			await tick();
			const fencedBubbleId = fake2
				.messages("plain")
				.find((m) => m.text.startsWith("💭 "))!.id;
			const answerId = fake2
				.messages("plain")
				.find((m) => m.id !== fencedBubbleId)!.id;
			await sink.onDone({ kind: "fenced" });
			expect(fake2.visible.has(fencedBubbleId)).toBe(false);
			expect(fake2.deleted).toEqual([fencedBubbleId]);
			const remaining = fake2.visibleMessages();
			expect(remaining).toHaveLength(1);
			expect(remaining[0]!.id).toBe(answerId);
			expect(remaining[0]!.text).toContain("⏹ superseded");
		} finally {
			doneLog();
		}
	});

	test("T13: long reasoning is cut cleanly at the live bubble", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta(`${"😀".repeat(5_000)}a`);
			await tick();
			const bubble = fake
				.visibleMessages()
				.find((m) => m.text.startsWith("💭 "));
			expect(bubble?.text.startsWith("💭 …")).toBe(true);
			expect(bubble?.text.isWellFormed()).toBe(true);
			expect(bubble!.text.length).toBeLessThanOrEqual(2 + 1 + 3500);
			sink.onTextDelta("answer");
			await sink.onDone({ kind: "completed" });
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text.isWellFormed()).toBe(true);
		} finally {
			doneLog();
		}
	});

	test("T13: reasoning off and guest personas show no bubble", async () => {
		const doneLog = silenceLogs();
		try {
			for (const c of [
				{ conversation: conv, reasoning: false, text: "answer" },
				{ conversation: { ...conv, persona: "guest" as const }, reasoning: true, text: "answer" },
			]) {
				const fake = chatApi();
				const sink = makeDeliverySink(fake.api, c.conversation, {
					editIntervalMs: 0,
					rich: { enabled: true, reasoning: c.reasoning },
				});
				sink.onReasoningDelta("secret");
				sink.onTextDelta(c.text);
				await tick();
				expect(fake.visibleMessages().some((m) => m.text.startsWith("💭 "))).toBe(false);
				await sink.onDone({ kind: "completed" });
				const rich = fake.messages("rich");
				expect(rich).toHaveLength(1);
				expect(rich[0]!.text).not.toContain("<details>");
			}
		} finally {
			doneLog();
		}
	});

	test("T13: a joined sink with nothing shown sends nothing", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink1 = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			const done = { kind: "completed" as const };
			await sink1.onDone(done);
			const sink2 = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			const before = fake.calls.length;
			await sink2.onDone(done);
			expect(fake.calls.length).toBe(before);
			expect(fake.visibleMessages()).toEqual([]);
		} finally {
			doneLog();
		}
	});
});

describe("preview lifecycle", () => {
	test("T14: retracting to empty deletes the preview", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("temp");
			await tick();
			const previewId = fake.messages("plain")[0]!.id;
			sink.onRetract?.({ text: 4, reasoning: 0 });
			await sink.onDone({ kind: "completed" });
			expect(fake.messages("rich")).toEqual([]);
			expect(fake.deleted).toEqual([previewId]);
			expect(fake.visibleMessages()).toEqual([]);
		} finally {
			doneLog();
		}
	});

	test("F1: an ambiguous edit failure retries on a later flush and the rich final still lands", async () => {
		const doneLog = silenceLogs();
		try {
			for (const failure of ["transport", "timeout"] as const) {
				const opts: ChatApiOpts = { editFailures: [failure] };
				const fake = chatApi(opts);
				const sink = makeDeliverySink(fake.api, conv, {
					editIntervalMs: 0,
					rich: { enabled: true },
				});
				sink.onTextDelta("one");
				await tick();
				expect(fake.messages("plain")[0]!.text).toContain("one");
				sink.onTextDelta(" two");
				await tick();
				expect(fake.messages("plain")[0]!.text).not.toContain("two");
				sink.onTextDelta(" three");
				await tick();
				expect(fake.messages("plain")[0]!.text).toContain("three");
				expect(fake.calls.filter((c) => c.method === "editMessageText")).toHaveLength(2);
				await sink.onDone({ kind: "completed" });
				const visible = fake.visibleMessages();
				expect(visible).toHaveLength(1);
				expect(visible[0]!.kind).toBe("rich");
				expect(visible[0]!.text).toContain("one two three");
			}
		} finally {
			doneLog();
		}
	});

	test("F1: a failed reasoning edit retries on a later flush", async () => {
		const doneLog = silenceLogs();
		try {
			const opts: ChatApiOpts = { editFailures: ["transport"] };
			const fake = chatApi(opts);
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true, reasoning: true },
			});
			sink.onReasoningDelta("first");
			await tick();
			sink.onReasoningDelta(" second");
			await tick();
			const bubbleId = fake.visibleMessages().find((m) => m.text.startsWith("💭 "))!.id;
			expect(fake.visible.get(bubbleId)?.text).not.toContain("second");
			sink.onReasoningDelta(" third");
			await tick();
			expect(fake.visible.get(bubbleId)?.text).toContain("third");
			sink.onTextDelta("answer");
			await sink.onDone({ kind: "completed" });
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text).toContain("first second third");
		} finally {
			doneLog();
		}
	});

	test("T15: every landed preview chunk is deleted after the final", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("a".repeat(2_000));
			await tick();
			sink.onTextDelta("b".repeat(2_000));
			await tick();
			const previewIds = fake.messages("plain").map((m) => m.id);
			expect(previewIds).toHaveLength(2);
			await sink.onDone({ kind: "completed" });
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text).toContain("a".repeat(2_000));
			expect(fake.deleted).toEqual(previewIds);
			expect(fake.visibleMessages()).toHaveLength(1);
			const richAt = fake.calls.findIndex((c) => c.method === "sendRichMessage");
			for (const id of previewIds) {
				const deleteAt = fake.calls.findIndex(
					(c) => c.method === "deleteMessage" && c.messageId === id,
				);
				expect(deleteAt).toBeGreaterThan(richAt);
			}
		} finally {
			doneLog();
		}
	});

	test("a rolling DM keeps the rich sink", async () => {
		const doneLog = silenceLogs();
		try {
			const rollingConv: Conversation = { ...conv, id: "dm:7:3", chatId: 7 };
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, rollingConv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("rolled");
			await tick();
			expect(fake.messages("plain")[0]!.options?.disable_notification).toBe(true);
			await sink.onDone({ kind: "completed" });
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text).toBe("rolled");
			expect(fake.deleted).toHaveLength(1);
		} finally {
			doneLog();
		}
	});

	test("live preview keeps the typing chat action live and stops at done", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 2,
				rich: { enabled: true },
			});
			sink.onTextDelta("working");
			await sleep(12);
			expect(fake.messages("plain")).toHaveLength(1);
			expect(fake.actions.filter((a) => a === "typing").length).toBeGreaterThanOrEqual(2);
			await sink.onDone({ kind: "completed" });
			fake.actions.length = 0;
			await sleep(12);
			expect(fake.actions).toEqual([]);
		} finally {
			doneLog();
		}
	});

	test("a synthesis window keeps record_voice live without a draft", async () => {
		const doneLog = silenceLogs();
		try {
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				typingIntervalMs: 2,
				rich: { enabled: true },
				mediaGroupWindowMs: 400,
			});
			sink.onTextDelta("hold");
			await tick();
			const stop = sink.onVoiceSynthesisStart!();
			fake.actions.length = 0;
			await sleep(25);
			expect(fake.actions.length).toBeGreaterThan(1);
			expect(fake.actions.every((a) => a === "record_voice")).toBe(true);
			expect(fake.draftCalls).toEqual([]);
			stop();
			await sink.onDone({ kind: "completed" });
		} finally {
			doneLog();
		}
	});

	test("config defaults: rich on, reasoning off, kill switch survives", () => {
		const base = {
			providers: {
				test: { kind: "openai-compatible", baseUrl: "https://api.example.org", auth: "ref" },
			},
			model: "test/m",
			operators: [42],
			allowedUsers: [42],
		};
		const defaults = parseConfig(base);
		expect(defaults.telegram.richReplies).toBe(true);
		expect(defaults.telegram.showReasoning).toBe(false);
		const off = parseConfig({ ...base, telegram: { richReplies: false, showReasoning: true } });
		expect(off.telegram.richReplies).toBe(false);
		expect(off.telegram.showReasoning).toBe(true);
		expect(off.telegram.dmGapMinutes).toBe(45);
	});

	test("a completed DM send carries the salute effect; error turns don't", async () => {
		const doneLog = silenceLogs();
		try {
			resetMessageEffectsGateForTests();
			const fake = chatApi();
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink.onTextDelta("done");
			await sink.onDone({ kind: "completed" });
			const completed = fake.messages("rich");
			expect(completed).toHaveLength(1);
			expect(completed[0]!.options?.message_effect_id).toBe("4913930782671635058");

			const errSink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			errSink.onTextDelta("failed");
			await errSink.onDone({ kind: "error", message: "boom" });
			const all = fake.messages("rich");
			expect(all).toHaveLength(2);
			expect(all[1]!.options?.message_effect_id).toBeUndefined();
		} finally {
			resetMessageEffectsGateForTests();
			doneLog();
		}
	});

	test("a premium-gated effect retries once without it, then memoizes", async () => {
		const doneLog = silenceLogs();
		try {
			resetMessageEffectsGateForTests();
			const fake = chatApi({ rejectEffect: true });
			const sink = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rating: { lastReplyAnchor: () => 7 },
				rich: { enabled: true },
			});
			sink.onTextDelta("first");
			await tick();
			await sink.onDone({ kind: "completed" });
			const attempts = fake.calls.filter((c) => c.method === "sendRichMessage");
			expect(attempts).toHaveLength(2);
			const rich = fake.messages("rich");
			expect(rich).toHaveLength(1);
			expect(rich[0]!.text).toBe("first");
			expect(rich[0]!.options?.message_effect_id).toBeUndefined();
			expect(rich[0]!.options?.reply_markup).toEqual({
				inline_keyboard: [
					[
						{ text: "👍", callback_data: "rate:up|dm:1|7" },
						{ text: "👎", callback_data: "rate:down|dm:1|7" },
					],
				],
			});

			const sink2 = makeDeliverySink(fake.api, conv, {
				editIntervalMs: 0,
				rich: { enabled: true },
			});
			sink2.onTextDelta("second");
			await tick();
			await sink2.onDone({ kind: "completed" });
			expect(fake.calls.filter((c) => c.method === "sendRichMessage")).toHaveLength(3);
			expect(fake.messages("rich")).toHaveLength(2);
			expect(fake.messages("rich")[1]!.options?.message_effect_id).toBeUndefined();
		} finally {
			resetMessageEffectsGateForTests();
			doneLog();
		}
	});
});

describe("ignored reasoning delta", () => {
	const cases: Array<{
		name: string;
		id: string;
		persona: Conversation["persona"];
		rich: DeliverySinkOptions["rich"];
	}> = [
		{ name: "plain DM", id: "dm:1", persona: conv.persona, rich: { enabled: false } },
		{ name: "group", id: "topic:-100:7", persona: conv.persona, rich: { enabled: true, reasoning: true } },
		{ name: "rich DM, reasoning off", id: "dm:1", persona: conv.persona, rich: { enabled: true, reasoning: false } },
		{ name: "guest rich DM", id: "dm:1", persona: "guest", rich: { enabled: true, reasoning: true } },
	];
	for (const c of cases) {
		test(`does not delay the first answer: ${c.name}`, async () => {
			const messages: string[] = [];
			const api = {
				sendChatAction: async () => true,
				editMessageText: async () => true,
				sendMessage: async (_chat: number, body: string) => {
					messages.push(body);
					return { message_id: messages.length };
				},
			} as unknown as DeliveryApi;
			const group = c.id !== "dm:1";
			const sink = makeDeliverySink(
				api,
				{
					...conv,
					id: c.id,
					chatId: group ? -100 : 1,
					threadId: group ? 7 : null,
					persona: c.persona,
				},
				{ ...(c.rich === undefined ? {} : { rich: c.rich }), editIntervalMs: 60_000, typingIntervalMs: 60_000 },
			);
			try {
				sink.onReasoningDelta("ignored reasoning");
				sink.onTextDelta("hello");
				await Bun.sleep(0);
				expect(messages).toContain("hello");
			} finally {
				await sink.onDone({ kind: "fenced" });
			}
		});
	}
});
