import { describe, expect, jest, test } from "bun:test";
import { z } from "zod";
import { defineTool } from "../tool.ts";
import { deferred, policyForTestTools, waitUntil } from "../testkit.ts";
import { textModel } from "../testkit/fake-model.ts";
import { claudeScript } from "../testkit/turn-script-claude.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import type { ScriptCall, ScriptedModel } from "../testkit/turn-script.ts";
import { CONTEXT_PART, type ContextPartData, contextText } from "../message-context.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";

interface EventReader {
	read(): Promise<{ value?: Uint8Array; done: boolean }>;
	cancel(): Promise<void>;
}

const unread = new WeakMap<EventReader, string>();

async function nextEvent(reader: EventReader): Promise<unknown> {
	const decoder = new TextDecoder();
	let buffer = unread.get(reader) ?? "";
	for (;;) {
		const end = buffer.indexOf("\n\n");
		if (end !== -1) {
			const frame = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const data = frame.split("\n").find((line) => line.startsWith("data: "));
			if (data !== undefined) {
				unread.set(reader, buffer);
				return JSON.parse(data.slice(6)) as unknown;
			}
			continue;
		}
		const { value, done } = await reader.read();
		if (done) throw new Error("event stream closed before the expected event");
		buffer += decoder.decode(value, { stream: true });
	}
}

describe("nextEvent", () => {
	test("keeps a second frame that arrived in the same chunk", async () => {
		const chunks = [new TextEncoder().encode('data: {"n":1}\n\ndata: {"n":2}\n\n')];
		const reader: EventReader = {
			read: async () => {
				const value = chunks.shift();
				return value === undefined ? { done: true } : { value, done: false };
			},
			cancel: async () => {},
		};
		expect(await nextEvent(reader)).toEqual({ n: 1 });
		expect(await nextEvent(reader)).toEqual({ n: 2 });
	});
});

describe("app conversation events", () => {
	test("sends keepalives while an event stream is idle", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "events-keepalive" }),
			});
			jest.useFakeTimers();
			const response = await call("/api/app/conversations/events-keepalive/events");
			const reader = response.body!.getReader();
			expect(await nextEvent(reader as unknown as EventReader)).toEqual({ type: "state", live: false });
			jest.advanceTimersByTime(25_000);
			expect(new TextDecoder().decode((await reader.read()).value)).toBe(": keepalive\n\n");
			await reader.cancel();
		} finally {
			jest.useRealTimers();
			http.stop();
		}
	});

	test("idle state, authentication, unknown conversation and abort unsubscribe", async () => {
		const { http, call, runtime } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "events-idle" }),
			});
			expect((await call("/api/app/conversations/missing/events")).status).toBe(404);
			expect((await call("/api/app/conversations/events-idle/events", {}, null)).status).toBe(401);
			expect((await call("/api/app/conversations/missing/pending")).status).toBe(404);
			expect((await call("/api/app/conversations/events-idle/pending", {}, null)).status).toBe(401);
			const response = await call("/api/app/conversations/events-idle/events");
			const reader = response.body!.getReader() as unknown as EventReader;
			expect(await nextEvent(reader)).toEqual({ type: "state", live: false });
			expect(runtime.conversationEventSubscriberCount("app/events-idle")).toBe(1);
			await reader.cancel();
			await waitUntil(
				() => runtime.conversationEventSubscriberCount("app/events-idle") === 0,
				"events listener detached",
			);
		} finally {
			http.stop();
		}
	});

	test("live state and turn-start / turn-end; history is durable before turn-end", async () => {
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["one", "two", "three", "four"],
			delayMs: 30,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "events-live" }),
			});
			const subscribed = await call("/api/app/conversations/events-live/events");
			const eventsReader = subscribed.body!.getReader() as unknown as EventReader;
			expect(await nextEvent(eventsReader)).toEqual({ type: "state", live: false });
			const submitted = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/events-live",
					message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
				}),
			});
			expect(submitted.status).toBe(202);
			expect(await submitted.json()).toEqual({ submitted: true });
			expect(await nextEvent(eventsReader)).toEqual({ type: "turn-start", elapsedMs: expect.any(Number) });
			await waitUntil(() => runtime.conversationLive("app/events-live"), "live wire opens");
			await Bun.sleep(30);
			const response = await call("/api/app/conversations/events-live/events");
			const reader = response.body!.getReader() as unknown as EventReader;
			const state = await nextEvent(reader);
			expect(state).toEqual({ type: "state", live: true, elapsedMs: expect.any(Number) });
			expect((state as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(25);
			await reader.cancel();

			expect(await nextEvent(eventsReader)).toEqual({ type: "turn-end" });
			expect(store.history("app/events-live").map((message) => message.role)).toEqual([
				"user",
				"assistant",
			]);
			await eventsReader.cancel();
		} finally {
			http.stop();
		}
	});

	test("pending input is listed, announced, and can be removed before claim", async () => {
		const gate = deferred<void>();
		const entered = deferred<void>();
		const model = sdkScript();
		model.script({
			kind: "hold",
			parts: [{ type: "text", text: "first reply" }],
			gate: gate.promise,
			entered: () => entered.resolve(),
		});
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			scriptedModel: model,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-remove" }),
			});
			const events = await call("/api/app/conversations/pending-remove/events");
			const reader = events.body!.getReader() as unknown as EventReader;
			expect(await nextEvent(reader)).toEqual({ type: "state", live: false });
			await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-remove",
					message: { id: "first", role: "user", parts: [{ type: "text", text: "first" }] },
				}),
			});
			await waitUntil(() => runtime.conversationLive("app/pending-remove"), "first wire opens");
			await entered.promise;
			const submitted = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-remove",
					whenBusy: "followUp",
					message: { id: "pending", role: "user", parts: [{ type: "text", text: "remove me" }] },
				}),
			});
			expect(submitted.status).toBe(202);
			const { pendingId } = (await submitted.json()) as { pendingId: string };
			expect(store.history("app/pending-remove").map((message) => message.id)).toEqual(["first"]);
			expect(await nextEvent(reader)).toEqual({ type: "turn-start", elapsedMs: expect.any(Number) });
			expect(await nextEvent(reader)).toEqual({ type: "pending" });
			const listed = await call("/api/app/conversations/pending-remove/pending");
			expect(await listed.json()).toMatchObject({
				items: [{ id: pendingId, mode: "followUp", message: { id: "pending" }, status: "waiting" }],
			});
			const removed = await call(
				`/api/app/conversations/pending-remove/pending/${pendingId}`,
				{ method: "DELETE" },
			);
			expect(removed.status).toBe(200);
			expect(await removed.json()).toMatchObject({ message: { id: "pending" } });
			expect(await nextEvent(reader)).toEqual({ type: "pending" });
			const afterRemove = (await call("/api/app/conversations/pending-remove/pending")).json() as Promise<{
				items: unknown[];
				removed: string[];
			}>;
			expect(await afterRemove).toEqual({ items: [], removed: [pendingId] });
			await reader.cancel();
			gate.resolve();
			await waitUntil(
				() => store.history("app/pending-remove").some((message) => message.role === "assistant"),
				"first reply completes",
			);
			expect(store.history("app/pending-remove").map((message) => message.id)).not.toContain("pending");
			await waitUntil(() => !runtime.conversationLive("app/pending-remove"), "first turn ends");
			const nextTurn = await call("/api/app/conversations/pending-remove/pending");
			expect(await nextTurn.json()).toEqual({ items: [], removed: [pendingId] });
		} finally {
			gate.resolve();
			http.stop();
		}
	});

	for (const route of ["tools resent", "tools in the input", "claude"] as const) {
		test(`${route}: a message typed while a turn runs reaches the model as it is stored`, async () => {
			const conversationId = "app/typed-while-busy";
			const reply = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });
			const sdk = sdkScript();
			const script: ScriptedModel = route === "claude" ? claudeScript() : sdk;
			script.script(
				{ kind: "reply", parts: [{ type: "tool-call", toolName: "probe", input: {} }] },
				reply("first done"),
				reply("queued done"),
				reply("later done"),
			);
			const gate = deferred<void>();
			const entered = deferred<void>();
			const { http, call, runtime, store, windowCapture } = setup({
				token: APP_TOKEN_NAME,
				scriptedModel: route === "tools in the input"
					? { ...sdk, step: () => ({ ...sdk.step(), toolsInInput: true }) as ReturnType<ScriptedModel["step"]> }
					: script,
				policyOf: policyForTestTools(["probe"]),
				makeTools: () => ({
					probe: defineTool({
						description: "probe",
						input: z.object({}),
						execute: async () => {
							entered.resolve();
							await gate.promise;
							return "ok";
						},
					}),
				}),
			});
			const send = async (id: string, text: string, whenBusy?: "steer" | "followUp") => {
				const sent = await call("/api/app/chat", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						conversationId,
						...(whenBusy === undefined ? {} : { whenBusy }),
						message: { id, role: "user", parts: [{ type: "text", text }] },
					}),
				});
				expect(sent.status).toBe(202);
			};
			const idle = () => waitUntil(() => !runtime.busy(conversationId), "chat is idle");
			const stampOf = (id: string): string => {
				const stored = store.history(conversationId).find((message) => message.id === id)!;
				const part = stored.parts.find(({ type }) => type === CONTEXT_PART) as { data: ContextPartData };
				return contextText(part.data);
			};
			try {
				await call("/api/app/conversations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: "typed-while-busy" }),
				});
				await send("first", "start");
				await entered.promise;
				await send("typed", "typed while busy");
				if (route !== "claude") await send("queued", "queued for later", "followUp");
				gate.resolve();
				await idle();
				const typed = {
					role: "user",
					content: [
						{ type: "text", text: "typed while busy" },
						{ type: "text", text: stampOf("typed") },
					],
				};
				if (route === "claude") {
					expect(script.requests()).toHaveLength(1);
					expect(windowCapture.read(conversationId)?.capture.messages).toContainEqual(typed);
					return;
				}
				await send("later", "later");
				await idle();
				const prompts = sdk.callOptions().map((options) => (JSON.parse(options) as { prompt: unknown[] }).prompt);
				expect(prompts).toHaveLength(4);
				expect(prompts[1]!.at(-1)).toEqual(typed);
				for (let at = 1; at < prompts.length; at++) {
					const last = prompts[at - 1]!;
					expect(JSON.stringify(prompts[at]!.slice(0, last.length))).toBe(JSON.stringify(last));
				}
			} finally {
				gate.resolve();
				http.stop();
				await runtime.shutdown();
			}
		});
	}

	test("a claimed follow-up leaves the inbox and can no longer be deleted", async () => {
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["one", "two", "three", "four"],
			delayMs: 10,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-claim" }),
			});
			await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-claim",
					message: { id: "first", role: "user", parts: [{ type: "text", text: "first" }] },
				}),
			});
			await waitUntil(() => runtime.conversationLive("app/pending-claim"), "first wire opens");
			const submitted = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-claim",
					whenBusy: "followUp",
					message: { id: "pending", role: "user", parts: [{ type: "text", text: "run next" }] },
				}),
			});
			const { pendingId } = (await submitted.json()) as { pendingId: string };
			await waitUntil(
				() => store.history("app/pending-claim").some((message) => message.id === "pending"),
				"follow-up claimed into history",
			);
			expect(runtime.listPending("app/pending-claim")).toEqual([]);
			const refused = await call(
				`/api/app/conversations/pending-claim/pending/${pendingId}`,
				{ method: "DELETE" },
			);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({ error: "already taken" });
		} finally {
			http.stop();
		}
	});

	test("/stop answers waiting input as notSent instead of sending it", async () => {
		const fake = textModel(["one", "two", "three", "four", "five", "six"], { delayMs: 60 });
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			model: fake.model,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-stop" }),
			});
			await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-stop",
					message: { id: "first", role: "user", parts: [{ type: "text", text: "first" }] },
				}),
			});
			await waitUntil(() => runtime.conversationLive("app/pending-stop"), "first wire opens");
			const steerMessage = { id: "steer-me", role: "user", parts: [{ type: "text", text: "keep this" }] };
			const followUpMessage = {
				id: "queue-me",
				role: "user",
				parts: [{ type: "text", text: "queue this too" }],
			};
			const steer = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ conversationId: "app/pending-stop", message: steerMessage }),
			});
			const followUp = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-stop",
					whenBusy: "followUp",
					message: followUpMessage,
				}),
			});
			expect(steer.status).toBe(202);
			expect(followUp.status).toBe(202);
			const { pendingId: steerId } = (await steer.json()) as { pendingId: string };
			const { pendingId: followUpId } = (await followUp.json()) as { pendingId: string };
			expect(runtime.listPending("app/pending-stop").map((row) => row.status)).toEqual([
				"waiting",
				"waiting",
			]);
			const stopped = await call("/api/app/conversations/pending-stop/stop", { method: "POST" });
			expect(stopped.status).toBe(200);
			const stopBody = (await stopped.json()) as { notSent: { id: string; message: unknown }[] };
			expect(stopBody.notSent).toEqual([
				{ id: steerId, message: steerMessage },
				{ id: followUpId, message: followUpMessage },
			]);
			const history = store.history("app/pending-stop").map((message) => message.id);
			expect(history).toContain("first");
			expect(history).not.toContain("steer-me");
			expect(history).not.toContain("queue-me");
			expect(
				store.history("app/pending-stop").filter((message) => message.role === "assistant"),
			).toHaveLength(0);
			const listed = (await (await call("/api/app/conversations/pending-stop/pending")).json()) as {
				items: { id: string; status: string; message: unknown }[];
			};
			expect(listed.items.map(({ id, status, message }) => ({ id, status, message }))).toEqual([
				{ id: steerId, status: "notSent", message: steerMessage },
				{ id: followUpId, status: "notSent", message: followUpMessage },
			]);

			const fresh = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-stop",
					message: { id: "fresh", role: "user", parts: [{ type: "text", text: "a new start" }] },
				}),
			});
			expect(fresh.status).toBe(202);
			await waitUntil(
				() => store.history("app/pending-stop").some((message) => message.role === "assistant"),
				"fresh reply lands",
			);
			const lastPrompt = JSON.stringify(fake.streamCalls.at(-1)?.prompt ?? []);
			expect(lastPrompt).toContain("a new start");
			expect(lastPrompt).not.toContain("keep this");
			expect(lastPrompt).not.toContain("queue this too");
			const after = (await (await call("/api/app/conversations/pending-stop/pending")).json()) as {
				items: { id: string; status: string }[];
			};
			expect(after.items.map((item) => [item.id, item.status])).toEqual([
				[steerId, "notSent"],
				[followUpId, "notSent"],
			]);
		} finally {
			http.stop();
		}
	});

	test("DELETE takes a Not sent row once; a second DELETE is 409", async () => {
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["one", "two", "three", "four", "five", "six"],
			delayMs: 40,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-take" }),
			});
			await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-take",
					message: { id: "first", role: "user", parts: [{ type: "text", text: "first" }] },
				}),
			});
			await waitUntil(() => runtime.conversationLive("app/pending-take"), "first wire opens");
			const submitted = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-take",
					message: { id: "pending", role: "user", parts: [{ type: "text", text: "keep this" }] },
				}),
			});
			const { pendingId } = (await submitted.json()) as { pendingId: string };
			const stopped = await call("/api/app/conversations/pending-take/stop", { method: "POST" });
			expect(stopped.status).toBe(200);
			expect(runtime.listPending("app/pending-take").map((row) => row.status)).toEqual(["notSent"]);
			const taken = await call(`/api/app/conversations/pending-take/pending/${pendingId}`, {
				method: "DELETE",
			});
			expect(taken.status).toBe(200);
			expect(await taken.json()).toEqual({
				message: { id: "pending", role: "user", parts: [{ type: "text", text: "keep this" }] },
			});
			expect(runtime.listPending("app/pending-take")).toEqual([]);
			expect(store.history("app/pending-take").map((message) => message.id)).not.toContain("pending");
			const again = await call(`/api/app/conversations/pending-take/pending/${pendingId}`, {
				method: "DELETE",
			});
			expect(again.status).toBe(409);
			expect(await again.json()).toEqual({ error: "already taken" });
		} finally {
			http.stop();
		}
	});

	test("DELETE through another conversation's path is refused and the row survives", async () => {
		const { http, call, runtime, store } = setup({
			token: APP_TOKEN_NAME,
			deltas: ["one", "two", "three", "four", "five", "six"],
			delayMs: 100,
		});
		try {
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-cross-a" }),
			});
			await call("/api/app/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "pending-cross-b" }),
			});
			await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-cross-a",
					message: { id: "first", role: "user", parts: [{ type: "text", text: "first" }] },
				}),
			});
			await waitUntil(() => runtime.conversationLive("app/pending-cross-a"), "first wire opens");
			const submitted = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/pending-cross-a",
					whenBusy: "followUp",
					message: { id: "waiting", role: "user", parts: [{ type: "text", text: "waiting row" }] },
				}),
			});
			const { pendingId } = (await submitted.json()) as { pendingId: string };
			const waitingStatus = (await (
				await call("/api/app/conversations/pending-cross-a/pending")
			).json()) as { items: { id: string; status: string }[] };
			expect(waitingStatus.items.map((item) => [item.id, item.status])).toEqual([
				[pendingId, "waiting"],
			]);
			const wrongConversation = await call(
				`/api/app/conversations/pending-cross-b/pending/${pendingId}`,
				{ method: "DELETE" },
			);
			expect(wrongConversation.status).toBe(409);
			const stillWaiting = (await (
				await call("/api/app/conversations/pending-cross-a/pending")
			).json()) as { items: { id: string; status: string }[] };
			expect(stillWaiting.items.map((item) => [item.id, item.status])).toEqual([
				[pendingId, "waiting"],
			]);

			const stopped = await call("/api/app/conversations/pending-cross-a/stop", {
				method: "POST",
			});
			expect(stopped.status).toBe(200);
			const notSentDelete = await call(
				`/api/app/conversations/pending-cross-b/pending/${pendingId}`,
				{ method: "DELETE" },
			);
			expect(notSentDelete.status).toBe(409);
			const stillNotSent = (await (
				await call("/api/app/conversations/pending-cross-a/pending")
			).json()) as { items: { id: string; status: string }[] };
			expect(stillNotSent.items.map((item) => [item.id, item.status])).toEqual([
				[pendingId, "notSent"],
			]);
			expect(store.history("app/pending-cross-a").map((message) => message.id)).not.toContain(
				"waiting",
			);
		} finally {
			http.stop();
		}
	});
});

async function verifyAttachedReaderSurvivesSecondPost(delayMs: number): Promise<void> {
	const { http, call, runtime, store } = setup({
		token: APP_TOKEN_NAME,
		deltas: ["one", "two", "three", "four", "five", "six"],
		delayMs: 25,
	});
	try {
		await call("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "reader-" + delayMs }),
		});
		const first = await call("/api/app/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				conversationId: `app/reader-${delayMs}`,
				message: { id: "m1", role: "user", parts: [{ type: "text", text: "first" }] },
			}),
		});
		expect(first.status).toBe(202);
		await waitUntil(() => runtime.conversationLive(`app/reader-${delayMs}`), "wire opens");
		const stream = await call(`/api/app/conversations/reader-${delayMs}/stream`);
		expect(stream.status).toBe(200);
		if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
		const second = await call("/api/app/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				conversationId: `app/reader-${delayMs}`,
				message: { id: "m2", role: "user", parts: [{ type: "text", text: "second" }] },
			}),
		});
		expect(second.status).toBe(202);
		const wire = await stream.text();
		expect(wire).toContain('"delta":"one"');
		expect(wire).toContain('"delta":"six"');
		expect(wire).toContain('"type":"finish"');
		expect(wire).toContain("data: [DONE]");
		await waitUntil(
			() => store.history(`app/reader-${delayMs}`).filter((message) => message.role === "assistant").length >= 1,
			"first reply persists",
		);
	} finally {
		http.stop();
	}
}

describe("turn controls answer for the real turn", () => {
	const json = (body: unknown) => ({
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const probeThenReply = () => {
		const model = sdkScript();
		model.script(
			{ kind: "reply", parts: [{ type: "text", text: "so far" }, { type: "tool-call", toolName: "probe", input: {}, toolCallId: "tool-1" }] },
			{ kind: "reply", parts: [{ type: "text", text: "finished" }] },
		);
		return model;
	};
	const probe = (execute: (signal: AbortSignal | undefined) => Promise<{ ok: true }>) => ({
		policyOf: policyForTestTools(["probe"]),
		makeTools: () => ({
			probe: defineTool({
				description: "test probe",
				input: z.object({}),
				execute: (_input, context) => execute(context?.abortSignal),
			}),
		}),
	});

	test("a reader that joins mid-turn gets what was already said", async () => {
		const started = deferred<void>();
		const release = deferred<void>();
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			scriptedModel: probeThenReply(),
			...probe(async () => {
				started.resolve();
				await release.promise;
				return { ok: true };
			}),
		});
		try {
			await call("/api/app/conversations", json({ id: "chat-01" }));
			await call("/api/app/chat", json({
				conversationId: "app/chat-01",
				message: { id: "m1", role: "user", parts: [{ type: "text", text: "go" }] },
			}));
			await started.promise;
			const late = await call("/api/app/conversations/chat-01/stream");
			expect(late.status).toBe(200);
			release.resolve();
			const body = await late.text();
			expect(body).toContain("so far");
			expect(body).toContain("finished");
		} finally {
			release.resolve();
			http.stop();
		}
	});

	test("compacting a chat with nothing to fold says why", async () => {
		const { http, call, runtime, store } = setup({ token: APP_TOKEN_NAME });
		try {
			await call("/api/app/conversations", json({ id: "chat-01" }));
			const direct = await runtime.compact(store.get("app/chat-01")!);
			const res = await call("/api/app/conversations/chat-01/compact", { method: "POST" });
			expect(direct.kind).not.toBe("compacted");
			expect(await res.json()).toEqual({
				compacted: false,
				reason: direct.kind === "compacted" ? "" : direct.reason,
			});
		} finally {
			http.stop();
		}
	});
});

describe("POST does not interrupt an attached /stream reader", () => {
	test("an early mid-turn POST leaves the live stream intact", async () => {
		await verifyAttachedReaderSurvivesSecondPost(0);
	});

	test("a queued mid-turn POST leaves the live stream intact through finish", async () => {
		await verifyAttachedReaderSurvivesSecondPost(70);
	});
});
