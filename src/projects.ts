import type { Database } from "bun:sqlite";
import type { ConversationStore } from "./conversation.ts";

export interface ProjectStore {
	get(id: string): { name: string; archivedAt: string | null } | null;
}

export function ensureProjectsSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			slug TEXT NOT NULL UNIQUE,
			home TEXT NOT NULL,
			dir TEXT NOT NULL,
			instructions TEXT NOT NULL DEFAULT '',
			memory TEXT NOT NULL DEFAULT 'shared' CHECK (memory IN ('shared','off')),
			created_at TEXT NOT NULL,
			archived_at TEXT
		)`);
	db.run(`CREATE TABLE IF NOT EXISTS project_retirements (
		project_id TEXT PRIMARY KEY REFERENCES projects(id),
		bot_id TEXT NOT NULL REFERENCES bots(id)
	)`);
}

export function openProjects(store: Pick<ConversationStore, "db">): ProjectStore {
	const qGet = store.db.query<{ name: string; archivedAt: string | null }, [string]>(
		"SELECT name, archived_at AS archivedAt FROM projects WHERE id = ?",
	);
	return { get: (id) => qGet.get(id) };
}
