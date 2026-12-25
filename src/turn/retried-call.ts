import type { Message, MessageChunk } from "../message.ts";

export const RETRIED_CALL = "goblin.retried-call";

export function isRetryMark(value: MessageChunk | Message["parts"][number]): boolean {
	return value.type === "custom" && "kind" in value && value.kind === RETRIED_CALL;
}

export function startsOutput(chunk: MessageChunk): boolean {
	return (
		chunk.type === "text-start" ||
		chunk.type === "reasoning-start" ||
		chunk.type === "tool-input-start" ||
		chunk.type === "tool-input-available" ||
		chunk.type === "tool-input-error" ||
		chunk.type === "file" ||
		chunk.type === "reasoning-file" ||
		chunk.type === "custom"
	);
}

export function dropReplacedParts(message: Message | null): Message | null {
	if (message === null || !message.parts.some(isRetryMark)) return message;
	const parts: Message["parts"] = [];
	let stepStartsAt = 0;
	for (const [index, part] of message.parts.entries()) {
		if (isRetryMark(part)) {
			const next = message.parts.slice(index + 1).find((p) => !isRetryMark(p));
			if (next !== undefined && next.type !== "step-start") parts.length = stepStartsAt;
			continue;
		}
		parts.push(part);
		if (part.type === "step-start") stepStartsAt = parts.length;
	}
	return { ...message, parts };
}
