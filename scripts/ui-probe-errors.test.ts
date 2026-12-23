import { describe, expect, test } from "bun:test";
import { APICallError } from "ai";
import { isAuthFailure, unfilledRowError } from "./ui-probe-errors.ts";

function apiError(statusCode: number): APICallError {
	return new APICallError({
		message: "denied",
		url: "https://provider.invalid/v1",
		requestBodyValues: {},
		statusCode,
	});
}

describe("unfilledRowError", () => {
	test("an auth failure is recorded as auth, with its status", () => {
		const error = apiError(401);
		expect(isAuthFailure(error)).toBe(true);
		expect(unfilledRowError(error)).toEqual({ kind: "auth", status: 401, message: "denied" });
	});
	test("without an auth failure it is all tool choices rejected", () => {
		expect(unfilledRowError(null)).toEqual({
			kind: "all-toolChoices-rejected",
			status: null,
			message: "",
		});
	});
});
