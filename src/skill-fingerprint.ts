import { createHash } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { isErrno } from "./errno.ts";
import { lstatOrNull } from "./stat-or-null.ts";

export function proposalFingerprint(proposedDir: string, skill: string): string | null {
	const root = join(proposedDir, skill);
	const stats = lstatOrNull(root);
	if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) return null;
	const hash = createHash("sha256");
	const walk = (dir: string, rel: string): void => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
		for (const entry of entries) {
			const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isSymbolicLink()) {
				hash.update(`L ${JSON.stringify([childRel, readlinkSync(join(dir, entry.name))])}\n`);
			} else if (entry.isDirectory()) {
				walk(join(dir, entry.name), childRel);
			} else if (entry.isFile()) {
				const bytes = readFileSync(join(dir, entry.name));
				hash.update(`F ${JSON.stringify([childRel, bytes.byteLength])}\n`);
				hash.update(bytes);
			}
		}
	};
	walk(root, "");
	return hash.digest("hex").slice(0, 12);
}

export function shownFingerprint(proposedDir: string, skill: string): string | null {
	try {
		return proposalFingerprint(proposedDir, skill);
	} catch (err) {
		if (!isErrno(err)) throw err;
		return null;
	}
}
