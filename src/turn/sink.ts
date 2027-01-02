import type { FallbackNote } from "../agent/model-fallback.ts";
import type { OutgoingFile } from "../agent/tools/send.ts";
import type { MessageChunk } from "../message.ts";
import type { ForcedKind } from "./state.ts";

export type TurnDone =
	| { kind: "completed"; forced?: ForcedKind; fallback?: FallbackNote }
	| { kind: "fenced"; shutdown?: true; withdrawn?: true }
	| { kind: "error"; message: string; modelCalls?: number; transient?: boolean };

interface SinkCore {
	scheduledRunId?: number;
	withdrawn?(): string | null;
	onTurnStart?(): void;
	onTextDelta(delta: string): void;
	onReasoningDelta(delta: string): void;
	onRetract?(lost: { text: number; reasoning: number }): void;
	onToolCall(toolName: string, input: unknown): void;
	onVoiceNote?: (audio: Uint8Array, toolCallId?: string, title?: string) => Promise<string | undefined>;
	onFile?: (file: OutgoingFile, toolCallId?: string) => Promise<void>;
	onVoiceSynthesisStart?: () => () => void;
	setAuthorityCheck?(
		check: () => boolean,
		anchorSeq?: number | null,
		memoryExcluded?: () => boolean,
		replyId?: () => string | undefined,
	): void;
	onDone(done: TurnDone): void | Promise<void>;
}

export interface HeadlessSink extends SinkCore {
	readonly delivery: "headless";
	onStreamChunk?: never;
}

export interface StreamingSink extends SinkCore {
	readonly delivery: "stream";
	onStreamChunk: (chunk: MessageChunk) => void;
}

export type TurnSink = HeadlessSink | StreamingSink;
