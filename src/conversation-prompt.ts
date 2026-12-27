import type { Database } from "bun:sqlite";
import { z } from "zod";

export function makeConversationPrompt(db: Database) {
	function promptSnapshot(id: string) {
		const row = db
			.query<{ text: string; sources: string; tools_json: string | null }, [string]>(
				"SELECT text, sources, tools_json FROM prompt_snapshots WHERE conversation_id = ?",
			)
			.get(id);
		if (!row) return null;
		let sources: unknown;
		try {
			sources = JSON.parse(row.sources);
		} catch (err) {
			throw new Error(`corrupt prompt snapshot sources: ${id}: ${String(err)}`);
		}
		if (!Array.isArray(sources)) {
			throw new Error(`corrupt prompt snapshot: ${id}`);
		}
		const texts = sources.filter((s): s is string => typeof s === "string");
		if (texts.length !== sources.length) {
			throw new Error(`corrupt prompt snapshot: ${id}`);
		}
		return { text: row.text, sources: texts, toolsJson: row.tools_json ?? null };
	}

	function savePromptSnapshot(id: string, text: string, sources: string[], toolsJson?: string | null): void {
		db.run(
			"INSERT INTO prompt_snapshots (conversation_id, text, sources, built_at, tools_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET text = excluded.text, sources = excluded.sources, built_at = excluded.built_at, tools_json = excluded.tools_json",
			[id, text, JSON.stringify(sources), new Date().toISOString(), toolsJson ?? null],
		);
	}

	function setPromptSnapshotTools(id: string, toolsJson: string): void {
		db.run("UPDATE prompt_snapshots SET tools_json = ? WHERE conversation_id = ?", [
			toolsJson,
			id,
		]);
	}

	function saveLastTurnTools(id: string, epoch: number, toolsJson: string | null): void {
		if (toolsJson === null) {
			db.run("DELETE FROM last_turn_tools WHERE conversation_id = ?", [id]);
			return;
		}
		db.run(
			"INSERT INTO last_turn_tools (conversation_id, epoch, tools_json) VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET epoch = excluded.epoch, tools_json = excluded.tools_json",
			[id, epoch, toolsJson],
		);
	}

	function lastTurnTools(id: string) {
		const row = db
			.query<{ epoch: number; tools_json: string }, [string]>(
				"SELECT epoch, tools_json FROM last_turn_tools WHERE conversation_id = ?",
			)
			.get(id);
		if (row === null) return null;
		const parsedRow = z.object({ epoch: z.number().int().nonnegative(), tools_json: z.string() }).parse(row);
		let toolsValue: unknown;
		try {
			toolsValue = JSON.parse(parsedRow.tools_json) as unknown;
		} catch (err) {
			throw new Error(`corrupt last-turn tools JSON for ${id}: ${String(err)}`);
		}
		return {
			epoch: parsedRow.epoch,
			tools: z.array(z.record(z.string(), z.unknown())).parse(toolsValue),
			json: parsedRow.tools_json,
		};
	}

	function clearPromptSnapshot(id: string): void {
		db.run("DELETE FROM prompt_snapshots WHERE conversation_id = ?", [id]);
	}

	return {
		promptSnapshot,
		savePromptSnapshot,
		setPromptSnapshotTools,
		saveLastTurnTools,
		lastTurnTools,
		clearPromptSnapshot,
	};
}
