import type { OutgoingFile } from "../agent/tools/send.ts";
import type { TurnSink } from "./sink.ts";

export interface SinkDelivery {
	deliverVoice?: ((audio: Uint8Array, toolCallId: string) => Promise<void>) | undefined;
	deliverFile?: ((file: OutgoingFile, toolCallId: string) => Promise<void>) | undefined;
	recording?: (() => () => void) | undefined;
}

export function sinkDelivery(sink: TurnSink, assertAuthority: () => void): SinkDelivery {
	const onVoiceNote = sink.onVoiceNote;
	const onFile = sink.onFile;
	const onVoiceSynthesisStart = sink.onVoiceSynthesisStart;
	return {
		deliverVoice:
			onVoiceNote === undefined
				? undefined
				: async (audio, toolCallId) => {
						assertAuthority();
						await onVoiceNote(audio, toolCallId);
						assertAuthority();
					},
		deliverFile:
			onFile === undefined
				? undefined
				: async (file, toolCallId) => {
						assertAuthority();
						await onFile(file, toolCallId);
						assertAuthority();
					},
		recording:
			onVoiceSynthesisStart === undefined
				? undefined
				: () => {
						assertAuthority();
						return onVoiceSynthesisStart();
					},
	};
}
