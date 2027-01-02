export const SHAPE_SAVED_MAX_BYTES = 128 * 1024;

const encoder = new TextEncoder();
const kib = (bytes: number) => `${Math.round(bytes / 1024)} KiB`;

export function tooBig(what: string, text: string, max: number): string | null {
	const size = encoder.encode(text).byteLength;
	return size > max ? `${what} is ${kib(size)}; the limit is ${kib(max)}` : null;
}

export function savedTooBig(saved: Record<string, unknown>): string | null {
	return tooBig("what this shape saved", JSON.stringify(saved), SHAPE_SAVED_MAX_BYTES);
}
