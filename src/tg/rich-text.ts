import type { Message } from "grammy/types";

type Rich = NonNullable<Message["rich_message"]>;
type Block = Rich["blocks"][number];
type Inline = Extract<Block, { type: "paragraph" }>["text"];

const MEDIA_TAG = /<\s*(?:img|video|audio|source)\b/i;
const EMBED_TARGET = /\]\((?!\s*<?tg:\/\/)/;

export function embedsRemoteMedia(markdown: string): boolean {
	if (MEDIA_TAG.test(markdown)) return true;
	const image = markdown.indexOf("![");
	return image >= 0 && (markdown.includes("]:") || EMBED_TARGET.test(markdown.slice(image)));
}

export function remoteMediaPreview(markdown: string): { link_preview_options?: { is_disabled: true } } {
	return embedsRemoteMedia(markdown) ? { link_preview_options: { is_disabled: true } } : {};
}

export function messageText(msg: Partial<Pick<Message, "text" | "caption" | "rich_message">>): string {
	return msg.text ?? msg.caption ?? (msg.rich_message === undefined ? "" : richText(msg.rich_message));
}

export function richText(message: Rich): string {
	return blocksText(message.blocks);
}

function blocksText(blocks: readonly Block[]): string {
	return blocks
		.map(blockText)
		.filter((text) => text !== "")
		.join("\n");
}

function inline(text: Inline | undefined): string {
	if (text === undefined) return "";
	if (typeof text === "string") return text;
	if (Array.isArray(text)) return text.map(inline).join("");
	if (text.type === "custom_emoji") return text.alternative_text;
	if (text.type === "mathematical_expression") return text.expression;
	if (text.type === "button" || text.type === "anchor") return "";
	return inline(text.text);
}

function lines(...parts: string[]): string {
	return parts.filter((part) => part !== "").join("\n");
}

function blockText(block: Block): string {
	switch (block.type) {
		case "paragraph":
		case "heading":
		case "pre":
		case "footer":
			return inline(block.text);
		case "expandable_blockquote":
		case "pullquote":
			return lines(inline(block.text), inline(block.credit));
		case "blockquote":
			return lines(blocksText(block.blocks), inline(block.credit));
		case "mathematical_expression":
			return block.expression;
		case "list":
			return block.items
				.map((item) => `${item.label} ${blocksText(item.blocks)}`.trim())
				.join("\n");
		case "table":
			return lines(
				inline(block.caption),
				block.cells.map((row) => row.map((cell) => inline(cell.text)).join(" | ")).join("\n"),
			);
		case "details": {
			const summary = inline(block.summary);
			return summary === "Thinking" ? "" : lines(summary, blocksText(block.blocks));
		}
		case "collage":
		case "slideshow":
			return lines(blocksText(block.blocks), inline(block.caption?.text));
		case "map":
		case "animation":
		case "audio":
		case "document":
		case "photo":
		case "video":
		case "voice_note":
			return inline(block.caption?.text);
		case "divider":
		case "anchor":
		case "buttons":
		case "thinking":
			return "";
	}
	return "";
}
