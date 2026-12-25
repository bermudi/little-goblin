import { describe, expect, test } from "bun:test";
import { withoutReasoningCipher } from "./replay-state.ts";

describe("withoutReasoningCipher", () => {
	test("drops the opaque reasoning wherever it sits, and leaves the rest alone", () => {
		const history = [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						providerMetadata: { codex: { itemId: "r1", reasoningEncryptedContent: "opaque" } },
					},
					{
						type: "tool-call",
						callProviderMetadata: {
							codex: {
								namespace: { codex: { reasoningEncryptedContent: "nested", keep: 1 } },
							},
						},
					},
				],
			},
		];
		const before = JSON.stringify(history);
		const stripped = JSON.stringify(withoutReasoningCipher(history));
		expect(stripped).not.toContain("reasoningEncryptedContent");
		expect(stripped).toContain('"itemId":"r1"');
		expect(stripped).toContain('"keep":1');
		expect(JSON.stringify(history)).toBe(before);
	});
});
