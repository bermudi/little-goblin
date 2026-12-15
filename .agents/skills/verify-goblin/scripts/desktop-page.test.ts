import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpDir } from "../../../../src/testkit.ts";
import { closeExistingPages } from "./desktop-page.ts";

class FakeChannel {
	closed = false;
	closeFails = false;

	constructor(private readonly emptiesOnClose: boolean) {}

	async send(method: string, _params?: Record<string, unknown>): Promise<unknown> {
		if (method === "Target.getTargets") {
			if (this.emptiesOnClose && this.closed) return { targetInfos: [] };
			return { targetInfos: [{ targetId: "target-1", type: "page" }] };
		}
		if (method === "Target.closeTarget") {
			this.closed = true;
			if (this.closeFails) throw new Error("close refused");
			return {};
		}
		throw new Error(`unexpected ${method}`);
	}
}

test("desktop page fails when an old tab survives the close deadline", async () => {
	await expect(closeExistingPages(new FakeChannel(false), 300)).rejects.toThrow("existing browser pages did not close");
	const failingClose = new FakeChannel(false);
	failingClose.closeFails = true;
	await expect(closeExistingPages(failingClose, 300)).rejects.toThrow("existing browser pages did not close");
});

test("desktop page proceeds when every old tab closes", async () => {
	await expect(closeExistingPages(new FakeChannel(true), 300)).resolves.toBeUndefined();
});

async function runScript(script: string, args: string[], tmpRoot: string) {
	const proc = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, script), ...args], {
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			TMPDIR: tmpRoot,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, code };
}

test("desktop helpers refuse a desktop with no throwaway instance", async () => {
	const dir = tmpDir("verify-desktop-cli-");
	const page = await runScript("desktop-page.ts", ["missinginst", "shop", "http://127.0.0.1:8123/login"], dir);
	expect(page.code).not.toBe(0);
	expect(page.stderr).toContain("no throwaway instance named missinginst");
	expect(page.stdout).not.toContain("launched");

	const session = await runScript("desktop-session.ts", ["missinginst", "shop"], dir);
	expect(session.code).not.toBe(0);
	expect(session.stderr).toContain("no throwaway instance named missinginst");

	const usage = await runScript("desktop-page.ts", [], dir);
	expect(usage.code).toBe(64);
	expect(usage.stderr).toContain("usage: desktop-page.ts <instance> <desktop> <url>");
});
