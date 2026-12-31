import { z } from "zod";
import type { Message } from "../message.ts";
import { isObject } from "../narrow.ts";
import { INSERTS_PART, turnInsertsDataSchema } from "./turn-inserts.ts";

export const STEER_PART = "data-steer";

export const steerPartDataSchema = z.object({
	messageId: z.string().min(1),
	at: z.string(),
}).strict();

export type SteerPartData = z.infer<typeof steerPartDataSchema>;

export interface SteerDisplayPart {
	type: typeof STEER_PART;
	id: string;
	data: SteerPartData;
}

export const steerRecordSchema = z.object({
	step: z.number().int().nonnegative(),
	seq: z.number().int().nonnegative(),
}).strict();

export type SteerRecord = z.infer<typeof steerRecordSchema>;

export const steerRecordsSchema = z.array(steerRecordSchema);

export interface SteerTarget {
	messageId: string;
	createdAt: string;
}

export function steerDisplayPart(messageId: string, at: string): SteerDisplayPart {
	return { type: STEER_PART, id: messageId, data: { messageId, at } };
}

export function steerMetadataRecords(metadata: unknown): SteerRecord[] {
	if (!isObject(metadata) || !("steers" in metadata)) return [];
	const parsed = steerRecordsSchema.safeParse(metadata.steers);
	return parsed.success ? parsed.data : [];
}

export function messageSteerRecords(message: Message): SteerRecord[] {
	const records: SteerRecord[] = [];
	if (message.role !== "assistant") return records;
	for (const part of message.parts) {
		if (part.type !== INSERTS_PART) continue;
		const parsed = turnInsertsDataSchema.safeParse((part as { data?: unknown }).data);
		if (!parsed.success) continue;
		for (const insert of parsed.data.inserts) {
			for (const item of insert.items) {
				if (item.kind === "steer") records.push({ step: insert.step, seq: item.seq });
			}
		}
	}
	records.push(...steerMetadataRecords(message.metadata));
	return records;
}

export function recordedSteerMessageIds(message: Message): string[] {
	if (message.role !== "system" || !isObject(message.metadata)) return [];
	const { unlanded } = message.metadata as { unlanded?: unknown };
	if (!isObject(unlanded) || !Array.isArray(unlanded.reply)) return [];
	const reply: unknown[] = unlanded.reply;
	return reply.flatMap((part) => {
		if (!isObject(part) || part.type !== STEER_PART) return [];
		const parsed = steerPartDataSchema.safeParse(part.data);
		return parsed.success ? [parsed.data.messageId] : [];
	});
}

export function projectSteerParts(
	message: Message,
	resolve: (seq: number) => SteerTarget | null,
	onMissing?: (info: { messageId: string; seq: number }) => void,
): Message["parts"] {
	const kept: Message["parts"] = [];
	for (const part of message.parts) {
		if (part.type === INSERTS_PART) continue;
		kept.push(part);
	}
	const records = messageSteerRecords(message);
	if (records.length === 0) return kept;
	const ordered = records
		.map((record, index) => ({ record, index }))
		.sort((a, b) => a.record.step - b.record.step || a.index - b.index)
		.map(({ record }) => record);
	const stepStarts: number[] = [];
	kept.forEach((part, index) => {
		if (part.type === "step-start") stepStarts.push(index);
	});
	const inserts = new Map<number, Message["parts"]>();
	for (const record of ordered) {
		const target = resolve(record.seq);
		if (target === null) {
			onMissing?.({ messageId: message.id, seq: record.seq });
			continue;
		}
		const stepStart = record.step < stepStarts.length ? stepStarts[record.step] : undefined;
		const at = stepStart ?? kept.length;
		const list = inserts.get(at) ?? [];
		list.push(steerDisplayPart(target.messageId, target.createdAt));
		inserts.set(at, list);
	}
	if (inserts.size === 0) return kept;
	const out: Message["parts"] = [];
	kept.forEach((part, index) => {
		const before = inserts.get(index);
		if (before !== undefined) out.push(...before);
		out.push(part);
	});
	const tail = inserts.get(kept.length);
	if (tail !== undefined) out.push(...tail);
	return out;
}
