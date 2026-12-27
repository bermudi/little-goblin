import { z } from "zod";
import type { Message } from "../message.ts";
import { compactionSummaryId } from "../tags.ts";

const promptOrderSchema = z.object({
	promptOrder: z.object({
		seen: z.array(z.number().int()),
		missed: z.array(z.number().int()),
	}),
});

const displayOnlySchema = z.object({ displayOnly: z.literal(true) });

export const DISPLAY_ONLY: z.infer<typeof displayOnlySchema> = { displayOnly: true };

type PromptEntry = { seq: number; message: Message };

export function isDisplayOnly(message: Message): boolean {
	return displayOnlySchema.safeParse(message.metadata).success;
}

function isSummary({ seq, message }: PromptEntry): boolean {
	return message.id === compactionSummaryId(seq);
}

export function withPromptOrder(
	reply: Message,
	turn: {
		anchorSeq: number | null;
		shownSeqs: ReadonlySet<number>;
		joinedSeqs: ReadonlySet<number>;
		stored: readonly { seq: number; anchorSeq: number | null }[];
	},
): Message {
	const { anchorSeq, shownSeqs, joinedSeqs, stored } = turn;
	const before = (row: { seq: number; anchorSeq: number | null }): boolean =>
		anchorSeq === null || (row.anchorSeq ?? row.seq) <= anchorSeq;
	const seen = stored.filter((row) => !before(row) && shownSeqs.has(row.seq)).map((row) => row.seq);
	const missed = stored
		.filter((row) => before(row) && !shownSeqs.has(row.seq) && !joinedSeqs.has(row.seq))
		.map((row) => row.seq);
	if (seen.length === 0 && missed.length === 0) return reply;
	return {
		...reply,
		metadata: { ...(typeof reply.metadata === "object" ? reply.metadata : {}), promptOrder: { seen, missed } },
	};
}

export function inPromptOrder<E extends PromptEntry>(
	entries: E[],
	partial: Message | null,
): { entries: E[]; afterPartial: E[] } {
	let ordered = entries;
	const place = (message: Message, at: number, rest: number): E[] => {
		const parsed = promptOrderSchema.safeParse(message.metadata);
		if (!parsed.success) return [];
		const seen = new Set(parsed.data.promptOrder.seen);
		const missed = new Set(parsed.data.promptOrder.missed);
		const isMissed = (entry: E): boolean => missed.has(entry.seq) && !isSummary(entry);
		const isSeen = (entry: E): boolean => seen.has(entry.seq);
		const early = ordered.slice(0, at);
		const late = ordered.slice(rest);
		const after = [...early.filter(isMissed), ...late.filter((entry) => !isSeen(entry))];
		ordered = [
			...early.filter((entry) => !isMissed(entry)),
			...late.filter(isSeen),
			...ordered.slice(at, rest),
			...after,
		];
		return after;
	};
	for (const entry of entries) {
		if (entry.message.role !== "assistant") continue;
		const at = ordered.indexOf(entry);
		place(entry.message, at, at + 1);
	}
	const afterPartial = partial === null ? [] : place(partial, ordered.length, ordered.length);
	return { entries: ordered.slice(0, ordered.length - afterPartial.length), afterPartial };
}
