import { lstatSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { isErrno } from "./errno.ts";

export function statOrNull(path: string): Stats | null {
	try {
		return statSync(path);
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return null;
		throw err;
	}
}

export function lstatOrNull(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return null;
		throw err;
	}
}
