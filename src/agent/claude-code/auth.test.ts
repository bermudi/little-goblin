import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import type { AuthStore } from "../../auth.ts";
import { tmpDir } from "../../testkit.ts";
import { claudeChildEnv } from "./auth.ts";

const auth: AuthStore = {
	resolve: async () => "subscription-token",
	has: () => true,
	names: () => ["claude-code"],
};

describe("claudeChildEnv", () => {
	test("the CLI gets its token and nothing else goblin holds, in a directory that exists", async () => {
		const before = process.env.GOBLIN_TEST_ONLY_VALUE;
		process.env.GOBLIN_TEST_ONLY_VALUE = "not for the child";
		try {
			const configDir = tmpDir("goblin-cc-env-");
			const child = await claudeChildEnv(auth, "claude-code", configDir);
			expect(child.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("subscription-token");
			expect(Object.keys(child.env)).not.toContain("GOBLIN_TEST_ONLY_VALUE");
			expect(statSync(child.workdir).isDirectory()).toBe(true);
		} finally {
			if (before === undefined) delete process.env.GOBLIN_TEST_ONLY_VALUE;
			else process.env.GOBLIN_TEST_ONLY_VALUE = before;
		}
	});
});
