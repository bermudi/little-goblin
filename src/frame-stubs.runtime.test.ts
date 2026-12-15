// Boundary tests for screenshot frame stubbing (#1139): a real Runtime
// drives a scripted fake model at the provider edge, with the real
// screenshot tool over a stubbed desktop pool. The model requests are
// the behaviour under test — turn 2's first request must start with
// exactly the bytes turn 1's last step sent.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_AGENT_TYPE } from "./agent-types.ts";
import { computerTools } from "./agent/tools/computer.ts";
import { openStore } from "./conversation.ts";
import type { Desktops } from "./desktops.ts";
import { sweepScreenshotFrames } from "./frame-stubs.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { RecordingSink, tmpDb } from "./testkit.ts";

const ONE_PIXEL_PNG = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	),
	(c) => c.charCodeAt(0),
);

const STUB_LINE =
	"[frame omitted — a newer screenshot superseded it; call screenshot for a fresh view]";

const occurrences = (haystack: string, needle: string): number =>
	haystack.split(needle).length - 1;

const shot = (toolCallId: string) => ({
	kind: "reply" as const,
	parts: [{ type: "tool-call" as const, toolName: "screenshot", input: {}, toolCallId }],
});

function frameFiles(): string[] {
	const dir = mkdtempSync(join(tmpdir(), "goblin-frames-"));
	return [1, 2, 3, 4].map((n) => {
		const path = join(dir, `frame-${n}.png`);
		writeFileSync(path, ONE_PIXEL_PNG);
		return path;
	});
}

function stubDesktops(paths: string[]): Desktops {
	let taken = 0;
	return {
		claim: async () => ({ name: "desk", container: "c", image: "i" }) as never,
		screenshot: async () => {
			const path = paths[taken]!;
			taken += 1;
			return { id: `obs-${taken}`, path, bytes: ONE_PIXEL_PNG };
		},
	} as unknown as Desktops;
}

describe("screenshot frame stubbing at the model edge (#1139)", () => {
	test("a computer child keeps one stub text: turn 2 starts with turn 1's last request bytes", async () => {
		const store = openStore(tmpDb("goblin-frames-runtime-"));
		const parent = store.resolve({ kind: "dm", chatId: 1 }, "/w");
		const child = store.resolveAgentChild(
			parent,
			COMPUTER_AGENT_TYPE.name,
			"drive the desktop",
			{ model: "fake/child", thinking: "off" } as never,
			new Date().toISOString(),
		);
		const script = sdkScript();
		const runtime = new Runtime({
			engines: script.engines,
			store,
			buildStep: () => script.step(),
			pruneBetweenTurns: (convId) => {
				sweepScreenshotFrames(store, convId);
			},
		});
		const tools = computerTools({
			conversation: child.id,
			desktop: "desk",
			desktops: stubDesktops(frameFiles()),
			screenshots: true,
		});
		const screenshot = tools["screenshot"];
		if (screenshot === undefined) throw new Error("screenshot tool not mounted");
		runtime.mount({ makeTools: () => ({ screenshot }) });
		try {
			script.script(
				shot("c1"),
				shot("c2"),
				shot("c3"),
				{ kind: "reply", parts: [{ type: "text", text: "done one" }] },
			);
			const first = new RecordingSink();
			runtime.submit(store.get(child.id)!, userMessage([{ type: "text", text: "drive" }]), first);
			expect(await first.done).toEqual({ kind: "completed" });

			const turn1Last = script.requests().at(-1)!;
			expect(occurrences(turn1Last, STUB_LINE)).toBe(2);
			expect(occurrences(turn1Last, "image/png")).toBe(1);

			script.script(shot("c4"), { kind: "reply", parts: [{ type: "text", text: "done two" }] });
			const second = new RecordingSink();
			runtime.submit(
				store.get(child.id)!,
				userMessage([{ type: "text", text: "continue" }]),
				second,
			);
			expect(await second.done).toEqual({ kind: "completed" });

			const turn2First = script.requests()[4]!;
			expect(turn2First.startsWith(turn1Last.slice(0, -1))).toBe(true);
			expect(occurrences(turn2First, STUB_LINE)).toBe(2);
			expect(occurrences(turn2First, "image/png")).toBe(1);
			expect(turn2First).not.toContain("pruned-frame");
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});

	test("a non-computer conversation keeps every image in-turn", async () => {
		const store = openStore(tmpDb("goblin-frames-runtime-plain-"));
		const conv = store.resolve({ kind: "dm", chatId: 2 }, "/w");
		const script = sdkScript();
		const runtime = new Runtime({
			engines: script.engines,
			store,
			buildStep: () => script.step(),
			pruneBetweenTurns: (convId) => {
				sweepScreenshotFrames(store, convId);
			},
		});
		const tools = computerTools({
			conversation: conv.id,
			desktop: "desk",
			desktops: stubDesktops(frameFiles()),
			screenshots: true,
		});
		const screenshot = tools["screenshot"];
		if (screenshot === undefined) throw new Error("screenshot tool not mounted");
		runtime.mount({ makeTools: () => ({ screenshot }) });
		try {
			script.script(shot("p1"), shot("p2"), {
				kind: "reply",
				parts: [{ type: "text", text: "done" }],
			});
			const sink = new RecordingSink();
			runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text: "look twice" }]), sink);
			expect(await sink.done).toEqual({ kind: "completed" });

			const last = script.requests().at(-1)!;
			expect(last).toContain("screenshot observation_id: obs-1");
			expect(last).toContain("screenshot observation_id: obs-2");
			expect(occurrences(last, "image/png")).toBe(2);
			expect(last).not.toContain(STUB_LINE);
		} finally {
			await runtime.shutdown();
			store.close();
		}
	});
});
