import { expect, test } from "bun:test";
import { type SaveRow, splitSaves } from "./saves.ts";

function row(id: string, conversationId: string, name: string, kept: number, at: string): SaveRow {
	return {
		doc: { id, created_at: at, memory_unit_count: kept },
		conversationId,
		name,
	};
}

const rows = [
	row("exchange/app/Old/1/a", "app/old", "Old chat", 0, "2026-01-01T00:00:00Z"),
	row("exchange/app/New/1/a", "app/new", "Garden", 0, "2026-03-01T00:00:00Z"),
	row("exchange/app/Kept/1/a", "app/kept", "Trip", 2, "2026-02-01T00:00:00Z"),
];

test("a search finds an exchange by its id or its chat name, in any case", () => {
	expect(splitSaves(rows, "APP/KEPT").kept.map((r) => r.name)).toEqual(["Trip"]);
	expect(splitSaves(rows, "gARDEN").nothingKept.total).toBe(1);
});

test("chats that kept nothing are listed newest first", () => {
	expect(splitSaves(rows, undefined).nothingKept.conversations.map((group) => group.name)).toEqual([
		"Garden",
		"Old chat",
	]);
});
