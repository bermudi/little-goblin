import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from "node:fs";

export interface PromptFileSnapshot {
	text: string;
	realPath: string;
}

export function fdTarget(fd: number): string {
	try {
		return readlinkSync(`/proc/self/fd/${fd}`);
	} catch {
		return "";
	}
}

export function readFileAt(path: string): PromptFileSnapshot {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const realPath = fdTarget(fd);
		if (!fstatSync(fd).isFile()) throw new Error(`Read prompt file ${path}: not a regular file`);
		return { text: readFileSync(fd, "utf8"), realPath };
	} finally {
		closeSync(fd);
	}
}
