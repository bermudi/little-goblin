import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { skillNameSchema } from "../skill-provenance.ts";
import { isErrno } from "../errno.ts";

function realpathIfPresent(path: string): string {
	try {
		return realpathSync(path);
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return resolve(path);
		throw err;
	}
}

function directSkill(dirs: string[], absPath: string): string | null {
	for (const dir of dirs) {
		const rel = relative(dir, absPath);
		if (rel.startsWith("..") || rel === "") continue;
		const segs = rel.split(sep);
		if (segs.length < 2) continue;
		// oxlint-disable-next-line typescript/no-non-null-assertion -- segs.length >= 2 was just checked above
		const name = segs[0]!;
		return skillNameSchema.safeParse(name).success ? name : null;
	}
	return null;
}

export function skillUnderPath(dirs: string[], absPath: string): string | null {
	return directSkill(dirs, absPath)
		?? directSkill(dirs.map(realpathIfPresent), realpathIfPresent(absPath));
}
