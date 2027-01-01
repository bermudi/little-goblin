import { z } from "zod";
import { errorMessage } from "../narrow.ts";
import type { WavInfo } from "./transcribe-tinyasr-audio.ts";

const ERROR_BUFFER = 512;
const WORD_CHUNK_LIMIT = 1_000_000;

export interface TinyAsrRuntimeSession {
	detectLanguage(input: {
		vad: Uint8Array;
		lid: Uint8Array;
		pcm: Float32Array;
		candidates: string;
	}): Promise<string | null> | string | null;
	transcribe(input: {
		vad: Uint8Array;
		para: Uint8Array;
		model: Uint8Array;
		pcmChunks: () => AsyncIterable<Float32Array>;
		path: string;
		wav: WavInfo;
		language: string;
		keywords: readonly string[];
	}): Promise<string> | string;
	close?(): Promise<void> | void;
}

export type TinyAsrRuntimeFactory = (wasm: Uint8Array) => TinyAsrRuntimeSession;

interface WasmExports {
	memory: WebAssembly.Memory;
	tinyasr_alloc(n: number): number;
	tinyasr_dealloc(p: number, n: number): void;
	tinyasr_load(
		asr: number,
		asrLen: number,
		vad: number,
		vadLen: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_free(m: number): void;
	tinyasr_set_para(
		m: number,
		para: number,
		paraLen: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_file_new(
		m: number,
		lang: number,
		beam: number,
		err: number,
		errLen: number,
	): number;
	tinyasr_file_set_context(
		f: number,
		title: number,
		description: number,
		caption: number,
		score: number,
	): void;
	tinyasr_file_push(f: number, pcm: number, n: number): void;
	tinyasr_file_finish(f: number): void;
	tinyasr_file_next(f: number): number;
	tinyasr_file_free(f: number): void;
	tinylid_alloc(n: number): number;
	tinylid_dealloc(p: number, n: number): void;
	tinylid_load(p: number, n: number): number;
	tinylid_free(m: number): void;
	tinylid_set_vad(m: number, p: number, n: number): number;
	tinylid_detect(
		m: number,
		pcm: number,
		n: number,
		candidates: number,
		langOut: number,
		langLen: number,
		pOut: number,
	): number;
}

const wordSchema = z.object({
	text: z.string(),
	start: z.number(),
	end: z.number(),
	join: z.boolean().optional(),
});
const wordsSchema = z.array(wordSchema);
type OutputWord = z.infer<typeof wordSchema>;

function parseWords(json: string): OutputWord[] {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		throw new Error(`tinyasr: transcript output is not JSON — ${json.slice(0, 300)}`);
	}
	const parsed = wordsSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(`tinyasr: unexpected transcript output — ${json.slice(0, 300)}`);
	}
	return parsed.data;
}

function joinWords(words: readonly OutputWord[]): string {
	let out = "";
	for (const [i, word] of words.entries()) {
		if (word.text === "\n" || word.text === "\n\n") {
			out += word.text;
			continue;
		}
		if (i > 0 && !word.join) out += " ";
		out += word.text;
	}
	return out;
}

export function wasmRuntime(wasm: Uint8Array): TinyAsrRuntimeSession {
	let ex: WasmExports;
	try {
		const module = new WebAssembly.Module(wasm);
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pinned tinyasr wasm ABI, checked by digest
		ex = new WebAssembly.Instance(module, {
			env: { now: () => performance.now() / 1000 },
		}).exports as unknown as WasmExports;
	} catch (err) {
		throw new Error(`tinyasr: could not start wasm runtime — ${errorMessage(err)}`);
	}
	const mem = (): Uint8Array => new Uint8Array(ex.memory.buffer);
	const readCString = (ptr: number, limit = WORD_CHUNK_LIMIT): string => {
		if (ptr === 0) return "";
		const m = mem();
		const end = Math.min(m.length, ptr + limit);
		let i = ptr;
		while (i < end && m[i] !== 0) i++;
		return new TextDecoder().decode(m.subarray(ptr, i));
	};
	const putBytes = (bytes: Uint8Array): readonly [number, number] => {
		const ptr = ex.tinyasr_alloc(bytes.length);
		mem().set(bytes, ptr);
		return [ptr, bytes.length] as const;
	};
	const putCString = (text: string): readonly [number, number] => {
		const bytes = new TextEncoder().encode(`${text}\0`);
		return putBytes(bytes);
	};
	const putLidBytes = (bytes: Uint8Array): readonly [number, number] => {
		const ptr = ex.tinylid_alloc(bytes.length);
		mem().set(bytes, ptr);
		return [ptr, bytes.length] as const;
	};
	const free = (buf: readonly [number, number]): void => {
		ex.tinyasr_dealloc(buf[0], buf[1]);
	};
	const freeLid = (buf: readonly [number, number]): void => {
		ex.tinylid_dealloc(buf[0], buf[1]);
	};
	const errorText = (err: number): string => readCString(err, ERROR_BUFFER);

	return {
		detectLanguage: ({ vad, lid, pcm, candidates }) => {
			const lidBuf = putLidBytes(lid);
			let lm = 0;
			try {
				lm = ex.tinylid_load(lidBuf[0], lidBuf[1]);
			} finally {
				freeLid(lidBuf);
			}
			if (lm === 0) throw new Error("tinyasr: could not load language detector");
			try {
				const vadBuf = putLidBytes(vad);
				let vadOk: number;
				try {
					vadOk = ex.tinylid_set_vad(lm, vadBuf[0], vadBuf[1]);
				} finally {
					freeLid(vadBuf);
				}
				if (vadOk !== 0) throw new Error("tinyasr: language detector rejected VAD");
				const pcmPtr = ex.tinyasr_alloc(pcm.length * 4);
				let cand: readonly [number, number] = [0, 0];
				let outPtr = 0;
				try {
					new Float32Array(ex.memory.buffer, pcmPtr, pcm.length).set(pcm);
					cand = putCString(candidates);
					outPtr = ex.tinyasr_alloc(32);
					mem()[outPtr] = 0;
					const rc = ex.tinylid_detect(
						lm,
						pcmPtr,
						pcm.length,
						cand[0],
						outPtr,
						32,
						0,
					);
					if (rc === 0) return null;
					if (rc !== 1) throw new Error("tinyasr: language detection failed");
					const lang = readCString(outPtr, 32);
					return lang === "" ? null : lang;
				} finally {
					if (cand[1] > 0) free(cand);
					if (outPtr !== 0) ex.tinyasr_dealloc(outPtr, 32);
					ex.tinyasr_dealloc(pcmPtr, pcm.length * 4);
				}
			} finally {
				ex.tinylid_free(lm);
			}
		},
		transcribe: async ({ vad, para, model, pcmChunks, language, keywords }) => {
			const err = ex.tinyasr_alloc(ERROR_BUFFER);
			let m = 0;
			let f = 0;
			try {
				const modelBuf = putBytes(model);
				const vadBuf = putBytes(vad);
				try {
					mem()[err] = 0;
					m = ex.tinyasr_load(
						modelBuf[0],
						modelBuf[1],
						vadBuf[0],
						vadBuf[1],
						err,
						ERROR_BUFFER,
					);
				} finally {
					free(modelBuf);
					free(vadBuf);
				}
				if (m === 0) throw new Error(`tinyasr: could not load model — ${errorText(err)}`);
				const paraBuf = putBytes(para);
				let paraOk: number;
				try {
					mem()[err] = 0;
					paraOk = ex.tinyasr_set_para(m, paraBuf[0], paraBuf[1], err, ERROR_BUFFER);
				} finally {
					free(paraBuf);
				}
				if (paraOk === 0) throw new Error(`tinyasr: paragraph model rejected — ${errorText(err)}`);
				const langBuf = putCString(language);
				try {
					mem()[err] = 0;
					f = ex.tinyasr_file_new(m, langBuf[0], 4, err, ERROR_BUFFER);
				} finally {
					free(langBuf);
				}
				if (f === 0) throw new Error(`tinyasr: could not start transcription — ${errorText(err)}`);
				if (keywords.length > 0) {
					const kwBuf = putCString(keywords.join(" "));
					try {
						ex.tinyasr_file_set_context(f, kwBuf[0], 0, 0, 0);
					} finally {
						free(kwBuf);
					}
				}
				const words: OutputWord[] = [];
				for await (const chunk of pcmChunks()) {
					if (chunk.length === 0) continue;
					const pcmPtr = ex.tinyasr_alloc(chunk.length * 4);
					try {
						new Float32Array(ex.memory.buffer, pcmPtr, chunk.length).set(chunk);
						ex.tinyasr_file_push(f, pcmPtr, chunk.length);
					} finally {
						ex.tinyasr_dealloc(pcmPtr, chunk.length * 4);
					}
				}
				ex.tinyasr_file_finish(f);
				for (;;) {
					const ptr = ex.tinyasr_file_next(f);
					if (ptr === 0) break;
					words.push(...parseWords(readCString(ptr)));
				}
				return joinWords(words);
			} finally {
				if (f !== 0) ex.tinyasr_file_free(f);
				if (m !== 0) ex.tinyasr_free(m);
				ex.tinyasr_dealloc(err, ERROR_BUFFER);
			}
		},
	};
}
