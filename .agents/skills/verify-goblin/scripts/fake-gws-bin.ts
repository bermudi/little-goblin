import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

export function prepareFakeGws(home: string): string {
	const bin = join(home, "fake-gws-bin");
	mkdirSync(bin, { recursive: true });
	symlinkSync(join(import.meta.dir, "fake-gws.ts"), join(bin, "gws"));
	return bin;
}
