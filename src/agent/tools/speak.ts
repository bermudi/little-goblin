import { basename, extname } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { log } from "../../log.ts";
import { flatLine } from "../../flat-line.ts";
import { authoredSpeech } from "../tts.ts";
import { readTextFile } from "./read.ts";
import { resolvePath } from "./paths.ts";

const TITLE_MAX = 120;

function capTitle(value: string): string {
	return value.trim().slice(0, TITLE_MAX).trim();
}

function headingTitle(markdown: boolean, source: string): string | null {
	if (!markdown) return null;
	let fence: string | null = null;
	for (const line of source.split(/\r?\n/)) {
		const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
		if (open !== null) {
			const marker = (open[1] ?? "").charAt(0);
			if (fence === null) fence = marker;
			else if (fence === marker) fence = null;
			continue;
		}
		if (fence !== null) continue;
		const heading = /^[ \t]{0,3}#{1,6}[ \t]+(.*)$/.exec(line);
		if (heading === null) continue;
		const text = flatLine((heading[1] ?? "").replace(/[ \t]+#+[ \t]*$/, ""));
		if (text !== "") return capTitle(text);
	}
	return null;
}

// z.never rejects a hallucinated voice — the call errors instead of a silent
// strip that leaves the model believing it spoke the requested language.
export function speakInputSchema(voices?: readonly string[]) {
	const allowed = voices?.length ? [...new Set(voices)] : null;
	return z
		.object({
			text: z.string().min(1).optional(),
			path: z.string().min(1).optional(),
			title: z
				.string()
				.trim()
				.min(1)
				.max(120)
				.optional()
				.describe("Short name for the recording, shown in the player, e.g. the episode or article title"),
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
	deliver: (audio: Uint8Array, toolCallId: string, title: string) => Promise<string | undefined>,
	recording?: () => () => void,
	voices?: readonly string[],
) {
	const allowed = voices?.length ? [...new Set(voices)] : null;
	return defineTool({
		description:
			"Synthesize text or a plain-text/Markdown file and send it as voice notes." +
			(allowed ? ` Voice (optional, match the text's language): ${allowed.join(", ")}.` : ""),
		input: speakInputSchema(voices),
		execute: async ({ text, path, title, voice }, { toolCallId, abortSignal }) => {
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
			const explicit = title === undefined ? "" : capTitle(title);
			const baseTitle =
				explicit !== ""
					? explicit
					: capTitle(
							headingTitle(markdown, source) ??
								(path === undefined ? "Voice note" : basename(path, extname(path))),
						) || "Voice note";
			const stopRecording = recording?.();
			try {
				let chunks: Uint8Array[];
				try {
					chunks = await synthesize(spoken, voice);
				} catch (err) {
					log.warn("speak synthesis failed", err);
					return { error: `speech synthesis failed: ${String(err)}` };
				}
				const files: string[] = [];
				let sent = 0;
				for (const [index, audio] of chunks.entries()) {
					if (abortSignal?.aborted === true) {
						return {
							error: `stopped after ${sent} of ${chunks.length} voice notes`,
							...(files.length > 0 ? { files } : {}),
						};
					}
					const partTitle = chunks.length > 1 ? `${baseTitle} (${index + 1} of ${chunks.length})` : baseTitle;
					try {
						const saved = await deliver(audio, toolCallId, partTitle);
						if (typeof saved === "string") files.push(saved);
					} catch (err) {
						log.warn("speak delivery failed", { sent, total: chunks.length, error: String(err) });
						const unsure = err instanceof Error && err.name.endsWith("TimeoutError");
						const which = `voice note ${sent + 1} of ${chunks.length}`;
						return {
							error: unsure
								? `${which} timed out and may have arrived: ${String(err)}. ${sent} arrived before it — do not resend those; ask the operator whether note ${sent + 1} arrived before sending it again.`
								: `${which} was not delivered: ${String(err)}. ${sent} already arrived — do not resend those.`,
							...(files.length > 0 ? { files } : {}),
						};
					}
					sent += 1;
				}
				return {
					sent,
					...(files.length > 0 ? { files } : {}),
					...(supplemental === null ? {} : { not_spoken: "code blocks and long links were left out of the audio" }),
				};
			} finally {
				stopRecording?.();
			}
		},
	});
}
