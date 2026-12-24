import { describe, expect, test } from "bun:test";
import type { Config } from "../config-schema.ts";
import {
	CACHE_CONTRACT_REVIEW_MS,
	CACHE_CONTRACT_REVIEWED_AT,
	cacheContractFor,
	cacheContractFresh,
} from "./cache-contracts.ts";

const config = {
	providers: {
		cc: { kind: "claude-code" },
		codex: { kind: "codex", auth: "c" },
		openai: { kind: "responses", baseUrl: "https://api.openai.com/v1", auth: "o" },
		lookalike: { kind: "responses", baseUrl: "https://not-openai.com/v1", auth: "o" },
	},
} as unknown as Config;

describe("cache contracts", () => {
	test("only a lane with a published lifetime has an idle expiry", () => {
		expect(cacheContractFor(config, "cc/claude").idleExpiryMs).toBe(300_000);
		expect(cacheContractFor(config, "codex/gpt").idleExpiryMs).toBeNull();
		expect(cacheContractFor(config, "codex/gpt").id).toBe("codex");
	});

	test("a lookalike host does not inherit a provider's contract", () => {
		expect(cacheContractFor(config, "openai/gpt").id).toBe("openai");
		expect(cacheContractFor(config, "lookalike/gpt").id).toBe("unknown");
		expect(cacheContractFor(config, "gone/gpt").id).toBe("unknown");
	});

	test("a review holds from its own date for thirty days and no longer", () => {
		const reviewed = Date.parse(CACHE_CONTRACT_REVIEWED_AT);
		expect(cacheContractFresh(reviewed - 1)).toBe(false);
		expect(cacheContractFresh(reviewed + CACHE_CONTRACT_REVIEW_MS)).toBe(true);
		expect(cacheContractFresh(reviewed + CACHE_CONTRACT_REVIEW_MS + 1)).toBe(false);
		const older = { ...cacheContractFor(config, "cc/claude"), reviewedAt: "2000-01-01T00:00:00.000Z" };
		expect(cacheContractFresh(reviewed, older)).toBe(false);
	});
});
