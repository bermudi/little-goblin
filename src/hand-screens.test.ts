import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	actPoints,
	imagePointInBounds,
	mapImagePointToScreen,
	parseKeyCombination,
	scaleCaptureSize,
	type HandScreenAct,
} from "./hand-screens.ts";
import {
	HANDS_DEFAULT_TIMING,
	HandScreenError,
	startHandsServer,
	type HandsServer,
	type HandsTiming,
} from "./hands.ts";
import { openHandsStore } from "./hands-store.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { tmpDir, waitUntil } from "./testkit.ts";

const servers: HandsServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const ws of sockets.splice(0)) {
		try {
			ws.close();
		} catch (err) {
			void err;
		}
	}
	for (const server of servers.splice(0)) {
		server.stop();
		await server.stopped;
	}
});

interface ServerFrame {
	type: string;
	sessionId?: string;
	[key: string]: unknown;
}

interface FakeHand {
	id: string;
	name: string;
	key: string;
	ws: WebSocket;
	frames: ServerFrame[];
	closeCode: () => number | null;
	send(frame: unknown): void;
}

async function rig(opts: { timing?: Partial<HandsTiming>; screen?: boolean; name?: string } = {}) {
	const dir = tmpDir("goblin-screen-");
	const store = openHandsStore(join(dir, "hands.json"));
	const server = startHandsServer({
		store,
		port: 0,
		timing: { screenAskMs: 5_000, screenIdleMs: 5_000, screenTotalMs: 30_000, ...opts.timing },
	});
	servers.push(server);
	const name = opts.name ?? "desk";
	const paired = store.pair({ code: store.mintPairingCode(), name, os: "windows" });
	if (!paired.ok) throw new Error("pair failed");
	const ws = new WebSocket(`ws://127.0.0.1:${server.port}/hand/connect`, {
		headers: { Authorization: `Bearer ${paired.key}` },
	});
	sockets.push(ws);
	const frames: ServerFrame[] = [];
	let closed: number | null = null;
	ws.addEventListener("message", (event) => {
		if (typeof event.data !== "string") return;
		frames.push(JSON.parse(event.data) as ServerFrame);
	});
	ws.addEventListener("close", (event) => {
		closed = event.code;
	});
	await waitUntil(() => ws.readyState === WebSocket.OPEN, "hand open", 3000);
	ws.send(
		JSON.stringify({
			type: "hello",
			protocol: 1,
			os: "windows",
			user: "op",
			hostname: name,
			home: "C:\\Users\\op",
			...(opts.screen === false ? {} : { screen: true }),
		}),
	);
	await waitUntil(() => server.list().some((hand) => hand.name === name && hand.online), "online", 3000);
	const hand: FakeHand = {
		id: paired.hand.id,
		name,
		key: paired.key,
		ws,
		frames,
		closeCode: () => closed,
		send: (frame) => ws.send(JSON.stringify(frame)),
	};
	const waitFrame = async (
		predicate: (frame: ServerFrame) => boolean,
		label: string,
		timeoutMs = 3000,
	): Promise<ServerFrame> => {
		await waitUntil(() => hand.frames.some(predicate), label, timeoutMs);
		const found = hand.frames.find(predicate);
		if (found === undefined) throw new Error(`missing frame: ${label}`);
		return found;
	};
	return { dir, store, server, hand, waitFrame };
}

async function allowByApp(
	r: Awaited<ReturnType<typeof rig>>,
	conversation = "app/chat",
	reason = "look something up",
) {
	const started = r.server.screenStart(r.hand.name, conversation, reason);
	const start = await r.waitFrame((frame) => frame.type === "screen_start" && frame.reason === reason, "screen_start");
	const sessionId = String(start.sessionId);
	expect(r.server.screenDecision(r.hand.id, sessionId, "allow")).toEqual({ ok: true, state: "active" });
	const startedValue = await started;
	expect(startedValue.sessionId).toBe(sessionId);
	const decide = await r.waitFrame((frame) => frame.type === "screen_decide" && frame.sessionId === sessionId, "screen_decide");
	expect(decide.action).toBe("allow");
	return { sessionId, start };
}

async function serveLook(
	r: Awaited<ReturnType<typeof rig>>,
	sessionId: string,
	options: { monitor?: number; png?: string; width?: number; height?: number } = {},
) {
	const promise = r.server.screenLook(r.hand.name, "app/chat", options.monitor);
	const frame = await r.waitFrame((item) => item.type === "screen_look" && item.sessionId === sessionId, "screen_look");
	expect(frame.monitor).toBe(options.monitor);
	const width = options.width ?? 200;
	const height = options.height ?? 100;
	const png = options.png ?? Buffer.from("secret-image").toString("base64");
	r.hand.send({
		type: "screen_look_result",
		sessionId,
		png,
		size: { width, height },
		monitors: [{ index: 0, left: 0, top: 0, width, height, primary: true }],
		scale: 1,
	});
	const observation = await promise;
	expect(observation.png).toEqual(Buffer.from(png, "base64"));
	expect(observation.size).toEqual({ width, height });
	return observation;
}

async function serveAct(
	r: Awaited<ReturnType<typeof rig>>,
	sessionId: string,
	observationId: string,
	act: HandScreenAct,
	options: { width?: number; height?: number } = {},
) {
	const promise = r.server.screenAct(
		r.hand.name,
		"app/chat",
		observationId,
		act as never,
	);
	const frame = await r.waitFrame(
		(item) =>
			item.type === "screen_act" &&
			item.sessionId === sessionId &&
			item.observationId === observationId,
		"screen_act",
	);
	expect(frame.observationId).toBe(observationId);
	const width = options.width ?? 200;
	const height = options.height ?? 100;
	r.hand.send({
		type: "screen_act_result",
		sessionId,
		png: Buffer.from("after-act").toString("base64"),
		size: { width, height },
		monitors: [{ index: 0, left: 0, top: 0, width, height, primary: true }],
		scale: 1,
	});
	return { frame, observation: await promise };
}

describe("hand screen pure helpers", () => {
	test("key combinations parse the fixed list and reject unknown names", () => {
		expect(parseKeyCombination("ctrl+s")).toMatchObject({
			ok: true,
			modifiers: ["ctrl"],
			key: "s",
			sequence: ["ctrl", "s"],
		});
		expect(parseKeyCombination(" WIN + R ")).toMatchObject({
			ok: true,
			modifiers: ["win"],
			key: "r",
		});
		expect(parseKeyCombination("ctrl+shift+f5")).toMatchObject({
			ok: true,
			modifiers: ["ctrl", "shift"],
			key: "f5",
		});
		for (const bad of ["", "ctrl+", "ctrl+ctrl+s", "ctrl+banana", "hyper+s", "s+ctrl", "ctrl+s+extra"]) {
			expect(parseKeyCombination(bad).ok, bad).toBe(false);
		}
	});

	test("capture scaling keeps the longest side at most 1568", () => {
		expect(scaleCaptureSize(1024, 768)).toEqual({ width: 1024, height: 768, scale: 1 });
		const huge = scaleCaptureSize(3136, 1960);
		expect(huge.width).toBe(1568);
		expect(huge.scale).toBeCloseTo(0.5);
		expect(huge.height).toBe(980);
		expect(scaleCaptureSize(3840, 2160).width).toBe(1568);
	});

	test("image coordinates map back to screen coordinates and reject out of range", () => {
		const capture = { left: 100, top: 50, width: 2000, height: 1000 };
		expect(mapImagePointToScreen({ x: 10, y: 20 }, { width: 1000, height: 500 }, capture, 0.5)).toEqual({
			x: 120,
			y: 90,
		});
		expect(mapImagePointToScreen({ x: 1000, y: 0 }, { width: 1000, height: 500 }, capture, 0.5)).toBeNull();
		expect(imagePointInBounds({ x: -1, y: 0 }, { width: 10, height: 10 })).toBe(false);
		expect(imagePointInBounds({ x: 1.5, y: 0 }, { width: 10, height: 10 })).toBe(false);
	});

	test("actPoints lists the coordinates each input uses", () => {
		expect(actPoints({ action: "click", x: 1, y: 2 })).toEqual([{ x: 1, y: 2 }]);
		expect(actPoints({ action: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 })).toEqual([
			{ x: 1, y: 2 },
			{ x: 3, y: 4 },
		]);
		expect(actPoints({ action: "key", keys: "ctrl+s" })).toEqual([]);
		expect(actPoints({ action: "wait", ms: 10 })).toEqual([]);
	});
});

describe("hand screen server sessions", () => {
	test("start waits for app allow, look returns a fresh observation, act consumes it once and returns a new picture", async () => {
		const r = await rig();
		const { sessionId } = await allowByApp(r);
		const first = await serveLook(r, sessionId);
		await expect(
			r.server.screenAct(r.hand.name, "app/chat", "wrong-observation", { action: "wait", ms: 1 }),
		).rejects.toThrow(/newest unused observation/);
		await expect(
			r.server.screenAct(r.hand.name, "app/chat", first.observationId, { action: "click", x: 200, y: 10 }),
		).rejects.toThrow(/outside the last returned image/);
		const { observation: after } = await serveAct(r, sessionId, first.observationId, {
			action: "click",
			x: 10,
			y: 20,
			button: "left",
			count: 2,
			modifiers: ["ctrl"],
		});
		expect(after.observationId).not.toBe(first.observationId);
		expect(after.png.toString()).toBe("after-act");
		await expect(
			r.server.screenAct(r.hand.name, "app/chat", first.observationId, { action: "wait", ms: 1 }),
		).rejects.toThrow(/newest unused observation/);
		const { frame } = await serveAct(r, sessionId, after.observationId, {
			action: "type",
			text: "héllo 世界\n",
		});
		expect(frame.act).toEqual({ action: "type", text: "héllo 世界\n" });
	});

	test("a decision on the PC wins first, and app decisions are first-wins and stale after end", async () => {
		const r = await rig();
		const started = r.server.screenStart(r.hand.name, "app/chat", "check");
		const start = await r.waitFrame((frame) => frame.type === "screen_start", "start");
		const sessionId = String(start.sessionId);
		r.hand.send({ type: "screen_state", sessionId, state: "asking" });
		r.hand.send({ type: "screen_state", sessionId, state: "active" });
		const value = await started;
		expect(value.sessionId).toBe(sessionId);
		expect(r.server.screenDecision(r.hand.id, sessionId, "allow")).toEqual({
			ok: false,
			reason: "stale",
		});

		await r.server.screenEnd(r.hand.name, "app/chat");

		const second = r.server.screenStart(r.hand.name, "app/chat", "second");
		const start2 = await r.waitFrame(
			(frame) => frame.type === "screen_start" && frame.sessionId !== sessionId,
			"second start",
		);
		const session2 = String(start2.sessionId);
		expect(r.server.screenDecision(r.hand.id, session2, "allow")).toEqual({
			ok: true,
			state: "active",
		});
		expect(r.server.screenDecision(r.hand.id, session2, "deny")).toEqual({
			ok: false,
			reason: "stale",
		});
		await second;

		await r.server.screenEnd(r.hand.name, "app/chat");
		expect(r.server.screenAttention().find((item) => item.sessionId === session2)).toMatchObject({
			state: "ended",
			cause: "ended",
		});
		expect(r.server.screenDecision(r.hand.id, session2, "stop")).toEqual({
			ok: false,
			reason: "stale",
		});

		const third = r.server.screenStart(r.hand.name, "app/chat", "deny me", { toolCallId: "call-3" });
		const start3 = await r.waitFrame(
			(frame) =>
				frame.type === "screen_start" &&
				frame.sessionId !== sessionId &&
				frame.sessionId !== session2,
			"third start",
		);
		const session3 = String(start3.sessionId);
		expect(r.server.screenDecision(r.hand.id, session3, "deny")).toEqual({
			ok: true,
			state: "ended",
		});
		await expect(third).rejects.toMatchObject({
			message: expect.stringContaining("denied"),
			sessionId: session3,
		});
		expect(r.server.screenAttention().find((item) => item.sessionId === session3)?.toolCallId).toBe("call-3");
		const denied = await r.waitFrame(
			(frame) => frame.type === "screen_decide" && frame.sessionId === session3,
			"deny decide",
		);
		expect(denied.action).toBe("deny");
	});

	test("another conversation gets in use, and only the bound conversation can look, act or end", async () => {
		const r = await rig();
		const { sessionId } = await allowByApp(r, "app/chat");
		await expect(r.server.screenStart(r.hand.name, "app/other", "x")).rejects.toThrow(/in use/);
		await expect(r.server.screenLook(r.hand.name, "app/other")).rejects.toThrow(/in use/);
		await expect(r.server.screenEnd(r.hand.name, "app/other")).rejects.toThrow(/in use/);
		expect(sessionId.length).toBeGreaterThan(0);
		await r.server.screenEnd(r.hand.name, "app/chat");
		await expect(r.server.screenLook(r.hand.name, "app/chat")).rejects.toThrow(/no screen session/);
	});

	test("pausing refuses look and act, cancels pending act, and PC continue resumes", async () => {
		const r = await rig();
		const { sessionId } = await allowByApp(r);
		const first = await serveLook(r, sessionId);
		const pending = r.server.screenAct(r.hand.name, "app/chat", first.observationId, {
			action: "type",
			text: "hello",
		});
		const rejected = pending.then(
			() => null,
			(err: unknown) => err,
		);
		await r.waitFrame((frame) => frame.type === "screen_act", "screen_act");
		r.hand.send({ type: "screen_state", sessionId, state: "paused" });
		const err = await rejected;
		expect(err).toBeInstanceOf(HandScreenError);
		expect((err as Error).message).toMatch(/paused/);
		await waitUntil(
			() => r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "paused"),
			"paused snapshot",
		);
		await expect(r.server.screenLook(r.hand.name, "app/chat")).rejects.toThrow(/paused/);
		r.hand.send({ type: "screen_state", sessionId, state: "active" });
		await waitUntil(
			() => r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "active"),
			"active snapshot",
		);
		await expect(
			r.server.screenAct(r.hand.name, "app/chat", first.observationId, { action: "click", x: 1, y: 1 }),
		).rejects.toThrow(/new look/);
		const second = await serveLook(r, sessionId);
		expect(second.observationId).not.toBe(first.observationId);
		const { observation: afterPause } = await serveAct(r, sessionId, second.observationId, {
			action: "move",
			x: 2,
			y: 2,
		});
		expect(afterPause.observationId).not.toBe(second.observationId);
	});

	test("a second connection that never says hello closing does not end the active session", async () => {
		const r = await rig();
		const { sessionId } = await allowByApp(r);
		const extra = new WebSocket(`ws://127.0.0.1:${r.server.port}/hand/connect`, {
			headers: { Authorization: `Bearer ${r.hand.key}` },
		});
		sockets.push(extra);
		await waitUntil(() => extra.readyState === WebSocket.OPEN, "extra connection open", 3000);
		extra.close();
		await waitUntil(() => extra.readyState === WebSocket.CLOSED, "extra connection closed", 3000);
		await Bun.sleep(80);
		expect(
			r.server.screenAttention().find((item) => item.sessionId === sessionId)?.state,
		).toBe("active");
		const looked = await serveLook(r, sessionId);
		expect(looked.observationId.length).toBeGreaterThan(0);
		r.hand.ws.close();
		await waitUntil(
			() =>
				r.server.screenAttention().some(
					(item) => item.sessionId === sessionId && item.state === "ended",
				),
			"active connection close ends",
			3000,
		);
		expect(r.server.screenAttention().find((item) => item.sessionId === sessionId)?.cause).toBe(
			"connection lost",
		);
	});

	test("look and act deadlines end the session, stop the hand and explain an unknown act", async () => {
		const lookRig = await rig({ timing: { screenLookMs: 40, screenIdleMs: 5_000, screenTotalMs: 5_000 } });
		const { sessionId: lookSession } = await allowByApp(lookRig);
		const look = lookRig.server.screenLook(lookRig.hand.name, "app/chat");
		const lookRejected = look.then(
			() => null,
			(err: unknown) => err,
		);
		await lookRig.waitFrame(
			(frame) => frame.type === "screen_look" && frame.sessionId === lookSession,
			"look frame",
		);
		const lookErr = await lookRejected;
		expect(lookErr).toBeInstanceOf(HandScreenError);
		expect((lookErr as Error).message).toMatch(/look in time/);
		await lookRig.waitFrame(
			(frame) => frame.type === "screen_stop" && frame.sessionId === lookSession,
			"look timeout stop",
		);
		expect(lookRig.server.screenAttention().find((item) => item.sessionId === lookSession)).toMatchObject({
			state: "ended",
			cause: "timed out",
		});

		const actRig = await rig({ timing: { screenActGraceMs: 50, screenIdleMs: 5_000, screenTotalMs: 5_000 } });
		const { sessionId: actSession } = await allowByApp(actRig);
		const first = await serveLook(actRig, actSession);
		const pending = actRig.server.screenAct(actRig.hand.name, "app/chat", first.observationId, {
			action: "wait",
			ms: 150,
		});
		const actRejected = pending.then(
			() => null,
			(err: unknown) => err,
		);
		await actRig.waitFrame(
			(frame) => frame.type === "screen_act" && frame.sessionId === actSession,
			"act frame",
		);
		await Bun.sleep(80);
		expect(actRig.server.screenAttention().find((item) => item.sessionId === actSession)?.state).toBe(
			"active",
		);
		const actErr = await actRejected;
		expect(actErr).toBeInstanceOf(HandScreenError);
		expect((actErr as HandScreenError).code).toBe("timeout");
		expect((actErr as Error).message).toContain("may have happened and must not be blindly repeated");
		await actRig.waitFrame(
			(frame) => frame.type === "screen_stop" && frame.sessionId === actSession,
			"act timeout stop",
		);
		expect(actRig.server.screenAttention().find((item) => item.sessionId === actSession)).toMatchObject({
			state: "ended",
			cause: "timed out",
		});
	}, 10_000);

	test("ask timeout, idle, paused idle, total, abort and archive end with their causes and stop frames", async () => {
		const ask = await rig({ timing: { screenAskMs: 30, screenTotalMs: 2_000 } });
		const askStart = ask.server.screenStart(ask.hand.name, "app/chat", "nobody");
		await expect(askStart).rejects.toThrow(/nobody answered/);
		await ask.waitFrame((frame) => frame.type === "screen_stop", "ask timeout stop");
		expect(ask.hand.frames.some((frame) => frame.type === "screen_stop")).toBe(true);
		expect(ask.server.screenAttention().at(-1)).toMatchObject({ state: "ended", cause: "nobody answered" });

		const idle = await rig({ timing: { screenIdleMs: 40, screenTotalMs: 2_000 } });
		const idleStart = idle.server.screenStart(idle.hand.name, "app/chat", "idle");
		const idleFrame = await idle.waitFrame((frame) => frame.type === "screen_start", "idle start");
		const idleId = String(idleFrame.sessionId);
		idle.hand.send({ type: "screen_state", sessionId: idleId, state: "active" });
		await idleStart;
		await waitUntil(
			() => idle.server.screenAttention().some((item) => item.sessionId === idleId && item.state === "ended"),
			"idle ended",
			2000,
		);
		expect(idle.server.screenAttention().find((item) => item.sessionId === idleId)?.cause).toBe("idle timeout");

		const pausedIdle = await rig({ timing: { screenIdleMs: 300, screenTotalMs: 2_000 } });
		const pausedStart = pausedIdle.server.screenStart(pausedIdle.hand.name, "app/chat", "paused idle");
		const pausedFrame = await pausedIdle.waitFrame((frame) => frame.type === "screen_start", "paused idle start");
		const pausedId = String(pausedFrame.sessionId);
		pausedIdle.hand.send({ type: "screen_state", sessionId: pausedId, state: "active" });
		await pausedStart;
		pausedIdle.hand.send({ type: "screen_state", sessionId: pausedId, state: "paused" });
		await waitUntil(
			() => pausedIdle.server.screenAttention().some((item) => item.sessionId === pausedId && item.state === "paused"),
			"paused idle paused",
			1000,
		);
		await waitUntil(
			() => pausedIdle.server.screenAttention().some((item) => item.sessionId === pausedId && item.state === "ended"),
			"paused idle ended",
			2000,
		);
		expect(pausedIdle.server.screenAttention().find((item) => item.sessionId === pausedId)?.cause).toBe(
			"idle timeout",
		);

		const total = await rig({ timing: { screenTotalMs: 60, screenAskMs: 2_000, screenIdleMs: 2_000 } });
		const totalStart = total.server.screenStart(total.hand.name, "app/chat", "total");
		const totalFrame = await total.waitFrame((frame) => frame.type === "screen_start", "total start");
		const totalId = String(totalFrame.sessionId);
		total.hand.send({ type: "screen_state", sessionId: totalId, state: "active" });
		await totalStart;
		await waitUntil(
			() => total.server.screenAttention().some((item) => item.sessionId === totalId && item.state === "ended"),
			"total ended",
			2000,
		);
		expect(total.server.screenAttention().find((item) => item.sessionId === totalId)?.cause).toBe("time limit");

		const aborted = await rig();
		const controller = new AbortController();
		const abortStart = aborted.server.screenStart(aborted.hand.name, "app/chat", "abort", {
			signal: controller.signal,
		});
		const abortFrame = await aborted.waitFrame((frame) => frame.type === "screen_start", "abort start");
		controller.abort();
		await expect(abortStart).rejects.toThrow(/turn stopped/);
		expect(
			aborted.server.screenAttention().find((item) => item.sessionId === abortFrame.sessionId)?.cause,
		).toBe("turn stopped");

		const archived = await rig();
		const { sessionId } = await allowByApp(archived);
		expect(archived.server.screenConversationArchived("app/chat")).toBe(true);
		expect(archived.server.screenAttention().find((item) => item.sessionId === sessionId)).toMatchObject({
			state: "ended",
			cause: "conversation archived",
		});
		await archived.waitFrame(
			(frame) => frame.type === "screen_stop" && frame.sessionId === sessionId,
			"archived stop",
		);
		expect(archived.hand.frames.filter((frame) => frame.type === "screen_stop").length).toBeGreaterThan(0);
	});

	test("connection loss, revoked, and stopped conversation end the session", async () => {
		const dropped = await rig();
		const dropStart = dropped.server.screenStart(dropped.hand.name, "app/chat", "drop");
		const dropFrame = await dropped.waitFrame((frame) => frame.type === "screen_start", "drop start");
		const dropId = String(dropFrame.sessionId);
		dropped.hand.ws.close();
		await expect(dropStart).rejects.toThrow(/connection lost/);
		await waitUntil(
			() =>
				dropped.server.screenAttention().some((item) => item.sessionId === dropId && item.state === "ended"),
			"dropped ended",
		);
		expect(dropped.server.screenAttention().find((item) => item.sessionId === dropId)?.cause).toBe(
			"connection lost",
		);

		const lostAct = await rig();
		const { sessionId: lostId } = await allowByApp(lostAct);
		const first = await serveLook(lostAct, lostId);
		const pending = lostAct.server.screenAct(lostAct.hand.name, "app/chat", first.observationId, {
			action: "wait",
			ms: 100,
		});
		const pendingErr = pending.then(
			() => null,
			(err: unknown) => err,
		);
		await lostAct.waitFrame((frame) => frame.type === "screen_act", "lost act frame");
		lostAct.hand.ws.close();
		const err = await pendingErr;
		expect((err as Error).message).toContain("may have happened and must not be blindly repeated");
		expect(lostAct.server.screenAttention().find((item) => item.sessionId === lostId)?.cause).toBe(
			"connection lost",
		);

		const revoked = await rig();
		const { sessionId: revokedId } = await allowByApp(revoked);
		expect(revoked.server.revoke(revoked.hand.id)).toBe(true);
		await waitUntil(
			() => revoked.server.screenAttention().some((item) => item.sessionId === revokedId && item.state === "ended"),
			"revoked ended",
		);
		expect(revoked.server.screenAttention().find((item) => item.sessionId === revokedId)?.cause).toBe("revoked");

		const stopped = await rig();
		const { sessionId: stoppedId } = await allowByApp(stopped);
		expect(stopped.server.screenConversationStopped("app/chat")).toBe(true);
		expect(stopped.server.screenAttention().find((item) => item.sessionId === stoppedId)).toMatchObject({
			state: "ended",
			cause: "turn stopped",
		});
	});

	test("a hand without screen support refuses with the exact sentence", async () => {
		const r = await rig({ screen: false });
		await expect(r.server.screenStart(r.hand.name, "app/chat", "x")).rejects.toThrow(
			"screen control is not available on this computer",
		);
	});

	test("start, decision source, pause, continue, end and act kinds are logged without private content", async () => {
		const r = await rig();
		const lines: string[] = [];
		setLogFile(join(r.dir, "capture.log"));
		setLogWriter((_path, line) => lines.push(line));
		try {
			const reason = "secret reason should never log";
			const { sessionId } = await allowByApp(r, "app/chat", reason);
			const first = await serveLook(r, sessionId);
			await serveAct(r, sessionId, first.observationId, { action: "type", text: "secret typed text" });
			const second = await serveLook(r, sessionId);
			await serveAct(r, sessionId, second.observationId, { action: "key", keys: "ctrl+s" });
			r.hand.send({ type: "screen_state", sessionId, state: "paused" });
			await waitUntil(
				() => r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "paused"),
				"paused for log",
			);
			r.hand.send({ type: "screen_state", sessionId, state: "active" });
			await waitUntil(
				() => r.server.screenAttention().some((item) => item.sessionId === sessionId && item.state === "active"),
				"active for log",
			);
			await r.server.screenEnd(r.hand.name, "app/chat");
		} finally {
			setLogFile(null);
			setLogWriter(null);
		}
		const text = lines.join("\n");
		expect(text).toContain("hand screen start");
		expect(text).toContain("hand screen decision");
		expect(text).toContain('"source":"app"');
		expect(text).toContain("hand screen pause");
		expect(text).toContain("hand screen continue");
		expect(text).toContain("hand screen end");
		expect(text).toContain('"kind":"type"');
		expect(text).toContain('"kind":"key"');
		expect(text).not.toContain("secret reason");
		expect(text).not.toContain("secret typed text");
		expect(text).not.toContain("ctrl+s");
		expect(text).not.toContain("secret-image");
	});
});
