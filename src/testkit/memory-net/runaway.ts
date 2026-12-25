const MiB = 1024 ** 2;
const STEP_BYTES = 4 * MiB;
const STEP_PAUSE_MS = 10;
const GIVE_UP_RSS = 1024 ** 3;
const GIVE_UP_AFTER_MS = 30_000;

export function allocateForever(): never {
	const buffers: Uint8Array[] = [];
	const pause = new Int32Array(new SharedArrayBuffer(4));
	while (process.memoryUsage.rss() < GIVE_UP_RSS) {
		const buffer = new Uint8Array(STEP_BYTES);
		buffer.fill(1);
		buffers.push(buffer);
		Atomics.wait(pause, 0, 0, STEP_PAUSE_MS);
	}
	Atomics.wait(pause, 0, 0, GIVE_UP_AFTER_MS);
	throw new Error("memory net did not fire");
}
