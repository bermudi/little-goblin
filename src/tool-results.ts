import { readFile } from "node:fs/promises";
import { z } from "zod";
import { artifactOf } from "./agent/tools/artifact-schema.ts";
import { isErrno } from "./errno.ts";
import { log } from "./log.ts";
import type { JSONValue } from "./message.ts";
import { isObject } from "./narrow.ts";
import type { ToolOutput } from "./tool.ts";

const pdfOutputSchema = z.object({
	pdf: z.object({ url: z.string(), path: z.string(), size: z.number() }),
	hint: z.string().optional(),
});
export type PdfRef = z.infer<typeof pdfOutputSchema>["pdf"];
export type FetchOutput = string | { error: string; kind: string } | z.infer<typeof pdfOutputSchema>;

export const PDF_HINT_ALL = "Read it with bash (e.g. pdftotext), or send_file to hand it to the operator.";

const frameDescriptorSchema = z.object({
	v: z.literal(1),
	observation_id: z.string().min(1),
	path: z.string().min(1),
	bytes: z.number().int().nonnegative(),
	note: z.string().optional(),
	tool: z.literal("hand_screen").optional(),
});
export type FrameDescriptor = z.infer<typeof frameDescriptorSchema>;

export type FrameToolName = "screenshot" | "hand_screen";

const pendingArtifactSchema = z.object({ pending: z.number().int().positive(), note: z.string() });

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_IEND = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];

function isWholePng(data: Uint8Array): boolean {
	if (data.byteLength < PNG_SIGNATURE.length + PNG_IEND.length) return false;
	const tail = data.byteLength - PNG_IEND.length;
	return (
		PNG_SIGNATURE.every((b, i) => data[i] === b) && PNG_IEND.every((b, i) => data[tail + i] === b)
	);
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

export function parseFrameDescriptor(output: string): FrameDescriptor | null {
	const parsed = frameDescriptorSchema.safeParse(safeJson(output));
	return parsed.success ? parsed.data : null;
}

export function frameCaption(frame: FrameDescriptor): string {
	const tool: FrameToolName = frame.tool ?? "screenshot";
	const cite = tool === "hand_screen" ? "Cite observation_id with act." : "Cite observation_id with act or launch.";
	return (
		`${tool} observation_id: ${frame.observation_id}\n` +
		`png: ${frame.path} (${frame.bytes} bytes)\n` +
		cite
	);
}

function artifactResult({ output }: { output: unknown }): ToolOutput {
	const a = artifactOf(output);
	if (a !== null) {
		return {
			type: "text",
			value: `published "${a.title ?? a.name}" — ${a.name}, ${a.mediaType}, ${a.size} bytes`,
		};
	}
	const pending = pendingArtifactSchema.safeParse(output);
	if (pending.success) return { type: "json", value: pending.data };
	const err = isObject(output) ? output.error : undefined;
	return { type: "text", value: typeof err === "string" ? err : "artifact failed" };
}

function fetchResult({ output }: { output: unknown }): ToolOutput {
	if (typeof output === "string") return { type: "text", value: output };
	const parsed = pdfOutputSchema.safeParse(output);
	if (!parsed.success) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a tool result is stored as JSON
		return { type: "json", value: (output ?? null) as JSONValue };
	}
	const { pdf: ref, hint = PDF_HINT_ALL } = parsed.data;
	return {
		type: "text",
		value: `Source: ${ref.url}\nPDF (${ref.size} bytes) saved to: ${ref.path}${hint ? `\n${hint}` : ""}`,
	};
}

async function frameResult({ output }: { output: unknown }): Promise<ToolOutput> {
	const frame = typeof output === "string" ? parseFrameDescriptor(output) : null;
	if (frame === null) {
		return {
			type: "text",
			value: typeof output === "string" ? output : JSON.stringify(output),
		};
	}
	const tool: FrameToolName = frame.tool ?? "screenshot";
	const unavailable = (why: string): ToolOutput => ({
		type: "text",
		value:
			`${tool} frame unavailable — the PNG at ${frame.path} ${why}. ` +
			`Call ${tool} for a fresh frame. observation_id ${frame.observation_id} may be stale.`,
	});
	let data: Uint8Array;
	try {
		data = new Uint8Array(await readFile(frame.path));
	} catch (err) {
		if (!isErrno(err) || err.code !== "ENOENT") {
			log.warn("screenshot frame unreadable", err, { path: frame.path });
		}
		return unavailable("could not be read");
	}
	if (data.byteLength !== frame.bytes || !isWholePng(data)) {
		log.warn("screenshot frame corrupt", undefined, {
			path: frame.path,
			bytes: data.byteLength,
			expected: frame.bytes,
		});
		return unavailable("is not a complete PNG");
	}
	return {
		type: "content",
		value: [
			{ type: "text", text: frameCaption(frame) },
			{ type: "image", mediaType: "image/png", data },
		],
	};
}

function screenshotResult(options: { output: unknown }): Promise<ToolOutput> {
	return frameResult(options);
}

function handScreenResult(options: { output: unknown }): Promise<ToolOutput> {
	return frameResult(options);
}

export function textScreenshotResult(options: { output: unknown }): ToolOutput | Promise<ToolOutput> {
	const { output } = options;
	return typeof output === "string" ? { type: "text", value: output } : screenshotResult(options);
}

export function textHandScreenResult(options: { output: unknown }): ToolOutput | Promise<ToolOutput> {
	const { output } = options;
	return typeof output === "string" ? { type: "text", value: output } : handScreenResult(options);
}

function scriptResult({ output }: { output: unknown }): ToolOutput {
	const text = isObject(output) && typeof output.text === "string" ? output.text : undefined;
	return { type: "text", value: text ?? JSON.stringify(output ?? null) };
}

export type ResultRenderer = (options: { output: unknown }) => ToolOutput | Promise<ToolOutput>;

export const TOOL_RESULTS = {
	artifact: artifactResult,
	fetch: fetchResult,
	screenshot: screenshotResult,
	hand_screen: handScreenResult,
	script: scriptResult,
} satisfies Record<string, ResultRenderer>;
