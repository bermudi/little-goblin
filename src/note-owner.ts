export const LITTLE_GOBLIN_NOTE_OWNER = "little-goblin";

export type NoteOwner = { botId: string | null };

export type NoteBatchAction =
	| { action: "move"; owner: NoteOwner }
	| { action: "archive" | "restore" | "delete" };

export type NoteSelection = { id: string; stateRev: number };

export type NoteAccess = "write" | "read" | "none";

export function noteAccess(
	note: { botId: string | null },
	chatBot: string,
): NoteAccess {
	if (note.botId === null || note.botId === chatBot) return "write";
	return chatBot === LITTLE_GOBLIN_NOTE_OWNER ? "read" : "none";
}
