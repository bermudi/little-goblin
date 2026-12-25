import { expect, test } from "bun:test";
import { APICallError, JSONParseError } from "ai";
import { ProviderError } from "./provider-errors.ts";
import { fromSdkError } from "./sdk-errors.ts";

function apiCallError(): APICallError {
	return new APICallError({
		message: "Service Unavailable",
		url: "https://provider.test/v1/responses",
		requestBodyValues: {},
		statusCode: 503,
		responseBody: "upstream overloaded",
	});
}

test("a converted SDK error keeps the original stack and its facts", () => {
	const original = apiCallError();
	const converted = fromSdkError(original);
	expect(converted).toBeInstanceOf(ProviderError);
	expect((converted as ProviderError).status).toBe(503);
	expect((converted as ProviderError).stack).toBe(original.stack);
});

test("a plain error wrapping an SDK error keeps the wrapper's stack", () => {
	const wrapper = new Error("title generation failed", { cause: apiCallError() });
	const converted = fromSdkError(wrapper) as ProviderError;
	expect(converted).toBeInstanceOf(ProviderError);
	expect(converted.stack).toBe(wrapper.stack);
	expect((converted.cause as ProviderError).status).toBe(503);
});

test("the provider's parsed error and its cause survive conversion", () => {
	const cause = new Error("socket hang up");
	const converted = fromSdkError(new APICallError({
		message: "Bad Request",
		url: "https://provider.test",
		requestBodyValues: {},
		statusCode: 400,
		data: { code: "context_length_exceeded" },
		cause,
	})) as ProviderError;
	expect(converted.body).toContain("context_length_exceeded");
	expect(converted.cause).toBe(cause);
});

test("an SDK error that only wraps a cause is converted with it", () => {
	const converted = fromSdkError(new JSONParseError({ text: "{", cause: apiCallError() })) as ProviderError;
	expect(converted).toBeInstanceOf(ProviderError);
	expect(converted.cause).toMatchObject({ status: 503 });
});

test("a raw stream error keeps the provider's words", () => {
	const converted = fromSdkError({ type: "error", message: "model is overloaded" }) as ProviderError;
	expect(converted.message).toBe("model is overloaded");
	expect(converted.body).toContain('"type":"error"');
	expect(fromSdkError("plain")).toBe("plain");
});

test("an error that is its own cause does not loop forever", () => {
	const loop = new Error("loop");
	loop.cause = loop;
	expect(fromSdkError(loop)).toBeInstanceOf(Error);
});
