import type { Message, MessagePart } from "./message.ts";
import { isObject } from "./narrow.ts";

const LABEL_CAP = 120;

export function skillMarkerText(name: string): string {
	return `[skill: ${name}]`;
}

export function tempSkillMarkerText(name: string, url: string): string {
	let host = url;
	try {
		host = new URL(url).host;
	} catch {
		host = url;
	}
	return `[temp skill: ${name} (${host})]`;
}

export function tempSkillNameOf(path: string): string {
	const segs = path.split("/").filter(Boolean);
	return segs.at(-2) ?? "";
}

export function inlineChipLabel(kind: "file" | "note" | "skill", name: string): string {
	const cleaned = name
		.replace(/[\[\]\r\n]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned === "") return kind;
	return cleaned.length <= LABEL_CAP ? cleaned : (cleaned.slice(0, LABEL_CAP));
}

function partData(part: MessagePart): Record<string, unknown> | null {
	if (part.type !== "data-attachment" && part.type !== "data-note" && part.type !== "data-skill")
		return null;
	const data = part.data;
	if (!isObject(data) || Array.isArray(data)) return null;
	return data;
}

export function isInlinePart(part: MessagePart): boolean {
	return partData(part)?.inline === true;
}

export function hasInlineParts(parts: readonly MessagePart[]): boolean {
	return parts.some(isInlinePart);
}

function textOf(part: MessagePart): string {
	return part.type === "text" && typeof part.text === "string" ? part.text : "";
}

function fileProseName(data: Record<string, unknown>): string {
	return typeof data.filename === "string" ? data.filename : "";
}

function noteProseTitle(data: Record<string, unknown>): string {
	return typeof data.title === "string" ? data.title : "";
}

function skillProseName(data: Record<string, unknown>): string {
	if (typeof data.name === "string") return data.name;
	if (typeof data.path === "string") return tempSkillNameOf(data.path);
	return "";
}

export function mentionName(part: MessagePart): string | null {
	const data = partData(part);
	if (data === null) return null;
	if (part.type === "data-skill") return skillMarkerText(inlineChipLabel("skill", skillProseName(data)));
	if (part.type === "data-note") return `[note: ${inlineChipLabel("note", noteProseTitle(data))}]`;
	return null;
}

export function proseOf(parts: readonly MessagePart[]): string {
	let out = "";
	for (const part of parts) {
		if (part.type === "text") {
			out += textOf(part);
		} else if (isInlinePart(part)) {
			const data = partData(part) ?? {};
			out += `[${inlineChipLabel(
				part.type === "data-attachment" ? "file" : part.type === "data-note" ? "note" : "skill",
				part.type === "data-attachment"
					? fileProseName(data)
					: part.type === "data-note"
						? noteProseTitle(data)
						: skillProseName(data),
			)}]`;
		}
	}
	return out.trim();
}

function withoutInline(data: Record<string, unknown>): Record<string, unknown> {
	const rest = { ...data };
	delete rest.inline;
	return rest;
}

interface Mention {
	label: string;
	part: MessagePart;
}

export function inlineMentions(message: Message): Message {
	if (message.role !== "user" || !hasInlineParts(message.parts)) return message;

	const imageNo = new Map<string, number>();
	const fileNo = new Map<string, number>();
	const labels = new Map<string, string>();
	const mentions = new Map<string, Mention>();
	const textPieces: string[] = [];
	const rest: MessagePart[] = [];

	for (const part of message.parts) {
		if (part.type === "text") {
			textPieces.push(textOf(part));
			continue;
		}
		const data = partData(part);
		if (data === null || data.inline !== true) {
			rest.push(part);
			continue;
		}
		if (part.type === "data-attachment") {
			const path = typeof data.path === "string" ? data.path : null;
			if (path === null) {
				textPieces.push(`[${inlineChipLabel("file", fileProseName(data))}]`);
				continue;
			}
			const isImage =
				typeof data.mediaType === "string" && data.mediaType.startsWith("image/");
			const numbering = isImage ? imageNo : fileNo;
			let label = labels.get(path);
			if (label === undefined || !numbering.has(path)) {
				const n = numbering.size + 1;
				numbering.set(path, n);
				label = `[${isImage ? "image" : "file"} ${n}: ${inlineChipLabel(
					"file",
					fileProseName(data),
				)}]`;
				labels.set(path, label);
				mentions.set(path, { label, part });
			}
			textPieces.push(label);
			continue;
		}
		if (part.type === "data-note") {
			const id = typeof data.id === "string" ? data.id : null;
			if (id === null) {
				textPieces.push(`[${inlineChipLabel("note", noteProseTitle(data))}]`);
				continue;
			}
			const key = `note:${id}`;
			if (!mentions.has(key)) {
				mentions.set(key, { label: "", part });
			}
			textPieces.push(
				`[note: ${inlineChipLabel("note", noteProseTitle(data))} (id ${id})]`,
			);
			continue;
		}
		const url = typeof data.url === "string" ? data.url : null;
		const path = typeof data.path === "string" ? data.path : null;
		const name = typeof data.name === "string" ? data.name : null;
		const isTemp = url !== null && path !== null;
		const isCatalog = name !== null;
		if (!isTemp && !isCatalog) {
			textPieces.push("[skill]");
			continue;
		}
		if (isTemp) {
			const key = `skill:${url}\n${path}`;
			if (!mentions.has(key)) {
				mentions.set(key, { label: "", part });
			}
			textPieces.push(tempSkillMarkerText(tempSkillNameOf(path), url));
			continue;
		}
		if (name !== null) {
			const key = `skill:name:${name}`;
			if (!mentions.has(key)) {
				mentions.set(key, { label: "", part });
			}
			textPieces.push(skillMarkerText(name));
		}
	}

	const parts: MessagePart[] = [{ type: "text", text: textPieces.join("") }];
	for (const mention of mentions.values()) {
		if (mention.label !== "") {
			parts.push({ type: "text", text: mention.label });
		}
		const data = partData(mention.part) ?? {};
		const mp = mention.part;
		if (mp.type === "data-attachment" || mp.type === "data-note" || mp.type === "data-skill") {
			parts.push({ ...mp, data: withoutInline(data) });
		} else {
			parts.push(mp);
		}
	}
	parts.push(...rest);
	return { ...message, parts };
}
