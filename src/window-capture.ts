// The context window, captured at the source — pi-mono's session-share
// mechanism (a trailing entry carrying the system prompt and tool
// schemas), adapted to goblin: prepareStep already holds the exact
// outbound prompt of every model call, so the final step's window is
// serialized once and stored per conversation, latest wins. Never a
// reconstruction: the stored row is what a model call actually saw.
//
// Media bytes ride the prompt as inline data; the capture stubs them to
// byte counts (the transcript already shows the media itself — a second
// megabyte store per turn buys nothing). Everything textual — system
// prompt, tool schemas, every message part — is verbatim.

import type { Database } from "bun:sqlite";
import { inputJsonSchema, isDeclared, isHosted } from './tool.ts';
import type { Tools } from './tool.ts';
import { z } from "zod";
import { log } from "./log.ts";
import type { PromptSegments } from "./turn/itemize.ts";

export interface WindowTool {
	name: string;
	description: string | null;
	// JSON Schema of the tool input — null when the SDK's async schema
	// converter hadn't materialized it (the same floor itemize counts).
	parameters: unknown;
}

export interface WindowCapture {
	v: 1;
	system: string;
	tools: WindowTool[];
	// PromptMessage[] as sent, media bytes stubbed — unknown here so the
	// wire can carry it without importing server prompt types.
	messages: unknown[];
	// Serialized characters per segment (turn/itemize.ts keys).
	segments: PromptSegments;
}

export interface StoredWindow {
	capturedMs: number;
	model: string;
	step: number;
	capture: WindowCapture;
}

export function serializeToolDefs(tools: Tools): WindowTool[] {
	const out: WindowTool[] = [];
	for (const [name, tool] of Object.entries(tools)) {
		if (!isDeclared(tool)) continue;
		const description = isHosted(tool) ? null : tool.description;
		const js = inputJsonSchema(tool);
		// An async schema converter can't be read synchronously —
		// same floor rule the itemizer measures under.
		const parameters =
			typeof (js as { then?: unknown }).then === "function" ? null : (js as unknown);
		out.push({ name, description, parameters });
	}
	return out;
}

// JSON.stringify turns a Uint8Array into a numeric-dictionary monster;
// every binary leaf becomes a byte-count stub instead, and URLs —
// stringified as {} by JSON — become their text.
const MEDIA_KEYS: ReadonlySet<string> = new Set(["url", "data", "image"]);

function stubDataUrl(value: unknown): { omitted: "bytes"; count: number } | null {
	const text = value instanceof URL ? value.href : value;
	if (typeof text !== "string") return null;
	const head = /^data:[^,]*;base64,/.exec(text);
	if (head === null) return null;
	return { omitted: "bytes", count: Buffer.byteLength(text.slice(head[0].length), "base64") };
}

export function stubBinary(value: unknown[]): unknown[];
export function stubBinary(value: unknown, depth?: number): unknown;
export function stubBinary(value: unknown, depth = 0): unknown {
	if (
		value instanceof Uint8Array ||
		value instanceof ArrayBuffer ||
		(ArrayBuffer.isView(value) && !(value instanceof DataView))
	) {
		return { omitted: "bytes", count: value.byteLength };
	}
	if (value instanceof URL || typeof value === "string" || typeof value === "number") return value;
	if (value === null || typeof value !== "object" || depth > 24) {
		return value === undefined ? null : value;
	}
	if (Array.isArray(value)) return value.map((item) => stubBinary(item, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		out[key] = (MEDIA_KEYS.has(key) ? stubDataUrl(item) : null) ?? stubBinary(item, depth + 1);
	}
	return out;
}

const captureSchema = z.object({
	v: z.literal(1),
	system: z.string(),
	tools: z.array(
		z.object({
			name: z.string(),
			description: z.string().nullable(),
			parameters: z.unknown(),
		}),
	),
	messages: z.array(z.unknown()),
	segments: z.object({
		identity: z.number(),
		environment: z.number(),
		project: z.number(),
		agentsMd: z.number(),
		userMd: z.number(),
		skills: z.number(),
		toolDefs: z.number(),
		history: z.number(),
		toolResults: z.number(),
	}),
});

const rowSchema = z.object({
	captured_ms: z.number(),
	model: z.string(),
	step: z.number(),
	payload: z.instanceof(Uint8Array),
});

// Driven by openStore alongside the other companion schemas — no FK on
// this table, so deleteConversation's sweep finds it only when every
// handle creates it. The singleton state row carries recall_version:
// a forget bumps it globally, fencing any in-flight capture built on
// pre-forget evidence (the compressed payload has no reliable source
// ids, so staleness is judged by version, not attribution).
export function ensureWindowSchema(db: Database): void {
	db.run(`CREATE TABLE IF NOT EXISTS context_windows (
		conversation_id TEXT PRIMARY KEY,
		captured_ms INTEGER NOT NULL,
		model TEXT NOT NULL,
		step INTEGER NOT NULL,
		payload BLOB NOT NULL
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS context_window_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		recall_version INTEGER NOT NULL
	)`);
	db.run("INSERT OR IGNORE INTO context_window_state (id, recall_version) VALUES (1, 0)");
}

export function invalidateWindowCaptures(db: Database): number {
	ensureWindowSchema(db);
	db.transaction(() => {
		db.run("DELETE FROM context_windows");
		db.run("UPDATE context_window_state SET recall_version = recall_version + 1 WHERE id = 1");
	})();
	const row = db
		.query<{ recall_version: number }, []>(
			"SELECT recall_version FROM context_window_state WHERE id = 1",
		)
		.get();
	return row?.recall_version ?? 0;
}

export function openWindowCapture(
	db: Database,
	options?: { now?: () => number },
): {
	record: (
		conversationId: string,
		input: { model: string; step: number; capture: WindowCapture; recallVersion: number },
	) => void;
	read(conversationId: string): StoredWindow | null;
	version: () => number;
} {
	const now = options?.now ?? Date.now;
	ensureWindowSchema(db);
	const qPut = db.query(
		`INSERT OR REPLACE INTO context_windows (conversation_id, captured_ms, model, step, payload)
		SELECT ?, ?, ?, ?, ?
		WHERE EXISTS (
			SELECT 1 FROM context_window_state WHERE id = 1 AND recall_version = ?
		)`,
	);
	const qGet = db.query(
		"SELECT captured_ms, model, step, payload FROM context_windows WHERE conversation_id = ?",
	);
	const qVersion = db.query<{ recall_version: number }, []>(
		"SELECT recall_version FROM context_window_state WHERE id = 1",
	);
	return {
		version() {
			return qVersion.get()?.recall_version ?? 0;
		},
		record(conversationId, input) {
			// The stub lands here, not at the caller: a raw byte array must
			// never reach JSON, and the stub is what keeps rows bounded.
			const capture: WindowCapture = {
				...input.capture,
				messages: stubBinary(input.capture.messages),
			};
			const json = JSON.stringify(capture);
			const written = qPut.run(
				conversationId,
				now(),
				input.model,
				input.step,
				Bun.gzipSync(new TextEncoder().encode(json)),
				input.recallVersion,
			);
			if (written.changes === 0) {
				log.info("context window capture skipped — stale recall version", {
					conversation: conversationId,
					recallVersion: input.recallVersion,
				});
			}
		},
		read(conversationId) {
			const raw = rowSchema.nullable().parse(qGet.get(conversationId));
			if (raw === null) return null;
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(raw.payload)));
			} catch (err) {
				throw new Error(
					`stored context window for ${conversationId} failed to decode: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			const checked = captureSchema.safeParse(parsed);
			if (!checked.success) {
				throw new Error(
					`stored context window for ${conversationId} has an unexpected shape: ${z.prettifyError(checked.error)}`,
				);
			}
			const capture = checked.data;
			return { capturedMs: raw.captured_ms, model: raw.model, step: raw.step, capture };
		},
	};
}
