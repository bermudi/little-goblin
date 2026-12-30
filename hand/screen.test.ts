import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handClientFrameSchema } from "../src/hand-protocol.ts";
import { tmpDir, waitUntil } from "../src/testkit.ts";
import { createHandScreen } from "./screen.ts";
import { SCREEN_HELPER_SCRIPT } from "./screen-helper.ts";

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
  } else if (msg.type === "stop") {
    process.exit(0);
  }
});
`;

function setup(
	options: {
		supported?: boolean;
		helperScript?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	const dir = tmpDir("goblin-hand-screen-");
	const fakePath = join(dir, "fake-helper.cjs");
	writeFileSync(fakePath, options.helperScript ?? FAKE_HELPER, "utf8");
	const logFile = join(dir, "acts.log");
	const frames: Array<Record<string, unknown>> = [];
	const logs: string[] = [];
	let scriptPath = "";
	const controller = createHandScreen({
		supported: options.supported ?? true,
		name: "desk",
		platform: "linux",
		helperCommand: options.supported === false ? undefined : (path) => {
			scriptPath = path;
			return [process.execPath, fakePath, path];
		},
		env: { FAKE_HELPER_LOG: logFile, ...(options.env ?? {}) },
		send: (frame) => frames.push(frame as unknown as Record<string, unknown>),
		log: (line) => logs.push(line),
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
		logs,
		controller,
		scriptPath: () => scriptPath,
		waitForFrame,
	};
}

describe("hand screen controller", () => {
	test("helper source passes -IgnoreWarnings, uses Stopwatch and dropped unused fields", () => {
		expect(SCREEN_HELPER_SCRIPT).toContain("-IgnoreWarnings");
		expect(SCREEN_HELPER_SCRIPT).not.toContain("Environment.TickCount");
		for (const name of [
			"allowEnabled",
			"lastKeyDownTick",
			"lastKeyDownInjected",
			"moveStartTick",
			"lastMoveX",
			"lastMoveY",
		]) {
			expect(SCREEN_HELPER_SCRIPT).not.toMatch(new RegExp(`\\b${name}\\b`));
		}
	});

	test("asks, runs look and act, normalizes key combinations and cleans up on stop", async () => {
		const rig = setup();
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "secret reason" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "asking", "asking");
		expect(rig.frames.some((frame) => JSON.stringify(frame).includes("secret reason"))).toBe(false);
		expect(rig.logs.join("\n")).not.toContain("secret reason");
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
		expect(rig.logs.join("\n")).not.toContain("ctrl+s");
		rig.controller.handle({
			type: "screen_act",
			sessionId: "s1",
			observationId: "o2",
			act: { action: "type", text: "secret typed text" },
		});
		await waitUntil(
			() => rig.frames.filter((frame) => frame.type === "screen_act_result").length >= 2,
			"typed act result",
		);
		expect(rig.logs.join("\n")).not.toContain("secret typed text");
		expect(existsSync(rig.scriptPath())).toBe(true);
		rig.controller.handle({ type: "screen_stop", sessionId: "s1" });
		await rig.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended" && frame.cause === "stopped",
			"stopped",
		);
		await waitUntil(() => !existsSync(rig.scriptPath()), "temp script removed", 3000);
	}, 10_000);

	test("a deny that arrives after a local Allow still ends the helper", async () => {
		const rig = setup({
			helperScript: FAKE_HELPER.replace(
				'if (msg.type === "ask") out({ type: "state", state: "asking" });',
				'if (msg.type === "ask") { out({ type: "state", state: "asking" }); out({ type: "state", state: "active" }); }',
			),
		});
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "active", "local allow");
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "deny" });
		await rig.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended" && frame.cause === "denied",
			"denied",
		);
		await waitUntil(() => !existsSync(rig.scriptPath()), "helper gone", 3000);
	}, 10_000);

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
	}, 10_000);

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
		expect(failed.logs.join("\n")).toContain("screen helper could not compile: Add-Type blocked");

		const invalid = setup({ helperScript: `process.stdout.write("not json\\n"); setInterval(() => {}, 1000);` });
		invalid.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		const invalidEnded = await invalid.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended",
			"invalid output ended",
		);
		expect(invalidEnded.cause).toBe("the screen helper sent invalid output");
	}, 10_000);

	test("cleans and shortens huge helper errors with control characters and logs the full text", async () => {
		const huge = `boom${"\u0000\u001b\n\t"}${"x".repeat(3992)}`;
		expect(huge.length).toBe(4000);
		const lookMessage = "look\u0000\u0001" + "y".repeat(3990);
		const script = `const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "ask") out({ type: "state", state: "asking" });
  else if (msg.type === "decide") out({ type: "state", state: "active" });
  else if (msg.type === "look") out({ type: "error", id: msg.id, message: ${JSON.stringify(lookMessage)} });
});
process.stderr.write("helper stderr details\\n");
`;
		const rig = setup({ helperScript: script });
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "asking", "asking");
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "allow" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "active", "active");
		rig.controller.handle({ type: "screen_look", sessionId: "s1" });
		const error = await rig.waitForFrame((frame) => frame.type === "error" && frame.id === "s1", "huge error frame");
		expect(String(error.message).length).toBeLessThanOrEqual(64 * 1024);
		expect(String(error.message)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		expect(handClientFrameSchema.safeParse(error).success).toBe(true);
		await waitUntil(
			() => rig.logs.some((line) => line.includes(lookMessage)),
			"full look error logged",
			3000,
		);

		const askRig = setup({
			helperScript: `const huge = ${JSON.stringify(huge)};
process.stdout.write(JSON.stringify({ type: "error", message: huge }) + "\\n");
process.stderr.write("helper stderr details\\n");
setInterval(() => {}, 1000);
`,
		});
		askRig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		const ended = await askRig.waitForFrame(
			(frame) => frame.type === "screen_state" && frame.state === "ended",
			"huge error ended",
		);
		expect(typeof ended.cause).toBe("string");
		expect(String(ended.cause).length).toBeLessThanOrEqual(200);
		expect(String(ended.cause)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		expect(handClientFrameSchema.safeParse(ended).success).toBe(true);
		await waitUntil(() => askRig.logs.some((line) => line.includes(huge)), "full helper error logged", 3000);
		await waitUntil(
			() => askRig.logs.some((line) => line.includes("helper stderr details")),
			"full helper stderr logged",
			3000,
		);
	}, 15_000);

	test("a helper that ignores stop is killed after the 500 ms grace and old output is ignored", async () => {
		const pidFile = join(tmpDir("goblin-screen-stop-"), "helper.pid");
		const script = `const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_HELPER_PID_FILE, String(process.pid));
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "ask") out({ type: "state", state: "asking" });
  else if (msg.type === "decide") out({ type: "state", state: "active" });
  else if (msg.type === "stop") {
    out({ type: "state", state: "ended", cause: "late stopped" });
  }
});
rl.on("close", () => {});
setInterval(() => {}, 1000);
`;
		const rig = setup({ helperScript: script, env: { FAKE_HELPER_PID_FILE: pidFile } });
		rig.controller.handle({ type: "screen_start", sessionId: "s1", reason: "look" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "asking", "asking");
		rig.controller.handle({ type: "screen_decide", sessionId: "s1", action: "allow" });
		await rig.waitForFrame((frame) => frame.type === "screen_state" && frame.state === "active", "active");
		await waitUntil(() => existsSync(pidFile), "pid file", 3000);
		const pid = Number(readFileSync(pidFile, "utf8"));
		const alive = () => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		expect(alive()).toBe(true);
		const beforeClose = rig.frames.length;
		rig.controller.close();
		await waitUntil(() => !alive(), "helper killed after grace", 2500);
		await waitUntil(() => !existsSync(rig.scriptPath()), "script removed", 3000);
		expect(rig.frames.length).toBe(beforeClose);
	}, 10_000);
});
