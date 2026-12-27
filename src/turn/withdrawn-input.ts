import { z } from "zod";
import type { Message } from "../message.ts";

const withdrawnInputSchema = z.object({ withdrawnInputSeq: z.number().int() });

export function withdrawnInputMetadata(seq: number): z.infer<typeof withdrawnInputSchema> {
	return { withdrawnInputSeq: seq };
}

export function withdrawnBesideNotice<E extends { seq: number; message: Message }>(entries: E[]): E[] {
	const noticeOf = new Map<number, E>();
	for (const entry of entries) {
		if (entry.message.role !== "system") continue;
		const parsed = withdrawnInputSchema.safeParse(entry.message.metadata);
		if (parsed.success) noticeOf.set(parsed.data.withdrawnInputSeq, entry);
	}
	if (noticeOf.size === 0) return entries;
	const inputs = new Map(
		entries.flatMap((entry) => {
			const notice = entry.message.role === "user" ? noticeOf.get(entry.seq) : undefined;
			return notice === undefined ? [] : [[notice, entry] as const];
		}),
	);
	const moved = new Set(inputs.values());
	return entries.flatMap((entry) => {
		if (moved.has(entry)) return [];
		const input = inputs.get(entry);
		return input === undefined ? [entry] : [input, entry];
	});
}
