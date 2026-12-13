import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "deploy", "desktop", "goblin-launch");

describe("goblin-launch", () => {
	test("refuses Chromium and directs navigation through the browser channel", async () => {
		const proc = Bun.spawn(["/bin/sh", SCRIPT, "chromium", "https://example.test/"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		expect(code).not.toBe(0);
		expect(stderr).toContain("chromium is owned by goblin-cdp-launcher; navigation goes over the browser channel");
	});
});
