// The AI SDK engine's failure edge (design/model.md → Provider failure
// shape, #770): the SDK's error classes and raw provider stream-error
// payloads become goblin's ProviderError here, once, so provider-errors.ts
// sorts without knowing the SDK's field names. Values this edge does not
// own (goblin errors, platform errors like a fetch TypeError) pass through.

import { AISDKError, APICallError, JSONParseError, RetryError, TypeValidationError } from "ai";
import { z } from "zod";
import {
	ProviderContentFilterError,
	ProviderError,
} from "./provider-errors.ts";

const MAX_DEPTH = 4;

function stringify(value: unknown): string | undefined {
	try {
		return JSON.stringify(value);
	} catch {
		// Unstringifiable data contributes nothing — the message still sorts.
		return undefined;
	}
}

// APICallError carries the raw body on responseBody and, for some
// providers, the parsed one on data; both are evidence.
function apiCallBody(err: APICallError): string | undefined {
	const parts: string[] = [];
	if (err.responseBody !== undefined) parts.push(err.responseBody);
	if (err.data !== undefined) {
		const data = stringify(err.data);
		if (data !== undefined) parts.push(data);
	}
	return parts.length === 0 ? undefined : parts.join("\n");
}

const usageLimitSchema = z.object({ error: z.object({ resets_at: z.number() }) });

function quotaResetsAt(payload: unknown): number | undefined {
	const parsed = usageLimitSchema.safeParse(payload);
	return parsed.success ? parsed.data.error.resets_at * 1000 : undefined;
}

function parsedBody(body: string | undefined): unknown {
	if (body === undefined) return undefined;
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

// The converted error keeps the original's stack, whose first line names
// the SDK class: the log must still show where and what failed.
function keepStack(original: Error, converted: ProviderError): ProviderError {
	if (original.stack !== undefined) converted.stack = original.stack;
	return converted;
}

export function unreadableReplyText(err: unknown): string | null {
	return JSONParseError.isInstance(err) || TypeValidationError.isInstance(err)
		? "The provider sent a reply that could not be read. Send again."
		: null;
}

export function fromSdkError(err: unknown, depth = 0): unknown {
	if (depth > MAX_DEPTH) return err;
	if (err instanceof ProviderError || err instanceof ProviderContentFilterError) return err;
	if (APICallError.isInstance(err)) {
		return keepStack(err, new ProviderError(
			err.message,
			{ status: err.statusCode, body: apiCallBody(err), quotaResetsAt: quotaResetsAt(parsedBody(err.responseBody)) },
			{ cause: fromSdkError(err.cause, depth + 1) },
		));
	}
	if (RetryError.isInstance(err)) {
		return new AggregateError(
			err.errors.map((e) => fromSdkError(e, depth + 1)),
			err.message,
		);
	}
	if (AISDKError.isInstance(err)) {
		return err.cause === undefined
			? err
			: keepStack(err, new ProviderError(err.message, {}, { cause: fromSdkError(err.cause, depth + 1) }));
	}
	if (err instanceof Error) {
		if (err.cause instanceof Error) {
			const cause = fromSdkError(err.cause, depth + 1);
			if (cause !== err.cause) return keepStack(err, new ProviderError(err.message, {}, { cause }));
		}
		return err;
	}
	if (typeof err !== "object" || err === null) return err;
	// A provider stream error part carries the provider's own JSON (an
	// SSE error chunk, an `error`/`response` envelope): its text is the
	// evidence, whatever its fields are called.
	const message = (err as { message?: unknown }).message;
	return new ProviderError(typeof message === "string" ? message : "provider stream error", {
		body: stringify(err),
		quotaResetsAt: quotaResetsAt(err),
	});
}
