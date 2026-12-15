import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Message } from "./message.ts";
import { z } from "zod";
import { openStore } from "./conversation.ts";
import { System1Client, System1Error, FALLBACK_MODEL, type System1Question } from "./system1.ts";
import {
	checkState,
	FRESH_BELOW,
	isRollingChat,
	projectRollText,
	rollingChatId,
	routeDm,
	routeDmMessage,
	type RollDeps,
} from "./rolling.ts";
import { tmpDb } from "./testkit.ts";
import { setLogFile, setLogWriter } from "./log.ts";

interface GateCall {
	state: string;
	questions: Record<string, System1Question>;
}

function fakeGate(
	answersOrError: Record<string, number> | Error,
	calls?: GateCall[],
): Pick<System1Client, "decide"> {
	return {
		decide: async (state: string, questions: Record<string, System1Question>) => {
			calls?.push({ state, questions });
			if (answersOrError instanceof Error) throw answersOrError;
			return { answers: { ...answersOrError }, inputTokens: 12, cost: 0.001 };
		},
	};
}

function harness(opts?: {
	gapMinutes?: number;
	gate?: Pick<System1Client, "decide">;
	now?: () => Date;
	busy?: (id: string) => boolean;
	checkDeadlineMs?: number;
}) {
	const store = openStore(tmpDb("goblin-roll-test-"));
	const deps: RollDeps = {
		store,
		runtime: { busy: opts?.busy ?? (() => false) },
		gapMinutes: () => opts?.gapMinutes ?? 45,
		...(opts?.gate === undefined ? {} : { gate: () => opts.gate }),
		...(opts?.now === undefined ? {} : { now: opts.now }),
		...(opts?.checkDeadlineMs === undefined ? {} : { checkDeadlineMs: opts.checkDeadlineMs }),
	};
	return { store, deps };
}

const anHourHence = () => new Date(Date.now() + 3_600_000);

const msg = (role: "user" | "assistant", text: string): Message => ({
	id: `${role}-${text}`,
	role,
	parts: [{ type: "text", text }],
});

describe("isRollingChat / rollingChatId", () => {
	test("positive ids roll, groups and topics don't", () => {
		expect(isRollingChat(42)).toBe(true);
		expect(isRollingChat(-100)).toBe(false);
		expect(rollingChatId("dm:42")).toBe(42);
		expect(rollingChatId("dm:-100")).toBeNull();
		expect(rollingChatId("topic:-100:7")).toBeNull();
		expect(rollingChatId("dm:42:3")).toBeNull(); // a concrete rolling conv is not a lane
	});
});

describe("routeDm", () => {
	test("no current rolls first", () => {
		const { store, deps } = harness();
		const r = routeDm(deps, 7, "current");
		expect(r.rolled).toBe(true);
		expect(r.decidedBy).toBe("first");
		expect(r.conv.id).toBe("dm:7:1");
		expect(store.currentDm(7)?.id).toBe("dm:7:1");
		store.close();
	});

	test("inside the gap joins current — no roll, no gate call", () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({ gate: fakeGate({ follow_up: 0.1 }, calls) });
		const current = store.rollDm(7, "/w");
		const r = routeDm(deps, 7, "command");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("gap");
		expect(r.conv.id).toBe(current.id);
		expect(calls).toHaveLength(0);
		store.close();
	});

	test("a busy lane joins current — a live turn absorbs the input", () => {
		const { store, deps } = harness({ busy: () => true, now: anHourHence });
		const current = store.rollDm(7, "/w");
		const r = routeDm(deps, 7, "command");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("busy");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("past the gap: reply and current join, command and fire roll — none call the gate", () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({
			gate: fakeGate({ follow_up: 0.1 }, calls),
			now: anHourHence,
		});
		store.rollDm(7, "/w");
		expect(routeDm(deps, 7, "reply").decidedBy).toBe("reply");
		expect(routeDm(deps, 7, "current").decidedBy).toBe("gap");
		const cmd = routeDm(deps, 7, "command");
		expect(cmd.rolled).toBe(true);
		expect(cmd.decidedBy).toBe("command");
		expect(cmd.conv.id).toBe("dm:7:2");
		const fire = routeDm(deps, 7, "fire");
		expect(fire.rolled).toBe(true);
		expect(fire.decidedBy).toBe("fire");
		expect(fire.conv.id).toBe("dm:7:3");
		expect(calls).toHaveLength(0);
		store.close();
	});
});

describe("routeDmMessage", () => {
	test("no current rolls first without a check", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({ gate: fakeGate({ follow_up: 0.1 }, calls) });
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(true);
		expect(r.decidedBy).toBe("first");
		expect(calls).toHaveLength(0);
		store.close();
	});

	test("inside the gap joins current without a check", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({ gate: fakeGate({ follow_up: 0.1 }, calls) });
		store.rollDm(7, "/w");
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("gap");
		expect(calls).toHaveLength(0);
		store.close();
	});

	test("a /new nobody spoke into joins past the gap — no exchange to judge", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({ gate: fakeGate({ follow_up: 0 }, calls), now: anHourHence });
		const current = store.rollDm(7, "/w");
		const r = await routeDmMessage(deps, 7, "let's see how you do");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("unanswered");
		expect(r.conv.id).toBe(current.id);
		expect(calls).toHaveLength(0);
		store.close();
	});

	test("a first burst still awaiting its reply joins without a check", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({ gate: fakeGate({ follow_up: 0 }, calls), now: anHourHence });
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "still waiting on this")]);
		const r = await routeDmMessage(deps, 7, "and another thing");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("unanswered");
		expect(r.conv.id).toBe(current.id);
		expect(calls).toHaveLength(0);
		store.close();
	});

	test("p below the threshold rolls, above joins — both decided by the check", async () => {
		const fresh = harness({ gate: fakeGate({ follow_up: 0.1 }), now: anHourHence });
		fresh.store.append(fresh.store.rollDm(7, "/w").id, [msg("user", "q"), msg("assistant", "a")]);
		const rolled = await routeDmMessage(fresh.deps, 7, "new subject");
		expect(rolled.rolled).toBe(true);
		expect(rolled.decidedBy).toBe("check");
		expect(rolled.conv.id).toBe("dm:7:2");
		expect(rolled.probability).toBe(0.1);
		fresh.store.close();

		const cont = harness({ gate: fakeGate({ follow_up: 0.6 }), now: anHourHence });
		const current = cont.store.rollDm(8, "/w");
		cont.store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const joined = await routeDmMessage(cont.deps, 8, "and also this");
		expect(joined.rolled).toBe(false);
		expect(joined.decidedBy).toBe("check");
		expect(joined.conv.id).toBe(current.id);
		expect(joined.probability).toBe(0.6);
		cont.store.close();
		expect(FRESH_BELOW).toBe(0.3);
	});

	test("a System1Error falls back into current", async () => {
		const { store, deps } = harness({
			gate: fakeGate(new System1Error("timeout")),
			now: anHourHence,
		});
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("fallback");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("a hanging gate hits the deadline and falls back into current", async () => {
		const hanging: Pick<System1Client, "decide"> = {
			decide: () => new Promise(() => {}), // never settles
		};
		const { store, deps } = harness({ gate: hanging, now: anHourHence, checkDeadlineMs: 30 });
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("fallback");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("passes the interactive deadline into the client as well as racing it", async () => {
		for (const deadline of [undefined, 200]) {
			let budget: number | undefined;
			const gate: Pick<System1Client, "decide"> = {
				async decide(_state, _questions, options) {
					budget = options?.timeoutMs;
					return { answers: { follow_up: 0.9 }, inputTokens: null, cost: null };
				},
			};
			const { store, deps } = harness({
				gate,
				now: anHourHence,
				...(deadline === undefined ? {} : { checkDeadlineMs: deadline }),
			});
			const current = store.rollDm(7, "/w");
			store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
			expect((await routeDmMessage(deps, 7, "or what do you think?")).conv.id).toBe(current.id);
			expect(budget).toBe(deadline ?? 3_000);
			store.close();
		}
	});

	test("a hung primary can recover via the backup without losing the current conversation", async () => {
		const models: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = z.object({ model: z.string() }).parse(await request.json());
				models.push(body.model);
				return body.model === FALLBACK_MODEL
					? Response.json({ answers: { follow_up: { type: "noul", noul: 0.92 } } })
					: new Promise<Response>(() => {});
			},
		});
		const gate = new System1Client({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "primary",
			auth: async () => "key",
		});
		const { store, deps } = harness({ gate, now: anHourHence, checkDeadlineMs: 400 });
		try {
			const current = store.rollDm(7, "/w");
			store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
			const result = await routeDmMessage(deps, 7, "or what do you think?");
			expect(result.conv.id).toBe(current.id);
			expect(result.rolled).toBe(false);
			expect(result.decidedBy).toBe("check");
			expect(result.probability).toBe(0.92);
			expect(models).toEqual(["primary", FALLBACK_MODEL]);
		} finally {
			await server.stop(true);
			store.close();
		}
	});

	test("no gate falls back into current", async () => {
		const { store, deps } = harness({ now: anHourHence });
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("fallback");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("a non-System1Error propagates — fail loud, never swallowed", async () => {
		const { store, deps } = harness({
			gate: fakeGate(new TypeError("bug in the gate")),
			now: anHourHence,
		});
		store.append(store.rollDm(7, "/w").id, [msg("user", "q"), msg("assistant", "a")]);
		await expect(routeDmMessage(deps, 7, "hello")).rejects.toThrow("bug in the gate");
		store.close();
	});

	test("a roll that happened during the check is joined, never doubled", async () => {
		const store = openStore(tmpDb("goblin-roll-test-"));
		const racingGate: Pick<System1Client, "decide"> = {
			decide: async () => {
				store.rollDm(7, "/w");
				return { answers: { follow_up: 0.1 }, inputTokens: null, cost: null };
			},
		};
		const deps: RollDeps = {
			store,
			runtime: { busy: () => false },
			gapMinutes: () => 45,
			gate: () => racingGate,
			now: anHourHence,
		};
		store.append(store.rollDm(7, "/w").id, [msg("user", "q"), msg("assistant", "a")]); // dm:7:1 — current when the burst arrived
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("gap");
		expect(r.conv.id).toBe("dm:7:2");
		expect(store.currentDm(7)?.id).toBe("dm:7:2");
		store.close();
	});

	for (const outcome of ["decides", "fails"] as const) {
		test(`a chat deleted during the check starts a fresh one when the check ${outcome}`, async () => {
			const store = openStore(tmpDb("goblin-roll-test-"));
			const current = store.rollDm(7, "/w");
			store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
			const deleted = Promise.withResolvers<void>();
			const gate: Pick<System1Client, "decide"> = {
				decide: async () => {
					store.deleteConversation(current.id);
					deleted.resolve();
					if (outcome === "fails") throw new System1Error("timeout");
					return { answers: { follow_up: 1 }, inputTokens: null, cost: null };
				},
			};
			const deps: RollDeps = {
				store,
				runtime: { busy: () => false },
				gapMinutes: () => 45,
				gate: () => gate,
				now: anHourHence,
			};
			const captured: string[] = [];
			setLogFile("roll-vanished-test.log");
			setLogWriter((_path, line) => captured.push(line));
			try {
				const r = await routeDmMessage(deps, 7, "hello");
				await deleted.promise;
				expect(store.get(current.id)).toBeNull();
				expect(r.rolled).toBe(true);
				expect(r.decidedBy).toBe("first");
				expect(r.conv.id).not.toBe(current.id);
				expect(store.currentDm(7)?.id).toBe(r.conv.id);
				const checks = captured
					.map((line) => JSON.parse(line) as { msg: string; outcome?: string; kind?: string })
					.filter((entry) => entry.msg === "follow-up check");
				expect(checks).toHaveLength(1);
				if (outcome === "decides") expect(checks[0]?.outcome).toBe("vanished");
				else expect(checks[0]?.kind).toBe("timeout");
			} finally {
				setLogFile(null);
				setLogWriter(null);
				store.close();
			}
		});
	}

	test("a roll during a failing check joins the new current, not the stale one", async () => {
		const store = openStore(tmpDb("goblin-roll-test-"));
		const racingGate: Pick<System1Client, "decide"> = {
			decide: async () => {
				store.rollDm(7, "/w");
				throw new System1Error("timeout");
			},
		};
		const deps: RollDeps = {
			store,
			runtime: { busy: () => false },
			gapMinutes: () => 45,
			gate: () => racingGate,
			now: anHourHence,
		};
		store.append(store.rollDm(7, "/w").id, [msg("user", "q"), msg("assistant", "a")]); // dm:7:1
		const r = await routeDmMessage(deps, 7, "hello");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("gap");
		expect(r.conv.id).toBe("dm:7:2");
		store.close();
	});

	test("a lane that went busy during the check absorbs instead of rolling", async () => {
		const store = openStore(tmpDb("goblin-roll-test-"));
		let wentBusy = false;
		const gate: Pick<System1Client, "decide"> = {
			decide: async () => {
				// A turn starting mid-check must absorb the burst — rolling
				// would strand it from the turn that must see it.
				wentBusy = true;
				return { answers: { follow_up: 0.1 }, inputTokens: 1, cost: 0 };
			},
		};
		const deps: RollDeps = {
			store,
			runtime: { busy: () => wentBusy },
			gapMinutes: () => 45,
			gate: () => gate,
			now: anHourHence,
		};
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const r = await routeDmMessage(deps, 7, "new subject");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("busy");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("fresh activity during the check joins the gap instead of rolling", async () => {
		const store = openStore(tmpDb("goblin-roll-test-"));
		let now = anHourHence();
		const gate: Pick<System1Client, "decide"> = {
			decide: async () => {
				// Another burst landing mid-check resets the quiet clock —
				// a roll now would split two adjacent inputs.
				store.append("dm:7:1", [
					{ id: "u-mid", role: "user", parts: [{ type: "text", text: "meanwhile" }] },
				]);
				now = new Date();
				return { answers: { follow_up: 0.1 }, inputTokens: 1, cost: 0 };
			},
		};
		const deps: RollDeps = {
			store,
			runtime: { busy: () => false },
			gapMinutes: () => 45,
			gate: () => gate,
			now: () => now,
		};
		const current = store.rollDm(7, "/w");
		store.append(current.id, [msg("user", "q"), msg("assistant", "a")]);
		const r = await routeDmMessage(deps, 7, "new subject");
		expect(r.rolled).toBe(false);
		expect(r.decidedBy).toBe("gap");
		expect(r.conv.id).toBe(current.id);
		store.close();
	});

	test("the check state carries recent exchanges, newest first, and the burst, head-cut", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({
			gate: fakeGate({ follow_up: 0.6 }, calls),
			now: anHourHence,
		});
		const conv = store.rollDm(7, "/w");
		store.append(conv.id, [
			msg("user", "what's the weather"),
			msg("assistant", "sunny, 22°"),
			{
				id: "u2",
				role: "user",
				parts: [
					{
						type: "data-attachment",
						data: { path: "/a.jpg", mediaType: "image/jpeg", filename: "a.jpg" },
					},
					{ type: "text", text: "and this pic" },
				],
			},
			msg("assistant", "nice photo"),
		]);
		const burst = "x".repeat(3_000);
		const r = await routeDmMessage(deps, 7, burst);
		expect(r.decidedBy).toBe("check");
		expect(calls).toHaveLength(1);
		const state = JSON.parse(calls[0]!.state) as {
			gapMinutes: number;
			previous: Array<{ user: string; assistant: string }>;
			next: string;
		};
		expect(state.previous).toEqual([
			{ user: "[photo]\nand this pic", assistant: "nice photo" },
			{ user: "what's the weather", assistant: "sunny, 22°" },
		]);
		expect(state.next).toHaveLength(2_000);
		expect(state.gapMinutes).toBeGreaterThanOrEqual(59);
		store.close();
	});

	test("the check sees three recent exchanges, newest first, older sides cut to 600 chars", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({
			gate: fakeGate({ follow_up: 0.6 }, calls),
			now: anHourHence,
		});
		const conv = store.rollDm(7, "/w");
		const aUser = `A user ${"a".repeat(1_000)}`;
		const aAssistant = `A reply ${"a".repeat(1_000)}`;
		const bUser = `B user ${"b".repeat(1_000)}`;
		const bAssistant = `B reply ${"b".repeat(1_000)}`;
		const cUser = `C user ${"c".repeat(2_500)}`;
		const cAssistant = `C reply ${"c".repeat(2_500)}`;
		store.append(conv.id, [
			msg("user", aUser),
			msg("assistant", aAssistant),
			msg("user", bUser),
			msg("assistant", bAssistant),
			msg("user", cUser),
			msg("assistant", cAssistant),
		]);
		const r = await routeDmMessage(deps, 7, "and back to A");
		expect(r.decidedBy).toBe("check");
		expect(calls).toHaveLength(1);
		const state = JSON.parse(calls[0]!.state) as {
			gapMinutes: number;
			previous: Array<{ user: string; assistant: string }>;
			next: string;
		};
		expect(state.previous).toEqual([
			{ user: cUser.slice(0, 2_000), assistant: cAssistant.slice(0, 2_000) },
			{ user: bUser.slice(0, 600), assistant: bAssistant.slice(0, 600) },
			{ user: aUser.slice(0, 600), assistant: aAssistant.slice(0, 600) },
		]);
		expect(state.next).toBe("and back to A");
		expect(calls[0]!.questions).toEqual({
			follow_up: {
				type: "noul",
				instructions:
					"The operator messaged their personal assistant after a quiet gap. Decide whether the new message continues the recent conversation or starts a new subject. `previous` lists the last exchanges, newest first.",
				criteria: {
					true: "The new message continues one of the previous exchanges: it refers back to one (a pronoun, ellipsis, or 'and also' that only makes sense with it), answers a question the assistant asked, or asks more about a subject they covered.",
					false: "The new message starts a new subject: it is understandable on its own and is not about any of the previous exchanges.",
				},
			},
		});
		store.close();
	});

	test("the check sees only the newest four exchanges", async () => {
		const calls: GateCall[] = [];
		const { store, deps } = harness({
			gate: fakeGate({ follow_up: 0.6 }, calls),
			now: anHourHence,
		});
		const conv = store.rollDm(7, "/w");
		const history: Message[] = [];
		for (const topic of ["A", "B", "C", "D", "E", "F"]) {
			history.push(msg("user", `${topic} user`), msg("assistant", `${topic} reply`));
		}
		store.append(conv.id, history);
		const r = await routeDmMessage(deps, 7, "next");
		expect(r.decidedBy).toBe("check");
		expect(calls).toHaveLength(1);
		const state = JSON.parse(calls[0]!.state) as {
			previous: Array<{ user: string; assistant: string }>;
		};
		expect(state.previous).toEqual([
			{ user: "F user", assistant: "F reply" },
			{ user: "E user", assistant: "E reply" },
			{ user: "D user", assistant: "D reply" },
			{ user: "C user", assistant: "C reply" },
		]);
		store.close();
	});
});

describe("checkState edge cases", () => {
	test("empty history carries one empty exchange", () => {
		const state = JSON.parse(checkState([], 45, "hello")) as {
			gapMinutes: number;
			previous: Array<{ user: string; assistant: string }>;
			next: string;
		};
		expect(state).toEqual({
			gapMinutes: 45,
			previous: [{ user: "", assistant: "" }],
			next: "hello",
		});
	});

	test("all-assistant history carries the last reply with an empty user side", () => {
		const state = JSON.parse(
			checkState([msg("assistant", "first reply"), msg("assistant", "only reply")], 45, "hello"),
		) as { previous: Array<{ user: string; assistant: string }> };
		expect(state.previous).toEqual([{ user: "", assistant: "only reply" }]);
	});
});

describe("projectRollText with inline chips", () => {
	test("a flagged message reads as the prose with labels, transcripts after (S5)", () => {
		const parts = [
			{ type: "text", text: "look at " },
			{
				type: "data-attachment",
				data: {
					path: "/workspace/attachments/a.png",
					mediaType: "image/png",
					filename: "a.png",
					size: 9,
					inline: true,
				},
			},
			{ type: "text", text: " and " },
			{ type: "data-note", data: { id: "note-1", title: "Budget", inline: true } },
			{ type: "text", text: " please" },
		] as unknown as Message["parts"];
		expect(projectRollText(parts)).toBe("look at [a.png] and [Budget] please");
	});

	test("an inline voice note keeps its transcript; unflagged attachments keep today's lines (S5)", () => {
		const parts = [
			{ type: "text", text: "hear " },
			{
				type: "data-attachment",
				data: {
					path: "/workspace/attachments/note.ogg",
					mediaType: "audio/ogg",
					filename: "note.ogg",
					size: 3,
					speech: true,
					transcript: "spoken words",
					inline: true,
				},
			},
			{ type: "text", text: " and a loose one" },
			{
				type: "data-attachment",
				data: {
					path: "/workspace/attachments/b.png",
					mediaType: "image/png",
					filename: "b.png",
					size: 8,
				},
			},
		] as unknown as Message["parts"];
		expect(projectRollText(parts)).toBe(
			"hear [note.ogg] and a loose one\n[voice: spoken words]\n[photo]",
		);
	});

	test("an unflagged message reads exactly as today (S5)", () => {
		const parts = [
			{ type: "text", text: "see" },
			{
				type: "data-attachment",
				data: {
					path: "/workspace/attachments/b.png",
					mediaType: "image/png",
					filename: "b.png",
					size: 8,
				},
			},
		] as unknown as Message["parts"];
		expect(projectRollText(parts)).toBe("see\n[photo]");
	});
});
