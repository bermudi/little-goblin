import { closeSync, openSync, readSync } from "node:fs";

export const PAD_SAMPLES = 16_000;
export const PUSH_CHUNK_SAMPLES = 80_000;

export interface WavInfo {
	dataOffset: number;
	dataLength: number;
}

export function readFully(fd: number, target: Uint8Array, position: number, path: string): void {
	let done = 0;
	while (done < target.length) {
		const got = readSync(fd, target, done, target.length - done, position + done);
		if (got <= 0) throw new Error(`tinyasr: ${path}: truncated wav data`);
		done += got;
	}
}

function samplesFromBytes(bytes: Uint8Array): Float32Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const count = Math.floor(bytes.byteLength / 2);
	const pcm = new Float32Array(count);
	for (let i = 0; i < count; i++) pcm[i] = view.getInt16(i * 2, true) / 32_768;
	return pcm;
}

export function readPcmWindow(
	path: string,
	info: WavInfo,
	startSample: number,
	maxSamples: number,
): Float32Array {
	const totalSamples = Math.floor(info.dataLength / 2);
	const count = Math.max(0, Math.min(totalSamples - startSample, maxSamples));
	const bytes = Buffer.allocUnsafeSlow(count * 2);
	if (count > 0) {
		const fd = openSync(path, "r");
		try {
			readFully(fd, bytes, info.dataOffset + startSample * 2, path);
		} finally {
			closeSync(fd);
		}
	}
	return samplesFromBytes(bytes);
}

export function padPcm(pcm: Float32Array): Float32Array {
	const padded = new Float32Array(pcm.length + PAD_SAMPLES * 2);
	padded.set(pcm, PAD_SAMPLES);
	return padded;
}

export async function* pcmChunks(path: string, info: WavInfo): AsyncGenerator<Float32Array> {
	const totalSamples = Math.floor(info.dataLength / 2);
	const firstCount = Math.min(totalSamples, PUSH_CHUNK_SAMPLES);
	const first = new Float32Array(PAD_SAMPLES + firstCount);
	const fd = openSync(path, "r");
	try {
		let position = 0;
		if (firstCount > 0) {
			const bytes = Buffer.allocUnsafeSlow(firstCount * 2);
			readFully(fd, bytes, info.dataOffset, path);
			first.set(samplesFromBytes(bytes), PAD_SAMPLES);
			position = firstCount;
		}
		yield first;
		while (position < totalSamples) {
			const count = Math.min(PUSH_CHUNK_SAMPLES, totalSamples - position);
			const bytes = Buffer.allocUnsafeSlow(count * 2);
			readFully(fd, bytes, info.dataOffset + position * 2, path);
			yield samplesFromBytes(bytes);
			position += count;
		}
	} finally {
		closeSync(fd);
	}
	yield new Float32Array(PAD_SAMPLES);
}
