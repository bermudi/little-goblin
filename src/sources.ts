import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { log } from "./log.ts";
import { headOf } from "./text-head.ts";

const trustSchema = z.enum(["trusted", "untrusted"]);
const originsSchema = z.array(z.string().min(1).max(500)).max(100);
const sourceKindSchema = z.enum(["file", "memory", "note", "prompt"]);
const ORIGIN_OVERFLOW = "origin-overflow";

export type SourceKind = z.infer<typeof sourceKindSchema>;
export type SourceTrust = z.infer<typeof trustSchema>;
export interface SourceLookup {
	trust: SourceTrust;
	origins: string[];
}

const originArray = originsSchema;

export function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function boundedOrigins(origins: readonly string[]): string[] {
	const normalized = [...new Set(origins.map((origin) =>
		origin.length <= 500 ? origin : `${headOf(origin, 485)}…[truncated]`,
	))];
	if (normalized.length <= 100) return originsSchema.parse(normalized);
	return originsSchema.parse([...normalized.slice(0, 99), ORIGIN_OVERFLOW]);
}

export function ensureSourcesSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS source_records (
			kind TEXT NOT NULL,
			key TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			trust TEXT NOT NULL CHECK (trust IN ('trusted', 'untrusted')),
			origins TEXT NOT NULL,
			conversation TEXT,
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
			PRIMARY KEY (kind, key, sha256)
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS public_grants (
			conversation_id TEXT PRIMARY KEY,
			parent_conversation_id TEXT,
			brief_sha256 TEXT NOT NULL,
			brief_seq INTEGER,
			parent_epoch INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			released_at TEXT,
			admitted_at TEXT,
			revoked_at TEXT
		)
	`);
	const grantCols = new Set(
		db.query<{ name: string }, []>("PRAGMA table_info(public_grants)")
			.all()
			.map((c) => c.name),
	);
	if (!grantCols.has("parent_epoch")) {
		db.run("ALTER TABLE public_grants ADD COLUMN parent_epoch INTEGER NOT NULL DEFAULT 0");
	}
	db.run(`
		CREATE TRIGGER IF NOT EXISTS public_grants_revoke_on_delete
		AFTER DELETE ON conversations
		BEGIN
			UPDATE public_grants
			SET revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
			WHERE conversation_id = OLD.id OR parent_conversation_id = OLD.id;
		END
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS public_grants_revoke_on_epoch_change
		AFTER UPDATE OF epoch ON conversations
		WHEN NEW.epoch != OLD.epoch
		BEGIN
			UPDATE public_grants
			SET revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
			WHERE conversation_id = NEW.id;
		END
	`);
}

export type ConversationAccess =
	| { kind: "private-action" }
	| { kind: "private-analysis"; origins: string[] }
	| {
		kind: "public";
		active: boolean;
		parentConversationId: string | null;
		briefSha256: string;
		briefSeq: number | null;
	};

export interface PublicGrantWriter {
	insert(input: {
		conversationId: string;
		parentConversationId: string;
		brief: string;
		briefSeq: number;
		parentEpoch: number;
		createdAt: string;
	}): void;
	release(conversationId: string, at: string): boolean;
	revoke(conversationId: string, at: string): void;
}

export function openPublicGrantWriter(db: Database): PublicGrantWriter {
	ensureSourcesSchema(db);
	const insertGrant = db.query(
		`INSERT INTO public_grants (conversation_id, parent_conversation_id, brief_sha256, brief_seq, parent_epoch, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const releaseGrant = db.query(
		`UPDATE public_grants SET released_at = ?
		 WHERE conversation_id = ? AND released_at IS NULL AND revoked_at IS NULL AND brief_seq IS NOT NULL
		 AND parent_epoch = (SELECT epoch FROM conversations WHERE id = public_grants.parent_conversation_id)`,
	);
	const revokeGrant = db.query(
		"UPDATE public_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE conversation_id = ?",
	);
	return {
		insert(input) {
			const digest = sha256(input.brief);
			insertGrant.run(
				input.conversationId,
				input.parentConversationId,
				digest,
				input.briefSeq,
				input.parentEpoch,
				input.createdAt,
			);
			log.info("public grant inserted", {
				conversation: input.conversationId,
				parent: input.parentConversationId,
				briefSha256: digest.slice(0, 12),
				briefSeq: input.briefSeq,
			});
		},
		release(conversationId, at) {
			const result = releaseGrant.run(at, conversationId);
			const released = result.changes === 1;
			log.info("public grant release attempted", { conversation: conversationId, released });
			return released;
		},
		revoke(conversationId, at) {
			revokeGrant.run(at, conversationId);
			log.info("public grant revoked", { conversation: conversationId });
		},
	};
}

export interface SourceStore {
	isMarked(conversationId: string): boolean;
	originsOf(conversationId: string): string[];
	accessOf(conversationId: string): ConversationAccess;
	admitPublic(conversationId: string, seq: number): boolean;
	markConversation(conversationId: string, origins: readonly string[]): void;
	recordWrite(
		kind: SourceKind,
		key: string,
		bytes: Uint8Array | string,
		conversationId: string,
	): void;
	recordPartialWrite(
		kind: SourceKind,
		key: string,
		bytes: Uint8Array | string,
		priorBytes: Uint8Array | string,
		conversationId: string,
	): void;
	recordReviewed(kind: SourceKind, key: string, bytes: Uint8Array | string): void;
	recordShipped(kind: SourceKind, key: string, bytes: Uint8Array | string): void;
	lookup(kind: SourceKind, key: string, bytes: Uint8Array | string): SourceLookup;
	lookupKey(kind: SourceKind, key: string): SourceLookup;
	historyTrusted(conversationId: string, seq: number): boolean;
}

export function openSources(db: Database): SourceStore {
	ensureSourcesSchema(db);
	const getMark = db.query<{ outside_mark_seq: number | null }, [string]>(
		"SELECT outside_mark_seq FROM conversations WHERE id = ?",
	);
	const getOrigins = db.query<{ outside_mark_origins: string | null }, [string]>(
		"SELECT outside_mark_origins FROM conversations WHERE id = ?",
	);
	const mark = db.query(
		`UPDATE conversations
		 SET outside_mark_seq = COALESCE(outside_mark_seq, COALESCE(
		 	(SELECT MAX(seq) FROM events WHERE conversation_id = ?1), 1
		 )),
		 outside_mark_origins = ?2
		 WHERE id = ?1`,
	);
	const insert = db.query(
		`INSERT INTO source_records(kind, key, sha256, trust, origins, conversation)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(kind, key, sha256) DO UPDATE SET
		 	trust = CASE WHEN source_records.trust = 'untrusted' THEN 'untrusted' ELSE excluded.trust END,
		 	origins = CASE WHEN source_records.trust = 'untrusted' THEN source_records.origins ELSE excluded.origins END,
		 	conversation = COALESCE(source_records.conversation, excluded.conversation)`,
	);
	const insertReviewed = db.query(
		`INSERT INTO source_records(kind, key, sha256, trust, origins, conversation)
		 VALUES (?, ?, ?, 'trusted', ?, NULL)
		 ON CONFLICT(kind, key, sha256) DO UPDATE SET
		 	trust = 'trusted',
		 	origins = excluded.origins,
		 	conversation = NULL`,
	);
	const select = db.query<{ trust: string; origins: string }, [string, string, string]>(
		"SELECT trust, origins FROM source_records WHERE kind = ? AND key = ? AND sha256 = ?",
	);
	const insertDerived = db.query(
		`INSERT INTO source_records(kind, key, sha256, trust, origins, conversation)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(kind, key, sha256) DO UPDATE SET
			trust = CASE WHEN source_records.trust = 'untrusted' THEN 'untrusted' ELSE excluded.trust END,
			origins = excluded.origins,
			conversation = COALESCE(source_records.conversation, excluded.conversation)`,
	);
	const selectKey = db.query<{ trust: string; origins: string }, [string, string]>(
		"SELECT trust, origins FROM source_records WHERE kind = ? AND key = ? ORDER BY created_at DESC",
	);
	const range = db.query<
		{ sources_tracked: number; outside_mark_seq: number | null },
		[string]
	>("SELECT sources_tracked, outside_mark_seq FROM conversations WHERE id = ?");
	const grantRow = db.query<
		{
			parent_conversation_id: string | null;
			brief_sha256: string;
			brief_seq: number | null;
			revoked_at: string | null;
		},
		[string]
	>(
		"SELECT parent_conversation_id, brief_sha256, brief_seq, revoked_at FROM public_grants WHERE conversation_id = ?",
	);
	const admitGrant = db.query(
		`UPDATE public_grants SET admitted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
		 WHERE conversation_id = ? AND brief_seq = ? AND released_at IS NOT NULL
		 AND admitted_at IS NULL AND revoked_at IS NULL`,
	);
	const recordTrusted = (
		kind: SourceKind,
		key: string,
		bytes: Uint8Array | string,
		origin: string,
		event: string,
	) => {
		const parsedKind = sourceKindSchema.parse(kind);
		const digest = sha256(bytes);
		insertReviewed.run(parsedKind, key, digest, JSON.stringify([origin]));
		log.info(event, { kind: parsedKind, key, sha256: digest, origin });
	};

	return {
		isMarked(conversationId) {
			const row = getMark.get(conversationId);
			return row !== null && row !== undefined && row.outside_mark_seq !== null;
		},
		originsOf(conversationId) {
			const row = getOrigins.get(conversationId);
			if (row === null || row === undefined || row.outside_mark_origins === null) return [];
			return originArray.parse(JSON.parse(row.outside_mark_origins));
		},
		accessOf(conversationId) {
			const grant = grantRow.get(conversationId);
			if (grant !== null && grant !== undefined) {
				return {
					kind: "public",
					active: grant.revoked_at === null,
					parentConversationId: grant.parent_conversation_id,
					briefSha256: grant.brief_sha256,
					briefSeq: grant.brief_seq,
				};
			}
			const row = getMark.get(conversationId);
			if (row !== null && row !== undefined && row.outside_mark_seq !== null) {
				const originsRow = getOrigins.get(conversationId);
				const origins =
					originsRow === null || originsRow === undefined || originsRow.outside_mark_origins === null
						? []
						: originArray.parse(JSON.parse(originsRow.outside_mark_origins));
				return { kind: "private-analysis", origins };
			}
			return { kind: "private-action" };
		},
		admitPublic(conversationId, seq) {
			const result = admitGrant.run(conversationId, seq);
			const admitted = result.changes === 1;
			log.info("public grant admission attempted", {
				conversation: conversationId,
				briefSeq: seq,
				admitted,
			});
			return admitted;
		},
		markConversation(conversationId, origins) {
			const markRow = getMark.get(conversationId);
			if (markRow === null || markRow === undefined) throw new Error(`conversation not found: ${conversationId}`);
			const wasMarked = markRow.outside_mark_seq !== null;
			const row = getOrigins.get(conversationId);
			if (row === null || row === undefined) throw new Error(`conversation not found: ${conversationId}`);
			const existing = row.outside_mark_origins === null
				? []
				: originArray.parse(JSON.parse(row.outside_mark_origins));
			const combined = boundedOrigins([...existing, ...origins]);
			if (wasMarked && combined.length === existing.length &&
				combined.every((origin, index) => origin === existing[index])) return;
			mark.run(conversationId, JSON.stringify(combined));
			if (!wasMarked) {
				log.info("conversation marked by outside content", {
					conversation: conversationId,
					origins: combined,
				});
			}
		},
		recordWrite(kind, key, bytes, conversationId) {
			const parsedKind = sourceKindSchema.parse(kind);
			const marked = getMark.get(conversationId)?.outside_mark_seq != null;
			const row = getOrigins.get(conversationId);
			const origins = marked && row?.outside_mark_origins !== null && row?.outside_mark_origins !== undefined
				? originArray.parse(JSON.parse(row.outside_mark_origins))
				: [];
			const digest = sha256(bytes);
			const trust: SourceTrust = marked ? "untrusted" : "trusted";
			insert.run(
				parsedKind,
				key,
				digest,
				trust,
				JSON.stringify(origins),
				conversationId,
			);
			log.info("source record written", { kind: parsedKind, key, sha256: digest, trust, origins });
		},
		recordPartialWrite(kind, key, bytes, priorBytes, conversationId) {
			const parsedKind = sourceKindSchema.parse(kind);
			const priorRow = select.get(parsedKind, key, sha256(priorBytes));
			const prior = priorRow === null || priorRow === undefined
				? { trust: "untrusted" as const, origins: ["unknown"] }
				: {
					trust: trustSchema.parse(priorRow.trust),
					origins: originArray.parse(JSON.parse(priorRow.origins)),
				};
			const markRow = getMark.get(conversationId);
			if (markRow === null || markRow === undefined) {
				throw new Error(`conversation not found: ${conversationId}`);
			}
			const marked = markRow.outside_mark_seq !== null;
			const row = getOrigins.get(conversationId);
			if (row === null || row === undefined) throw new Error(`conversation not found: ${conversationId}`);
			const writerOrigins = marked && row.outside_mark_origins !== null
				? originArray.parse(JSON.parse(row.outside_mark_origins))
				: [];
			const digest = sha256(bytes);
			const existing = select.get(parsedKind, key, digest);
			const existingRecord = existing === null || existing === undefined
				? { trust: "trusted" as const, origins: [] }
				: { trust: trustSchema.parse(existing.trust), origins: originArray.parse(JSON.parse(existing.origins)) };
			const trust: SourceTrust = prior.trust === "trusted" && !marked && existingRecord.trust === "trusted"
				? "trusted"
				: "untrusted";
			const collectedOrigins = [
				...prior.origins,
				...writerOrigins,
				...existingRecord.origins,
			];
			if (trust === "untrusted" && collectedOrigins.length === 0) collectedOrigins.push("unknown");
			const origins = boundedOrigins(collectedOrigins);
			insertDerived.run(
				parsedKind,
				key,
				digest,
				trust,
				JSON.stringify(origins),
				conversationId,
			);
			log.info("source record written", { kind: parsedKind, key, sha256: digest, trust, origins });
		},
		recordReviewed(kind, key, bytes) {
			recordTrusted(kind, key, bytes, "operator-review", "source record reviewed");
		},
		recordShipped(kind, key, bytes) {
			recordTrusted(kind, key, bytes, "shipped", "source record shipped");
		},
		lookup(kind, key, bytes) {
			const parsedKind = sourceKindSchema.parse(kind);
			const row = select.get(parsedKind, key, sha256(bytes));
			if (row === null || row === undefined) return { trust: "untrusted", origins: ["unknown"] };
			return {
				trust: trustSchema.parse(row.trust),
				origins: originArray.parse(JSON.parse(row.origins)),
			};
		},
		lookupKey(kind, key) {
			const rows = selectKey.all(sourceKindSchema.parse(kind), key);
			if (rows.length === 0) return { trust: "untrusted", origins: ["unknown"] };
			const origins = new Set<string>();
			let trust: SourceTrust = "trusted";
			for (const row of rows) {
				const parsedTrust = trustSchema.parse(row.trust);
				if (parsedTrust === "untrusted") trust = "untrusted";
				for (const origin of originArray.parse(JSON.parse(row.origins))) origins.add(origin);
			}
			return { trust, origins: [...origins] };
		},
		historyTrusted(conversationId, seq) {
			const row = range.get(conversationId);
			return row !== null && row !== undefined && row.sources_tracked === 1 &&
				(row.outside_mark_seq === null || seq < row.outside_mark_seq);
		},
	};
}
