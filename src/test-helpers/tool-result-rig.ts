import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthStore } from "../auth.ts";
import { artifactTool } from "../agent/tools/artifact.ts";
import { computerTools } from "../agent/tools/computer.ts";
import { fetchTool } from "../agent/tools/fetch.ts";
import { handScreenTool } from "../agent/tools/hand-screen.ts";
import { withScript } from "../agent/tools/script.ts";
import type { Config } from "../config-schema.ts";
import type { ConversationStore } from "../conversation.ts";
import type { Desktops } from "../desktops.ts";
import type { JSONObject } from "../message.ts";
import { Runtime, userMessage } from "../runtime.ts";
import type { ScriptCall } from "../testkit/turn-script.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { RecordingSink, waitUntil } from "../testkit.ts";
import { isHosted, type Tools } from "../tool.ts";
import type { ModelStep } from "../turn/ai-sdk-step.ts";

const PNG = Uint8Array.from([
	137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

export function writeFrame(dir: string): string {
	const path = join(dir, "frame.png");
	writeFileSync(path, PNG);
	return path;
}

export const RESULT_TOOLS = ["artifact", "fetch", "hand_screen", "screenshot", "script"] as const;
export type ResultToolName = (typeof RESULT_TOOLS)[number];

function resultTools(dir: string, names: readonly ResultToolName[]): Tools {
	const frame = writeFrame(dir);
	const outputs: Record<ResultToolName, unknown> = {
		artifact: {
			artifact: {
				path: "/attachments/report.md",
				name: "report.md",
				title: "Report",
				mediaType: "text/markdown",
				size: 12,
				source: { target: "workspace", path: "report.md" },
			},
		},
		fetch: { pdf: { url: "https://example.com/a.pdf", path: "/files/a.pdf", size: 9 }, hint: "Read it." },
		hand_screen: JSON.stringify({
			v: 1,
			observation_id: "obs-hand-1",
			path: frame,
			bytes: PNG.byteLength,
			tool: "hand_screen",
		}),
		screenshot: JSON.stringify({ v: 1, observation_id: "obs-1", path: frame, bytes: PNG.byteLength }),
		script: { text: "script answer", calls: [{ id: "c/1", tool: "bash", ok: true, ms: 1 }] },
	};
	const real: Tools = {
		artifact: artifactTool({ conversation: "app/a", workspace: dir }),
		fetch: fetchTool({ configRef: { current: {} as Config }, auth: {} as AuthStore }),
		hand_screen: handScreenTool({
			conversation: "app/a",
			hands: {} as never,
		}),
		...computerTools({
			conversation: "app/a",
			desktop: "desk",
			desktops: {} as unknown as Desktops,
			screenshots: true,
		}),
		...withScript({}, { conversation: "app/a", maxCalls: 1 }),
	};
	const tools: Tools = {};
	for (const name of names) {
		const output = outputs[name];
		const tool = real[name];
		if (tool === undefined || isHosted(tool)) throw new Error(`missing ${name}`);
		tool.execute = () => output;
		tools[name] = tool;
	}
	return tools;
}

const INPUTS: Record<string, JSONObject> = {
	artifact: { source: { target: "workspace", path: "report.md" } },
	fetch: { url: "https://example.com/a.pdf" },
	hand_screen: { action: "look", hand: "desk" },
	screenshot: {},
	script: { code: "1" },
};

export const callsTo = (names: readonly string[], prefix: string): ScriptCall => ({
	kind: "reply",
	parts: names.map((name) => ({
		type: "tool-call" as const,
		toolName: name,
		input: INPUTS[name] ?? {},
		toolCallId: `${prefix}-${name}`,
	})),
});

export const says = (text: string): ScriptCall => ({ kind: "reply", parts: [{ type: "text", text }] });

export type Route = "plain" | "codex" | "resend";
export const ROUTES: readonly Route[] = ["plain", "codex", "resend"];

export function resultChat(
	store: ConversationStore,
	route: Route,
	dir: string,
	opts: { step?: () => Partial<ModelStep>; conversation?: string } = {},
) {
	const conv =
		opts.conversation === undefined
			? store.resolve({ kind: "dm", chatId: 1 }, "/w")
			: store.get(opts.conversation);
	if (conv === null) throw new Error("no such conversation");
	const script = sdkScript();
	let mounted: Tools = {};
	let frozen: string | null = null;
	const runtime = new Runtime({
		engines: script.engines,
		store,
		buildStep: (_conv, _tools, persisted) => {
			frozen ??= persisted?.json ?? null;
			return {
				...script.step(),
				...(route === "codex" ? { toolsInInput: true } : {}),
				...(route === "resend" && frozen !== null ? { frozenToolsJson: frozen } : {}),
				...opts.step?.(),
			} as ModelStep;
		},
	});
	runtime.mount({ makeTools: () => mounted });
	return {
		conv,
		shutdown: () => runtime.shutdown(),
		async turn(
			text: string,
			mount: readonly ResultToolName[],
			...calls: ScriptCall[]
		): Promise<{ first: unknown[]; last: unknown[] }> {
			mounted = resultTools(dir, mount);
			const before = script.calls();
			script.script(...calls);
			const sink = new RecordingSink();
			runtime.submit(store.get(conv.id)!, userMessage([{ type: "text", text }]), sink);
			const done = await sink.done;
			if (done.kind !== "completed") throw new Error(`turn ended ${JSON.stringify(done)}`);
			await waitUntil(() => !runtime.busy(conv.id), "lane drains");
			const prompts = script.requests().slice(before).map((r) => JSON.parse(r) as unknown[]);
			return { first: prompts[0]!, last: prompts.at(-1)! };
		},
	};
}
