import { describe, expect, test } from "bun:test";
import type { OutgoingFile } from "../agent/tools/send.ts";
import type { TurnSink } from "./sink.ts";
import { sinkDelivery } from "./delivery.ts";

describe("sink delivery authority", () => {
	test("an epoch advance during a held sink action fences completion and later actions", async () => {
		let epoch = 0;
		let entered!: () => void;
		let release!: () => void;
		const actionEntered = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const actions: string[] = [];
		const sink: TurnSink = {
			delivery: "headless",
			onTextDelta: () => {},
			onReasoningDelta: () => {},
			onToolCall: () => {},
			onDone: () => {},
			onVoiceNote: async () => {
				actions.push("voice");
				entered();
				await gate;
				return undefined;
			},
			onFile: async (file: OutgoingFile) => {
				actions.push(file.filename);
			},
		};
		const authority = () => {
			if (epoch !== 0) throw new Error("turn fenced by conversation epoch");
		};
		const delivery = sinkDelivery(sink, authority);
		const voice = delivery.deliverVoice!(new Uint8Array([1]), "voice-call", "Voice title");
		try {
			await actionEntered;
			epoch++;
			release();
			await expect(voice).rejects.toThrow("turn fenced by conversation epoch");
			await expect(delivery.deliverFile!({ path: "/tmp/a", filename: "a.txt" }, "file-call")).rejects.toThrow(
				"turn fenced by conversation epoch",
			);
			expect(actions).toEqual(["voice"]);
		} finally {
			release();
		}
	});
});

function recordingSink(during: () => void = () => {}) {
	const sent: string[] = [];
	const sink: TurnSink = {
		delivery: "headless",
		onTextDelta: () => {},
		onReasoningDelta: () => {},
		onToolCall: () => {},
		onDone: () => {},
		onVoiceNote: async () => {
			sent.push("voice");
			during();
			return undefined;
		},
		onFile: async () => {
			sent.push("file");
			during();
		},
		onVoiceSynthesisStart: () => {
			sent.push("recording");
			return () => {};
		},
	};
	return { sink, sent };
}

const file: OutgoingFile = { path: "/tmp/a", filename: "a.txt" };

test("a turn that was already replaced sends no voice note, file or recording cue", async () => {
	const { sink, sent } = recordingSink();
	const delivery = sinkDelivery(sink, () => {
		throw new Error("turn replaced");
	});
	await expect(delivery.deliverVoice!(new Uint8Array([1]), "v", "Voice title")).rejects.toThrow("turn replaced");
	await expect(delivery.deliverFile!(file, "f")).rejects.toThrow("turn replaced");
	expect(() => delivery.recording!()).toThrow("turn replaced");
	expect(sent).toEqual([]);
});

test("a turn replaced while its file was being sent does not report success", async () => {
	let replaced = false;
	const { sink, sent } = recordingSink(() => {
		replaced = true;
	});
	const delivery = sinkDelivery(sink, () => {
		if (replaced) throw new Error("turn replaced");
	});
	await expect(delivery.deliverFile!(file, "f")).rejects.toThrow("turn replaced");
	expect(sent).toEqual(["file"]);
});

test("title passes through to the sink and the saved path comes back", async () => {
	const seen: { toolCallId: string | undefined; title: string | undefined }[] = [];
	const sink: TurnSink = {
		delivery: "headless",
		onTextDelta: () => {},
		onReasoningDelta: () => {},
		onToolCall: () => {},
		onDone: () => {},
		onVoiceNote: async (_audio, toolCallId, title) => {
			seen.push({ toolCallId, title });
			return "/saved/ep.ogg";
		},
	};
	const delivery = sinkDelivery(sink, () => {});
	expect(await delivery.deliverVoice!(new Uint8Array([1]), "call-1", "Episode 1")).toBe("/saved/ep.ogg");
	expect(seen).toEqual([{ toolCallId: "call-1", title: "Episode 1" }]);
});
