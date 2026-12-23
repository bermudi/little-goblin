import { extname } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { log } from "../../log.ts";
import { authoredSpeech } from "../tts.ts";
import { readTextFile } from "./read.ts";
import { resolvePath } from "./paths.ts";

// z.never rejects a hallucinated voice — the call errors instead of a silent
// strip that leaves the model believing it spoke the requested language.
export function speakInputSchema(voices?: readonly string[]) {
	const allowed = voices?.length ? [...new Set(voices)] : null;
	return z
		.object({
			text: z.string().min(1).optional(),
			path: z.string().min(1).optional(),
			voice: allowed
				? z
						.enum(allowed)
						.optional()
						.describe("match the text's language; omit to let goblin pick by language")
				: z.never().optional().describe("no alternate voices configured — omit"),
		})
		.refine((input) => (input.text === undefined) !== (input.path === undefined), {
			message: "provide exactly one of text or path",
		});
}

export function speakTool(
	cwd: string,
	synthesize: (text: string, voice?: string) => Promise<Uint8Array[]>,
	deliver: (audio: Uint8Array, toolCallId: string) => Promise<void>,
	recording?: () => () => void,
	voices?: readonly string[],
) {
	const allowed = voices?.length ? [...new Set(voices)] : null;
	return defineTool({
		description:
			"Synthesize text or a plain-text/Markdown file and send it as voice notes." +
			(allowed ? ` Voice (optional, match the text's language): ${allowed.join(", ")}.` : ""),
		input: speakInputSchema(voices),
		execute: async ({ text, path, voice }, { toolCallId, abortSignal }) => {
			let input = text;
			if (path !== undefined) {
				if (![".txt", ".md", ".markdown"].includes(extname(path).toLowerCase())) {
					return { error: "speak path must be a plain-text or Markdown file" };
				}
				const read = readTextFile(resolvePath(cwd, path), path);
				if ("error" in read) return read;
				input = read.text;
			}
			// oxlint-disable-next-line typescript/no-non-null-assertion -- the schema refine requires exactly one of text or path, and the path branch sets input from the file
			const source = input!;
			const markdown = path === undefined || extname(path).toLowerCase() !== ".txt";
			const { spoken, supplemental } = markdown ? authoredSpeech(source) : { spoken: source, supplemental: null };
			if (spoken.trim() === "") {
				return { error: "there is nothing to speak: the text is empty or only code and long links. Send it as written text instead." };
			}
			const stopRecording = recording?.();
			try {
				let chunks: Uint8Array[];
				try {
					chunks = await synthesize(spoken, voice);
				} catch (err) {
					log.warn("speak synthesis failed", err);
					return { error: `speech synthesis failed: ${String(err)}` };
				}
				let sent = 0;
				for (const audio of chunks) {
					if (abortSignal?.aborted === true) return { error: `stopped after ${sent} of ${chunks.length} voice notes` };
					try {
						await deliver(audio, toolCallId);
					} catch (err) {
						log.warn("speak delivery failed", { sent, total: chunks.length, error: String(err) });
						const unsure = err instanceof Error && err.name.endsWith("TimeoutError");
						const which = `voice note ${sent + 1} of ${chunks.length}`;
						return {
							error: unsure
								? `${which} timed out and may have arrived: ${String(err)}. ${sent} arrived before it — do not resend those; ask the operator whether note ${sent + 1} arrived before sending it again.`
								: `${which} was not delivered: ${String(err)}. ${sent} already arrived — do not resend those.`,
						};
					}
					sent += 1;
				}
				return { sent, ...(supplemental === null ? {} : { not_spoken: "code blocks and long links were left out of the audio" }) };
			} finally {
				stopRecording?.();
			}
		},
	});
}
