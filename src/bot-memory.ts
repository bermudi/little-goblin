import { closeSync, constants, fstatSync, openSync, readlinkSync } from "node:fs";
import { basename, join, sep } from "node:path";

export function botMemoryPath(folder: string | null): string | null {
	return folder === null ? null : join(folder, "MEMORY.md");
}

export function openBotMemory(path: string): number | null | "refused" {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	} catch (error) {
		if (error instanceof Error && "code" in error) {
			if (error.code === "ENOENT") return null;
			if (error.code === "ELOOP") return "refused";
		}
		throw error;
	}
	let accepted = false;
	try {
		const file = fstatSync(fd);
		const target = readlinkSync(`/proc/self/fd/${fd}`);
		accepted = file.isFile() && file.nlink === 1 && basename(target) === "MEMORY.md" &&
			!target.split(sep).includes(".git");
		return accepted ? fd : "refused";
	} finally {
		if (!accepted) closeSync(fd);
	}
}
