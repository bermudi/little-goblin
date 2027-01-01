import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export const HAND_LOG_MAX_BYTES = 5 * 1024 * 1024;

function missing(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export function handLogPath(stateFile: string): string {
	return join(dirname(stateFile), "hand.log");
}

export function appendRotatingLog(
	file: string,
	line: string,
	maxBytes: number = HAND_LOG_MAX_BYTES,
): void {
	const data = Buffer.from(line, "utf8");
	mkdirSync(dirname(file), { recursive: true });
	let size = 0;
	try {
		size = statSync(file).size;
	} catch (err) {
		if (!missing(err)) throw err;
	}
	if (size > 0 && size + data.byteLength > maxBytes) {
		const old = `${file}.1`;
		try {
			unlinkSync(old);
		} catch (err) {
			if (!missing(err)) throw err;
		}
		renameSync(file, old);
	}
	appendFileSync(file, data);
}
