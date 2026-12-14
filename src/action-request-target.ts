import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isErrno } from "./errno.ts";
import { resolveWriteTarget } from "./agent/tools/paths.ts";

export const ACTION_TARGET_MAX_BYTES = 64 * 1024 * 1024;

export interface FileActionTarget {
	kind: "file";
	path: string;
	sha256: string | null;
}

export interface ArtifactActionTarget {
	kind: "artifact";
	source: { target: "workspace" | "sandbox"; path: string };
	sha256: string;
}

export interface ArtifactActionSnapshot {
	target: ArtifactActionTarget;
	bytes: Uint8Array;
}

export function fileActionTarget(cwd: string, path: string): FileActionTarget {
	const resolved = resolveWriteTarget(cwd, path);
	if ("error" in resolved) throw new Error(resolved.error);
	const target = canonicalPath(resolved.target);
	return { kind: "file", path: target, sha256: hashFile(target) };
}

export function canonicalPath(path: string): string {
	const abs = resolve(path);
	let anchor = abs;
	const tail: string[] = [];
	while (true) {
		try {
			const real = realpathSync(anchor);
			return join(real, ...tail.reverse());
		} catch (err) {
			if (!isErrno(err) || err.code !== "ENOENT") throw err;
			const parent = dirname(anchor);
			if (parent === anchor) throw err;
			tail.push(anchor.slice(parent.length + 1));
			anchor = parent;
		}
	}
}

export function hashFile(path: string): string | null {
	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY |
				constants.O_NONBLOCK |
				(constants.O_NOFOLLOW ?? 0),
		);
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return null;
		throw err;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("target is not a regular file");
		if (stat.size > ACTION_TARGET_MAX_BYTES) {
			throw new Error("target is larger than the 64 MiB approval limit");
		}
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		while (true) {
			const read = readSync(fd, chunk, 0, chunk.byteLength, null);
			if (read === 0) break;
			total += read;
			if (total > ACTION_TARGET_MAX_BYTES) {
				throw new Error("target grew beyond the 64 MiB approval limit");
			}
			hash.update(chunk.subarray(0, read));
		}
		return hash.digest("hex");
	} finally {
		closeSync(fd);
	}
}

export function artifactTarget(
	source: ArtifactActionTarget["source"],
	bytes: Uint8Array,
): ArtifactActionTarget {
	return {
		kind: "artifact",
		source,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

export function sameActionTarget(left: unknown, right: unknown): boolean {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(
				Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]),
			);
		}
		return value;
	};
	return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
