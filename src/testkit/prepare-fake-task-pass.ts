import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const fakeTaskShare = "verify-share-1011";
export const fakeTaskWrapKey = "test-wrap-key";

export function prepareFakeTaskPass(home: string): string {
	const bin = join(home, "fake-task-bin");
	const session = join(home, "state", "pass-cli-task");
	mkdirSync(bin);
	mkdirSync(session, { recursive: true, mode: 0o700 });
	writeFileSync(join(session, fakeTaskWrapKey), randomBytes(32), { mode: 0o600, flag: "wx" });
	symlinkSync(join(import.meta.dir, "fake-task-pass.ts"), join(bin, "pass-cli"));
	symlinkSync(join(import.meta.dir, "fake-task-pass-keys.ts"), join(bin, "pass-keys"));
	return bin;
}
