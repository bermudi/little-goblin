import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { goblinHome } from "../goblin-home.ts";

export function seedLegacyProject(
	db: Database,
	input: { name: string; dir?: string; instructions?: string; memory?: "shared" | "off"; archived?: boolean },
) {
	const id = randomUUID();
	const home = join(goblinHome(), "projects", id);
	const dir = input.dir ?? home;
	const at = "2026-11-21T00:00:00.000Z";
	const archivedAt = input.archived === true ? at : null;
	mkdirSync(home, { recursive: true });
	db.run(
		`INSERT INTO projects (id, name, slug, home, dir, instructions, memory, created_at, archived_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[id, input.name, id, home, dir, input.instructions ?? "", input.memory ?? "shared", at, archivedAt],
	);
	return { id, name: input.name, dir, archivedAt };
}

export function seedLegacyProjectBinding(db: Database, conversationId: string, projectId: string): void {
	db.run("UPDATE conversations SET project_id = ? WHERE id = ?", [projectId, conversationId]);
}

export function seedLegacyProjectNote(
	db: Database,
	input: { projectId: string; title: string; body?: string },
) {
	const id = randomUUID();
	const at = "2026-11-21T00:00:00.000Z";
	db.run(
		`INSERT INTO notes (id, project_id, title, body_md, rev, state_rev, last_source, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 1, 1, 'app', ?, ?)`,
		[id, input.projectId, input.title, input.body ?? "", at, at],
	);
	return { id, projectId: input.projectId, title: input.title, rev: 1, stateRev: 1 };
}
