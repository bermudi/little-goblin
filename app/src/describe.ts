import { ApiError } from "./api.ts";

export function describe(err: unknown): string {
	if (err instanceof ApiError) return err.message;
	console.error("unexpected app error", err);
	return "Something went wrong in the app. Reload and try again.";
}
