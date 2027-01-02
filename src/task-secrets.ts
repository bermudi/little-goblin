import { createHash, randomUUID } from "node:crypto";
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
export type TaskSecretStatus = TaskSecretState | "other-chat" | null;

interface RequestScope {
	id: string;
	conversationId: string;
}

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
	now: () => Date;
	shareId: () => string | undefined;
	wakes: Pick<WakeStore, "record" | "commit">;
	pump: () => void;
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
	const update = db.query("UPDATE task_secret_requests SET state = ? WHERE id = ? AND conversation_id = ? AND state = ?");
	const needsInput = db.query(`SELECT r.* FROM task_secret_requests r JOIN conversations c ON c.id = r.conversation_id
		WHERE r.state IN ('open', 'saving', 'uncertain') AND c.archived_at IS NULL ORDER BY r.created_at, r.id`);
	const available = (conversation: Conversation | null) =>
		conversation !== null && channelOf(conversation.id) === "app" && conversation.persona === "personal" &&
		conversation.archivedAt === null && conversation.agentType === null && conversation.parentId === null;
	const read = ({ id, conversationId }: RequestScope) => {
		const found = byId.get(id);
		if (found === null) return null;
		const request = row.parse(found);
		return request.conversation_id === conversationId ? request : "other-chat" as const;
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
	const status = (scope: RequestScope): TaskSecretStatus => {
		const request = read(scope);
		if (request === null || request === "other-chat") return request;
		return available(store.get(scope.conversationId)) ? request.state : request.state === "saved" ? "saved" : "dismissed";
	};
	const dismiss = db.transaction((scope: RequestScope): TaskSecretStatus => {
		const request = read(scope);
		if (request === null || request === "other-chat") return request;
		if (request.state !== "open" && request.state !== "uncertain") return request.state;
		update.run("dismissed", scope.id, scope.conversationId, request.state);
		log.info("task secret dismissed", { request: scope.id });
		return "dismissed";
	});
	const start = db.transaction(({ id, conversationId }: RequestScope, epoch: number, vault: string, signal: AbortSignal) => {
		const latest = store.get(conversationId);
		return !signal.aborted && latest !== null && available(latest) && latest.epoch === epoch &&
			shareId() === vault && update.run("saving", id, conversationId, "open").changes === 1;
	});
	const finish = db.transaction(({ id, conversationId }: RequestScope, ref: string, epoch: number, operation: "saved" | "selected") => {
		if (update.run("saved", id, conversationId, "saving").changes !== 1) return false;
		const current = store.get(conversationId);
		if (current === null || !available(current) || current.epoch !== epoch) return false;
		const wake = wakes.record({
			sourceKey: `task-secret:${id}`,
			conversationId,
			kind: "task-secret",
			text: `The operator ${operation} the API key for request ${id} in Proton Pass. Use only this reference with masked pass-cli run: ${ref}`,
			facts: null,
			origin: "task-secret",
		}, { separate: true });
		wakes.commit(wake.wakeId, ({ id, text, conversationId }) => {
			store.append(
				conversationId,
				[{ id, role: "user", metadata: { goblinOrigin: "task-secret" }, parts: [{ type: "text", text }] }],
				{ exclude: true },
			);
		});
		return true;
	});
	function resume(scope: RequestScope, ref: string, epoch: number, operation: "saved" | "selected") {
		const resumed = finish.immediate(scope, ref, epoch, operation);
		log.info(`task secret ${operation}`, { request: scope.id, continuationQueued: resumed });
		if (resumed) {
			try {
				pump();
			} catch {
				log.warn("task secret continuation waiting for dispatcher", { request: scope.id });
			}
		}
	}
	let busy = false;
	return {
		open(conv: Conversation, inputSeq: number | null, callKey: string, name: string) {
			return open.immediate(conv, inputSeq, callKey, name);
		},
		attention() {
			return needsInput.all().map((item) => row.parse(item));
		},
		status,
		dismiss(scope: RequestScope): TaskSecretStatus {
			return dismiss.immediate(scope);
		},
		async keys(scope: RequestScope, signal: AbortSignal, candidateId?: string) {
			const state = status(scope);
			if (state !== "open") return state;
			const current = store.get(scope.conversationId);
			const vault = shareId();
			if (current === null || vault === undefined) return "unavailable" as const;
			if (busy) return "busy" as const;
			busy = true;
			try {
				const keys = await pass.listKeys(vault);
				if (keys === null) return "unavailable" as const;
				if (signal.aborted || shareId() !== vault || store.get(scope.conversationId)?.epoch !== current.epoch ||
					status(scope) !== "open") return status(scope);
				const byTitle = new Map<string, (typeof keys)[number] | null>();
				for (const key of keys) {
					const title = key.title.replace(/\p{White_Space}+/gu, " ")
						.replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]/gu, "")
						.normalize("NFKC").trim().replace(/\s+/g, " ");
					const previous = byTitle.get(title);
					if (title === "") byTitle.set(title, null);
					else if (previous === undefined) byTitle.set(title, key);
					else if (previous?.ref !== key.ref) byTitle.set(title, null);
				}
				const candidates = [...byTitle].map(([title, key]) => key === null ? { id: null, ref: null, title } : {
					id: createHash("sha256").update(JSON.stringify([scope.id, current.epoch, key.ref, key.title])).digest("hex"),
					ref: key.ref,
					title: key.title,
				});
				if (candidateId === undefined) return candidates.map(({ id, title }) => ({ id, title }));
				const selected = candidates.find(({ id }) => id === candidateId);
				if (selected === undefined || selected.ref === null) return "stale" as const;
				if (!start.immediate(scope, current.epoch, vault, signal)) return status(scope);
				resume(scope, selected.ref, current.epoch, "selected");
				return "saved" as const;
			} finally {
				busy = false;
			}
		},
		async submit(scope: RequestScope, value: string, signal: AbortSignal): Promise<TaskSecretStatus | "unavailable" | "busy"> {
			const { id, conversationId } = scope;
			const request = read(scope);
			if (request === null || request === "other-chat") return request;
			if (request.state !== "open") return request.state;
			const current = store.get(conversationId);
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
				if (!start.immediate(scope, current.epoch, vault, signal)) {
					log.info("task secret save fenced before write", { request: id });
					return status(scope);
				}
				started = true;
				log.info("task secret Pass write started", { request: id });
				const ref = await writer.create(`${request.name} (Goblin ${id})`, value);
				if (ref !== null) {
					resume(scope, ref, current.epoch, "saved");
					return "saved";
				}
			} catch {
				log.warn("task secret save failed", { request: id, started });
				if (!started) return "unavailable";
			} finally {
				busy = false;
			}
			update.run("uncertain", id, conversationId, "saving");
			log.warn("task secret Pass write unconfirmed", { request: id });
			return "uncertain";
		},
	};
}

export type TaskSecrets = ReturnType<typeof makeTaskSecrets>;
