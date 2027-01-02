import type { AppBot, AppConversationListItem } from "../../../src/http/app-wire.ts";
import { flatTitle } from "../flatText.ts";

export interface ComposerPlace {
	label?: string;
	placeholder: string;
}

type OpenChat =
	| { kind: "new" }
	| { kind: "main" }
	| { kind: "unknown" }
	| { kind: "listed"; conv: Pick<AppConversationListItem, "title" | "parentId" | "archivedAt"> };

export function composerPlace(chat: OpenChat, bot: Pick<AppBot, "name"> | undefined): ComposerPlace {
	const message = `Message ${bot?.name ?? "goblin"}`;
	const withBot = bot === undefined ? "" : ` with ${bot.name}`;
	if (chat.kind === "new") return { label: `New side chat${withBot}`, placeholder: message };
	if (chat.kind !== "listed") return { placeholder: message };
	const { title, parentId, archivedAt } = chat.conv;
	const label = parentId != null ? "Subagent chat" : archivedAt !== null ? "Archived chat" : `Side chat${withBot}`;
	const name = flatTitle(title);
	return { label, placeholder: name === null ? message : `Message in “${name}”` };
}
