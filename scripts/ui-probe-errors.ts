import { APICallError } from "ai";

export function isAuthFailure(error: unknown): boolean {
	return APICallError.isInstance(error) && (error.statusCode === 401 || error.statusCode === 403);
}

export function providerErrorFields(error: unknown): Record<string, unknown> {
	if (APICallError.isInstance(error)) {
		return {
			kind: "api",
			status: error.statusCode ?? null,
			message: error.message.slice(0, 300),
		};
	}
	return {
		kind: error instanceof Error ? error.name : "unknown",
		status: null,
		message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
	};
}

export function unfilledRowError(authError: unknown): Record<string, unknown> {
	if (authError !== null) return { ...providerErrorFields(authError), kind: "auth" };
	return { kind: "all-toolChoices-rejected", status: null, message: "" };
}
