import { Worker, parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { errorMessage, isObject } from "../narrow.ts";
import { pcmChunks } from "./transcribe-tinyasr-audio.ts";
import { wasmRuntime } from "./transcribe-tinyasr-runtime.ts";
import type { TinyAsrRuntimeSession } from "./transcribe-tinyasr-runtime.ts";

export const TINYASR_WORKER_URL = new URL(import.meta.url);

const workerDataSchema = z.object({ wasm: z.instanceof(Uint8Array) }).strict();

const detectRequestSchema = z
	.object({
		id: z.number().int().nonnegative(),
		type: z.literal("detect"),
		vad: z.instanceof(Uint8Array),
		lid: z.instanceof(Uint8Array),
		pcm: z.instanceof(Float32Array),
		candidates: z.string(),
	})
	.strict();

const transcribeRequestSchema = z
	.object({
		id: z.number().int().nonnegative(),
		type: z.literal("transcribe"),
		vad: z.instanceof(Uint8Array),
		para: z.instanceof(Uint8Array),
		model: z.instanceof(Uint8Array),
		language: z.string(),
		keywords: z.array(z.string()),
		path: z.string(),
		dataOffset: z.number().int().nonnegative(),
		dataLength: z.number().int().nonnegative(),
	})
	.strict();

const requestSchema = z.discriminatedUnion("type", [
	detectRequestSchema,
	transcribeRequestSchema,
]);

const replySchema = z.discriminatedUnion("ok", [
	z
		.object({
			id: z.number().int().nonnegative(),
			ok: z.literal(true),
			value: z.string().nullable(),
		})
		.strict(),
	z
		.object({
			id: z.number().int().nonnegative(),
			ok: z.literal(false),
			error: z.string(),
		})
		.strict(),
]);

function transferableBuffer(view: ArrayBufferView): ArrayBuffer {
	const buffer = view.buffer;
	if (
		!(buffer instanceof ArrayBuffer) ||
		view.byteOffset !== 0 ||
		view.byteLength !== buffer.byteLength
	) {
		throw new Error("tinyasr: worker input must be a whole ArrayBuffer view");
	}
	return buffer;
}

export function workerRuntime(wasm: Uint8Array): TinyAsrRuntimeSession {
	const worker = new Worker(TINYASR_WORKER_URL, { workerData: { wasm } });
	let nextId = 0;
	let closed = false;
	const pending = new Map<
		number,
		{ resolve: (value: string | null) => void; reject: (error: Error) => void }
	>();
	const failAll = (error: Error): void => {
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
	};
	worker.on("message", (raw: unknown) => {
		const parsed = replySchema.safeParse(raw);
		if (!parsed.success) {
			failAll(new Error("tinyasr: invalid worker reply"));
			return;
		}
		const reply = parsed.data;
		const entry = pending.get(reply.id);
		if (entry === undefined) return;
		pending.delete(reply.id);
		if (reply.ok) entry.resolve(reply.value);
		else entry.reject(new Error(reply.error));
	});
	worker.on("error", (err: unknown) => {
		failAll(new Error(`tinyasr: worker failed — ${errorMessage(err)}`));
	});
	worker.on("exit", (code: number) => {
		if (pending.size > 0) failAll(new Error(`tinyasr: worker exited (${code})`));
	});
	const call = (
		message: Record<string, unknown>,
		transfer: ArrayBuffer[],
	): Promise<string | null> => {
		if (closed) return Promise.reject(new Error("tinyasr: worker is closed"));
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			try {
				worker.postMessage({ ...message, id }, transfer);
			} catch (err) {
				pending.delete(id);
				reject(new Error(`tinyasr: worker post failed — ${errorMessage(err)}`));
			}
		});
	};
	return {
		detectLanguage: (input) =>
			call(
				{
					type: "detect",
					vad: input.vad,
					lid: input.lid,
					pcm: input.pcm,
					candidates: input.candidates,
				},
				[transferableBuffer(input.pcm)],
			),
		transcribe: (input) =>
			call(
				{
					type: "transcribe",
					vad: input.vad,
					para: input.para,
					model: input.model,
					language: input.language,
					keywords: [...input.keywords],
					path: input.path,
					dataOffset: input.wav.dataOffset,
					dataLength: input.wav.dataLength,
				},
				[
					transferableBuffer(input.vad),
					transferableBuffer(input.para),
					transferableBuffer(input.model),
				],
			).then((value) => value ?? ""),
		close: async () => {
			if (closed) return;
			closed = true;
			failAll(new Error("tinyasr: worker closed"));
			await worker.terminate();
		},
	};
}

if (parentPort !== null) {
	const port = parentPort;
	let runtime: TinyAsrRuntimeSession | null = null;
	let bootError: string | null = null;
	const runtimeFor = (): TinyAsrRuntimeSession => {
		if (runtime !== null) return runtime;
		if (bootError !== null) throw new Error(bootError);
		const data = workerDataSchema.safeParse(workerData);
		if (!data.success) {
			bootError = "tinyasr: worker started without wasm bytes";
			throw new Error(bootError);
		}
		try {
			runtime = wasmRuntime(data.data.wasm);
			return runtime;
		} catch (err) {
			bootError = errorMessage(err);
			throw new Error(bootError);
		}
	};
	port.on("message", (raw: unknown) => {
		const parsed = requestSchema.safeParse(raw);
		if (!parsed.success) {
			if (isObject(raw) && typeof raw.id === "number" && Number.isInteger(raw.id)) {
				port.postMessage({
					id: raw.id,
					ok: false,
					error: "tinyasr: invalid worker request",
				});
			}
			return;
		}
		const request = parsed.data;
		void (async () => {
			try {
				const session = runtimeFor();
				let value: string | null;
				if (request.type === "detect") {
					value = await session.detectLanguage({
						vad: request.vad,
						lid: request.lid,
						pcm: request.pcm,
						candidates: request.candidates,
					});
				} else {
					const wav = {
						dataOffset: request.dataOffset,
						dataLength: request.dataLength,
					};
					value = await session.transcribe({
						vad: request.vad,
						para: request.para,
						model: request.model,
						pcmChunks: () => pcmChunks(request.path, wav),
						path: request.path,
						wav,
						language: request.language,
						keywords: request.keywords,
					});
				}
				port.postMessage({ id: request.id, ok: true, value });
			} catch (err) {
				port.postMessage({
					id: request.id,
					ok: false,
					error: errorMessage(err),
				});
			}
		})();
	});
}
