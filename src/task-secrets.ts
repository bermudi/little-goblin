import { randomUUID } from "node:crypto";
import { z } from "zod";
import { channelOf } from "./conversation-address.ts";
import type { Conversation } from "./conversation-read.ts";
import type { ConversationStore } from "./conversation.ts";
import { log } from "./log.ts";
import type { TaskPass } from "./task-pass.ts";
import type { WakeStore } from "./wake-store.ts";

export const taskSecretRequestId = z.uuid();
export const taskSecretName = z.string().trim().min(1).max(100);
export const taskSecretMaxLength = 4096;

const requestState = z.enum(["open", "saving", "saved", "uncertain", "dismissed"]);
export type TaskSecretState = z.infer<typeof requestState>;

const row = z.object({
	id: taskSecretRequestId,
	conversation_id: z.string(),
	name: taskSecretName,
	state: requestState,
	created_at: z.string(),
});

interface TaskSecretDeps {
	store: Pick<ConversationStore, "db" | "get" | "append">;
	pass: TaskPass;
	now(): Date;
	shareId(): string | undefined;
	wakes: Pick<WakeStore, "record" | "commit">;
	pump(): void;
}

export function makeTaskSecrets({ store, pass, now, shareId, wakes, pump }: TaskSecretDeps) {
	const { db } = store;
	db.run(`CREATE TABLE IF NOT EXISTS task_secret_requests (
		id TEXT PRIMARY KEY,
		conversation_id TEXT NOT NULL,
		input_seq INTEGER NOT NULL,
		call_key TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('open', 'saving', 'saved', 'uncertain', 'dismissed')),
		created_at TEXT NOT NULL,
		FOREIGN KEY (conversation_id, input_seq) REFERENCES events(conversation_id, seq) ON DELETE CASCADE
	)`);
	const interrupted = db.run("UPDATE task_secret_requests SET state = 'uncertain' WHERE state = 'saving'").changes;
	if (interrupted !== 0) log.warn("task secret saves interrupted", { count: interrupted });
	const byId = db.query("SELECT * FROM task_secret_requests WHERE id = ?");
	const byCall = db.query("SELECT id FROM task_secret_requests WHERE call_key = ?");
	const openCount = db.query<{ count: number }, [string]>(
		"SELECT COUNT(*) AS count FROM task_secret_requests WHERE conversation_id = ? AND state IN ('open', 'saving', 'uncertain')",
	);
	const inputExists = db.query(
		"SELECT 1 FROM events WHERE conversation_id = ? AND seq = ? AND role = 'user'",
	);
	const insert = db.query(`INSERT INTO task_secret_requests
		(id, conversation_id, input_seq, call_key, name, state, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)`);
	const update = db.query("UPDATE task_secret_requests SET state = ? WHERE id = ? AND state = ?");
	const needsInput = db.query(`SELECT r.* FROM task_secret_requests r JOIN conversations c ON c.id = r.conversation_id
		WHERE r.state IN ('open', 'saving', 'uncertain') AND c.archived_at IS NULL ORDER BY r.created_at, r.id`);
	const available = (conversation: Conversation | null) =>
		conversation !== null && channelOf(conversation.id) === "app" && conversation.persona === "personal" &&
		conversation.archivedAt === null && conversation.agentType === null && conversation.parentId === null;
	const read = (id: string) => {
		const found = byId.get(id);
		return found === null ? null : row.parse(found);
	};
	const open = db.transaction((conv: Conversation, inputSeq: number | null, callKey: string, name: string) => {
		const current = store.get(conv.id);
		if (current === null || !available(current) || current.epoch !== conv.epoch ||
			inputSeq === null || inputExists.get(conv.id, inputSeq) === null) {
			return { error: "This chat can no longer request an API key." };
		}
		if (shareId() === undefined) return { error: "The operator has not configured the Goblin vault." };
		const existing = byCall.get(callKey);
		if (existing !== null) return z.object({ id: taskSecretRequestId }).parse(existing);
		if ((openCount.get(conv.id)?.count ?? 0) >= 10) return { error: "This chat already has 10 open key requests." };
		const id = randomUUID();
		insert.run(id, conv.id, inputSeq, callKey, name, now().toISOString());
		log.info("task secret requested", { request: id, conversation: conv.id });
		return { id };
	});
	const finish = db.transaction((id: string, ref: string, epoch: number) => {
		const request = read(id);
		if (request === null || update.run("saved", id, "saving").changes !== 1) return false;
		const current = store.get(request.conversation_id);
		if (current === null || !available(current) || current.epoch !== epoch) return false;
		const wake = wakes.record({
			sourceKey: `task-secret:${id}`,
			conversationId: request.conversation_id,
			kind: "task-secret",
			text: `The operator saved the API key for request ${id} in Proton Pass. Use only this reference with masked pass-cli run: ${ref}`,
			facts: null,
			origin: "task-secret",
		}, { separate: true });
		wakes.commit(wake.wakeId, ({ id, text, conversationId }) => {
			store.append(conversationId, [{ id, role: "user", parts: [{ type: "text", text }] }], { exclude: true });
		});
		return true;
	});
	let busy = false;
	return {
		open(conv: Conversation, inputSeq: number | null, callKey: string, name: string) {
			return open.immediate(conv, inputSeq, callKey, name);
		},
		attention() {
			return needsInput.all().map((item) => row.parse(item));
		},
		status(id: string): TaskSecretState | null {
			const request = read(id);
			if (request === null) return null;
			return available(store.get(request.conversation_id)) ? request.state : request.state === "saved" ? "saved" : "dismissed";
		},
		dismiss(id: string): TaskSecretState | null {
			const request = read(id);
			if (request === null) return null;
			if (request.state !== "open" && request.state !== "uncertain") return request.state;
			update.run("dismissed", id, request.state);
			log.info("task secret dismissed", { request: id });
			return "dismissed";
		},
		async submit(id: string, value: string, signal: AbortSignal): Promise<TaskSecretState | "unavailable" | "busy" | null> {
			const request = read(id);
			if (request === null) return null;
			if (request.state !== "open") return request.state;
			const current = store.get(request.conversation_id);
			if (current === null || !available(current)) return "dismissed";
			const vault = shareId();
			if (vault === undefined) return "unavailable";
			if (busy) return "busy";
			busy = true;
			let started = false;
			try {
				const writer = await pass.prepare(vault);
				if (writer === null) {
					log.warn("task secret Pass session unavailable", { request: id });
					return "unavailable";
				}
				const latest = store.get(request.conversation_id);
				if (signal.aborted || latest === null || !available(latest) ||
					latest.epoch !== current.epoch || shareId() !== vault ||
					update.run("saving", id, "open").changes !== 1) {
					log.info("task secret save fenced before write", { request: id });
					return read(id)?.state ?? null;
				}
				started = true;
				log.info("task secret Pass write started", { request: id });
				const ref = await writer.create(`${request.name} (Goblin ${id})`, value);
				if (ref !== null) {
					const resumed = finish.immediate(id, ref, current.epoch);
					log.info("task secret saved", { request: id, continuationQueued: resumed });
					if (resumed) {
						try {
							pump();
						} catch {
							log.warn("task secret continuation waiting for dispatcher", { request: id });
						}
					}
					return "saved";
				}
			} catch {
				log.warn("task secret save failed", { request: id, started });
				if (!started) return "unavailable";
			} finally {
				busy = false;
			}
			update.run("uncertain", id, "saving");
			log.warn("task secret Pass write unconfirmed", { request: id });
			return "uncertain";
		},
	};
}

export type TaskSecrets = ReturnType<typeof makeTaskSecrets>;
