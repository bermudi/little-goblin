import { expect, test } from "bun:test";
import { EmptySummaryError } from "../agent/compaction-summary.ts";
import { ProviderError, providerFailureMessage } from "../agent/provider-errors.ts";
import { compactFailureMessage } from "./compact-failure.ts";

test("an empty summary advises retrying without suggesting a new chat", () => {
	const message = compactFailureMessage(new EmptySummaryError("empty"));
	expect(message).toContain("No new summary was saved");
	expect(message).toContain("Try compacting again");
});

test("cancellation makes no claim about history and gives no retry advice", () => {
	for (const name of ["FencedError", "AbortError"]) {
		const error = Object.assign(new Error("advance"), { name });
		expect(compactFailureMessage(error)).toBe("Compaction was cancelled or superseded.");
	}
});

test("unknown provider errors keep upstream text private", () => {
	expect(compactFailureMessage(new ProviderError("<html>secret</html>", { status: 400 }))).not.toContain("secret");
});

function expectCompactionGuidance(err: unknown, explanation: string): void {
	const message = compactFailureMessage(err);
	expect(message).toContain(explanation);
	expect(message).toContain("compact again");
	expect(message).not.toContain("send again");
	expect(providerFailureMessage(err)).toContain("send again");
}

test("a rate limit during compaction asks to compact again", () => {
	expectCompactionGuidance(new ProviderError("limited", { status: 429, body: "rate limit" }), "rate-limited");
});

test("an auth failure during compaction asks to compact again", () => {
	expectCompactionGuidance(new ProviderError("denied", { status: 401, body: "unauthorized" }), "denied access");
});

test("a temporary provider outage during compaction asks to compact again", () => {
	expectCompactionGuidance(
		new ProviderError("unavailable", { status: 503, body: "service unavailable" }),
		"temporarily unavailable",
	);
});
