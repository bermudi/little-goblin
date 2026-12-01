import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

export const fakeTaskShare = "verify-share-1011";
export const fakeTaskRef = `pass://${fakeTaskShare}/verify-item-1011/api_key`;

export function prepareFakeTaskPass(home: string): string {
	const bin = join(home, "fake-task-bin");
	mkdirSync(bin);
	mkdirSync(join(home, "state", "pass-cli-key-form"), { recursive: true, mode: 0o700 });
	symlinkSync(join(import.meta.dir, "fake-task-pass.ts"), join(bin, "pass-cli"));
	return bin;
}
