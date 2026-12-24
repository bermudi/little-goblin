import { describe, expect, test } from "bun:test";
import { RetryError } from "ai";
import { APICallError } from "@ai-sdk/provider";
import { fromSdkError } from "./sdk-errors.ts";
import { missReason } from "./model-fallback.ts";
import {
	isContentFilter as sortContentFilter,
	isContextOverflow as sortContextOverflow,
	isTransientTurnFailure as sortTransientTurnFailure,
	providerFailureMessage,
	quotaExhausted as sortQuotaExhausted,
	ProviderContentFilterError,
	ProviderError,
} from "./provider-errors.ts";

// Existing SDK-shaped cases exercise the SDK edge before the sorter.
const isContextOverflow = (error: unknown) => sortContextOverflow(fromSdkError(error));
const isContentFilter = (error: unknown) => sortContentFilter(fromSdkError(error));
const isTransientTurnFailure = (error: unknown) => sortTransientTurnFailure(fromSdkError(error));
const quotaExhausted = (error: unknown) => sortQuotaExhausted(fromSdkError(error));

// Every positive pins a real provider string to its source. None were
// observed by goblin itself — the z.ai code is documented at
// docs.z.ai/api-reference/api-code; the rest come from the
// openclaw/hermes field corpora.

describe("isContextOverflow — positives", () => {
	test("z.ai body code 1261 (documented at docs.z.ai/api-reference/api-code)", () => {
		const err = new APICallError({
			message: "Bad Request",
			url: "https://api.z.ai/api/v1/responses",
			requestBodyValues: {},
			statusCode: 400,
			responseBody: `{"error":{"code":"1261","message":"Prompt too long"}}`,
		});
		expect(isContextOverflow(err)).toBe(true);
	});

	test("OpenAI chat completions (field corpus, not observed by goblin)", () => {
		expect(
			isContextOverflow(
				new Error(
					"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
				),
			),
		).toBe(true);
	});

	test("OpenAI Responses (field corpus, not observed by goblin)", () => {
		expect(
			isContextOverflow(new Error("Your input exceeds the context window of this model.")),
		).toBe(true);
	});

	test("OpenRouter (field corpus, not observed by goblin)", () => {
		expect(
			isContextOverflow(
				new Error(
					"This endpoint's maximum context length is 202752 tokens. However, you requested about 250000 tokens",
				),
			),
		).toBe(true);
	});

	test("Anthropic (field corpus, not observed by goblin)", () => {
		expect(isContextOverflow(new Error("prompt is too long: 208423 tokens > 200000 maximum"))).toBe(
			true,
		);
	});

	test("Kimi (field corpus, not observed by goblin)", () => {
		expect(
			isContextOverflow(
				new Error(
					"Invalid request: Your request exceeded model token limit: 262144 (requested: 291351)",
				),
			),
		).toBe(true);
	});

	test("the truth hiding only in responseBody still classifies", () => {
		const err = new APICallError({
			message: "Bad Request",
			url: "https://api.openai.com/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 400,
			responseBody: `{"error":{"message":"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.","type":"invalid_request_error","code":"context_length_exceeded"}}`,
		});
		expect(isContextOverflow(err)).toBe(true);
	});

	test("the truth nested under a RetryError's lastError still classifies", () => {
		const err = new RetryError({
			message: "Failed after 3 attempts",
			reason: "maxRetriesExceeded",
			errors: [
				new Error("socket hangup"),
				new APICallError({
					message: "prompt is too long: 208423 tokens > 200000 maximum",
					url: "https://api.anthropic.com/v1/messages",
					requestBodyValues: {},
					statusCode: 400,
				}),
			],
		});
		expect(isContextOverflow(err)).toBe(true);
	});
});

describe("isContextOverflow — negatives", () => {
	test("a 429 TPM rejection is a rate limit, not overflow", () => {
		const err = new APICallError({
			message: "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 50000",
			url: "https://api.openai.com/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 429,
		});
		expect(isContextOverflow(err)).toBe(false);
	});

	test("z.ai 1302 rate limit is not overflow", () => {
		expect(
			isContextOverflow(
				new Error(`{"error":{"code":"1302","message":"Rate limit reached for requests"}}`),
			),
		).toBe(false);
	});

	test("z.ai 1113 insufficient balance is not overflow", () => {
		expect(
			isContextOverflow(
				new Error(
					`{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}`,
				),
			),
		).toBe(false);
	});

	test("a reasoning-mode rejection is config, not context", () => {
		expect(
			isContextOverflow(
				new Error("reasoning is mandatory for this endpoint and cannot be disabled"),
			),
		).toBe(false);
	});

	test("an auth failure is not overflow", () => {
		expect(isContextOverflow(new Error("Authentication Failed"))).toBe(false);
	});

	test("a bare 400 with no overflow wording is not overflow", () => {
		expect(isContextOverflow(new Error("Bad Request"))).toBe(false);
	});

	test("null and undefined are not overflow", () => {
		expect(isContextOverflow(undefined)).toBe(false);
		expect(isContextOverflow(null)).toBe(false);
	});
});

describe("goblin provider failure shape", () => {
	test("HTTP 402 is a quota wall with bland text", () => {
		const error = new ProviderError("request refused", { status: 402 });
		expect(quotaExhausted(error)).not.toBeNull();
		expect(isTransientTurnFailure(error)).toBe(false);
		expect(isContextOverflow(error)).toBe(false);
	});

	test("typed quota outranks 429", () => {
		const error = new ProviderError("request refused", { status: 429, verdict: "quota" });
		expect(quotaExhausted(error)).not.toBeNull();
		expect(isTransientTurnFailure(error)).toBe(false);
	});

	test("typed transient verdict classifies bland text", () => {
		expect(isTransientTurnFailure(new ProviderError("upstream said no", { verdict: "transient" }))).toBe(true);
	});

	test("the sorter does not inspect raw AI SDK status fields", () => {
		const raw = new APICallError({
			message: "upstream said no",
			url: "https://api.example.com",
			requestBodyValues: {},
			statusCode: 503,
		});
		expect(sortTransientTurnFailure(raw)).toBe(false);
	});
});

describe("fromSdkError cause conversion", () => {
	test("a plain Error cause carries SDK status into transient and quota sorting", () => {
		const at = (status: number) =>
			new APICallError({
				message: "upstream said no",
				url: "https://api.example.com",
				requestBodyValues: {},
				statusCode: status,
			});
		expect(isTransientTurnFailure(new Error("request failed", { cause: at(503) }))).toBe(true);
		expect(quotaExhausted(new Error("request failed", { cause: at(402) }))).not.toBeNull();
	});

	test("goblin errors and unconverted errors are returned unchanged", () => {
		const filter = new ProviderContentFilterError();
		const signal = new Error("preempt signal");
		expect(fromSdkError(filter)).toBe(filter);
		expect(fromSdkError(signal)).toBe(signal);
	});
});

describe("isContentFilter", () => {
	// Operator's pasted Telegram warning; the HTTP/SSE envelope is unverified.
	const warning =
		"[System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content. Thank you for your cooperation.][20261005061517b57fc824";

	test("recognizes the reported warning through SDK error wrapping", () => {
		expect(isContentFilter(new Error(warning))).toBe(true);
		expect(isContentFilter({ cause: { responseBody: warning } })).toBe(true);
		expect(isContentFilter({ error: { message: warning } })).toBe(true);
		expect(isContentFilter({ response: { error: { message: warning } } })).toBe(true);
		expect(isContentFilter(new ProviderContentFilterError())).toBe(true);
		expect(isContentFilter(new Error("wrapped", { cause: new ProviderContentFilterError() }))).toBe(
			true,
		);
	});

	test("does not guess from generic refusals, status codes, or sensitive words", () => {
		for (const error of [
			new Error("I cannot help with that request."),
			new Error("Potentially sensitive content"),
			{ statusCode: 400, message: "Bad Request" },
			{ statusCode: 403, message: "Forbidden" },
			new Error("socket hangup"),
			null,
		])
			expect(isContentFilter(error)).toBe(false);
	});
});

// Wrapped the way Node and undici actually nest them — none observed
// by goblin; these are the node/undici error codes and fetch failure
// surfaces a provider call can die on.
describe("isTransientTurnFailure", () => {
	test("a request that timed out on a silent connection", () => {
		expect(isTransientTurnFailure(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
	});

	test.each([
		["econnrefused", new Error("connect ECONNREFUSED 127.0.0.1:443")],
		["econnreset", new Error("request failed", { cause: new Error("read ECONNRESET") })],
		["enotfound", new Error("getaddrinfo ENOTFOUND api.example.com")],
		["etimedout", new Error("connect ETIMEDOUT 1.2.3.4:443")],
		["eai_again", new Error("getaddrinfo EAI_AGAIN api.example.com")],
		["epipe", new Error("write EPIPE")],
		["und_err", new Error("UND_ERR_CONNECT_TIMEOUT")],
		["socket hang up", new Error("socket hang up")],
		["fetch failed", new Error("fetch failed")],
		["terminated", new TypeError("terminated")],
		["other side closed", new Error("other side closed")],
		["premature close", new Error("premature close")],
		[
			"network connection lost",
			new Error("fetch failed", {
				cause: new Error("network connection lost through proxy"),
			}),
		],
	])("a %s phrase classifies transient, even nested in a cause chain", (_family, err) => {
		expect(isTransientTurnFailure(err)).toBe(true);
	});

	test.each([408, 425, 429, 500, 502, 503, 529])(
		"a %i statusCode classifies transient",
		(status) => {
			const at = (code: number) =>
				new APICallError({
					message: "request failed",
					url: "https://api.example.com/v1/chat/completions",
					requestBodyValues: {},
					statusCode: code,
				});
			expect(isTransientTurnFailure(at(status))).toBe(true);
			expect(isTransientTurnFailure(new Error("request failed", { cause: at(status) }))).toBe(true);
		},
	);

	test("codex in-stream overload (observed response.failed body) classifies transient", () => {
		// Verbatim from goblin.log 2026-10-26T01:52:51Z — the stream answered
		// HTTP 200 and failed in-band, so no statusCode carries the 503.
		const err = new Error(
			'codex stream response.failed: {"type":"service_unavailable_error","param":null,"code":"server_is_overloaded","message":"Our servers are currently overloaded. Please try again later."}',
		);
		expect(isTransientTurnFailure(err)).toBe(true);
		expect(isTransientTurnFailure(new Error("turn failed", { cause: err }))).toBe(true);
		expect(quotaExhausted(err)).toBeNull();
		expect(isContextOverflow(err)).toBe(false);
	});

	test("z.ai weekly quota wall (observed 429 body) is quota, not transient or overflow", () => {
		const body =
			"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-28 08:50:34[20261026103718cff7c6d5834b4b22]";
		const err = new RetryError({
			message: `Failed after 3 attempts. Last error: ${body}`,
			reason: "maxRetriesExceeded",
			errors: [
				new APICallError({
					message: body,
					url: "https://api.z.ai/v1/chat/completions",
					requestBodyValues: {},
					statusCode: 429,
					isRetryable: true,
				}),
			],
		});
		expect(isTransientTurnFailure(err)).toBe(false);
		expect(isContextOverflow(err)).toBe(false);
		expect(quotaExhausted(err)).toEqual({ resetAt: "2026-10-28 08:50:34" });
		expect(quotaExhausted(new Error("rate limit: 10 per minute"))).toBeNull();
	});

	test("z.ai balance exhaustion (429 code 1113) is quota, not transient", () => {
		// The phrase "Insufficient balance" is observed (design/memory.md);
		// the exact JSON envelope below is unverified.
		const err = new APICallError({
			message: "Insufficient balance",
			url: "https://api.z.ai/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 429,
			responseBody: '{"error":{"code":"1113","message":"Insufficient balance"}}',
			isRetryable: true,
		});
		expect(isTransientTurnFailure(err)).toBe(false);
		expect(quotaExhausted(err)).toEqual({});
	});

	test("a throttled 'rate limit exhausted' 429 stays transient — not quota", () => {
		// Regression: an unanchored "limit exhausted" phrase used to swallow
		// this throttle prose, and the quota verdict outranks rate-limit
		// evidence — a seconds-scale throttle classified as a days-long wall.
		const err = new APICallError({
			message: "rate limit exhausted",
			url: "https://api.example.com/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 429,
			isRetryable: true,
		});
		expect(isTransientTurnFailure(err)).toBe(true);
		expect(quotaExhausted(err)).toBeNull();
	});

	test("either half of z.ai's compound wall reads as quota when it presents alone", () => {
		// Only the compound "Weekly/Monthly Limit Exhausted" body is observed;
		// these pin the two halves it anchors.
		expect(quotaExhausted(new Error("Weekly Limit Exhausted"))).toEqual({});
		expect(quotaExhausted(new Error("Monthly Limit Exhausted"))).toEqual({});
	});

	test("OpenAI insufficient_quota (documented code, not observed) is quota, not transient", () => {
		// The flattened data JSON reaches the matched text, so the stable
		// error code rides the codex/OpenAI-compatible doors into the same
		// middleware. Body shape per OpenAI's documented insufficient_quota
		// error; not observed by goblin.
		const err = new APICallError({
			message: "You exceeded your current quota, please check your plan and billing details.",
			url: "https://api.openai.com/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 429,
			responseBody:
				'{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
			isRetryable: true,
		});
		expect(isTransientTurnFailure(err)).toBe(false);
		expect(quotaExhausted(err)).toEqual({});
	});

	test("a used-up ChatGPT subscription window is a quota wall, not a one-minute throttle", () => {
		for (const code of ["usage_limit_reached", "usage_not_included"]) {
			const err = new APICallError({
				message: "The usage limit has been reached",
				url: "https://chatgpt.com/backend-api/codex/responses",
				requestBodyValues: {},
				statusCode: 429,
				responseBody: `{"error":{"type":"${code}","message":"The usage limit has been reached","resets_in_seconds":7200}}`,
				isRetryable: true,
			});
			expect(quotaExhausted(fromSdkError(err))).toEqual({});
			expect(isTransientTurnFailure(fromSdkError(err))).toBe(false);
			expect(providerFailureMessage(fromSdkError(err))).toStartWith("The provider quota is exhausted");
		}
	});

	test("the truth hiding under a RetryError's errors still classifies", () => {
		const err = new RetryError({
			message: "Failed after 3 attempts",
			reason: "maxRetriesExceeded",
			errors: [
				new APICallError({
					message: "Bad Gateway",
					url: "https://api.example.com/v1/chat/completions",
					requestBodyValues: {},
					statusCode: 502,
				}),
			],
		});
		expect(isTransientTurnFailure(err)).toBe(true);
	});

	test("a content filter is a verdict, not an outage — even over a 503", () => {
		expect(isTransientTurnFailure(new ProviderContentFilterError())).toBe(false);
		expect(
			isTransientTurnFailure(
				new Error("request failed", {
					cause: new ProviderContentFilterError(
						new APICallError({
							message: "Service Unavailable",
							url: "https://api.example.com",
							requestBodyValues: {},
							statusCode: 503,
						}),
					),
				}),
			),
		).toBe(false);
		expect(
			isTransientTurnFailure(
				new Error(
					"[System detected potentially unsafe or sensitive content in input or generation.]",
				),
			),
		).toBe(false);
		// The warning text riding a 5xx: isContentFilter's recognition is
		// the verdict — the status code alone must not route it onto the
		// transient retry ladder.
		const wrapped = new APICallError({
			message: "Service Unavailable",
			url: "https://api.example.com",
			requestBodyValues: {},
			statusCode: 503,
			responseBody:
				"[System detected potentially unsafe or sensitive content in input or generation.]",
		});
		expect(isContentFilter(wrapped)).toBe(true);
		expect(isTransientTurnFailure(wrapped)).toBe(false);
	});

	test("an overflow is a lost cause on retry — even over a 5xx", () => {
		expect(isTransientTurnFailure(new Error("prompt is too long: 208423 tokens"))).toBe(false);
		expect(
			isTransientTurnFailure(
				new APICallError({
					message: "prompt is too long: 208423 tokens > 200000 maximum",
					url: "https://api.anthropic.com/v1/messages",
					requestBodyValues: {},
					statusCode: 500,
				}),
			),
		).toBe(false);
	});

	test("a throttled error carrying overflow prose is transient, not neither", () => {
		// The z.ai-1261-on-429 shape: rate-limit evidence is decisive in
		// both classifiers, so the same error can't be neither retried
		// nor compacted.
		const err = new APICallError({
			message: "prompt is too long",
			url: "https://api.example.com/v1/chat/completions",
			requestBodyValues: {},
			statusCode: 429,
		});
		expect(isContextOverflow(err)).toBe(false);
		expect(isTransientTurnFailure(err)).toBe(true);
	});

	test("a rate limit riding only message text is still transient", () => {
		expect(isTransientTurnFailure(new Error("Rate limit reached for requests"))).toBe(true);
	});

	test("prose merely using the word terminated is not a broken connection", () => {
		expect(
			isTransientTurnFailure(new Error("your deployment was terminated for policy violations")),
		).toBe(false);
	});

	test("non-transient statuses and plain errors are not retryable", () => {
		expect(
			isTransientTurnFailure(
				new APICallError({
					message: "Authentication Failed",
					url: "https://api.example.com",
					requestBodyValues: {},
					statusCode: 401,
				}),
			),
		).toBe(false);
		expect(isTransientTurnFailure(new Error("Authentication Failed"))).toBe(false);
		expect(isTransientTurnFailure(undefined)).toBe(false);
		expect(isTransientTurnFailure(null)).toBe(false);
	});
});

describe("providerFailureMessage", () => {
	const secret = "sk-live-secret-value";
	const html = `<html><body>upstream failure ${secret}</body></html>`;

	test("auth statuses give safe guidance without provider text", () => {
		for (const status of [401, 403]) {
			const msg = providerFailureMessage(new ProviderError(html, { status, body: html }));
			expect(msg).toContain("denied access");
			expect(msg).toContain("send again");
			expect(msg).not.toContain("html");
			expect(msg).not.toContain(secret);
		}
		const sdk = new APICallError({
			message: html,
			url: "https://api.example.com",
			requestBodyValues: {},
			statusCode: 401,
			responseBody: html,
		});
		const converted = providerFailureMessage(fromSdkError(sdk));
		expect(converted).toContain("denied access");
		expect(converted).not.toContain(secret);
	});

	test("rate limits give wait or switch guidance without provider text", () => {
		const msg = providerFailureMessage(new ProviderError(html, { status: 429, body: html }));
		expect(msg).toContain("rate-limited");
		expect(msg).toContain("switch models");
		expect(msg).not.toContain(secret);
		expect(providerFailureMessage(new Error("Rate limit reached for requests"))).toContain(
			"rate-limited",
		);
	});

	test("quota walls win over a 429 and stay safe", () => {
		for (const error of [
			new ProviderError(html, { status: 402, body: html }),
			new ProviderError(html, { status: 429, verdict: "quota", body: html }),
			new Error("Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-28 08:50:34"),
		]) {
			const msg = providerFailureMessage(error);
			expect(msg).toContain("quota is exhausted");
			expect(msg).not.toContain(secret);
			expect(msg).not.toContain("2026-10-28");
		}
	});

	test("timeout and overload facts give retry guidance without provider text", () => {
		for (const error of [
			new ProviderError(html, { status: 408, body: html }),
			new ProviderError(html, { status: 503, body: html }),
			new ProviderError(html, { status: 529, body: html }),
			new ProviderError(html, { verdict: "transient", body: html }),
			new Error('{"code":"server_is_overloaded"}'),
		]) {
			const msg = providerFailureMessage(error);
			expect(msg).toContain("overloaded");
			expect(msg).toContain("send again");
			expect(msg).not.toContain(secret);
		}
	});

	test("content filter guidance hides the warning and any provider body", () => {
		const error = new Error("request failed", {
			cause: new ProviderContentFilterError(
				new Error(`System detected potentially unsafe or sensitive content. ${secret}`),
			),
		});
		const msg = providerFailureMessage(error);
		expect(msg).toContain("content filter");
		expect(msg).toContain("Rephrase");
		expect(msg).not.toContain(secret);
		expect(msg).not.toContain("potentially unsafe");
		expect(
			providerFailureMessage(
				new Error("request failed", {
					cause: new ProviderContentFilterError(
						new ProviderError(html, { status: 503, body: html }),
					),
				}),
			),
		).toContain("content filter");
	});

	test("unrelated errors and plain overflow keep no provider guidance", () => {
		expect(providerFailureMessage(new Error("Authentication Failed"))).toBeNull();
		expect(providerFailureMessage(new Error("plain boom"))).toBeNull();
		expect(providerFailureMessage(new Error("maximum context length"))).toBeNull();
		expect(
			providerFailureMessage(
				new ProviderError("prompt is too long: 208423 tokens > 200000 maximum", {
					status: 500,
				}),
			),
		).toBeNull();
		expect(providerFailureMessage("plain string")).toBeNull();
		expect(providerFailureMessage(null)).toBeNull();
	});
});

describe("what goblin's own failure shape is sorted as", () => {
	const failed = (message: string, facts: { body?: string } = {}) => new ProviderError(message, facts);

	test("an overflow under several wrappers is still found", () => {
		const wrapped = [1, 2, 3].reduce<Error>(
			(cause, n) => new Error(`layer ${n}`, { cause }),
			failed("prompt is too long"),
		);
		expect(sortContextOverflow(wrapped)).toBe(true);
	});

	test("a provider's capital letters do not hide an overflow", () => {
		expect(sortContextOverflow(failed("Prompt Is Too Long"))).toBe(true);
	});

	test("z.ai's code alone marks an overflow", () => {
		expect(sortContextOverflow(failed("Bad Request", { body: '{"error":{"code":"1261"}}' }))).toBe(true);
	});

	test("a required reasoning mode is not mistaken for a full context", () => {
		const message = "Reasoning is mandatory for this model; its context window exceeds nothing";
		expect(sortContextOverflow(failed(message))).toBe(false);
	});

	test("naming the context window is not by itself an overflow", () => {
		expect(sortContextOverflow(failed("unknown context window for this model"))).toBe(false);
		expect(sortContextOverflow(failed("the request exceeds the context window"))).toBe(true);
	});

	test("a failed compaction asks to compact again, not to send", () => {
		const outage = new ProviderError("down", { status: 503 });
		expect(providerFailureMessage(outage, "compact")).toContain("compact again");
		expect(providerFailureMessage(outage)).toContain("send again");
	});
});

describe("a used-up quota says when it returns", () => {
	const now = new Date(2026, 11, 24, 14, 0).getTime();
	const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second).getTime();
	const wall = (quotaResetsAt: number | undefined) =>
		new ProviderError("limit", { verdict: "quota", quotaResetsAt });
	const codexBody = (resetsAt: number) =>
		JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resetsAt / 1000 } });
	const noTime =
		"The provider quota is exhausted. Wait for it to reset, check the account plan or balance, or switch models.";

	test("the time today, the date on another day, rounded up to the minute", () => {
		expect(providerFailureMessage(wall(at(24, 17)), "send", now)).toBe(
			"The provider quota is exhausted. Try again after 17:00, or switch models.",
		);
		expect(providerFailureMessage(wall(at(26, 9, 30, 12)), "compact", now)).toBe(
			"The provider quota is exhausted. Try again after Dec 26, 09:31, or switch models.",
		);
		expect(missReason(wall(at(24, 17)), now)).toBe("quota exhausted, try again after 17:00");
	});

	test("nothing when the time is unknown or has passed", () => {
		for (const err of [wall(undefined), wall(at(24, 13))]) {
			expect(providerFailureMessage(err, "send", now)).toBe(noTime);
			expect(missReason(err, now)).toBe("quota exhausted");
		}
		const zai = new ProviderError("429", {
			status: 429,
			body: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-28 08:50:34",
		});
		expect(providerFailureMessage(zai, "send", now)).toBe(noTime);
	});

	test("Codex states it in the refused request and in the stream", () => {
		const refused = fromSdkError(new APICallError({
			message: "The usage limit has been reached",
			url: "https://chatgpt.com/backend-api/codex/responses",
			requestBodyValues: {},
			statusCode: 429,
			responseBody: codexBody(at(24, 17)),
		}));
		const streamed = fromSdkError(JSON.parse(codexBody(at(24, 17))));
		for (const err of [refused, streamed]) {
			expect(providerFailureMessage(err, "send", now)).toContain("Try again after 17:00");
		}
	});
});
