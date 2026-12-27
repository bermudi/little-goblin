import { z } from "zod";
import { policyOf, rejectedCallLogError, toolLogArgument } from "../agent/tool-policy.ts";
import { log } from "../log.ts";
import { summarize, toolOk } from '../reviewer-evidence.ts';
import type { EvidenceLimits, ToolCallDigest } from '../reviewer-evidence.ts';

const scriptOutputSchema = z.object({
	calls: z.array(
		z.object({
			tool: z.string(),
			args: z.string(),
			ok: z.boolean(),
			result: z.string(),
		}),
	).optional(),
});

export interface ToolEventState {
	callById: Map<string, { tool: string; input: unknown }>;
	toolCalls: string[];
	digestRing: { id: string; entry: ToolCallDigest }[];
}

export function openToolEvents(seed: {
	toolCalls: string[];
	digest: { id: string; entry: ToolCallDigest }[];
}): ToolEventState {
	return {
		callById: new Map(),
		toolCalls: [...seed.toolCalls],
		digestRing: [...seed.digest],
	};
}

export function noteToolInput(
	state: ToolEventState,
	deps: {
		convId: string;
		evidence: EvidenceLimits | undefined;
		noteJournal?(toolCallId: string, toolName: string, input: unknown): void;
	},
	toolCallId: string,
	toolName: string,
	input: unknown,
): void {
	state.callById.set(toolCallId, { tool: toolName, input });
	deps.noteJournal?.(toolCallId, toolName, input);
	state.toolCalls.push(toolName);
	if (deps.evidence !== undefined) {
		state.digestRing.push({
			id: toolCallId,
			entry: {
				tool: toolName,
				args: summarize(input, deps.evidence.argChars),
				result: "(no result)",
				ok: true,
			},
		});
		if (state.digestRing.length > deps.evidence.calls) state.digestRing.shift();
	}
	log.info("tool call", {
		conversation: deps.convId,
		tool: toolName,
		arg: toolLogArgument(toolName, input),
	});
}

export function noteToolInputRejected(
	deps: Pick<ToolOutputDeps, "convId" | "onCompleted">,
	toolName: string,
	input: unknown,
	errorText: string,
): void {
	log.warn("tool call rejected", {
		conversation: deps.convId,
		tool: toolName,
		arg: toolLogArgument(toolName, input),
		error: rejectedCallLogError(toolName, input, errorText),
	});
	deps.onCompleted(toolName, input, errorText, true);
}

export interface ToolOutputDeps {
	convId: string;
	evidence: EvidenceLimits | undefined;
	onCompleted(tool: string, input: unknown, result: unknown, failed: boolean): void;
}

export function noteToolOutput(
	state: ToolEventState,
	deps: ToolOutputDeps,
	toolCallId: string,
	output: unknown,
): void {
	const call = state.callById.get(toolCallId);
	const evidence = deps.evidence;
	if (evidence !== undefined) {
		settleDigest(state.digestRing, evidence, toolCallId, (ring) => {
			ring.result = summarize(output, evidence.outChars);
			ring.ok = toolOk(output);
		});
	}
	if (policyOf(call?.tool ?? "").composes && typeof output === "object" && output !== null && "calls" in output) {
		const parsed = scriptOutputSchema.safeParse(output);
		if (parsed.success && parsed.data.calls !== undefined) {
			for (const [i, nested] of parsed.data.calls.entries()) {
				state.toolCalls.push(`${call?.tool}.${nested.tool}`);
				if (deps.evidence !== undefined) {
					state.digestRing.push({
						id: `${toolCallId}/${i + 1}`,
						entry: {
							tool: `${call?.tool}.${nested.tool}`,
							args: summarize(nested.args, deps.evidence.argChars),
							result: summarize(nested.result, deps.evidence.outChars),
							ok: nested.ok,
						},
					});
					if (state.digestRing.length > deps.evidence.calls) state.digestRing.shift();
				}
			}
		} else {
			log.warn("script call record unreadable — nested calls not expanded", {
				conversation: deps.convId,
				toolCallId,
			});
		}
	}
	deps.onCompleted(call?.tool ?? toolCallId, call?.input, output, false);
}

export function noteToolError(
	state: ToolEventState,
	deps: ToolOutputDeps,
	toolCallId: string,
	errorText: string,
): void {
	const call = state.callById.get(toolCallId);
	log.warn("tool execute failed", {
		conversation: deps.convId,
		tool: call?.tool ?? toolCallId,
		error: errorText.slice(0, 300),
	});
	const evidence = deps.evidence;
	if (evidence !== undefined) {
		settleDigest(state.digestRing, evidence, toolCallId, (ring) => {
			ring.result = summarize(errorText, evidence.outChars);
			ring.ok = false;
		});
	}
	deps.onCompleted(call?.tool ?? toolCallId, call?.input, errorText, true);
}

function settleDigest(
	ring: { id: string; entry: ToolCallDigest }[],
	evidence: EvidenceLimits,
	toolCallId: string,
	apply: (entry: ToolCallDigest) => void,
): void {
	for (let i = ring.length - 1; i >= 0; i--) {
		/* oxlint-disable typescript/no-non-null-assertion -- i counts down from ring.length - 1 to 0 */
		if (ring[i]!.id !== toolCallId) continue;
		apply(ring[i]!.entry);
		/* oxlint-enable typescript/no-non-null-assertion */
		break;
	}
}
