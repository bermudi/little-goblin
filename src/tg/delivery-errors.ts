import { GrammyError, HttpError } from "grammy";
import { isObject } from "../narrow.ts";
import { TelegramTimeoutError } from "./deadline.ts";
// Telegram API error classifiers, pure and stateless. Telegram exposes no
// typed codes for these cases, so each matches strings across the shapes a
// grammy error (or its wrapped payload) may carry, gated on error_code 400.

export function isAmbiguousDeliveryError(err: unknown): boolean {
	if (err instanceof TelegramTimeoutError) return true;
	if (err instanceof GrammyError) return false;
	return err instanceof HttpError && isObject(err.error) && typeof err.error.code === "string";
}

export function isPremiumGateError(err: unknown): boolean {
	const haystacks: unknown[] = [err];
	if (isObject(err)) {
		const rec = err;
		if (rec.error_code !== undefined && rec.error_code !== 400) return false;
		haystacks.push(rec.description, rec.message);
	}
	return haystacks.some((h) => typeof h === "string" && h.includes("PREMIUM_ACCOUNT_REQUIRED"));
}

export function isNotModifiedError(err: unknown): boolean {
	const haystacks: unknown[] = [err];
	if (isObject(err)) {
		const rec = err;
		if (rec.error_code !== undefined && rec.error_code !== 400) return false;
		haystacks.push(rec.description, rec.message);
	}
	return haystacks.some(
		(h) => typeof h === "string" && h.toLowerCase().includes("message is not modified"),
	);
}

// "can't parse entities" — a definite 400: nothing landed, so the same
// send may be retried as plain text. Never a timeout's ambiguity.
export function isParseEntitiesError(err: unknown): boolean {
	const haystacks: unknown[] = [err];
	if (isObject(err)) {
		const rec = err;
		if (rec.error_code !== undefined && rec.error_code !== 400) return false;
		haystacks.push(rec.description, rec.message);
	}
	return haystacks.some(
		(h) => typeof h === "string" && h.toLowerCase().includes("can't parse entities"),
	);
}

export function isMessageGoneError(err: unknown): boolean {
	const haystacks: unknown[] = [err];
	if (isObject(err)) {
		const rec = err;
		if (rec.error_code !== undefined && rec.error_code !== 400) return false;
		haystacks.push(rec.description, rec.message);
	}
	return haystacks.some(
		(h) =>
			typeof h === "string" &&
			(h.includes("message to edit not found") || h.includes("message not found")),
	);
}
