import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { log } from "./log.ts";

const identifier = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);
const operation = z.strictObject({
	name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
	command: z.tuple([z.string().startsWith("/")], z.string()).refine(
		(args) => args.every((arg) => !arg.includes("\0") && !arg.includes("pass://")),
	),
	share: identifier,
	item: identifier,
	field: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
export const brokerOperations = z.array(operation).min(1).refine(
	(rows) => new Set(rows.map((row) => row.name)).size === rows.length,
);
export type PassOperation = z.infer<typeof operation>;
export const durations = ["once", "session", "15m", "1h", "24h", "always"] as const;
type Duration = typeof durations[number];
const grant = z.object({
	id: z.uuid(), name: z.string(), binding: z.string(), duration: z.enum(durations), expires: z.number().nullable(),
});

export function makePassBroker(
	path: string,
	operations: PassOperation[],
	adapter: { ready(): Promise<boolean>; run(op: PassOperation): Promise<boolean> },
	now = Date.now,
) {
	const db = new Database(path, { create: true, strict: true });
	db.run("PRAGMA synchronous = FULL");
	db.run(`CREATE TABLE IF NOT EXISTS grants (
		id TEXT PRIMARY KEY, name TEXT UNIQUE, binding TEXT, duration TEXT, expires INTEGER
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS history (
		at INTEGER, name TEXT, grant_id TEXT, event TEXT
	)`);
	const audit = (name: string, id: string, event: string) => {
		db.run("INSERT INTO history VALUES (?, ?, ?, ?)", [now(), name, id, event]);
		log.info("Pass broker", { operation: name, grant: id, event });
	};
	const find = (name: string) => operations.find((op) => op.name === name);
	const remove = (name: string, event: string) => {
		const row = db.query("DELETE FROM grants WHERE name = ? RETURNING *").get(name);
		if (row !== null) audit(name, grant.parse(row).id, event);
	};
	const current = (op: PassOperation) => {
		const row = db.query("SELECT * FROM grants WHERE name = ?").get(op.name);
		if (row === null) return null;
		const record = grant.parse(row);
		if (record.binding !== JSON.stringify(op) || (record.expires !== null && record.expires <= now())) {
			remove(op.name, "expired or changed");
			return null;
		}
		return record;
	};
	const endSession = db.transaction(() => {
		for (const row of db.query("SELECT * FROM grants WHERE duration = 'session'").all()) {
			remove(grant.parse(row).name, "session ended");
		}
	});
	endSession();
	for (const row of db.query("SELECT * FROM grants").all()) {
		const op = find(grant.parse(row).name);
		if (op === undefined) remove(grant.parse(row).name, "operation removed");
		else current(op);
	}
	const authorize = db.transaction((op: PassOperation, id: string) => {
		const record = current(op);
		if (record?.id !== id) return false;
		if (record.duration === "once") remove(op.name, "consumed");
		audit(op.name, id, "started");
		return true;
	});
	let busy = false;
	let stopping = false;
	const reply = (status: number, result: string) => Response.json({ result }, { status });
	return {
		close: () => db.close(),
		stop() {
			stopping = true;
			endSession();
		},
		endSession,
		revoke: db.transaction((name: string) => remove(name, "revoked")),
		history: () => db.query("SELECT * FROM history ORDER BY rowid DESC LIMIT 30").all(),
		list: () => operations.map((op) => ({ op, grant: current(op) })),
		allow: db.transaction((name: string, duration: Duration) => {
			const op = find(name);
			if (!op) throw new Error("Unknown operation");
			const minutes = { once: 15, session: 120, "15m": 15, "1h": 60, "24h": 1440, always: null }[duration];
			const expires = minutes === null ? null : now() + minutes * 60_000;
			remove(name, "replaced");
			const id = randomUUID();
			db.run("INSERT INTO grants VALUES (?, ?, ?, ?, ?)", [id, name, JSON.stringify(op), duration, expires]);
			audit(name, id, "allowed " + duration);
		}),
		async handle(req: Request) {
			if (stopping) return reply(503, "stopping");
			const path = new URL(req.url).pathname;
			if (req.method === "GET" && path === "/operations") return Response.json(operations.map((op) => op.name));
			const name = /^\/run\/([a-z][a-z0-9-]*)$/.exec(path)?.[1];
			const op = name && find(name);
			if (!op || req.method !== "POST") return reply(404, "unknown operation");
			const record = current(op);
			if (!record) {
				log.info("Pass approval requested", { operation: op.name });
				return reply(403, "approval required");
			}
			if (busy) return reply(409, "busy");
			busy = true;
			try {
				if (!await adapter.ready()) {
					audit(name, record.id, "session unavailable");
					return reply(503, "Pass session unavailable");
				}
				if (stopping || req.signal.aborted || !authorize(op, record.id)) return reply(403, "approval no longer valid");
				const ok = await adapter.run(op);
				audit(name, record.id, ok ? "completed" : "unconfirmed");
				return ok ? reply(200, "completed") : reply(502, "outcome unknown");
			} catch {
				audit(name, record.id, "unconfirmed");
				return reply(502, "outcome unknown");
			} finally {
				busy = false;
			}
		},
	};
}
