import { CompactionSummaryAuditError, EmptySummaryError } from "../agent/compaction-summary.ts";
import { ProviderError, providerFailureMessage } from "../agent/provider-errors.ts";
import { errorMessage } from "../narrow.ts";

export function compactFailureMessage(err: unknown): string {
	if (err instanceof Error && (err.name === "FencedError" || err.name === "AbortError")) {
		return "Compaction was cancelled or superseded.";
	}
	if (err instanceof CompactionSummaryAuditError) {
		return "The summary was missing required headings. No new summary was saved. Try compacting again.";
	}
	if (err instanceof EmptySummaryError) {
		return "The model returned an empty summary. No new summary was saved. Try compacting again.";
	}
	const guidance = providerFailureMessage(err, "compact");
	if (guidance) return guidance;
	if (err instanceof ProviderError) return "The model could not summarize this chat. Check the model and try again.";
	const detail = errorMessage(err).trim().replace(/[.!?]+$/, "");
	return detail ? `${detail}. Check the chat before retrying.` : "Check the chat before retrying.";
}
