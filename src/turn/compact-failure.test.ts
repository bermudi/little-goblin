import { expect, test } from "bun:test";
import { EmptySummaryError } from "../agent/compaction-summary.ts";
import { ProviderError } from "../agent/provider-errors.ts";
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
