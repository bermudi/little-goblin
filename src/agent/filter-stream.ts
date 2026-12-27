// Normalized into stream errors so streamText's step-local retry sees
// HTTP rejections and finish-reason filters as well as SSE error
// chunks. No retries here — the runtime owns the one-per-turn budget.
// Ordinary assistant refusal text is never inspected.

import type { LanguageModelV4StreamPart, LanguageModelV4StreamResult } from "@ai-sdk/provider";
import { wrapLanguageModel } from 'ai';
import type { LanguageModel } from 'ai';
import { log } from "../log.ts";
import { fromV4Usage } from "./v4-usage.ts";
import {
	isContentFilter,
	isTransientTurnFailure,
	ProviderContentFilterError,
} from "./provider-errors.ts";
import { fromSdkError } from "./sdk-errors.ts";

// Errors that reached the wire as provider stream error parts — the one
// surface streamText's onError-retry machinery can re-dispatch (a
// pre-stream throw bypasses it and surfaces as a top-level part). The
// transient step retry grants only for members: a granted request the
// SDK would ignore is a log line lying about a retry that never ran.
export const streamSurfaceErrors = new WeakSet<object>();

export const ENDED_EARLY = "Premature close: the model connection closed before the answer finished.";

export function filterErrorStream(model: LanguageModel, conversation: string): LanguageModel {
	if (typeof model === "string") return model;
	return wrapLanguageModel({
		model,
		middleware: {
			wrapStream: async ({ doStream }) => {
				let result: LanguageModelV4StreamResult;
				try {
					result = await doStream();
				} catch (error) {
					if (!isContentFilter(fromSdkError(error))) throw error;
					return {
						stream: new ReadableStream<LanguageModelV4StreamPart>({
							start(controller) {
								controller.enqueue({ type: "error", error });
								controller.close();
							},
						}),
					};
				}
				const reader = result.stream.getReader();
				// The SDK drops tools on retry but flushes them on a terminal
				// error — buffer this attempt's tools until a clean finish so
				// an exhausted filter cannot execute them.
				const buffered: LanguageModelV4StreamPart[] = [];
				let cancelled = false;
				return {
					...result,
					stream: new ReadableStream<LanguageModelV4StreamPart>({
						async pull(controller) {
							const flush = () => {
								for (const part of wholeCallsInStartOrder(buffered)) controller.enqueue(part);
								buffered.length = 0;
							};
							try {
								// ReadableStream won't call pull again just because
								// this invocation returned without satisfying its
								// pending read — keep reading until there is
								// something to enqueue or the stream ends.
								while (!cancelled) {
									const { done, value } = await reader.read();
									if (cancelled) return;
									if (done) {
										flush();
										controller.close();
									} else if (value.type === "finish" && value.finishReason.unified === "interrupted") {
										buffered.length = 0;
										const error = new Error(ENDED_EARLY);
										streamSurfaceErrors.add(error);
										log.warn("model stream ended without its final event", error, {
											conversation,
											model: `${model.provider}/${model.modelId}`,
										});
										controller.enqueue({ type: "error", error });
										controller.close();
									} else if (
										(value.type === "error" && isContentFilter(fromSdkError(value.error))) ||
										(value.type === "finish" && value.finishReason.unified === "content-filter")
									) {
										buffered.length = 0;
										const error =
											value.type === "error"
												? value.error
												: new ProviderContentFilterError(
														value.finishReason,
														fromV4Usage(value.usage),
													);
										try {
											await reader.cancel(error);
										} catch (cleanupError) {
											// Cleanup must not erase the already-classified failure.
											log.error("provider filtered stream cancellation failed", cleanupError, {
												conversation,
												model: `${model.provider}/${model.modelId}`,
												filter: String(error),
											});
										}
										if (cancelled) return;
										controller.enqueue({ type: "error", error });
										controller.close();
									} else if (value.type === "finish" || value.type === "error") {
										if (
											value.type === "error" &&
											typeof value.error === "object" &&
											value.error !== null
										) {
											streamSurfaceErrors.add(value.error);
										}
										flush();
										controller.enqueue(value);
									} else if (buffered.length > 0 || isToolPart(value)) {
										buffered.push(value);
										continue;
									} else {
										controller.enqueue(value);
									}
									return;
								}
							} catch (error) {
								if (cancelled) return;
								if (!isContentFilter(fromSdkError(error))) {
									// A mid-stream drop the lane reports as a reader
									// throw (openai-compatible, #488) joins the
									// error-part path so streamText's step retry sees
									// it; a throw the transient classifier doesn't own
									// stays fatal.
									if (!isTransientTurnFailure(fromSdkError(error))) {
										controller.error(error);
										return;
									}
									if (typeof error === "object" && error !== null) {
										streamSurfaceErrors.add(error);
									}
									log.warn(
										"transient stream read failure — surfacing as a stream error part",
										error,
										{
											conversation,
											model: `${model.provider}/${model.modelId}`,
										},
									);
								}
								buffered.length = 0;
								controller.enqueue({ type: "error", error });
								controller.close();
							}
						},
						cancel(reason: unknown) {
							cancelled = true;
							buffered.length = 0;
							return reader.cancel(reason);
						},
					}),
				};
			},
		},
	});
}

function callIdOf(part: LanguageModelV4StreamPart): string | null {
	switch (part.type) {
		case "tool-input-start":
		case "tool-input-delta":
		case "tool-input-end":
			return part.id;
		case "tool-call":
			return part.toolCallId;
		default:
			return null;
	}
}

function wholeCallsInStartOrder(parts: readonly LanguageModelV4StreamPart[]): LanguageModelV4StreamPart[] {
	const slots: LanguageModelV4StreamPart[][] = [];
	const calls = new Map<string, LanguageModelV4StreamPart[]>();
	for (const part of parts) {
		const id = callIdOf(part);
		const open = id === null ? undefined : calls.get(id);
		if (open !== undefined) {
			open.push(part);
			continue;
		}
		const slot = [part];
		slots.push(slot);
		if (id !== null) calls.set(id, slot);
	}
	return slots.flat();
}

function isToolPart(part: LanguageModelV4StreamPart): boolean {
	return (
		part.type === "tool-input-start" ||
		part.type === "tool-input-delta" ||
		part.type === "tool-input-end" ||
		part.type === "tool-call" ||
		part.type === "tool-result" ||
		part.type === "tool-approval-request"
	);
}
