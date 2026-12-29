import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir, waitUntil } from "../src/testkit.ts";
import { createHandScreen } from "./screen.ts";

const controllers: Array<ReturnType<typeof createHandScreen>> = [];

afterEach(() => {
	for (const controller of controllers.splice(0)) controller.close();
});

const FAKE_HELPER = String.raw`const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const log = process.env.FAKE_HELPER_LOG;
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const monitors = [{ index: 0, left: 0, top: 0, width: 200, height: 100, primary: true }];
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "ask") out({ type: "state", state: "asking" });
  else if (msg.type === "decide") {
    if (msg.action === "deny") out({ type: "state", state: "ended", cause: "denied" });
    else out({ type: "state", state: "active" });
  } else if (msg.type === "look") {
    out({ type: "look_result", id: msg.id, png: Buffer.from("pngdata").toString("base64"), size: { width: 200, height: 100 }, monitors, scale: 1 });
  } else if (msg.type === "act") {
    if (log) fs.appendFileSync(log, JSON.stringify(msg.act) + "\n");
    if (msg.act.action === "wait") out({ type: "state", state: "paused" });
    else out({ type: "act_result", id: msg.id, png: Buffer.from("acted").toString("base64"), size: { width: 200, height: 100 }, monitors, scale: 1 });
  }
});
`;

function setup(options: { supported?: boolean; helperScript?: string } = {}) {
	const dir = tmpDir("goblin-hand-screen-");
	const fakePath = join(dir, "fake-helper.cjs");
	writeFileSync(fakePath, options.helperScript ?? FAKE_HELPER, "utf8");
	const logFile = join(dir, "acts.log");
	const frames: Array<Record<string, unknown>> = [];
	let scriptPath = "";
	const controller = createHandScreen({
		supported: options.supported ?? true,
		name: "desk",
		platform: "linux",
		helperCommand: options.supported === false ? undefined : (path) => {
			scriptPath = path;
			return [process.execPath, fakePath, path];
		},
		env: { FAKE_HELPER_LOG: logFile },
		send: (frame) => frames.push(frame as unknown as Record<string, unknown>),
	});
	controllers.push(controller);
	const waitForFrame = async (
		predicate: (frame: Record<string, unknown>) => boolean,
		label: string,
		timeoutMs = 3000,
	) => {
		await waitUntil(() => frames.some(predicate), label, timeoutMs);
		return frames.find(predicate)!;
	};
	return {
		dir,
		logFile,
		frames,
		controller,
		scriptPath: () => scriptPath,
		waitForFrame,
	};
}

describe("hand screen controller", () => {
	test("asks, runs look and act, normalizes key combinations and cleans up on stop", async () => {
		const rig = setup();
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "secret reason" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "asking", "asking");
		expect(rig.frames.some((frame) => JSON.stringify(frame).includes("secret reason"))).toBe(false);
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "allow" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "active", "active");
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		const looked = await rig.waitForFrame((frame) => frame.type === "screen_look_result", "look result");
		expect(looked).toMatchObject({
			type: "screen_look_result",
			sessionId: "s1",
			png: Buffer.from("pngdata").toString("base64"),
			size: { width: 200, height: 100 },
			scale: 1,
		});
		rig.controller.handle({
			type: "screen_act",
			sessionId: "s1",
			observationId: "o1",
			act: { action: "key", keys: "ctrl+s" },
		});
		const acted = await rig.waitForFrame((frame) => frame.type === "screen_act_result", "act result");
		expect(acted).toMatchObject({ type: "screen_act_result", sessionId: "s1" });
		expect(JSON.parse(readFileSync(rig.logFile, "utf8").trim())).toEqual({
			action: "key",
			keys: ["ctrl", "s"],
		});
		expect(existsSync(rig.scriptPath())).toBe(true);
		rig.controller.handle({ type: "screen_stop", sessionId: "s1" });
		await rig.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended" && frame.cause === "stopped",
			"stopped",
		);
		await waitUntil(() => !existsSync(rig.scriptPath()), "temp script removed", 3000);
	});

	test("rejects look and act with a wrong session id, while asking, while paused, and after end", async () => {
		const rig = setup();
		rig.controller.handle({ type: "screen_look", sessionId: "nope" });
		expect(rig.frames.at(-1)).toMatchObject({ type: "error", id: "nope" });
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		await waitUntil(
			() =>
				rig.frames.filter((frame) => frame.type === "error").some((frame) => frame.message === "screen session is not active"),
			"look while asking rejected",
		);
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "allow" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "active", "active");
		rig.controller.handle({
			type: "screen_act",
			sessionId: "s1",
			observationId: "o1",
			act: { action: "wait", ms: 10 },
		});
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "paused", "paused");
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		await waitUntil(
			() =>
				rig.frames.some((frame) => frame.type === "error" && frame.message === "screen session is paused"),
			"look while paused rejected",
		);
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "continue" });
		await waitUntil(
			() => rig.frames.filter((frame) => frame.type === "screen_state" && frame.state === "active").length >= 2,
			"resumed",
		);
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		await rig.waitForFrame((frame) => frame.type === "screen_look_result", "look after resume");
		rig.controller.close();
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		const lookResults = rig.frames.filter((frame) => frame.type === "screen_look_result").length;
		expect(lookResults).toBe(1);
	});

	test("an unsupported platform answers with the exact sentence", () => {
		const rig = setup({ supported: false });
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		expect(rig.frames.at(-1)).toEqual({
			type: "screen_state",
			sessionId: "s1",
			state: "ended",
			cause: "screen control is not available on this computer",
		});
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		expect(rig.frames.at(-1)).toMatchObject({ type: "error", id: "s1" });
	});

	test("a helper compile error and invalid helper output end the session with a clear cause", async () => {
		const failed = setup({
			helperScript: `process.stdout.write(JSON.stringify({ type: "error", message: "screen helper could not compile: Add-Type blocked" }) + "\\n"); setInterval(() => {}, 1000);`,
		});
		failed.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		const ended = await failed.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended",
			"compile error ended",
		);
		expect(ended.cause).toContain("Add-Type blocked");

		const invalid = setup({ helperScript: `process.stdout.write("not json\\n"); setInterval(() => {}, 1000);` });
		invalid.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		const invalidEnded = await invalid.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended",
			"invalid output ended",
		);
		expect(invalidEnded.cause).toBe("the screen helper sent invalid output");
	});
});
